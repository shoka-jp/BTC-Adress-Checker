"""
Date/time utility functions.
"""
from datetime import datetime, timezone
from typing import Optional


def to_utc(dt: datetime) -> datetime:
    """Naive datetimeをUTCとして扱い、aware datetimeに変換する。"""
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def from_timestamp(ts: int) -> datetime:
    """UNIXタイムスタンプ（秒）をUTC datetimeに変換する。"""
    return datetime.fromtimestamp(ts, tz=timezone.utc)


def to_date_str(dt: datetime) -> str:
    """datetimeをYYYY-MM-DD形式の文字列に変換する。"""
    return dt.strftime("%Y-%m-%d")


def parse_date(date_str: str) -> datetime:
    """YYYY-MM-DD形式の文字列をUTC datetimeに変換する。"""
    dt = datetime.strptime(date_str, "%Y-%m-%d")
    return dt.replace(tzinfo=timezone.utc)


def closest_price_date(target: datetime, price_map: dict[str, float]) -> Optional[float]:
    """
    price_map: {"YYYY-MM-DD": price} の辞書から、
    targetに最も近い日付の価格を返す。
    """
    if not price_map:
        return None

    target_str = to_date_str(target)
    if target_str in price_map:
        return price_map[target_str]

    # 前後の日付で最も近いものを探す
    dates = sorted(price_map.keys())
    best_date = min(dates, key=lambda d: abs((
        datetime.strptime(d, "%Y-%m-%d").replace(tzinfo=target.tzinfo or __import__('datetime').timezone.utc)
        - target
    ).total_seconds()))
    return price_map[best_date]
