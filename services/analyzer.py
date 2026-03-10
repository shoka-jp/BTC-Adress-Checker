"""
Core analysis logic: maps raw transaction data to domain events,
classifies behaviors, and computes metrics.
"""
from __future__ import annotations
import logging
from datetime import datetime, timedelta, timezone
from typing import Optional

from data_sources.address_provider import RawTx, fetch_address_info, fetch_transactions
from data_sources.price_provider import fetch_price_history, get_price_at
from models.domain import (
    AddressStats,
    AnalysisResult,
    BehaviorLabel,
    BehaviorMetrics,
    ReceiveEvent,
    SpendEvent,
)
from utils.dates import to_utc
from utils.math_utils import percentile, safe_ratio, satoshi_to_btc

logger = logging.getLogger(__name__)

# 安値圏・高値圏の定義に使うパーセンタイル（設定可能）
LOW_PRICE_PERCENTILE = 25.0
HIGH_PRICE_PERCENTILE = 75.0

# 再蓄積判定: 支出後この日数以内に受取があれば再蓄積とみなす
RE_ACCUMULATION_DAYS = 30


def _build_address_stats(
    address: str,
    raw_txs: list[RawTx],
    info: dict,
) -> AddressStats:
    """アドレスの基本統計情報を構築する。"""
    chain_stats = info.get("chain_stats", {})
    mempool_stats = info.get("mempool_stats", {})

    total_received = satoshi_to_btc(
        chain_stats.get("funded_txo_sum", 0) + mempool_stats.get("funded_txo_sum", 0)
    )
    total_spent = satoshi_to_btc(
        chain_stats.get("spent_txo_sum", 0) + mempool_stats.get("spent_txo_sum", 0)
    )
    tx_count = (
        chain_stats.get("tx_count", 0) + mempool_stats.get("tx_count", 0)
    )
    balance = total_received - total_spent

    timestamps = [tx.timestamp for tx in raw_txs if tx.timestamp is not None]
    first_seen = min(timestamps) if timestamps else None
    last_seen = max(timestamps) if timestamps else None

    receive_count = sum(1 for tx in raw_txs if tx.received_by(address) > 0)
    spend_count = sum(1 for tx in raw_txs if tx.spent_by(address) > 0)

    return AddressStats(
        address=address,
        total_received_btc=total_received,
        total_spent_btc=total_spent,
        current_balance_btc=balance,
        tx_count=tx_count,
        receive_count=receive_count,
        spend_count=spend_count,
        first_seen=first_seen,
        last_seen=last_seen,
    )


def _extract_events(
    address: str,
    raw_txs: list[RawTx],
    price_map: dict[str, float],
    start_dt: datetime,
    end_dt: datetime,
) -> tuple[list[ReceiveEvent], list[SpendEvent]]:
    """
    生トランザクションリストから受取/支出イベントを抽出し、価格を付与する。

    UTXO追跡:
    - 各TXのoutputでアドレス宛があれば受取イベントを生成
    - 各TXのinputでアドレスからの出力があれば支出イベントを生成
    - 簡易FIFO方式で受取と支出を対応付ける
    """
    receive_events: list[ReceiveEvent] = []
    spend_events: list[SpendEvent] = []

    # FIFO用キュー（未支出受取イベント）
    pending_receives: list[ReceiveEvent] = []

    # タイムスタンプ順にソート
    sorted_txs = sorted(
        [tx for tx in raw_txs if tx.timestamp is not None],
        key=lambda t: t.timestamp,
    )

    for tx in sorted_txs:
        ts = tx.timestamp
        if ts is None:
            continue
        if not (start_dt <= ts <= end_dt):
            continue

        price = get_price_at(ts, price_map)

        # --- 受取イベント抽出 ---
        for idx, out in enumerate(tx.vout):
            if out.get("scriptpubkey_address") == address:
                amount_btc = satoshi_to_btc(out.get("value", 0))
                if amount_btc <= 0:
                    continue

                ev = ReceiveEvent(
                    txid=tx.txid,
                    timestamp=ts,
                    amount_btc=amount_btc,
                    btc_price_usd=price,
                    output_index=idx,
                )
                receive_events.append(ev)
                pending_receives.append(ev)

        # --- 支出イベント抽出 ---
        for inp in tx.vin:
            prevout = inp.get("prevout", {})
            if prevout.get("scriptpubkey_address") == address:
                amount_btc = satoshi_to_btc(prevout.get("value", 0))
                if amount_btc <= 0:
                    continue

                # FIFOで対応する受取イベントを探す
                matched_receive: Optional[ReceiveEvent] = None
                if pending_receives:
                    matched_receive = pending_receives.pop(0)

                gain_ratio: Optional[float] = None
                pnl_btc: Optional[float] = None
                pnl_fiat: Optional[float] = None

                if matched_receive and matched_receive.btc_price_usd and price:
                    gain_ratio = safe_ratio(price, matched_receive.btc_price_usd, default=1.0)
                    # PnL は BTC量で正規化した推定値
                    if matched_receive.btc_price_usd > 0:
                        pnl_fiat = (price - matched_receive.btc_price_usd) * amount_btc
                        pnl_btc = pnl_fiat / price if price > 0 else 0.0

                ev = SpendEvent(
                    txid=tx.txid,
                    timestamp=ts,
                    amount_btc=amount_btc,
                    btc_price_usd=price,
                    receive_event=matched_receive,
                    realized_gain_ratio=gain_ratio,
                    realized_pnl_btc=pnl_btc,
                    realized_pnl_fiat=pnl_fiat,
                )
                spend_events.append(ev)

    return receive_events, spend_events


