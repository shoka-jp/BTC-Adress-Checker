// mempool.space 公開 API のクライアント。CORS が許可されているのでブラウザから直接呼べる。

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

/** ms だけ待つ。待っている間に signal が中断されたら、すぐに中断のエラーで終わる。 */
const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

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

/** 応答が返らないまま待ち続けないための上限。これを超えたら通信断として再試行する。 */
const TIMEOUT_MS = 45_000;

/**
 * 1回分の GET。本文を読み終えるまでを制限時間に含める。
 * @returns {Promise<{ok: true, data: any} | {ok: false, status: number, body: string}>}
 */
async function fetchOnce(url, text, signal) {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, TIMEOUT_MS);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (res.ok) return { ok: true, data: await (text ? res.text() : res.json()) };
    return { ok: false, status: res.status, body: (await res.text().catch(() => '')).slice(0, 200) };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

/**
 * GET して JSON（text: true なら文字列）を返す。
 * 429 と 5xx・通信断・時間切れは間隔を空けて再試行する。
 */
export async function request(url, { text = false, signal, retries = 4 } = {}) {
  await acquire();
  try {
    for (let attempt = 0; ; attempt += 1) {
      let result;
      try {
        // 順番待ちや再試行の待ち時間のあいだに中断されていたら、ここで止まる
        result = await fetchOnce(url, text, signal);
      } catch (err) {
        if (signal?.aborted) throw err;
        if (attempt >= retries) throw new ApiError(0, `${new URL(url).host} に接続できませんでした`);
        await sleep(1000 * (attempt + 1), signal);
        continue;
      }
      if (result.ok) return result.data;
      if ((result.status === 429 || result.status >= 500) && attempt < retries) {
        await sleep(1500 * 2 ** attempt, signal);
        continue;
      }
      throw new ApiError(result.status, result.body || `HTTP ${result.status}`);
    }
  } finally {
    release();
  }
}

/** mempool.space の API を呼ぶ。 */
export const api = (path, options) => request(API_BASE + path, options);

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
    await sleep(150, signal);
  }
}
