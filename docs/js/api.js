// mempool.space 公開 API のクライアント。CORS が許可されているのでブラウザから直接呼べる。

import { buildPriceIndex } from './analyzer.js';

export const API_BASE = 'https://mempool.space/api';
export const EXPLORER = 'https://mempool.space';

const MAX_CONCURRENT = 3;
const PAGE_SIZE = 25;

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let active = 0;
const waiting = [];
const acquire = () => {
  if (active < MAX_CONCURRENT) {
    active += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => waiting.push(resolve));
};
const release = () => {
  const next = waiting.shift();
  if (next) next();
  else active -= 1;
};

/** GET して JSON（text: true なら文字列）を返す。429 と 5xx・通信断は間隔を空けて再試行する。 */
export async function api(path, { text = false, signal, retries = 4 } = {}) {
  await acquire();
  try {
    for (let attempt = 0; ; attempt += 1) {
      let res;
      try {
        res = await fetch(API_BASE + path, { signal });
      } catch (err) {
        if (signal?.aborted) throw err;
        if (attempt >= retries) throw new ApiError(0, 'mempool.space に接続できませんでした');
        await sleep(1000 * (attempt + 1));
        continue;
      }
      if (res.ok) return text ? res.text() : res.json();
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        await sleep(1500 * 2 ** attempt);
        continue;
      }
      const body = (await res.text().catch(() => '')).slice(0, 200);
      throw new ApiError(res.status, body || `HTTP ${res.status}`);
    }
  } finally {
    release();
  }
}

let priceIndexPromise = null;
/** 全期間の BTC/USD 価格索引。約1MBあるので初回だけ取得して使い回す。 */
export function getPriceIndex() {
  priceIndexPromise ??= api('/v1/historical-price?currency=USD')
    .then((data) => buildPriceIndex(data.prices))
    .catch((err) => {
      priceIndexPromise = null;
      throw err;
    });
  return priceIndexPromise;
}

/**
 * アドレスの確定済み取引を新しい順に取得する。
 * maxTxs 件に達するか startTs より古い取引に届いたら打ち切る。
 * @returns {{txs: object[], truncated: boolean}} truncated は maxTxs で打ち切ったとき true
 */
export async function fetchAddressTxs(address, { maxTxs, startTs = null, onProgress, signal } = {}) {
  const txs = [];
  let lastTxid = '';
  for (;;) {
    const page = await api(`/address/${address}/txs/chain${lastTxid && `/${lastTxid}`}`, { signal });
    txs.push(...page);
    onProgress?.(txs.length);
    if (page.length < PAGE_SIZE) return { txs, truncated: false };
    const oldest = page[page.length - 1];
    if (startTs != null && oldest.status.block_time < startTs) return { txs, truncated: false };
    if (txs.length >= maxTxs) return { txs, truncated: true };
    lastTxid = oldest.txid;
    await sleep(150);
  }
}