def _classify_events(
    receive_events: list[ReceiveEvent],
    spend_events: list[SpendEvent],
    price_map: dict[str, float],
    low_threshold: float,
    high_threshold: float,
) -> None:
    """
    各イベントに行動ラベルを付与する（in-place変更）。
    """
    # 受取イベントのラベル付け
    for ev in receive_events:
        if ev.btc_price_usd is None:
            ev.behavior = BehaviorLabel.NEUTRAL
        elif ev.btc_price_usd <= low_threshold:
            ev.behavior = BehaviorLabel.ACCUMULATION
        else:
            ev.behavior = BehaviorLabel.NEUTRAL

    # 支出イベントのラベル付け
    spend_timestamps = {ev.timestamp for ev in spend_events}

    for ev in spend_events:
        if ev.btc_price_usd is None:
            ev.behavior = BehaviorLabel.NEUTRAL
            continue

        # 高値圏での支出 → distribution
        if ev.btc_price_usd >= high_threshold:
            ev.behavior = BehaviorLabel.DISTRIBUTION
        elif ev.realized_gain_ratio is not None:
            if ev.realized_gain_ratio > 1.0:
                ev.behavior = BehaviorLabel.TAKE_PROFIT_LIKE
            elif ev.realized_gain_ratio < 1.0:
                ev.behavior = BehaviorLabel.STOP_LOSS_LIKE
            else:
                ev.behavior = BehaviorLabel.NEUTRAL
        else:
            ev.behavior = BehaviorLabel.NEUTRAL

    # 再蓄積ラベル: 支出後 RE_ACCUMULATION_DAYS 日以内に受取がある受取イベントを検出
    receive_ts_set = [ev.timestamp for ev in receive_events]
    for spend_ev in spend_events:
        window_end = spend_ev.timestamp + timedelta(days=RE_ACCUMULATION_DAYS)
        for recv_ev in receive_events:
            if spend_ev.timestamp < recv_ev.timestamp <= window_end:
                recv_ev.behavior = BehaviorLabel.RE_ACCUMULATION
                break


def _compute_price_thresholds(
    price_map: dict[str, float],
    low_pct: float = LOW_PRICE_PERCENTILE,
    high_pct: float = HIGH_PRICE_PERCENTILE,
) -> tuple[float, float]:
    """
    分析期間の価格分布から安値圏・高値圏の境界値を計算する。
    """
    prices = list(price_map.values())
    low = percentile(prices, low_pct) or 0.0
    high = percentile(prices, high_pct) or float("inf")
    return low, high


