"""
BTC price data provider.
Primary: CoinGecko public API (no API key required for basic endpoints)
Fallback: Kraken OHLC API
"""
from __future__ import annotations
import logging
import time
from datetime import datetime, timezone
from typing import Optional

import requests

from config import settings
from utils.dates import to_date_str, to_utc

logger = logging.getLogger(__name__)

# 価格キャッシュ: {"YYYY-MM-DD": price_usd}
_price_cache: dict[str, float] = {}


class PriceProviderError(Exception):
    """価格データ取得時のエラー。"""


def _get(url: str, params: Optional[dict] = None, retries: int = 3) -> dict | list:
    """GETリクエストを送信してJSONを返す。"""
    for attempt in range(retries):
        try:
            resp = requests.get(url, params=params, timeout=30)
            resp.raise_for_status()
            return resp.json()
        except requests.exceptions.HTTPError as e:
            if resp.status_code == 429:
                wait = 2 ** (attempt + 1)
                logger.warning("Price API rate limited. Waiting %ds...", wait)
                time.sleep(wait)
            else:
                raise PriceProviderError(f"HTTP {resp.status_code}: {url}") from e
        except requests.exceptions.RequestException as e:
            if attempt < retries - 1:
                time.sleep(1)
            else:
                raise PriceProviderError(f"Request failed: {url}") from e
    raise PriceProviderError(f"All retries exhausted: {url}")


def _fetch_coingecko(start_dt: datetime, end_dt: datetime) -> dict[str, float]:
    """
    CoinGecko の market_chart/range エンドポイントから日次価格を取得する。
    APIキー（COINGECKO_API_KEY）が設定されている場合はヘッダーに付与する。
    無料版では 401 が返ることがあるため、その場合は空を返してフォールバックさせる。
    """
    from_ts = int(start_dt.timestamp())
    to_ts = int(end_dt.timestamp())

    url = f"{settings.COINGECKO_API_URL}/coins/bitcoin/market_chart/range"
    params: dict = {
        "vs_currency": "usd",
        "from": from_ts,
        "to": to_ts,
    }

    headers: dict = {}
    if settings.COINGECKO_API_KEY:
        headers["x-cg-demo-api-key"] = settings.COINGECKO_API_KEY

    logger.info("Fetching price data from CoinGecko (%s ~ %s)...",
                to_date_str(start_dt), to_date_str(end_dt))

    for attempt in range(3):
        try:
            resp = requests.get(url, params=params, headers=headers, timeout=30)
            if resp.status_code == 401:
                # 無料版では /range が認証必須になっている場合がある
                logger.warning("CoinGecko 401: API key required. Falling back to Kraken.")
                return {}
            resp.raise_for_status()
            data = resp.json()
            break
        except requests.exceptions.HTTPError as e:
            if resp.status_code == 429:
                wait = 2 ** (attempt + 1)
                logger.warning("CoinGecko rate limited. Waiting %ds...", wait)
                time.sleep(wait)
            else:
                raise PriceProviderError(f"CoinGecko HTTP error: {e}") from e
        except requests.exceptions.RequestException as e:
            if attempt < 2:
                time.sleep(1)
            else:
                raise PriceProviderError(f"CoinGecko request failed: {e}") from e
    else:
        return {}

    prices: dict[str, float] = {}
    for ts_ms, price in data.get("prices", []):
        dt = datetime.fromtimestamp(ts_ms / 1000, tz=timezone.utc)
        date_str = to_date_str(dt)
        # 同じ日に複数エントリがある場合は後者（新しい方）で上書き
        prices[date_str] = price

    logger.info("CoinGecko: fetched %d price points", len(prices))
    return prices


def _fetch_kraken_fallback(start_dt: datetime, end_dt: datetime) -> dict[str, float]:
    """
    Kraken の OHLC エンドポイントから日次終値を取得する（フォールバック用）。
    最大720本まで取得可能（日足なら720日分）。
    """
    url = "https://api.kraken.com/0/public/OHLC"
    params = {
        "pair": "XBTUSD",
        "interval": 1440,  # 日足 (分単位)
        "since": int(start_dt.timestamp()),
    }

    logger.info("Fetching price data from Kraken (fallback)...")
    data = _get(url, params=params)

    if data.get("error"):
        raise PriceProviderError(f"Kraken API error: {data['error']}")

    prices: dict[str, float] = {}
    ohlc_data = data.get("result", {}).get("XXBTZUSD", [])
    for row in ohlc_data:
        ts, _open, high, low, close, *_ = row
        dt = datetime.fromtimestamp(int(ts), tz=timezone.utc)
        if start_dt <= dt <= end_dt:
            date_str = to_date_str(dt)
            prices[date_str] = float(close)

    logger.info("Kraken: fetched %d price points", len(prices))
    return prices


def fetch_price_history(
    start_dt: datetime,
    end_dt: datetime,
) -> dict[str, float]:
    """
    指定期間のBTC/USD日次価格を取得する。
    キャッシュを利用し、CoinGecko → Kraken の順でフォールバックする。
    戻り値: {"YYYY-MM-DD": price_usd}
    """
    global _price_cache

    # キャッシュに既にデータがある場合はそれを返す
    if _price_cache:
        return _price_cache

    try:
        prices = _fetch_coingecko(start_dt, end_dt)
        if prices:
            _price_cache = prices
            return prices
    except PriceProviderError as e:
        logger.warning("CoinGecko failed: %s. Trying Kraken...", e)

    try:
        prices = _fetch_kraken_fallback(start_dt, end_dt)
        if prices:
            _price_cache = prices
            return prices
    except PriceProviderError as e:
        logger.warning("Kraken also failed: %s", e)

    logger.error("All price sources failed. Analysis will proceed without price data.")
    return {}


def get_price_at(dt: datetime, price_map: dict[str, float]) -> Optional[float]:
    """
    指定datetimeに最も近い日次価格を返す。
    price_map が空の場合は None を返す。
    """
    if not price_map:
        return None

    date_str = to_date_str(dt)
    if date_str in price_map:
        return price_map[date_str]

    # 前後の日付で最近傍を探す
    target_ts = dt.timestamp()
    best_date = min(
        price_map.keys(),
        key=lambda d: abs(
            datetime.strptime(d, "%Y-%m-%d")
            .replace(tzinfo=timezone.utc)
            .timestamp() - target_ts
        )
    )
    return price_map[best_date]


def clear_price_cache() -> None:
    """価格キャッシュをクリアする（テスト用）。"""
    global _price_cache
    _price_cache = {}
