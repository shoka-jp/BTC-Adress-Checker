"""
Tests for the scorer module.
"""
import pytest
from models.domain import BehaviorMetrics, SmartScoreBreakdown
from services.scorer import compute_score, score_to_verdict, evaluate
from models.domain import AnalysisResult, AddressStats
from datetime import datetime, timezone


def make_metrics(**kwargs) -> BehaviorMetrics:
    """テスト用 BehaviorMetrics を生成する（デフォルト値あり）。"""
    defaults = {
        "take_profit_ratio": 0.0,
        "stop_loss_ratio": 0.0,
        "dip_buy_ratio": 0.0,
        "high_price_distribution_ratio": 0.0,
        "re_accumulation_ratio": 0.0,
        "holding_efficiency": 0.5,
        "net_position_change": 0.0,
    }
    defaults.update(kwargs)
    return BehaviorMetrics(**defaults)


def make_result(metrics: BehaviorMetrics | None = None, score: float = 0.0) -> AnalysisResult:
    """テスト用 AnalysisResult を生成する。"""
    stats = AddressStats(
        address="test_address",
        total_received_btc=1.0,
        total_spent_btc=0.5,
        current_balance_btc=0.5,
        tx_count=10,
        receive_count=5,
        spend_count=5,
        first_seen=None,
        last_seen=None,
    )
    return AnalysisResult(
        address="test_address",
        start_date=datetime(2024, 1, 1, tzinfo=timezone.utc),
        end_date=datetime(2024, 12, 31, tzinfo=timezone.utc),
        stats=stats,
        metrics=metrics,
        smartness_score=score,
    )


class TestComputeScore:
    def test_all_zero_metrics(self):
        """全指標が0の場合、スコアは保有効率コンポーネントのみ反映される。"""
        metrics = make_metrics(holding_efficiency=0.0)
        breakdown = compute_score(metrics)
        assert breakdown.total == 0.0

    def test_perfect_metrics(self):
        """全指標が最大の場合、スコアは高くなる（損切りゼロ）。"""
        metrics = make_metrics(
            take_profit_ratio=1.0,
            dip_buy_ratio=1.0,
            high_price_distribution_ratio=1.0,
            re_accumulation_ratio=1.0,
            holding_efficiency=1.0,
            stop_loss_ratio=0.0,
        )
        breakdown = compute_score(metrics)
        # 最大は (0.30+0.20+0.20+0.15+0.10) * 100 = 95点
        assert breakdown.total == pytest.approx(95.0, abs=0.1)

    def test_high_stop_loss_reduces_score(self):
        """損切り比率が高いとスコアが低下する。"""
        metrics_no_sl = make_metrics(take_profit_ratio=0.5, stop_loss_ratio=0.0, holding_efficiency=0.5)
        metrics_with_sl = make_metrics(take_profit_ratio=0.5, stop_loss_ratio=1.0, holding_efficiency=0.5)
        score_no_sl = compute_score(metrics_no_sl).total
        score_with_sl = compute_score(metrics_with_sl).total
        assert score_with_sl < score_no_sl

    def test_score_clamped_to_0_100(self):
        """スコアは必ず [0, 100] の範囲に収まる。"""
        # 全指標最大
        m1 = make_metrics(
            take_profit_ratio=2.0,  # 1を超える値でも
            dip_buy_ratio=2.0,
            high_price_distribution_ratio=2.0,
            re_accumulation_ratio=2.0,
            holding_efficiency=2.0,
            stop_loss_ratio=0.0,
        )
        assert 0 <= compute_score(m1).total <= 100

        # 損切り最大
        m2 = make_metrics(stop_loss_ratio=2.0, holding_efficiency=0.0)
        assert 0 <= compute_score(m2).total <= 100

    def test_breakdown_components_are_correct(self):
        """各コンポーネントが正しく計算されているか確認する。"""
        metrics = make_metrics(
            take_profit_ratio=0.8,
            dip_buy_ratio=0.6,
            stop_loss_ratio=0.2,
            holding_efficiency=0.5,
        )
        bd = compute_score(metrics)
        assert bd.take_profit_component == pytest.approx(0.8 * 0.30 * 100, abs=0.1)
        assert bd.dip_buy_component == pytest.approx(0.6 * 0.20 * 100, abs=0.1)
        assert bd.stop_loss_penalty == pytest.approx(0.2 * 0.15 * 100, abs=0.1)


class TestScoreToVerdict:
    def test_score_above_80(self):
        verdict = score_to_verdict(85.0)
        assert "上手い" in verdict or "蓄積" in verdict

    def test_score_60_79(self):
        verdict = score_to_verdict(65.0)
        assert "利確" in verdict or "規律" in verdict

    def test_score_40_59(self):
        verdict = score_to_verdict(50.0)
        assert "平均" in verdict or "困難" in verdict

    def test_score_below_40(self):
        verdict = score_to_verdict(20.0)
        assert "高値" in verdict or "分析不能" in verdict or "損切" in verdict


class TestEvaluate:
    def test_evaluate_with_metrics(self):
        """metrics がある場合にスコアが設定される。"""
        metrics = make_metrics(take_profit_ratio=0.6, dip_buy_ratio=0.4, holding_efficiency=0.7)
        result = make_result(metrics=metrics)
        evaluated = evaluate(result)
        assert evaluated.smartness_score > 0
        assert evaluated.score_breakdown is not None

    def test_evaluate_without_metrics(self):
        """metrics が None の場合はスコア 0 が設定される。"""
        result = make_result(metrics=None)
        evaluated = evaluate(result)
        assert evaluated.smartness_score == 0.0


class TestMathUtils:
    def test_safe_ratio_zero_denominator(self):
        from utils.math_utils import safe_ratio
        assert safe_ratio(10, 0) == 0.0
        assert safe_ratio(10, 0, default=1.0) == 1.0

    def test_clamp(self):
        from utils.math_utils import clamp
        assert clamp(-1.0) == 0.0
        assert clamp(2.0) == 1.0
        assert clamp(0.5) == 0.5

    def test_percentile(self):
        from utils.math_utils import percentile
        vals = [1.0, 2.0, 3.0, 4.0, 5.0]
        assert percentile(vals, 0) == pytest.approx(1.0)
        assert percentile(vals, 100) == pytest.approx(5.0)
        assert percentile(vals, 50) == pytest.approx(3.0)
        assert percentile([], 50) is None

    def test_satoshi_to_btc(self):
        from utils.math_utils import satoshi_to_btc
        assert satoshi_to_btc(100_000_000) == pytest.approx(1.0)
        assert satoshi_to_btc(1) == pytest.approx(1e-8)


class TestDatesUtils:
    def test_parse_date(self):
        from utils.dates import parse_date
        dt = parse_date("2024-01-15")
        assert dt.year == 2024
        assert dt.month == 1
        assert dt.day == 15

    def test_to_date_str(self):
        from utils.dates import to_date_str
        from datetime import datetime, timezone
        dt = datetime(2024, 6, 1, tzinfo=timezone.utc)
        assert to_date_str(dt) == "2024-06-01"

    def test_closest_price_date_exact(self):
        from utils.dates import closest_price_date, parse_date
        price_map = {"2024-01-01": 40000.0, "2024-01-02": 41000.0}
        dt = parse_date("2024-01-01")
        assert closest_price_date(dt, price_map) == 40000.0

    def test_closest_price_date_empty(self):
        from utils.dates import closest_price_date, parse_date
        dt = parse_date("2024-01-01")
        assert closest_price_date(dt, {}) is None
