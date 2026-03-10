"""
Report generator: outputs analysis results in JSON, CSV, or Markdown format.
"""
from __future__ import annotations
import csv
import json
import logging
import os
from datetime import datetime
from pathlib import Path
from typing import Any

from models.domain import AnalysisResult, BehaviorLabel, ReceiveEvent, SpendEvent
from services.scorer import score_to_verdict, score_weights_summary
from utils.dates import to_date_str

logger = logging.getLogger(__name__)

DISCLAIMER = """
---
### 注意事項（必読）

- 本レポートは単独アドレスのみを分析対象としており、そのアドレスの保有主体の全取引を表すものではありません。
- 同一主体が複数のアドレスを使用している可能性があり、本ツールはクラスタリングを行いません。
- CEX（中央集権型取引所）への送金後の実際の売買内容は不明であり、推定できません。
- 「別資産への乗り換え」や「売却」は断定できません。支出先が内部送金・手数料支払いである可能性があります。
- 本スコアは実際の投資収益率を示すものではなく、オンチェーン行動パターン上の巧拙を示す参考指標です。
- 本レポートの内容を実際の投資判断に使用しないでください。
""".strip()


def _fmt_btc(val: float) -> str:
    return f"{val:.8f} BTC"


def _fmt_usd(val: float) -> str:
    return f"${val:,.2f}"


def _fmt_pct(val: float) -> str:
    return f"{val * 100:.1f}%"


def _fmt_dt(dt: datetime | None) -> str:
    if dt is None:
        return "N/A"
    return dt.strftime("%Y-%m-%d %H:%M UTC")


def _result_to_dict(result: AnalysisResult) -> dict[str, Any]:
    """AnalysisResult を JSON シリアライズ可能な辞書に変換する。"""
    m = result.metrics
    sb = result.score_breakdown

    events_receive = [
        {
            "txid": ev.txid,
            "timestamp": ev.timestamp.isoformat(),
            "amount_btc": ev.amount_btc,
            "btc_price_usd": ev.btc_price_usd,
            "behavior": ev.behavior.value,
        }
        for ev in result.receive_events
    ]

    events_spend = [
        {
            "txid": ev.txid,
            "timestamp": ev.timestamp.isoformat(),
            "amount_btc": ev.amount_btc,
            "btc_price_usd": ev.btc_price_usd,
            "receive_price_usd": ev.receive_event.btc_price_usd if ev.receive_event else None,
            "realized_gain_ratio": ev.realized_gain_ratio,
            "realized_pnl_btc": ev.realized_pnl_btc,
            "realized_pnl_fiat_usd": ev.realized_pnl_fiat,
            "behavior": ev.behavior.value,
        }
        for ev in result.spend_events
    ]

    return {
        "address": result.address,
        "analysis_period": {
            "start": result.start_date.isoformat(),
            "end": result.end_date.isoformat(),
        },
        "stats": {
            "total_received_btc": result.stats.total_received_btc,
            "total_spent_btc": result.stats.total_spent_btc,
            "current_balance_btc": result.stats.current_balance_btc,
            "tx_count": result.stats.tx_count,
            "receive_count": result.stats.receive_count,
            "spend_count": result.stats.spend_count,
            "first_seen": _fmt_dt(result.stats.first_seen),
            "last_seen": _fmt_dt(result.stats.last_seen),
        },
        "price_thresholds": {
            "low_threshold_usd": result.price_low_threshold,
            "high_threshold_usd": result.price_high_threshold,
        },
        "metrics": {
            "take_profit_ratio": m.take_profit_ratio if m else None,
            "stop_loss_ratio": m.stop_loss_ratio if m else None,
            "dip_buy_ratio": m.dip_buy_ratio if m else None,
            "high_price_distribution_ratio": m.high_price_distribution_ratio if m else None,
            "re_accumulation_ratio": m.re_accumulation_ratio if m else None,
            "holding_efficiency": m.holding_efficiency if m else None,
            "net_position_change_btc": m.net_position_change if m else None,
        },
        "score": {
            "smartness_score": result.smartness_score,
            "breakdown": {
                "take_profit_component": sb.take_profit_component if sb else None,
                "dip_buy_component": sb.dip_buy_component if sb else None,
                "high_dist_component": sb.high_dist_component if sb else None,
                "re_accumulation_component": sb.re_accumulation_component if sb else None,
                "holding_efficiency_component": sb.holding_efficiency_component if sb else None,
                "stop_loss_penalty": sb.stop_loss_penalty if sb else None,
            },
            "verdict": score_to_verdict(result.smartness_score),
            "weights": score_weights_summary(),
        },
        "events": {
            "receive": events_receive,
            "spend": events_spend,
        },
    }


