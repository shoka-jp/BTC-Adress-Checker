"""
Chart generation using matplotlib.
--chart 指定時に4種のグラフを出力する。
"""
from __future__ import annotations
import logging
from datetime import datetime
from pathlib import Path
from typing import Optional

from models.domain import AnalysisResult, BehaviorLabel

logger = logging.getLogger(__name__)


def _require_matplotlib() -> None:
    """matplotlibが使用可能か確認する。"""
    try:
        import matplotlib  # noqa: F401
    except ImportError as e:
        raise ImportError(
            "matplotlib is required for chart output. "
            "Install it with: pip install matplotlib"
        ) from e


def generate_charts(result: AnalysisResult, out_dir: Path) -> list[Path]:
    """
    4種のチャートを生成してファイルパスのリストを返す。
    out_dir に chart_1.png〜chart_4.png として保存する。
    """
    _require_matplotlib()

    import matplotlib
    matplotlib.use("Agg")  # ヘッドレス環境対応
    import matplotlib.pyplot as plt
    import matplotlib.dates as mdates

    out_dir.mkdir(parents=True, exist_ok=True)
    saved_paths: list[Path] = []

    # --- 共通データ準備 ---
    receive_events = result.receive_events
    spend_events = result.spend_events

    recv_times = [ev.timestamp for ev in receive_events if ev.timestamp]
    recv_prices = [ev.btc_price_usd for ev in receive_events if ev.btc_price_usd]
    recv_amounts = [ev.amount_btc for ev in receive_events if ev.timestamp]

    spend_times = [ev.timestamp for ev in spend_events if ev.timestamp]
    spend_prices = [ev.btc_price_usd for ev in spend_events if ev.btc_price_usd]
    spend_amounts = [ev.amount_btc for ev in spend_events if ev.timestamp]

    # ============================================================
    # Chart 1: BTC価格推移 + 受取/支出イベント
    # ============================================================
    fig1, ax1 = plt.subplots(figsize=(14, 6))
    ax1.set_title("BTC Price with Receive/Spend Events")
    ax1.set_xlabel("Date")
    ax1.set_ylabel("BTC Price (USD)")

    # 価格ラインは受取・支出イベントの価格点を結ぶ（実際の価格ヒストリーが欲しい場合は別途渡す）
    all_times_prices = sorted(
        [(ev.timestamp, ev.btc_price_usd) for ev in receive_events + spend_events  # type: ignore
         if ev.timestamp and ev.btc_price_usd],
        key=lambda x: x[0]
    )
    if all_times_prices:
        pt, pp = zip(*all_times_prices)
        ax1.plot(pt, pp, color="steelblue", alpha=0.4, linewidth=1, label="BTC Price (approx)")

    # 受取イベント（安値圏は特別マーカー）
    for ev in receive_events:
        if ev.timestamp and ev.btc_price_usd:
            color = "green" if ev.behavior == BehaviorLabel.ACCUMULATION else "limegreen"
            marker = "^"
            ax1.scatter(ev.timestamp, ev.btc_price_usd,
                        color=color, marker=marker, s=60, zorder=5, alpha=0.8)

    # 支出イベント
    for ev in spend_events:
        if ev.timestamp and ev.btc_price_usd:
            if ev.behavior == BehaviorLabel.DISTRIBUTION:
                color = "darkred"
            elif ev.behavior == BehaviorLabel.TAKE_PROFIT_LIKE:
                color = "red"
            elif ev.behavior == BehaviorLabel.STOP_LOSS_LIKE:
                color = "orange"
            else:
                color = "salmon"
            ax1.scatter(ev.timestamp, ev.btc_price_usd,
                        color=color, marker="v", s=60, zorder=5, alpha=0.8)

    # 価格帯ライン
    if result.price_low_threshold:
        ax1.axhline(result.price_low_threshold, linestyle="--", alpha=0.5, label=f"Low threshold (${result.price_low_threshold:,.0f})")
    if result.price_high_threshold:
        ax1.axhline(result.price_high_threshold, linestyle="--", alpha=0.5, label=f"High threshold (${result.price_high_threshold:,.0f})")

    # 凡例（カスタム）
    from matplotlib.lines import Line2D
    legend_elements = [
        Line2D([0], [0], marker="^", color="w", markerfacecolor="green", markersize=8, label="Receive (accumulation)"),
        Line2D([0], [0], marker="^", color="w", markerfacecolor="limegreen", markersize=8, label="Receive (neutral)"),
        Line2D([0], [0], marker="v", color="w", markerfacecolor="darkred", markersize=8, label="Spend (distribution)"),
        Line2D([0], [0], marker="v", color="w", markerfacecolor="red", markersize=8, label="Spend (take profit)"),
        Line2D([0], [0], marker="v", color="w", markerfacecolor="orange", markersize=8, label="Spend (stop loss)"),
    ]
    ax1.legend(handles=legend_elements, loc="best", fontsize=8)
    ax1.xaxis.set_major_formatter(mdates.DateFormatter("%Y-%m"))
    fig1.autofmt_xdate()
    fig1.tight_layout()
    p1 = out_dir / "chart_1_price_events.png"
    fig1.savefig(p1, dpi=120)
    plt.close(fig1)
    saved_paths.append(p1)

    # ============================================================
    # Chart 2: 累積受取BTC / 累積支出BTC
    # ============================================================
    fig2, ax2 = plt.subplots(figsize=(12, 5))
    ax2.set_title("Cumulative Receive vs Spend BTC")
    ax2.set_xlabel("Date")
    ax2.set_ylabel("BTC")

    if recv_times:
        cumul_recv = []
        total = 0.0
        for ev in sorted(receive_events, key=lambda e: e.timestamp):
            total += ev.amount_btc
            cumul_recv.append((ev.timestamp, total))
        cr_t, cr_v = zip(*cumul_recv)
        ax2.step(cr_t, cr_v, where="post", label="Cumulative Receive")

    if spend_times:
        cumul_spend = []
        total = 0.0
        for ev in sorted(spend_events, key=lambda e: e.timestamp):
            total += ev.amount_btc
            cumul_spend.append((ev.timestamp, total))
        cs_t, cs_v = zip(*cumul_spend)
        ax2.step(cs_t, cs_v, where="post", label="Cumulative Spend", linestyle="--")

    ax2.legend()
    ax2.xaxis.set_major_formatter(mdates.DateFormatter("%Y-%m"))
    fig2.autofmt_xdate()
    fig2.tight_layout()
    p2 = out_dir / "chart_2_cumulative_btc.png"
    fig2.savefig(p2, dpi=120)
    plt.close(fig2)
    saved_paths.append(p2)

    # ============================================================
    # Chart 3: 支出イベントの gain ratio
    # ============================================================
    fig3, ax3 = plt.subplots(figsize=(12, 5))
    ax3.set_title("Realized Gain Ratio per Spend Event")
    ax3.set_xlabel("Date")
    ax3.set_ylabel("Gain Ratio (spend_price / receive_price)")
    ax3.axhline(1.0, linestyle="--", alpha=0.5, label="Break-even")

    for ev in spend_events:
        if ev.timestamp and ev.realized_gain_ratio is not None:
            color = "green" if ev.realized_gain_ratio >= 1.0 else "red"
            ax3.bar(ev.timestamp, ev.realized_gain_ratio - 1.0,
                    width=5, color=color, alpha=0.6, bottom=1.0)

    ax3.legend()
    ax3.xaxis.set_major_formatter(mdates.DateFormatter("%Y-%m"))
    fig3.autofmt_xdate()
    fig3.tight_layout()
    p3 = out_dir / "chart_3_gain_ratio.png"
    fig3.savefig(p3, dpi=120)
    plt.close(fig3)
    saved_paths.append(p3)

    # ============================================================
    # Chart 4: Smartness Score の構成要素（棒グラフ）
    # ============================================================
    fig4, ax4 = plt.subplots(figsize=(10, 6))
    ax4.set_title(f"Smartness Score Breakdown  (Total: {result.smartness_score:.1f}/100)")
    ax4.set_ylabel("Score Points")

    sb = result.score_breakdown
    if sb:
        labels = [
            "Take Profit\n(×0.30)",
            "Dip Buy\n(×0.20)",
            "High Dist\n(×0.20)",
            "Re-Accum\n(×0.15)",
            "Hold Eff\n(×0.10)",
            "Stop Loss\nPenalty",
        ]
        values = [
            sb.take_profit_component,
            sb.dip_buy_component,
            sb.high_dist_component,
            sb.re_accumulation_component,
            sb.holding_efficiency_component,
            -sb.stop_loss_penalty,
        ]
        colors = ["green" if v >= 0 else "red" for v in values]
        bars = ax4.bar(labels, values, color=colors, alpha=0.75)
        ax4.bar_label(bars, fmt="%.1f", padding=3)
        ax4.axhline(0, color="black", linewidth=0.8)
    else:
        ax4.text(0.5, 0.5, "No score data available",
                 ha="center", va="center", transform=ax4.transAxes)

    fig4.tight_layout()
    p4 = out_dir / "chart_4_score_breakdown.png"
    fig4.savefig(p4, dpi=120)
    plt.close(fig4)
    saved_paths.append(p4)

    logger.info("Saved %d charts to %s", len(saved_paths), out_dir)
    return saved_paths
