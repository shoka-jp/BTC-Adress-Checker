// 実行: node --test tests/web/*.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  analyze,
  balanceSeries,
  buildPriceIndex,
  classifyEvents,
  computeMetrics,
  computeScore,
  extractEvents,
  percentile,
  priceAt,
  scoreToVerdict,
} from '../../docs/js/analyzer.js';
import { describeTx, isValidAddress, pickWhales } from '../../docs/js/whales.js';

const DAY = 86400;
const ME = 'bc1qme';
const metrics = (overrides = {}) => ({
  take_profit_ratio: 0,
  stop_loss_ratio: 0,
  dip_buy_ratio: 0,
  high_price_distribution_ratio: 0,
  re_accumulation_ratio: 0,
  holding_efficiency: 0.5,
  net_position_change: 0,
  ...overrides,
});
const out = (address, value) => ({ scriptpubkey_address: address, value });
const input = (txid, vout, address, value) => ({ txid, vout, prevout: out(address, value) });
const tx = (txid, time, vin, vout) => ({ txid, vin, vout, status: { confirmed: true, block_time: time } });

test('スコア: Python 版と同じ重みで計算する', () => {
  assert.equal(computeScore(metrics({ holding_efficiency: 0 })).total, 0);
  const perfect = computeScore(
    metrics({
      take_profit_ratio: 1,
      dip_buy_ratio: 1,
      high_price_distribution_ratio: 1,
      re_accumulation_ratio: 1,
      holding_efficiency: 1,
    }),
  );
  assert.equal(perfect.total, 95);
  assert.equal(perfect.take_profit_component, 30);
  assert.equal(computeScore(metrics()).total, 5);
});

test('スコア: 損切りは減点され、0 未満にはならない', () => {
  const breakdown = computeScore(metrics({ stop_loss_ratio: 1, holding_efficiency: 0 }));
  assert.equal(breakdown.stop_loss_penalty, 15);
  assert.equal(breakdown.total, 0);
  assert.equal(computeScore(metrics({ take_profit_ratio: 1, stop_loss_ratio: 1 })).total, 20);
});

test('総評はスコア帯で切り替わる', () => {
  assert.match(scoreToVerdict(85), /可能性が高い/);
  assert.match(scoreToVerdict(60), /利確規律/);
  assert.match(scoreToVerdict(40), /判定困難/);
  assert.match(scoreToVerdict(10), /高値掴み/);
});

test('percentile は線形補間する', () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([4, 1, 3, 2], 50), 2.5);
  assert.equal(percentile([1, 2, 3], 100), 3);
});

test('priceAt は最も近い時点の価格を返し、データ開始前は null', () => {
  const index = buildPriceIndex([
    { time: 3000 * DAY, USD: 300 },
    { time: 1000 * DAY, USD: 100 },
    { time: 2000 * DAY, USD: 200 },
    { time: 500 * DAY, USD: 0 },
  ]);
  assert.equal(priceAt(index, 1000 * DAY), 100);
  assert.equal(priceAt(index, 1400 * DAY), 100);
  assert.equal(priceAt(index, 1600 * DAY), 200);
  assert.equal(priceAt(index, 9000 * DAY), 300);
  assert.equal(priceAt(index, 900 * DAY), null);
});

test('支出は入力が参照する出力で受取と対応付ける（FIFO ではない）', () => {
  const txs = [
    tx('a', 100, [], [out(ME, 1e8)]),
    tx('b', 200, [], [out('other', 5), out(ME, 2e8)]),
    tx('c', 300, [input('b', 1, ME, 2e8), input('zz', 0, ME, 3e8)], [out('x', 5e8)]),
  ];
  const price = (ts) => ({ 100: 10, 200: 40, 300: 20 })[ts];
  const { receives, spends } = extractEvents(ME, txs, price, 0, 1000);
  assert.deepEqual(receives.map((r) => [r.txid, r.output_index, r.amount_btc]), [['a', 0, 1], ['b', 1, 2]]);
  assert.equal(spends.length, 2);
  assert.equal(spends[0].realized_gain_ratio, 0.5);
  assert.equal(spends[0].realized_pnl_fiat, -40);
  // 元の受取が取得範囲に無い支出は損益を出さない
  assert.equal(spends[1].realized_gain_ratio, null);
});

test('少額の送り付けはイベントに数えない', () => {
  const txs = [
    tx('dust', 100, [], [out(ME, 546)]),
    tx('real', 200, [], [out(ME, 5e7)]),
    tx('sweep', 300, [input('dust', 0, ME, 546), input('real', 0, ME, 5e7)], [out('x', 5e7)]),
  ];
  const { receives, spends } = extractEvents(ME, txs, () => 10, 0, 1000);
  assert.deepEqual(receives.map((r) => r.txid), ['real']);
  assert.deepEqual(spends.map((s) => s.amount_btc), [0.5]);
});

