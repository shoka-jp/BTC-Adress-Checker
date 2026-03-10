"""
Application configuration loaded from environment variables / .env file.
"""
from __future__ import annotations
import os
from pathlib import Path

from dotenv import load_dotenv

# .env ファイルをロード（存在しなくてもエラーにしない）
load_dotenv(dotenv_path=Path(__file__).parent / ".env", override=False)


class Settings:
    """環境変数から設定を読み込むシンプルな設定クラス。"""

    # mempool.space API ベースURL（公式またはセルフホスト）
    MEMPOOL_API_URL: str = os.getenv(
        "MEMPOOL_API_URL", "https://mempool.space/api"
    )

    # CoinGecko API ベースURL
    COINGECKO_API_URL: str = os.getenv(
        "COINGECKO_API_URL", "https://api.coingecko.com/api/v3"
    )

    # CoinGecko API Key（Pro版のみ。無料版は不要）
    COINGECKO_API_KEY: str = os.getenv("COINGECKO_API_KEY", "")

    # ログレベル
    LOG_LEVEL: str = os.getenv("LOG_LEVEL", "INFO")

    # 安値圏パーセンタイル（デフォルト25%）
    LOW_PRICE_PERCENTILE: float = float(
        os.getenv("LOW_PRICE_PERCENTILE", "25.0")
    )

    # 高値圏パーセンタイル（デフォルト75%）
    HIGH_PRICE_PERCENTILE: float = float(
        os.getenv("HIGH_PRICE_PERCENTILE", "75.0")
    )

    # 再蓄積判定ウィンドウ（日）
    RE_ACCUMULATION_DAYS: int = int(
        os.getenv("RE_ACCUMULATION_DAYS", "30")
    )

    # チャート出力ディレクトリ（--chart 使用時）
    CHART_OUTPUT_DIR: str = os.getenv("CHART_OUTPUT_DIR", "./output/charts")

    # リクエストタイムアウト（秒）
    REQUEST_TIMEOUT: int = int(os.getenv("REQUEST_TIMEOUT", "30"))


settings = Settings()
