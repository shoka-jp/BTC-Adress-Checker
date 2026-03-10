"""
Smartness Score calculator.
スコアの重みは定数として外部化し、設定変更が容易な設計にしている。
"""
from __future__ import annotations
import logging
from typing import Optional

from models.domain import AnalysisResult, BehaviorMetrics, SmartScoreBreakdown
from utils.math_utils import clamp

logger = logging.getLogger(__name__)

# --- スコアリング重み定数 ---
WEIGHT_TAKE_PROFIT: float = 0.30
WEIGHT_DIP_BUY: float = 0.20
WEIGHT_HIGH_DIST: float = 0.20
WEIGHT_RE_ACCUMULATION: float = 0.15
WEIGHT_HOLDING_EFFICIENCY: float = 0.10
WEIGHT_STOP_LOSS_PENALTY: float = -0.15  # ペナルティ（負の重み）

# スコアの最終スケール: 0〜100
SCORE_SCALE: float = 100.0


def compute_score(metrics: BehaviorMetrics) -> SmartScoreBreakdown:
    """
    BehaviorMetrics から SmartScoreBreakdown を計算する。

    各コンポーネントは [0, 1] の値に重みを掛けて合算する。
    stop_loss はペナルティ（負）として引かれる。

    最終スコアは [0, 100] にクランプする。
    """
    take_profit_component = WEIGHT_TAKE_PROFIT * clamp(metrics.take_profit_ratio)
    dip_buy_component = WEIGHT_DIP_BUY * clamp(metrics.dip_buy_ratio)
    high_dist_component = WEIGHT_HIGH_DIST * clamp(metrics.high_price_distribution_ratio)
    re_accumulation_component = WEIGHT_RE_ACCUMULATION * clamp(metrics.re_accumulation_ratio)
    holding_component = WEIGHT_HOLDING_EFFICIENCY * clamp(metrics.holding_efficiency)
    stop_loss_penalty = abs(WEIGHT_STOP_LOSS_PENALTY) * clamp(metrics.stop_loss_ratio)

    raw_score = (
        take_profit_component
        + dip_buy_component
        + high_dist_component
        + re_accumulation_component
        + holding_component
        - stop_loss_penalty
    )

    # [0, 1] にクランプして 100 倍
    total = clamp(raw_score, 0.0, 1.0) * SCORE_SCALE

    return SmartScoreBreakdown(
        take_profit_component=round(take_profit_component * SCORE_SCALE, 2),
        dip_buy_component=round(dip_buy_component * SCORE_SCALE, 2),
        high_dist_component=round(high_dist_component * SCORE_SCALE, 2),
        re_accumulation_component=round(re_accumulation_component * SCORE_SCALE, 2),
        holding_efficiency_component=round(holding_component * SCORE_SCALE, 2),
        stop_loss_penalty=round(stop_loss_penalty * SCORE_SCALE, 2),
        total=round(total, 1),
    )


def evaluate(result: AnalysisResult) -> AnalysisResult:
    """
    AnalysisResult にスコアを付与して返す（in-place更新）。
    metrics が None の場合はスコア 0 を付与する。
    """
    if result.metrics is None:
        logger.warning("No metrics available. Smartness Score set to 0.")
        result.smartness_score = 0.0
        return result

    breakdown = compute_score(result.metrics)
    result.score_breakdown = breakdown
    result.smartness_score = breakdown.total

    logger.info("Smartness Score: %.1f", result.smartness_score)
    return result


def score_to_verdict(score: float) -> str:
    """スコアから総評テキストを返す（ルールベース）。"""
    if score >= 80:
        return (
            "上手いタイミングで蓄積と流出を行っている可能性が高い。"
            "安値圏での受取・高値圏での支出パターンが統計的に顕著。"
        )
    elif score >= 60:
        return (
            "一定の利確規律が見られる。"
            "全体的に平均を上回るタイミング判断を示している可能性がある。"
        )
    elif score >= 40:
        return (
            "判定困難または平均的なパターン。"
            "データ量が少ない場合や、短期間の分析では正確な評価が困難。"
        )
    else:
        return (
            "高値掴み・安値売り傾向または分析不能。"
            "データ不足、または不利なタイミングでの取引パターンが検出された。"
        )


def score_weights_summary() -> dict[str, float]:
    """スコアリング重みの一覧を辞書で返す（レポート用）。"""
    return {
        "take_profit_ratio": WEIGHT_TAKE_PROFIT,
        "dip_buy_ratio": WEIGHT_DIP_BUY,
        "high_price_distribution_ratio": WEIGHT_HIGH_DIST,
        "re_accumulation_ratio": WEIGHT_RE_ACCUMULATION,
        "holding_efficiency": WEIGHT_HOLDING_EFFICIENCY,
        "stop_loss_penalty": WEIGHT_STOP_LOSS_PENALTY,
    }
