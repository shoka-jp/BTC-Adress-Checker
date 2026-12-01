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
  'Binance の日足（UTC 0時区切り）。円建ての取引が始まった 2024年3月より前は、USDT 建ての終値にドル円（mempool.space の BTC 円建て÷ドル建て、2022年以前は週次）を掛けて換算しています。';

/** ts 以前で最後の値。検証で未来の値を覗かないよう、「最も近い点」ではなくこちらを使う。 */
export function priceAtOrBefore(index, ts) {
  let lo = 0;
  let hi = index.times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (index.times[mid] <= ts) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? index.values[lo - 1] : null;
}

/** Binance の kline（[openTime(ms), open, high, low, close, ...]）から、日の開始時刻（秒）と終値を取り出す。 */
const klineDay = (kline) => kline[0] / 1000;
const klineClose = (kline) => Number(kline[4]);

/**
 * USDT 建ての日足を円に換算し、円建ての実データがある日はそれで置き換える。
 * @param {Array[]} usdtKlines Binance の klines
 * @param {Array[]} jpyKlines  同上（円建て）
 * @param {(ts: number) => number|null} usdJpyAt その時点のドル円
 * @returns {{days: number[], closes: number[]}} days は各日の 0 時（UNIX 秒）。最後の日は途中経過
 */
export function mergeToJpy(usdtKlines, jpyKlines, usdJpyAt) {
  const actual = new Map(jpyKlines.map((k) => [klineDay(k), klineClose(k)]));
  const days = [];
  const closes = [];
  for (const kline of usdtKlines) {
    const day = klineDay(kline);
    const rate = usdJpyAt(day + DAY);
    const close = actual.get(day) ?? (rate ? klineClose(kline) * rate : null);
    if (close == null) continue;
    days.push(day);
    closes.push(close);
  }
  return { days, closes };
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

const cache = new Map();
/** 同じデータを何度も取りに行かないよう、取得中・取得済みの結果を使い回す。失敗したら次回は取り直す。 */
function cached(key, load) {
  if (!cache.has(key)) {
    cache.set(
      key,
      load().catch((err) => {
        cache.delete(key);
        throw err;
      }),
    );
  }
  return cache.get(key);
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
    const [prices, klines] = await Promise.all([getMempoolHistory('USD'), getKlines('BTCUSDT').catch(() => [])]);
    return mergeUsdHistory(prices, klines);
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
  return mergeToJpy(usdt, jpy, (ts) => priceAtOrBefore(usdJpy, ts));
}

/** 取得済みの円建て日足を捨て、次回は取り直させる。 */
export function refreshDailySeries() {
  for (const key of [...cache.keys()]) if (key.startsWith('klines:') || key === 'mempool:JPY') cache.delete(key);
}
