// 実行: node --test tests/web/*.test.mjs
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { ApiError, request } from '../../docs/js/api.js';

const realFetch = globalThis.fetch;
const realSetTimeout = globalThis.setTimeout;
afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.setTimeout = realSetTimeout;
});
/** 再試行の待ち時間と制限時間を縮めて、テストがすぐ終わるようにする */
const fastTimers = (timeoutMs = 20) => {
  globalThis.setTimeout = (fn, ms) => realSetTimeout(fn, ms >= 40_000 ? timeoutMs : 1);
};
const json = (data, status = 200) => new Response(JSON.stringify(data), { status });

test('request: JSON を返し、text 指定なら文字列を返す', async () => {
  globalThis.fetch = async () => json({ a: 1 });
  assert.deepEqual(await request('https://example.test/x'), { a: 1 });
  globalThis.fetch = async () => new Response('abc');
  assert.equal(await request('https://example.test/x', { text: true }), 'abc');
});

test('request: 429 と 5xx は再試行し、成功したらその結果を返す', async () => {
  fastTimers();
  const statuses = [429, 503, 200];
  let calls = 0;
  globalThis.fetch = async () => json({ ok: true }, statuses[calls++]);
  assert.deepEqual(await request('https://example.test/x'), { ok: true });
  assert.equal(calls, 3);
});

test('request: 4xx は再試行せず、本文つきのエラーにする', async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response('Invalid Bitcoin address', { status: 400 });
  };
  await assert.rejects(request('https://example.test/x'), (err) => err instanceof ApiError && err.status === 400 && /Invalid/.test(err.message));
  assert.equal(calls, 1);
});

test('request: 応答が返らないときは時間切れで打ち切り、再試行する', async () => {
  fastTimers();
  let calls = 0;
  globalThis.fetch = (url, { signal }) => {
    calls += 1;
    if (calls > 1) return Promise.resolve(json({ recovered: true }));
    // 1回目は中断されるまで何も返さない
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
  };
  assert.deepEqual(await request('https://example.test/x'), { recovered: true });
  assert.equal(calls, 2);
});

test('request: 最後まで繋がらなければ接続エラーにする', async () => {
  fastTimers();
  globalThis.fetch = async () => {
    throw new TypeError('network');
  };
  await assert.rejects(request('https://example.test/x', { retries: 2 }), (err) => err instanceof ApiError && err.status === 0 && /example\.test/.test(err.message));
});

test('request: 呼び出し側が中断したら再試行しない', async () => {
  const controller = new AbortController();
  let calls = 0;
  globalThis.fetch = (url, { signal }) => {
    calls += 1;
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
  };
  const pending = request('https://example.test/x', { signal: controller.signal });
  await new Promise((resolve) => realSetTimeout(resolve, 5)); // 通信が始まるのを待つ
  controller.abort();
  await assert.rejects(pending);
  assert.equal(calls, 1);
});

test('request: すでに中断されていれば通信を始めない', async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return json({});
  };
  await assert.rejects(request('https://example.test/x', { signal: AbortSignal.abort() }));
  assert.equal(calls, 0);
});

test('request: 再試行の待ち時間に中断されたら、次の通信を始めない', async () => {
  fastTimers();
  const controller = new AbortController();
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    controller.abort(); // 1回目の応答（503）を返した直後に中断される
    return json({}, 503);
  };
  await assert.rejects(request('https://example.test/x', { signal: controller.signal }));
  assert.equal(calls, 1);
});
