"""
Mathematical utility functions for analysis.
"""
from typing import Optional
import statistics


def safe_ratio(numerator: float, denominator: float, default: float = 0.0) -> float:
    """ゼロ除算を回避して比率を計算する。"""
    if denominator == 0:
        return default
    return numerator / denominator


def clamp(value: float, min_val: float = 0.0, max_val: float = 1.0) -> float:
    """値を[min_val, max_val]の範囲にクランプする。"""
    return max(min_val, min(max_val, value))


def percentile(values: list[float], p: float) -> Optional[float]:
    """
    値リストの p パーセンタイル値を返す（0 <= p <= 100）。
    空リストはNoneを返す。
    """
    if not values:
        return None
    sorted_vals = sorted(values)
    idx = (p / 100) * (len(sorted_vals) - 1)
    lower = int(idx)
    upper = lower + 1
    if upper >= len(sorted_vals):
        return sorted_vals[-1]
    frac = idx - lower
    return sorted_vals[lower] * (1 - frac) + sorted_vals[upper] * frac


def normalize_score(value: float, min_val: float, max_val: float) -> float:
    """
    value を [min_val, max_val] の範囲で [0, 1] に正規化する。
    範囲が0の場合は0.5を返す。
    """
    if max_val == min_val:
        return 0.5
    return clamp((value - min_val) / (max_val - min_val))


def satoshi_to_btc(satoshi: int) -> float:
    """Satoshi を BTC に変換する。"""
    return satoshi / 1_00_000_000


def btc_to_satoshi(btc: float) -> int:
    """BTC を Satoshi に変換する。"""
    return int(round(btc * 1_00_000_000))
