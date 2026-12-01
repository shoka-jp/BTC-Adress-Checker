# BTC Address Smartness Analyzer

ビットコインアドレスの入出金履歴とBTC価格履歴を突合し、**「上手い主体候補」かどうかを 0〜100 の Smartness Score で推定する**CLIツールです。

## Web版（GitHub Pages）— クジラ観測

`docs/` 以下は、サーバーもビルドも不要な静的サイトです。ブラウザが [mempool.space](https://mempool.space) と Binance の公開マーケットデータ（`data-api.binance.vision`）を直接呼び出すので、GitHub Pages に置くだけで動きます（APIキー不要）。

| 画面 | 内容 |
|---|---|
| 兆候 | BTC/JPY・BNB/JPY の日足から、買い寄り・退避寄りの兆候（200日線、ゴールデン/デッドクロス、20日高値・安値の更新、30日・90日の勢い、出来高を伴う上昇・下落、割安・過熱、RSI）の点灯状況と直近の変化を表示。価格チャート上にルールの買い・退避の切り替え位置を表示。各兆候が過去に当たっていたかの検証（平均・中央値・上昇した割合）と、退避ルール（200日線・ゴールデンクロス・20日高値/安値）に従っていた場合の成績（資産の倍率・最大下落・売買回数）、各ルールが次に切り替わる価格水準つき |
| 大口送金 | 確定したブロックから、しきい値（50〜1,000 BTC）以上を動かした取引を一覧表示。約30秒ごとに新しいブロックを確認し、送金元・送金先・お釣りを除いた実質移動額と、動いたコインの保有期間・取得時からの値動きを表示 |
| ウォッチリスト | 取引所・政府などの既知の大口アドレスと、自分で追加したアドレスを監視。残高、直近7日・30日の純増減（分類ごとの合計つき）、前回確認時からの増減、未確定の入出金を表示 |
| アドレス分析 | Smartness Score、売買タイミングの検証、保有コインの平均取得単価と含み損益、価格チャート上の入出金、残高推移、CSV/JSON 出力 |

### 公開手順

1. このブランチを `main` にマージする
2. GitHub のリポジトリで **Settings → Pages** を開く
3. **Source** を「Deploy from a branch」、**Branch** を `main` / `/docs` にして Save
4. 数分後に `https://<ユーザー名>.github.io/BTC-Adress-Checker/` で開けます

手元で試す場合:

```bash
python -m http.server 8000 --directory docs
```

### 投資判断の材料として見るときの注意

- **兆候の実績**は、その兆候が出ていた日の 30/90 日後の騰落率を全日の平均と比べたものです。買い寄りは「平均より高ければ」、退避寄りは「平均より低ければ」当たりとしています（下落するとは限りません）
- **退避ルールの成績**は、終値で判断しその終値で売買できたと仮定し、手数料 0.1%/回を引いたものです。税金は含めていません
- 円建ての日足は、Binance の USDT 建ての終値（日本時間 午前9時区切り）にドル円を掛けたものです。ドル円は、2024年3月以降は Binance の円建てペアから求めた直近5日の中央値、それより前は月次平均の概算表（`docs/js/market.js`）です。過去の円建て価格は実際と 1〜2% ずれることがあります
- 兆候は 17 個を 2 つの期間で調べているので、意味のない兆候でも 3〜4 個に 1 個はどちらかの期間で「やや良い」以上になります。「実績がはっきりしている」は両方の期間で上位 10% に入るものだけで、偶然で当てはまるのは 2〜4% です
- 「出来高を伴う上昇／下落」は 1 日分の売買代金がそろわないと判定できないので、確定した前日までで判定します
- **売買タイミングの検証**は、そのアドレスの残高が増えた日・減った日の 7/30/90 日後の騰落率を、同じ期間の全日平均と比べます。その後の値動きは動いた日の終値から測るので、取引より前の値動きは成績に入りません。判定は「動いた日をまとめて前後にずらした場合」との比較で、上昇相場の時期に動いていただけなら「差は見られない」になります。対象日が 20 日未満のときは判定しません
- 少額の送り付け（0.01 BTC 未満の日、スコアでは 0.0001 BTC 未満の入出金）は集計から除いています
- 取引所や保管用のアドレスの増減は顧客の入出金であり、運用判断ではありません
- **取得単価**は「コインがそのアドレスに着いた時点の価格」で、購入価格とは限りません
- どの指標も過去の事実の集計で、将来の値動きを保証しません

### CLI版との違い

- 支出と受取の対応付けは、FIFO の近似ではなく、入力が参照する出力（`txid:vout`）による正確な対応です。そのため CLI 版とスコアが少し異なることがあります
- 取引数の多いアドレスは新しい順に最大 5,000 件まで取得します。打ち切った場合は画面に表示されます
- ドル建ての価格は mempool.space の履歴に Binance の日足（2017年8月〜2022年）を補って使います。mempool.space の履歴は 2022 年以前が週 1 点しかないためです。2017年8月より前は週次の粗さになります
- ウォッチリストの既定ラベルは公開情報にもとづく推定です

ロジックのテスト:

```bash
node --test tests/web/*.test.mjs
```

---

以下は Python CLI 版の説明です。

## 機能概要

- 単独アドレスのオンチェーン入出金履歴を取得（mempool.space API）
- BTC/USD日次価格と突合（CoinGecko → Kraken フォールバック）
- 安値圏での受取・高値圏での支出・損切り行動などを分類
- FIFO方式でUTXOを追跡し、推定 realized gain ratio を計算
- 行動パターンから **Smartness Score (0〜100)** を算出
- JSON / CSV / Markdown 形式でレポート出力
- matplotlib によるチャート画像生成（オプション）

## 免責事項

> 本ツールは単独アドレスのみの分析です。同一主体の全取引を表すものではなく、CEX移動後の売買内容は不明です。「別資産への乗り換え」は断定できません。実際の投資判断には使用しないでください。

---

## セットアップ

### 必要要件

- Python 3.11 以上
- インターネット接続（mempool.space / CoinGecko API）

### インストール

```bash
git clone <repository>
cd btc-address-analyzer

# 仮想環境を作成
python -m venv .venv

# Windows
.venv\Scripts\activate
# Mac/Linux
source .venv/bin/activate

pip install -r requirements.txt
```

### 設定

```bash
cp .env.example .env
# .env を編集（デフォルト設定のままでも動作します）
```

---

## 使い方

### 基本的な実行

```bash
# 対話モードで必要項目を順番に入力
python main.py

# Markdownレポートを出力
python main.py \
  --address bc1q... \
  --start 2024-01-01 \
  --end 2026-03-01 \
  --out ./output/report.md

# JSONで出力
python main.py \
  --address 1A1zP1eP5QGefi2DMPTfTL5SLmv7Divf... \
  --start 2020-01-01 \
  --end 2021-12-31 \
  --out ./output/result.json

# CSVで出力
python main.py \
  --address bc1q... \
  --start 2023-01-01 \
  --end 2024-12-31 \
  --out ./output/events.csv

# チャートも出力（matplotlib必須）
python main.py \
  --address bc1q... \
  --start 2024-01-01 \
  --end 2026-03-01 \
  --out ./output/report.md \
  --chart \
  --chart-dir ./output/charts
```

### CLI オプション一覧

| オプション | 必須 | 説明 |
|-----------|------|------|
| `--address` / `-a` | 条件付き | 分析対象のBitcoinアドレス。未指定なら対話入力 |
| `--start` / `-s` | 条件付き | 分析開始日（YYYY-MM-DD）。未指定なら対話入力 |
| `--end` / `-e` | 条件付き | 分析終了日（YYYY-MM-DD）。未指定なら対話入力 |
| `--out` / `-o` | 条件付き | 出力ファイルパス（.json/.csv/.md）。未指定なら対話入力 |
| `--chart` | - | チャート画像を生成する |
| `--chart-dir` | - | チャート保存ディレクトリ（デフォルト: ./output/charts） |

引数を一部だけ渡した場合は、その値を使いつつ不足分だけ対話形式で聞かれます。

---

## 出力内容

### Smartness Score

```
Smartness Score
= 0.30 × take_profit_ratio
+ 0.20 × dip_buy_ratio
+ 0.20 × high_price_distribution_ratio
+ 0.15 × re_accumulation_ratio
+ 0.10 × holding_efficiency
- 0.15 × stop_loss_ratio
```

| スコア | 総評 |
|--------|------|
| 80〜100 | 上手いタイミングで蓄積と流出を行っている可能性が高い |
| 60〜79 | 一定の利確規律が見られる |
| 40〜59 | 判定困難または平均的 |
| 0〜39 | 高値掴み/安値売り傾向または分析不能 |

### 行動分類ラベル

| ラベル | 意味 |
|--------|------|
| `accumulation` | 下位25%価格帯での受取 |
| `distribution` | 上位25%価格帯での支出 |
| `take_profit_like` | 受取時より高い価格で支出 |
| `stop_loss_like` | 受取時より低い価格で支出 |
| `re_accumulation` | 支出後30日以内の受取 |
| `neutral` | 分類不能 |

### チャート

| ファイル | 内容 |
|--------|------|
| `chart_1_price_events.png` | BTC価格推移 + 受取/支出イベント |
| `chart_2_cumulative_btc.png` | 累積受取BTC / 累積支出BTC |
| `chart_3_gain_ratio.png` | 支出ごとの推定 gain ratio |
| `chart_4_score_breakdown.png` | Smartness Score の構成要素 |

---

## ディレクトリ構成

```
project/
├── main.py                   # CLI エントリーポイント
├── config.py                 # 設定（.envから読込）
├── requirements.txt
├── README.md
├── .env.example
├── models/
│   └── domain.py             # データクラス定義
├── data_sources/
│   ├── address_provider.py   # mempool.space からアドレスデータ取得
│   └── price_provider.py     # CoinGecko/Kraken から価格データ取得
├── services/
│   ├── analyzer.py           # メイン分析ロジック
│   ├── scorer.py             # Smartness Score 計算
│   ├── reporter.py           # レポート生成（JSON/CSV/MD）
│   └── chart.py              # チャート生成
├── utils/
│   ├── dates.py              # 日付ユーティリティ
│   └── math_utils.py         # 数値計算ユーティリティ
├── tests/
│   └── test_scorer.py        # pytest テスト
└── output/                   # 出力ファイル格納先
```

---

## テスト実行

```bash
pytest tests/ -v
```

---

## 設定のカスタマイズ（.env）

```env
# 安値圏・高値圏の定義を変更
LOW_PRICE_PERCENTILE=25.0   # 下位25%を安値圏とする
HIGH_PRICE_PERCENTILE=75.0  # 上位75%を高値圏とする

# 再蓄積判定ウィンドウ
RE_ACCUMULATION_DAYS=30

# mempool.space セルフホストを使う場合
MEMPOOL_API_URL=https://your-mempool-instance.com/api

# ログ詳細化
LOG_LEVEL=DEBUG
```

---

## 使用API

| API | 用途 | 制限 |
|-----|------|------|
| [mempool.space](https://mempool.space/docs/api) | トランザクション・UTXO取得 | 無料・登録不要 |
| [CoinGecko](https://www.coingecko.com/api/documentation) | BTC価格履歴（主） | 無料・登録不要（レート制限あり） |
| [Kraken](https://docs.kraken.com/rest/) | BTC価格履歴（フォールバック） | 無料・登録不要 |

---

## 制限事項と注意点

- **単独アドレス分析**: 同一主体が複数アドレスを使う場合、全体像は見えません
- **UTXO対応はFIFO近似**: 実際のUTXO管理と異なる場合があります
- **CEX入金後の挙動は不明**: 取引所に送った後の売買は追跡できません
- **内部送金の可能性**: 支出が別の自己管理アドレスへの送金である可能性があります
- **価格データの精度**: 日次終値を使用。取引時刻と数時間ずれる場合があります
- **APIレート制限**: CoinGeckoの無料枠は~10-50 req/min。大量実行時は待機が発生します

---

## 今後の改善案

1. **価格精度の向上**: 時刻ベースでの分足価格との突合（有料API利用）
2. **ウォレットクラスタリング**: 共通入力・おつりアドレスによる関連アドレス推定（オプション）
3. **継続的監視**: 新規トランザクション検出時の自動再分析
4. **比較分析**: 複数アドレスのスコアを並べて比較するバッチモード
5. **Webインターフェース**: Flask/FastAPI を使ったAPIサーバー化
6. **インタラクティブチャート**: plotly/bokeh によるHTML形式チャート
7. **スコアバックテスト**: 過去の価格データで閾値の最適化検証
8. **DeFi対応**: Ordinals、Runes、BRC-20 などのメタプロトコル対応
