// 価格データの取得。
// - ドル建ての BTC 価格: mempool.space の履歴に、Binance の日足（2017年8月〜）を補う
// - 円建ての日足（BTC/JPY・BNB/JPY）: Binance の日足から作る
//
// mempool.space の履歴は 2022 年以前が週 1 点しかないため、日単位の計算にはそのまま使えない。

import { buildPriceIndex } from './analyzer.js';
import { api, request } from './api.js';

const DAY = 86400;
const BINANCE = 'https://data-api.binance.vision/api/v3';
const KLINE_LIMIT = 1000;
/** mempool.space の履歴が日単位より細かくなる時点（2023-01-01）。これより前を Binance の日足で補う。 */
export const MEMPOOL_DENSE_FROM = Date.UTC(2023, 0, 1) / 1000;

export const ASSETS = {
  BTCJPY: { label: 'BTC/JPY', base: 'BTC', listed: '2017年8月' },
  BNBJPY: { label: 'BNB/JPY', base: 'BNB', listed: '2017年11月' },
};
export const SOURCE_NOTE =
  'Binance の日足（日本時間 午前9時区切り）。円建ての取引が始まった 2024年3月より前は、USDT 建ての終値にドル円を掛けて換算しています。ドル円は mempool.space の BTC 円建て÷ドル建てから求め、外れ値を除くため直近91日の中央値を使っているので、実際の円建て価格とは数%ずれることがあります。';

/** ドル円を均す期間。mempool.space の円建て履歴には外れ値が多いので、直近この日数の中央値を使う。 */
export const FX_WINDOW_DAYS = 91;

/**
 * 「ts 以前 windowDays 日間の値の中央値」を返す関数を作る。
 * ts より後の値は使わない。期間内に点が無ければ、それ以前で最後の値を返す。
 */
export function trailingMedian(index, windowDays) {
  const { times, values } = index;
  const firstAfter = (ts) => {
    let lo = 0;
    let hi = times.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] <= ts) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  return (ts) => {
    const end = firstAfter(ts);
    const start = firstAfter(ts - windowDays * DAY);
    if (end === start) return end > 0 ? values[end - 1] : null;
    const sorted = values.slice(start, end).sort((x, y) => x - y);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  };
}

/** Binance の kline（[openTime(ms), open, high, low, close, ...]）から、日の開始時刻（秒）と終値を取り出す。 */
const klineDay = (kline) => kline[0] / 1000;
const klineClose = (kline) => Number(kline[4]);

/**
 * USDT 建ての日足を円に換算し、円建ての実データがある日はそれを使う。
 * 換算した区間は、実データの最初の日で水準が一致するように全体を定数倍してつなぐ
 * （つなぎ目に見かけの値動きを作らないため）。
 *
 * @param {Array[]} usdtKlines Binance の klines
 * @param {Array[]} jpyKlines  同上（円建て）
 * @param {(ts: number) => number|null} usdJpyAt その時点のドル円
 * @returns {{days: number[], closes: number[], volumes: number[]}}
 *   days は各日の 0 時（UNIX 秒）、volumes は USDT 建ての売買代金。最後の日は途中経過
 */
export function mergeToJpy(usdtKlines, jpyKlines, usdJpyAt) {
  const actual = new Map(jpyKlines.map((k) => [klineDay(k), klineClose(k)]));
  const rows = [];
  let scale = null;
  for (const kline of usdtKlines) {
    const day = klineDay(kline);
    const rate = usdJpyAt(day + DAY);
    const converted = rate ? klineClose(kline) * rate : null;
    const real = actual.get(day) ?? null;
    if (real != null && converted != null && scale == null) scale = real / converted;
    if (real == null && converted == null) continue;
    rows.push({ day, real, converted, volume: Number(kline[7]) });
  }
  return {
    days: rows.map((row) => row.day),
    closes: rows.map((row) => row.real ?? row.converted * (scale ?? 1)),
    volumes: rows.map((row) => row.volume),
  };
}

/**
 * mempool.space のドル建て履歴に、denseFrom より前の Binance の日足終値を足した価格索引を作る。
 * 終値の時刻は翌日 0 時。
 */
export function mergeUsdHistory(mempoolPrices, klines, denseFrom = MEMPOOL_DENSE_FROM) {
  const daily = klines
    .map((k) => ({ time: klineDay(k) + DAY, USD: klineClose(k) }))
    .filter((p) => p.time < denseFrom);
  // 日足がある期間は、週次の点と混ぜずに日足だけを使う
  const firstDaily = daily.length ? daily[0].time : Infinity;
  const kept = mempoolPrices.filter((p) => p.time < firstDaily || p.time >= denseFrom);
  return buildPriceIndex([...kept, ...daily]);
}

/** 取得した価格データを使い回す時間。これを過ぎたら取り直して、直近の値動きを反映する。 */
export const DATA_TTL_MS = 10 * 60_000;

const cache = new Map();
/** 同じデータを何度も取りに行かないよう、取得中・取得済みの結果を一定時間使い回す。失敗したら次回は取り直す。 */
function cached(key, load) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < DATA_TTL_MS) return hit.promise;
  const promise = load().catch((err) => {
    if (cache.get(key)?.promise === promise) cache.delete(key);
    throw err;
  });
  cache.set(key, { promise, at: Date.now() });
  return promise;
}

async function fetchKlines(symbol) {
  const all = [];
  let startTime = 0;
  for (;;) {
    const page = await request(`${BINANCE}/klines?symbol=${symbol}&interval=1d&limit=${KLINE_LIMIT}&startTime=${startTime}`);
    all.push(...page);
    if (page.length < KLINE_LIMIT) return all;
    startTime = page[page.length - 1][0] + DAY * 1000;
  }
}
const getKlines = (symbol) => cached(`klines:${symbol}`, () => fetchKlines(symbol));
const getMempoolHistory = (currency) =>
  cached(`mempool:${currency}`, () => api(`/v1/historical-price?currency=${currency}`).then((data) => data.prices));

/**
 * ドル建ての BTC 価格索引（アドレス分析・大口送金の取得単価に使う）。
 * Binance が取得できなければ mempool.space の履歴だけで作る（2022年以前は週次の粗さになる）。
 */
export function getPriceIndex() {
  return cached('usd-index', async () => {
    const [prices, klines] = await Promise.all([getMempoolHistory('USD'), getKlines('BTCUSDT').catch(() => null)]);
    // Binance が取れなかった結果は使い回さず、次に必要になったとき取り直す
    if (!klines) queueMicrotask(() => cache.delete('usd-index'));
    const index = mergeUsdHistory(prices, klines ?? []);
    /** 2017年8月〜2022年の価格が週次の粗いデータのままかどうか */
    index.coarse = !klines;
    return index;
  });
}

/**
 * 円建ての日足。
 * @param {'BTCJPY'|'BNBJPY'} asset
 * @returns {Promise<{days: number[], closes: number[]}>}
 */
export async function loadDailySeries(asset) {
  const { base } = ASSETS[asset];
  const [prices, usdt, jpy] = await Promise.all([getMempoolHistory('JPY'), getKlines(`${base}USDT`), getKlines(`${base}JPY`)]);
  const usdJpy = buildPriceIndex(prices, (p) => (p.JPY > 0 && p.USD > 0 ? p.JPY / p.USD : 0));
  return mergeToJpy(usdt, jpy, trailingMedian(usdJpy, FX_WINDOW_DAYS));
}
