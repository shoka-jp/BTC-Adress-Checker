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
  'Binance の日足（日本時間 午前9時区切り）。USDT 建ての終値にドル円を掛けて円建てにしています。ドル円は、2024年3月以降は Binance の円建てペアから求めた直近5日の中央値、それより前は月次平均の概算表です。そのため過去の円建て価格は実際と 1〜2% ずれることがあり、現在値だけは円建てペアの終値をそのまま表示しています。';

/**
 * 月ごとのドル円の平均（概算、2017年8月〜2024年5月）。円建ての取引が始まる前の換算に使う。
 * mempool.space の円建て履歴から逆算したドル円は外れ値が多く（2019年9月に 75 円など）、
 * 中央値で均しても急な円安局面で 1 割ほど遅れるため、表で持つ。
 * 2023年以降の月は Binance・mempool.space の実データと 1.5% 以内で一致することを確認している。
 */
const USDJPY_FIRST_MONTH = Date.UTC(2017, 7, 1);
// prettier-ignore
const USDJPY_MONTHLY = [
  109.9, 110.8, 112.9, 112.8, 112.9, // 2017-08〜12
  110.9, 107.9, 106.0, 107.6, 109.7, 110.1, 111.5, 111.0, 112.0, 112.8, 113.4, 112.2, // 2018
  108.9, 110.4, 111.2, 111.7, 109.9, 108.1, 108.3, 106.3, 107.5, 108.2, 108.9, 109.2, // 2019
  109.3, 110.0, 107.7, 107.8, 107.2, 107.6, 106.7, 106.0, 105.6, 105.2, 104.4, 103.8, // 2020
  103.7, 105.4, 108.7, 109.1, 109.2, 110.1, 110.2, 109.8, 110.2, 113.1, 114.0, 113.9, // 2021
  114.8, 115.2, 118.5, 126.3, 128.8, 134.0, 136.7, 135.3, 143.1, 147.0, 142.2, 134.9, // 2022
  130.3, 133.0, 133.9, 133.4, 137.4, 141.3, 141.2, 144.8, 147.7, 149.5, 149.8, 144.1, // 2023
  146.0, 149.4, 149.7, 153.9, 155.9, // 2024-01〜05
];

/** 表から求めたドル円。各月の平均をその月の 15 日の値とみなし、間は直線でつなぐ。表の外は端の値。 */
export function tableUsdJpy(ts) {
  const first = new Date(USDJPY_FIRST_MONTH);
  const midMonth = (i) => Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + i, 15) / 1000;
  const lastIndex = USDJPY_MONTHLY.length - 1;
  if (ts <= midMonth(0)) return USDJPY_MONTHLY[0];
  if (ts >= midMonth(lastIndex)) return USDJPY_MONTHLY[lastIndex];
  const date = new Date(ts * 1000);
  let i = (date.getUTCFullYear() - first.getUTCFullYear()) * 12 + date.getUTCMonth() - first.getUTCMonth();
  if (ts < midMonth(i)) i -= 1;
  const from = midMonth(i);
  const share = (ts - from) / (midMonth(i + 1) - from);
  return USDJPY_MONTHLY[i] + (USDJPY_MONTHLY[i + 1] - USDJPY_MONTHLY[i]) * share;
}

const median = (values) => {
  const sorted = [...values].sort((x, y) => x - y);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/** 円建てペアから求めるドル円を均す日数。取引の薄い日の値のずれ（数%）を除くため。 */
const PAIR_FX_DAYS = 5;
/** 表のドル円を円建てペアの水準に合わせるとき、重なりの最初の何日分を使うか。 */
const SPLICE_DAYS = 30;

/** Binance の kline（[openTime(ms), open, high, low, close, ...]）から、日の開始時刻（秒）と終値を取り出す。 */
const klineDay = (kline) => kline[0] / 1000;
const klineClose = (kline) => Number(kline[4]);

/**
 * USDT 建ての日足にドル円を掛けて、円建ての日足を作る。
 *
 * ドル円は、円建てペアがある日は「円建て終値 ÷ USDT 建て終値」の直近 5 日の中央値、
 * それより前は fallbackUsdJpy（表）を使う。表の値は、円建てペアが始まった最初の 30 日で
 * 両者の比の中央値を取って水準を合わせるので、つなぎ目に見かけの値動きができない。
 * どの日の値も、その日までのデータだけで決まる。
 *
 * @param {Array[]} usdtKlines Binance の klines
 * @param {Array[]} jpyKlines  同上（円建て）
 * @param {(ts: number) => number} fallbackUsdJpy 円建てペアが無い時期のドル円
 * @returns {{days: number[], closes: number[], volumes: number[], lastPrice: number|null}}
 *   days は各日の 0 時（UNIX 秒）、volumes は USDT 建ての売買代金、lastPrice は円建てペアの最新の終値。
 *   最後の日は途中経過
 */
export function mergeToJpy(usdtKlines, jpyKlines, fallbackUsdJpy) {
  const jpyClose = new Map(jpyKlines.map((k) => [klineDay(k), klineClose(k)]));
  const rows = usdtKlines.map((kline) => {
    const day = klineDay(kline);
    const usdt = klineClose(kline);
    const jpy = jpyClose.get(day);
    return { day, usdt, volume: Number(kline[7]), pairFx: jpy && usdt ? jpy / usdt : null };
  });

  const overlap = rows.filter((row) => row.pairFx != null).slice(0, SPLICE_DAYS);
  const scale = overlap.length ? median(overlap.map((row) => row.pairFx / fallbackUsdJpy(row.day + DAY))) : 1;

  const recent = []; // 直近の pairFx（新しいものが後ろ）
  let pairFx = null;
  const closes = rows.map((row) => {
    if (row.pairFx != null) {
      recent.push(row.pairFx);
      if (recent.length > PAIR_FX_DAYS) recent.shift();
      pairFx = median(recent);
    }
    // 円建てペアが始まったあとで円建ての足が欠けた日は、直前までのドル円をそのまま使う
    return row.usdt * (pairFx ?? fallbackUsdJpy(row.day + DAY) * scale);
  });
  const latestJpy = jpyKlines.length ? klineClose(jpyKlines[jpyKlines.length - 1]) : null;
  return { days: rows.map((row) => row.day), closes, volumes: rows.map((row) => row.volume), lastPrice: latestJpy };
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

/** 一部のデータが取れずに作った結果を使い回す時間。すぐに取り直しを繰り返さないための最小限の間隔。 */
const DEGRADED_TTL_MS = 60_000;

const cache = new Map();
/** 同じデータを何度も取りに行かないよう、取得中・取得済みの結果を一定時間使い回す。失敗したら次回は取り直す。 */
function cached(key, load) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.promise;
  const promise = load().catch((err) => {
    if (cache.get(key)?.promise === promise) cache.delete(key);
    throw err;
  });
  cache.set(key, { promise, at: Date.now(), ttl: DATA_TTL_MS });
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
    // Binance が取れなかった結果は長く使い回さない。ただし呼ばれるたびに取り直すと
    // 再試行で通信の枠を塞ぎ続けるので、1 分は使う
    if (!klines) queueMicrotask(() => {
      const entry = cache.get('usd-index');
      if (entry) entry.ttl = DEGRADED_TTL_MS;
    });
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
  const [usdt, jpy] = await Promise.all([getKlines(`${base}USDT`), getKlines(`${base}JPY`)]);
  return mergeToJpy(usdt, jpy, tableUsdJpy);
}
