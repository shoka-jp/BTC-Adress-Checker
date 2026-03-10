"""
BTC Address Smartness Analyzer - CLI entry point.

Usage:
    python main.py --address bc1q... --start 2024-01-01 --end 2026-03-01 \
                   --out ./output/report.md [--chart]
"""
from __future__ import annotations
import argparse
import logging
import sys
from datetime import timezone
from pathlib import Path

from config import settings
from services.analyzer import analyze
from services.reporter import save_report
from services.scorer import evaluate
from utils.dates import parse_date

# ロギング設定
logging.basicConfig(
    level=getattr(logging, settings.LOG_LEVEL, logging.INFO),
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
logger = logging.getLogger(__name__)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Analyze a single Bitcoin address for smart money behavior patterns.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
Examples:
  python main.py
  python main.py --address bc1q... --start 2024-01-01 --end 2026-03-01 --out ./output/report.md
  python main.py --address bc1q... --start 2023-01-01 --end 2024-12-31 --out ./output/result.json --chart
  python main.py --address 1A1zP1... --start 2020-01-01 --end 2021-12-31 --out ./output/data.csv
        """,
    )

    parser.add_argument(
        "--address", "-a",
        help="Bitcoin address to analyze (single address only)",
    )
    parser.add_argument(
        "--start", "-s",
        metavar="YYYY-MM-DD",
        help="Analysis start date (inclusive)",
    )
    parser.add_argument(
        "--end", "-e",
        metavar="YYYY-MM-DD",
        help="Analysis end date (inclusive)",
    )
    parser.add_argument(
        "--out", "-o",
        metavar="FILE",
        help="Output file path. Extension determines format: .json / .csv / .md",
    )
    parser.add_argument(
        "--chart",
        action="store_true",
        default=False,
        help="Generate chart images (requires matplotlib)",
    )
    parser.add_argument(
        "--chart-dir",
        default=settings.CHART_OUTPUT_DIR,
        metavar="DIR",
        help=f"Directory for chart images (default: {settings.CHART_OUTPUT_DIR})",
    )

    return parser


def _prompt_required_text(label: str, current: str | None = None) -> str:
    prompt = f"{label}"
    if current:
        prompt += f" [{current}]"
    prompt += ": "

    while True:
        value = input(prompt).strip()
        if value:
            return value
        if current:
            return current
        print(f"Error: {label} is required.")


def _prompt_yes_no(label: str, current: bool = False) -> bool:
    default = "Y/n" if current else "y/N"
    while True:
        value = input(f"{label} [{default}]: ").strip().lower()
        if not value:
            return current
        if value in {"y", "yes"}:
            return True
        if value in {"n", "no"}:
            return False
        print("Error: Enter y or n.")


def collect_missing_args(args: argparse.Namespace) -> argparse.Namespace:
    interactive = not all([args.address, args.start, args.end, args.out])
    if not interactive:
        return args

    print("\nInteractive mode: enter the missing values below.")
    args.address = _prompt_required_text("Bitcoin address", args.address)
    args.start = _prompt_required_text("Start date (YYYY-MM-DD)", args.start)
    args.end = _prompt_required_text("End date (YYYY-MM-DD)", args.end)
    args.out = _prompt_required_text("Output file", args.out or "./output/report.md")
    args.chart = _prompt_yes_no("Generate charts", args.chart)
    if args.chart:
        args.chart_dir = _prompt_required_text("Chart directory", args.chart_dir)
    return args


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    args = collect_missing_args(args)

    # 日付パース
    try:
        start_dt = parse_date(args.start)
        end_dt = parse_date(args.end)
    except ValueError as e:
        logger.error("Invalid date format: %s", e)
        print(f"Error: Invalid date format. Use YYYY-MM-DD. ({e})", file=sys.stderr)
        return 1

    if start_dt > end_dt:
        print("Error: --start must be before --end.", file=sys.stderr)
        return 1

    address = args.address.strip()

    print(f"\n{'='*60}")
    print(f"  BTC Address Smartness Analyzer")
    print(f"{'='*60}")
    print(f"  Address : {address}")
    print(f"  Period  : {args.start} ~ {args.end}")
    print(f"  Output  : {args.out}")
    print(f"  Charts  : {'Yes' if args.chart else 'No'}")
    print(f"{'='*60}\n")

    # 1. 分析実行
    print("[1/3] Fetching and analyzing on-chain data...")
    try:
        result = analyze(address, start_dt, end_dt)
    except Exception as e:
        logger.exception("Analysis failed with unexpected error")
        print(f"Error during analysis: {e}", file=sys.stderr)
        return 1

    # 2. スコアリング
    print("[2/3] Computing Smartness Score...")
    try:
        result = evaluate(result)
    except Exception as e:
        logger.warning("Scoring failed: %s. Proceeding with score=0.", e)
        result.smartness_score = 0.0

    print(f"\n  >> Smartness Score: {result.smartness_score:.1f} / 100")

    if result.metrics:
        m = result.metrics
        print(f"     Take Profit Ratio      : {m.take_profit_ratio * 100:.1f}%")
        print(f"     Stop Loss Ratio        : {m.stop_loss_ratio * 100:.1f}%")
        print(f"     Dip Buy Ratio          : {m.dip_buy_ratio * 100:.1f}%")
        print(f"     High Dist Ratio        : {m.high_price_distribution_ratio * 100:.1f}%")
        print(f"     Re-accumulation Ratio  : {m.re_accumulation_ratio * 100:.1f}%")
    print()

    # 3. レポート保存
    print("[3/3] Generating report...")
    try:
        save_report(result, args.out)
        print(f"  Report saved: {args.out}")
    except Exception as e:
        logger.exception("Report generation failed")
        print(f"Error saving report: {e}", file=sys.stderr)
        return 1

    # チャート生成（オプション）
    if args.chart:
        print("[+] Generating charts...")
        try:
            from services.chart import generate_charts
            chart_dir = Path(args.chart_dir)
            paths = generate_charts(result, chart_dir)
            for p in paths:
                print(f"  Chart saved: {p}")
        except ImportError as e:
            print(f"Warning: Chart generation skipped - {e}", file=sys.stderr)
        except Exception as e:
            logger.warning("Chart generation failed: %s", e)
            print(f"Warning: Chart generation failed - {e}", file=sys.stderr)

    print(f"\nDone.\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
