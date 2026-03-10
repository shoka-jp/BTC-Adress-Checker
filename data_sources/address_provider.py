"""
Bitcoin address data provider using mempool.space API.
Fetches transaction history, inputs/outputs, and UTXO data.
"""
from __future__ import annotations
import logging
import time
from datetime import datetime
from typing import Any, Optional

import requests

from config import settings
from models.domain import Transaction
from utils.dates import from_timestamp
from utils.math_utils import satoshi_to_btc

logger = logging.getLogger(__name__)

# mempool.space の公開APIエンドポイント
BASE_URL = settings.MEMPOOL_API_URL


class AddressProviderError(Exception):
    """アドレスデータ取得時のエラー。"""


class RawTx:
    """生トランザクションデータのラッパー。"""

    def __init__(self, data: dict[str, Any]) -> None:
        self._data = data

    @property
    def txid(self) -> str:
        return self._data["txid"]

    @property
    def timestamp(self) -> Optional[datetime]:
        status = self._data.get("status", {})
        block_time = status.get("block_time")
        if block_time:
            return from_timestamp(block_time)
        return None

    @property
    def block_height(self) -> Optional[int]:
        return self._data.get("status", {}).get("block_height")

    @property
    def is_confirmed(self) -> bool:
        return self._data.get("status", {}).get("confirmed", False)

    @property
    def vout(self) -> list[dict[str, Any]]:
        return self._data.get("vout", [])

    @property
    def vin(self) -> list[dict[str, Any]]:
        return self._data.get("vin", [])

    def received_by(self, address: str) -> float:
        """このトランザクションでアドレスが受け取ったBTC合計を返す。"""
        total = 0
        for out in self.vout:
            if out.get("scriptpubkey_address") == address:
                total += out.get("value", 0)
        return satoshi_to_btc(total)

    def spent_by(self, address: str) -> float:
        """このトランザクションでアドレスが支出したBTC合計を返す（入力として使用）。"""
        total = 0
        for inp in self.vin:
            prevout = inp.get("prevout", {})
            if prevout.get("scriptpubkey_address") == address:
                total += prevout.get("value", 0)
        return satoshi_to_btc(total)


def _get(url: str, params: Optional[dict] = None, retries: int = 3) -> Any:
    """
    GETリクエストを送信し、JSON レスポンスを返す。
    失敗時は最大 retries 回リトライする。
    """
    for attempt in range(retries):
        try:
            resp = requests.get(url, params=params, timeout=30)
            resp.raise_for_status()
            return resp.json()
        except requests.exceptions.HTTPError as e:
            if resp.status_code == 429:
                wait = 2 ** attempt
                logger.warning("Rate limited. Retrying in %ds...", wait)
                time.sleep(wait)
            else:
                raise AddressProviderError(f"HTTP error {resp.status_code}: {url}") from e
        except requests.exceptions.RequestException as e:
            if attempt < retries - 1:
                time.sleep(1)
            else:
                raise AddressProviderError(f"Request failed: {url}") from e
    raise AddressProviderError(f"All retries exhausted for: {url}")


def fetch_address_info(address: str) -> dict[str, Any]:
    """
    アドレスの基本情報（残高、受取/支出合計など）を取得する。
    """
    url = f"{BASE_URL}/address/{address}"
    try:
        return _get(url)
    except AddressProviderError as e:
        raise AddressProviderError(f"Failed to fetch address info for {address}: {e}") from e


def fetch_transactions(
    address: str,
    start_dt: Optional[datetime] = None,
    end_dt: Optional[datetime] = None,
) -> list[RawTx]:
    """
    アドレスの全トランザクション履歴を取得する。
    mempool.space は最大25件/リクエストのページネーションを使う。
    start_dt / end_dt でフィルタリングする（APIはフィルタ未対応のため取得後に適用）。
    """
    txs: list[RawTx] = []
    last_seen_txid: Optional[str] = None

    while True:
        url = f"{BASE_URL}/address/{address}/txs"
        if last_seen_txid:
            url = f"{BASE_URL}/address/{address}/txs/chain/{last_seen_txid}"

        try:
            batch: list[dict] = _get(url)
        except AddressProviderError as e:
            logger.warning("Transaction fetch interrupted: %s", e)
            break

        if not batch:
            break

        for raw in batch:
            tx = RawTx(raw)
            ts = tx.timestamp

            # 日付フィルタ
            if ts is not None:
                if end_dt and ts > end_dt:
                    continue
                if start_dt and ts < start_dt:
                    # 古い順に並んでいるので終了
                    return txs

            txs.append(tx)

        if len(batch) < 25:
            # 最終ページ
            break

        last_seen_txid = batch[-1]["txid"]
        time.sleep(0.3)  # レート制限への配慮

    logger.info("Fetched %d transactions for %s", len(txs), address)
    return txs


def fetch_utxos(address: str) -> list[dict[str, Any]]:
    """
    アドレスの現在のUTXO一覧を取得する。
    """
    url = f"{BASE_URL}/address/{address}/utxo"
    try:
        return _get(url)
    except AddressProviderError as e:
        logger.warning("Failed to fetch UTXOs: %s", e)
        return []