test('分類: 安値圏受取・高値圏流出・利確・損切り・再蓄積', () => {
  const receives = [
    { timestamp: 0, btc_price_usd: 10, amount_btc: 1 },
    { timestamp: 50 * DAY, btc_price_usd: 60, amount_btc: 1 },
    { timestamp: 120 * DAY, btc_price_usd: 60, amount_btc: 1 },
  ];
  const spends = [
    { timestamp: 40 * DAY, btc_price_usd: 90, realized_gain_ratio: 9, amount_btc: 1 },
    { timestamp: 200 * DAY, btc_price_usd: 50, realized_gain_ratio: 1.2, amount_btc: 1 },
    { timestamp: 201 * DAY, btc_price_usd: 50, realized_gain_ratio: 0.8, amount_btc: 1 },
    { timestamp: 202 * DAY, btc_price_usd: 50, realized_gain_ratio: null, amount_btc: 1 },
  ];
  classifyEvents(receives, spends, 20, 80);
  assert.deepEqual(receives.map((r) => r.behavior), ['accumulation', 're_accumulation', 'neutral']);
  assert.deepEqual(spends.map((s) => s.behavior), ['distribution', 'take_profit_like', 'stop_loss_like', 'neutral']);

  const m = computeMetrics(receives, spends);
  assert.equal(m.take_profit_ratio, 0.5);
  assert.equal(m.stop_loss_ratio, 0.25);
  assert.equal(m.high_price_distribution_ratio, 0.25);
  assert.equal(m.net_position_change, -1);
  assert.equal(m.holding_efficiency, 1);
});

test('イベントが無いときの指標は中立', () => {
  const m = computeMetrics([], []);
  assert.equal(m.take_profit_ratio, 0);
  assert.equal(m.holding_efficiency, 0.5);
});

test('残高推移は現在残高からさかのぼるので、古い取引が欠けていても合う', () => {
  const txs = [
    tx('b', 200, [], [out(ME, 2e8)]),
    tx('c', 300, [input('b', 0, ME, 2e8)], [out('x', 1e8), out(ME, 0.5e8)]),
  ];
  // 取得していない古い取引で 10 BTC を持っていた想定: 現在 10 + 2 - 2 + 0.5
  assert.deepEqual(balanceSeries(ME, txs, 10.5e8), [[199, 10], [200, 12], [300, 10.5]]);
});

test('analyze: 安く受け取り高く出したアドレスは高スコアになる', () => {
  const prices = [];
  for (let d = 0; d <= 400; d += 1) prices.push({ time: 20000 * DAY + d * DAY, USD: 100 + d });
  const t = (d) => 20000 * DAY + d * DAY;
  const txs = [
    tx('buy', t(5), [], [out(ME, 1e8)]),
    tx('sell', t(390), [input('buy', 0, ME, 1e8)], [out('x', 1e8)]),
  ];
  const info = { chain_stats: { funded_txo_sum: 1e8, spent_txo_sum: 1e8, tx_count: 2 } };
  const result = analyze({ address: ME, info, txs, priceIndex: buildPriceIndex(prices), startTs: null, endTs: t(400) });
  assert.equal(result.start_ts, t(5));
  assert.equal(result.receive_events[0].behavior, 'accumulation');
  assert.equal(result.spend_events[0].behavior, 'distribution');
  assert.equal(result.stats.current_balance_btc, 0);
  // 利確 30 + 安値受取 20 + 高値流出 20 + 保有効率 10
  assert.equal(result.smartness_score, 80);
});

test('pickWhales はコインベースを除き、金額の大きい順に返す', () => {
  const summary = [
    { txid: 'coinbase', value: 9e12, fee: 0 },
    { txid: 'small', value: 1e8, fee: 1 },
    { txid: 'big', value: 200e8, fee: 1 },
    { txid: 'bigger', value: 900e8, fee: 1 },
  ];
  assert.deepEqual(pickWhales(summary, 100e8).map((w) => w.txid), ['bigger', 'big']);
});

test('describeTx: お釣りを除いた実質移動額と種別', () => {
  const transfer = describeTx({
    vin: [input('p', 0, 'A', 1000)],
    vout: [out('B', 600), out('A', 390)],
  });
  assert.equal(transfer.kind, 'transfer');
  assert.equal(transfer.moved, 600);
  assert.equal(transfer.total, 990);
  assert.deepEqual(transfer.to, [{ address: 'B', value: 600 }]);

  const self = describeTx({ vin: [input('p', 0, 'A', 1000)], vout: [out('A', 999)] });
  assert.equal(self.kind, 'self');
  assert.equal(self.moved, 0);

  const many = Array.from({ length: 6 }, (_, i) => input('p', i, `in${i}`, 100));
  assert.equal(describeTx({ vin: many, vout: [out('cold', 590)] }).kind, 'consolidation');

  const payouts = Array.from({ length: 12 }, (_, i) => out(`user${i}`, 50));
  assert.equal(describeTx({ vin: [input('p', 0, 'hot', 700)], vout: payouts }).kind, 'batch');
});

test('isValidAddress', () => {
  assert.ok(isValidAddress('34xp4vRoCGJym3xR7yCVPFHoCNxv4Twseo'));
  assert.ok(isValidAddress('bc1qgdjqv0av3q56jvd82tkdjpy7gdp9ut8tlqmgrpmv24sq90ecnvqqjwvw97'));
  assert.ok(isValidAddress('bc1psptt20t7g8u0sz629k4y27c8lqd3kh6zqds4937s2hxecl7d7afsrhteyx'));
  assert.ok(!isValidAddress('hello'));
  assert.ok(!isValidAddress('bc1q"><script>'));
  assert.ok(!isValidAddress('0x52908400098527886E0F7030069857D2E4169EE7'));
});