def save_json(result: AnalysisResult, out_path: Path) -> None:
    """結果をJSONファイルとして保存する。"""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    data = _result_to_dict(result)
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    logger.info("JSON report saved: %s", out_path)


def save_csv(result: AnalysisResult, out_path: Path) -> None:
    """イベント一覧をCSVファイルとして保存する（受取/支出を1ファイルに統合）。"""
    out_path.parent.mkdir(parents=True, exist_ok=True)

    rows: list[dict[str, Any]] = []

    for ev in result.receive_events:
        rows.append({
            "event_type": "receive",
            "txid": ev.txid,
            "timestamp": ev.timestamp.isoformat(),
            "amount_btc": ev.amount_btc,
            "btc_price_usd": ev.btc_price_usd or "",
            "receive_price_usd": "",
            "realized_gain_ratio": "",
            "realized_pnl_usd": "",
            "behavior": ev.behavior.value,
        })

    for ev in result.spend_events:
        rows.append({
            "event_type": "spend",
            "txid": ev.txid,
            "timestamp": ev.timestamp.isoformat(),
            "amount_btc": ev.amount_btc,
            "btc_price_usd": ev.btc_price_usd or "",
            "receive_price_usd": ev.receive_event.btc_price_usd if ev.receive_event else "",
            "realized_gain_ratio": ev.realized_gain_ratio or "",
            "realized_pnl_usd": ev.realized_pnl_fiat or "",
            "behavior": ev.behavior.value,
        })

    # タイムスタンプ順にソート
    rows.sort(key=lambda r: r["timestamp"])

    fieldnames = [
        "event_type", "txid", "timestamp", "amount_btc",
        "btc_price_usd", "receive_price_usd",
        "realized_gain_ratio", "realized_pnl_usd", "behavior"
    ]

    with open(out_path, "w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(rows)

    logger.info("CSV report saved: %s", out_path)


def save_markdown(result: AnalysisResult, out_path: Path) -> None:
    """結果をMarkdownレポートとして保存する。"""
    out_path.parent.mkdir(parents=True, exist_ok=True)

    m = result.metrics
    sb = result.score_breakdown
    stats = result.stats

    lines: list[str] = []

    lines.append("# BTC Address Smartness Analysis Report")
    lines.append("")
    lines.append(f"**生成日時:** {datetime.utcnow().strftime('%Y-%m-%d %H:%M UTC')}")
    lines.append("")

    # 基本情報
    lines.append("## 対象アドレス")
    lines.append("")
    lines.append(f"```")
    lines.append(result.address)
    lines.append(f"```")
    lines.append("")

    lines.append("## 分析期間")
    lines.append("")
    lines.append(f"- 開始: {to_date_str(result.start_date)}")
    lines.append(f"- 終了: {to_date_str(result.end_date)}")
    lines.append("")

    # 基本統計
    lines.append("## 基本統計")
    lines.append("")
    lines.append(f"| 項目 | 値 |")
    lines.append(f"|------|-----|")
    lines.append(f"| 総トランザクション数 | {stats.tx_count} |")
    lines.append(f"| 総受取回数 | {stats.receive_count} |")
    lines.append(f"| 総支出回数 | {stats.spend_count} |")
    lines.append(f"| 総受取BTC | {_fmt_btc(stats.total_received_btc)} |")
    lines.append(f"| 総支出BTC | {_fmt_btc(stats.total_spent_btc)} |")
    lines.append(f"| 現在残高（推定）| {_fmt_btc(stats.current_balance_btc)} |")
    lines.append(f"| 初回確認日 | {_fmt_dt(stats.first_seen)} |")
    lines.append(f"| 最終確認日 | {_fmt_dt(stats.last_seen)} |")
    lines.append("")

    # 価格帯閾値
    if result.price_low_threshold or result.price_high_threshold:
        lines.append("## 価格帯定義（分析期間内）")
        lines.append("")
        if result.price_low_threshold:
            lines.append(f"- 安値圏（下位25%境界）: {_fmt_usd(result.price_low_threshold)}")
        if result.price_high_threshold:
            lines.append(f"- 高値圏（上位25%境界）: {_fmt_usd(result.price_high_threshold)}")
        lines.append("")

    # 行動指標
    lines.append("## 行動指標")
    lines.append("")
    if m:
        lines.append(f"| 指標 | 値 | 説明 |")
        lines.append(f"|------|-----|------|")
        lines.append(f"| 推定利確比率 | {_fmt_pct(m.take_profit_ratio)} | 支出うち利益確定と推定されるもの |")
        lines.append(f"| 推定損切り比率 | {_fmt_pct(m.stop_loss_ratio)} | 支出うち損切りと推定されるもの |")
        lines.append(f"| 押し目買い比率 | {_fmt_pct(m.dip_buy_ratio)} | 受取うち安値圏でのもの |")
        lines.append(f"| 高値圏流出比率 | {_fmt_pct(m.high_price_distribution_ratio)} | 支出うち高値圏でのもの |")
        lines.append(f"| 再蓄積比率 | {_fmt_pct(m.re_accumulation_ratio)} | 支出後30日以内の受取比率 |")
        lines.append(f"| 保有効率 | {m.holding_efficiency:.3f} | 平均gain ratioの正規化値 |")
        lines.append(f"| ネットポジション変化 | {_fmt_btc(m.net_position_change)} | 受取 − 支出 |")
    else:
        lines.append("*指標計算不能（データ不足）*")
    lines.append("")

    # スマートネススコア
    lines.append("## Smartness Score")
    lines.append("")
    lines.append(f"### **{result.smartness_score:.1f} / 100**")
    lines.append("")
    lines.append(f"**総評:** {score_to_verdict(result.smartness_score)}")
    lines.append("")

    if sb:
        lines.append("### スコア内訳")
        lines.append("")
        lines.append(f"| コンポーネント | 値 | 重み |")
        lines.append(f"|--------------|-----|------|")
        lines.append(f"| 利確比率 (×0.30) | +{sb.take_profit_component:.1f} | 0.30 |")
        lines.append(f"| 押し目買い比率 (×0.20) | +{sb.dip_buy_component:.1f} | 0.20 |")
        lines.append(f"| 高値圏流出比率 (×0.20) | +{sb.high_dist_component:.1f} | 0.20 |")
        lines.append(f"| 再蓄積比率 (×0.15) | +{sb.re_accumulation_component:.1f} | 0.15 |")
        lines.append(f"| 保有効率 (×0.10) | +{sb.holding_efficiency_component:.1f} | 0.10 |")
        lines.append(f"| 損切りペナルティ (×-0.15) | -{sb.stop_loss_penalty:.1f} | -0.15 |")
        lines.append(f"| **合計** | **{result.smartness_score:.1f}** | |")
        lines.append("")

    # 分析期間内のイベントサマリ
    if result.receive_events or result.spend_events:
        lines.append("## 分析期間内イベントサマリ")
        lines.append("")

        behavior_counts: dict[str, int] = {}
        for ev in result.receive_events + result.spend_events:  # type: ignore[operator]
            label = ev.behavior.value
            behavior_counts[label] = behavior_counts.get(label, 0) + 1

        for label, count in sorted(behavior_counts.items()):
            lines.append(f"- `{label}`: {count}件")
        lines.append("")

        # PnL サマリ（支出イベントがある場合）
        spend_with_pnl = [ev for ev in result.spend_events if ev.realized_pnl_fiat is not None]
        if spend_with_pnl:
            total_pnl = sum(ev.realized_pnl_fiat for ev in spend_with_pnl)  # type: ignore[misc]
            lines.append(f"### 推定実現損益（概算）")
            lines.append(f"- 合計: {_fmt_usd(total_pnl)}")
            lines.append(f"> ※ FIFO方式でのUTXO対応付けによる推定値。実際とは異なる場合があります。")
            lines.append("")

    # 免責事項
    lines.append(DISCLAIMER)
    lines.append("")

    content = "\n".join(lines)
    with open(out_path, "w", encoding="utf-8") as f:
        f.write(content)

    logger.info("Markdown report saved: %s", out_path)


def save_report(result: AnalysisResult, out_path_str: str) -> None:
    """
    出力パスの拡張子を見て適切な形式でレポートを保存する。
    拡張子が .json / .csv / .md のいずれでもない場合は Markdown として保存する。
    """
    out_path = Path(out_path_str)
    suffix = out_path.suffix.lower()

    if suffix == ".json":
        save_json(result, out_path)
    elif suffix == ".csv":
        save_csv(result, out_path)
    else:
        # .md またはその他 → Markdown
        if suffix not in (".md", ".markdown"):
            logger.warning("Unknown extension '%s'. Saving as Markdown.", suffix)
            out_path = out_path.with_suffix(".md")
        save_markdown(result, out_path)
