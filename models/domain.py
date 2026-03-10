"""
Domain models for BTC address analysis.
"""
from __future__ import annotations
from dataclasses import dataclass, field
from datetime import datetime
from enum import Enum
from typing import Optional


class EventType(str, Enum):
    RECEIVE = "receive"
    SPEND = "spend"


class BehaviorLabel(str, Enum):
    ACCUMULATION = "accumulation"          # 安値圏での受取
    DISTRIBUTION = "distribution"          # 高値圏での支出
    TAKE_PROFIT_LIKE = "take_profit_like"  # 利確らしい支出
    STOP_LOSS_LIKE = "stop_loss_like"      # 損切りらしい支出
    RE_ACCUMULATION = "re_accumulation"    # 支出後の再蓄積
    NEUTRAL = "neutral"                    # 分類不能


@dataclass
class Transaction:
    txid: str
    timestamp: datetime
    block_height: Optional[int]
    is_confirmed: bool


@dataclass
class ReceiveEvent:
    txid: str
    timestamp: datetime
    amount_btc: float
    btc_price_usd: Optional[float]          # 受取時BTC価格
    behavior: BehaviorLabel = BehaviorLabel.NEUTRAL
    output_index: int = 0


@dataclass
class SpendEvent:
    txid: str
    timestamp: datetime
    amount_btc: float
    btc_price_usd: Optional[float]          # 支出時BTC価格
    receive_event: Optional[ReceiveEvent]   # 対応する受取イベント（UTXO追跡）
    realized_gain_ratio: Optional[float] = None     # spend_price / receive_price
    realized_pnl_btc: Optional[float] = None        # BTC換算PnL（近似）
    realized_pnl_fiat: Optional[float] = None       # USD換算PnL（近似）
    behavior: BehaviorLabel = BehaviorLabel.NEUTRAL


@dataclass
class AddressStats:
    address: str
    total_received_btc: float
    total_spent_btc: float
    current_balance_btc: float
    tx_count: int
    receive_count: int
    spend_count: int
    first_seen: Optional[datetime]
    last_seen: Optional[datetime]


@dataclass
class BehaviorMetrics:
    take_profit_ratio: float        # 利確らしい支出比率
    stop_loss_ratio: float          # 損切りらしい支出比率
    dip_buy_ratio: float            # 押し目買い比率
    high_price_distribution_ratio: float  # 高値圏流出比率
    re_accumulation_ratio: float    # 再蓄積比率
    holding_efficiency: float       # 保有効率（平均gain ratio）
    net_position_change: float      # ネットポジション変化


@dataclass
class SmartScoreBreakdown:
    take_profit_component: float
    dip_buy_component: float
    high_dist_component: float
    re_accumulation_component: float
    holding_efficiency_component: float
    stop_loss_penalty: float
    total: float


@dataclass
class AnalysisResult:
    address: str
    start_date: datetime
    end_date: datetime
    stats: AddressStats
    receive_events: list[ReceiveEvent] = field(default_factory=list)
    spend_events: list[SpendEvent] = field(default_factory=list)
    metrics: Optional[BehaviorMetrics] = None
    score_breakdown: Optional[SmartScoreBreakdown] = None
    smartness_score: float = 0.0
    price_low_threshold: Optional[float] = None   # 下位25%価格（安値圏境界）
    price_high_threshold: Optional[float] = None  # 上位25%価格（高値圏境界）