def _compute_metrics(
    receive_events: list[ReceiveEvent],
    spend_events: list[SpendEvent],
) -> BehaviorMetrics:
    """行動指標を計算する。"""
    n_spend = len(spend_events)
    n_receive = len(receive_events)

    # 利確比率
    take_profit_count = sum(
        1 for ev in spend_events if ev.behavior == BehaviorLabel.TAKE_PROFIT_LIKE
    )
    # 高値圏流出も利確に含める
    dist_count = sum(
        1 for ev in spend_events if ev.behavior == BehaviorLabel.DISTRIBUTION
    )
    take_profit_ratio = safe_ratio(take_profit_count + dist_count, n_spend)

    # 損切り比率
    stop_loss_count = sum(
        1 for ev in spend_events if ev.behavior == BehaviorLabel.STOP_LOSS_LIKE
    )
    stop_loss_ratio = safe_ratio(stop_loss_count, n_spend)

    # 押し目買い比率（安値圏での受取）
    dip_buy_count = sum(
        1 for ev in receive_events if ev.behavior == BehaviorLabel.ACCUMULATION
    )
    dip_buy_ratio = safe_ratio(dip_buy_count, n_receive)

    # 高値圏流出比率
    high_price_distribution_ratio = safe_ratio(dist_count, n_spend)

    # 再蓄積比率
    re_acc_count = sum(
        1 for ev in receive_events if ev.behavior == BehaviorLabel.RE_ACCUMULATION
    )
    re_accumulation_ratio = safe_ratio(re_acc_count, n_receive)

    # 保有効率: 利確したトレードの平均gain ratio
    gain_ratios = [
        ev.realized_gain_ratio
        for ev in spend_events
        if ev.realized_gain_ratio is not None and ev.realized_gain_ratio > 0
    ]
    if gain_ratios:
        avg_gain = sum(gain_ratios) / len(gain_ratios)
        # 1.0 = 損益なし。[0, 2+] を [0, 1] にマップ（上限を2xとする）
        holding_efficiency = min(1.0, max(0.0, (avg_gain - 0.5) / 1.5))
    else:
        holding_efficiency = 0.5  # データなしは中立

    # ネットポジション変化
    total_received = sum(ev.amount_btc for ev in receive_events)
    total_spent = sum(ev.amount_btc for ev in spend_events)
    net_position_change = total_received - total_spent

    return BehaviorMetrics(
        take_profit_ratio=take_profit_ratio,
        stop_loss_ratio=stop_loss_ratio,
        dip_buy_ratio=dip_buy_ratio,
        high_price_distribution_ratio=high_price_distribution_ratio,
        re_accumulation_ratio=re_accumulation_ratio,
        holding_efficiency=holding_efficiency,
        net_position_change=net_position_change,
    )


def analyze(
    address: str,
    start_dt: datetime,
    end_dt: datetime,
) -> AnalysisResult:
    """
    メイン分析関数。アドレスを受け取り、AnalysisResult を返す。
    """
    logger.info("Starting analysis for address: %s", address)

    # 1. アドレス情報取得
    try:
        info = fetch_address_info(address)
    except Exception as e:
        logger.warning("Could not fetch address info: %s", e)
        info = {}

    # 2. トランザクション履歴取得
    try:
        raw_txs = fetch_transactions(address, start_dt=start_dt, end_dt=end_dt)
    except Exception as e:
        logger.error("Failed to fetch transactions: %s", e)
        raw_txs = []

    # 3. 価格データ取得
    # 余裕を持って前後1日分も取得
    price_start = start_dt - timedelta(days=1)
    price_end = end_dt + timedelta(days=1)
    try:
        price_map = fetch_price_history(price_start, price_end)
    except Exception as e:
        logger.warning("Price data unavailable: %s", e)
        price_map = {}

    # 4. 基本統計構築
    stats = _build_address_stats(address, raw_txs, info)

    # 5. イベント抽出
    receive_events, spend_events = _extract_events(
        address, raw_txs, price_map, start_dt, end_dt
    )

    # 6. 価格閾値計算
    if price_map:
        low_threshold, high_threshold = _compute_price_thresholds(price_map)
    else:
        low_threshold = 0.0
        high_threshold = float("inf")

    # 7. 行動分類
    _classify_events(
        receive_events, spend_events, price_map, low_threshold, high_threshold
    )

    # 8. 指標計算
    metrics = _compute_metrics(receive_events, spend_events)

    result = AnalysisResult(
        address=address,
        start_date=start_dt,
        end_date=end_dt,
        stats=stats,
        receive_events=receive_events,
        spend_events=spend_events,
        metrics=metrics,
        price_low_threshold=low_threshold,
        price_high_threshold=high_threshold if high_threshold != float("inf") else None,
    )

    logger.info(
        "Analysis complete: %d receive events, %d spend events",
        len(receive_events),
        len(spend_events),
    )
    return result
