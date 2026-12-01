// 実行: node --test tests/web/*.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPriceIndex } from '../../docs/js/analyzer.js';
import {
  dailyNetFlows,
  forwardStats,
  holdingsCost,
  judgeTiming,
  netFlowSince,
  trackRecord,
  significantDays,
  timingReport,
} from '../../docs/js/signals.js';
import { describeTx, flowDirection, formatAge } from '../../docs/js/whales.js';

const DAY = 86400;
const BASE = 20000 * DAY;
const ME = 'bc1qme';
const day = (n) => BASE + n * DAY;
const out = (address, value) => ({ scriptpubkey_address: address, value });
const input = (txid, vout, address, value) => ({ txid, vout, prevout: out(address, value) });
const tx = (txid, time, vin, vout) => ({ txid, vin, vout, status: { confirmed: true, block_time: time } });
/** 正午時点の価格を fn(日番号) で与える価格索引 */
const pricesFrom = (days, fn) =>
  buildPriceIndex(Array.from({ length: days }, (_, n) => ({ time: day(n) + DAY / 2, USD: fn(n) })));

test('dailyNetFlows: お釣りは相殺され、純増減だけが残る', () => {
  const txs = [
    tx('a', day(1) + 100, [], [out(ME, 5e8)]),
    // 5 BTC を使い 4 BTC がお釣りで戻る → 純減 1 BTC
    tx('b', day(1) + 200, [input('a', 0, ME, 5e8)], [out('x', 1e8), out(ME, 4e8)]),
    tx('c', day(3) + 50, [input('b', 1, ME, 4e8)], [out(ME, 4e8)]),
    tx('d', day(4), [], [out(ME, 2e8)]),
    { txid: 'unconfirmed', vin: [], vout: [out(ME, 9e8)], status: { confirmed: false } },
  ];
  assert.deepEqual(dailyNetFlows(ME, txs), [
    { day: day(1), sats: 4e8 },
    { day: day(4), sats: 2e8 },
  ]);
  assert.deepEqual(dailyNetFlows(ME, txs, day(2), day(9)), [{ day: day(4), sats: 2e8 }]);
});

test('significantDays: 少額の送り付けの日と、最大の日の 1% に満たない日を落とす', () => {
  const flows = [
    { day: day(1), sats: 600 },
    { day: day(2), sats: 1e8 },
    { day: day(3), sats: 200e8 },
    { day: day(4), sats: 3e8 },
  ];
  assert.deepEqual(significantDays(flows).map((f) => f.day), [day(3), day(4)]);
  // 送り付けだけのアドレスでは対象日が残らない
  assert.deepEqual(significantDays([{ day: day(1), sats: 546 }, { day: day(2), sats: -9000 }]), []);
  assert.deepEqual(significantDays([{ day: day(1), sats: -5e6 }]).map((f) => f.day), [day(1)]);
});

test('forwardStats: 一定率で上がる相場では、どの日もベースラインと同じ', () => {
  const index = pricesFrom(200, (n) => 100 * 1.01 ** n);
  const [week] = forwardStats([day(10), day(20)], index, { startTs: day(0), endTs: day(199), horizons: [7] });
  assert.equal(week.n, 2);
  assert.ok(Math.abs(week.mean - (1.01 ** 7 - 1)) < 1e-9);
  assert.ok(Math.abs(week.mean - week.baselineMean) < 1e-9);
  assert.ok(Math.abs(week.median - week.baselineMedian) < 1e-9);
  assert.equal(week.winRate, 1);
  assert.equal(week.percentile, null); // 20 日未満は判定しない
});

test('forwardStats: まだ先の価格が無い日は数えない', () => {
  const index = pricesFrom(100, () => 100);
  const [stat] = forwardStats([day(50), day(95)], index, { startTs: day(0), endTs: day(99), horizons: [30] });
  assert.equal(stat.n, 1);
});

test('forwardStats: 底で買い続けたアドレスは、時期をずらした場合より明確に良い', () => {
  // 40日周期で 100 と 200 を行き来する相場
  const index = pricesFrom(1000, (n) => 150 - 50 * Math.cos((2 * Math.PI * n) / 40));
  const bottoms = Array.from({ length: 22 }, (_, i) => day(i * 40));
  const tops = Array.from({ length: 22 }, (_, i) => day(i * 40 + 20));
  // 底から 20 日後がちょうど天井なので、20 日後のリターンは底で買うのが最良になる
  const options = { startTs: day(0), endTs: day(999), horizons: [20] };

  const [buy] = forwardStats(bottoms, index, options);
  assert.ok(Math.abs(buy.mean - 1) < 1e-9 && buy.winRate === 1);
  assert.ok(buy.percentile > 0.95);
  assert.equal(judgeTiming('accumulation', buy), 'strong_good');
  // 同じ日に売っていたなら最悪のタイミング
  assert.equal(judgeTiming('distribution', buy), 'strong_bad');

  const [sell] = forwardStats(tops, index, options);
  assert.ok(Math.abs(sell.mean + 0.5) < 1e-9 && sell.percentile < 0.05);
  assert.equal(judgeTiming('distribution', sell), 'strong_good');
});

test('forwardStats: 上昇相場の時期に固まって買っただけなら「良い」と判定しない', () => {
  // 前半 300 日は毎日 1% 上昇、後半 700 日は横ばい
  const index = pricesFrom(1000, (n) => 100 * 1.01 ** Math.min(n, 300));
  // 上昇期の真ん中で 60 日続けて買った。その後のリターンは高いが、上昇期のどこで買っても同じ
  const cluster = Array.from({ length: 60 }, (_, i) => day(100 + i));
  const [stat] = forwardStats(cluster, index, { startTs: day(0), endTs: day(999), horizons: [30] });
  assert.ok(stat.mean - stat.baselineMean > 0.2);
  assert.ok(stat.percentile < 0.95);
  assert.notEqual(judgeTiming('accumulation', stat), 'strong_good');
});

test('forwardStats: 期間のほとんどの日で動いているなら判定しない', () => {
  const index = pricesFrom(200, (n) => 100 + n);
  const most = Array.from({ length: 110 }, (_, i) => day(i));
  const [stat] = forwardStats(most, index, { startTs: day(0), endTs: day(120), horizons: [7] });
  assert.equal(stat.n, 110);
  assert.equal(stat.percentile, null);
  assert.equal(judgeTiming('accumulation', stat), 'unjudged');
});

test('forwardStats: 動いた日の終値から測り、取引より前の値動きを成績に入れない', () => {
  // 10日目の日中に +50% 急騰し、その日の夜に買った。その後は横ばい
  const index = buildPriceIndex([
    { time: day(9), USD: 100 },
    { time: day(10), USD: 100 }, // 10日目 0 時
    { time: day(10) + 15 * 3600, USD: 150 }, // 15 時に急騰
    { time: day(11), USD: 150 },
    { time: day(18), USD: 150 },
    { time: day(40), USD: 150 },
  ]);
  const [stat] = forwardStats([day(10)], index, { startTs: day(9), endTs: day(40), horizons: [7] });
  assert.equal(stat.n, 1);
  assert.equal(stat.mean, 0);
});

test('forwardStats: 価格データが始まる前の取引があっても、それ以降の日は検証できる', () => {
  const index = pricesFrom(100, (n) => 100 + n);
  const [stat] = forwardStats([day(-30), day(10)], index, { startTs: day(-30), endTs: day(99), horizons: [7] });
  assert.equal(stat.n, 1);
  assert.ok(stat.baselineMean > 0);
});

test('trackRecord: すべての期間で揃ったときだけ「実績あり」', () => {
  const stats = (...percentiles) => percentiles.map((percentile) => ({ percentile }));
  assert.equal(trackRecord('accumulation', stats(0.95, 0.91)), 'proven');
  assert.equal(trackRecord('accumulation', stats(0.95, 0.85)), 'leaning');
  assert.equal(trackRecord('accumulation', stats(0.99, 0.5)), 'unclear');
  assert.equal(trackRecord('accumulation', stats(0.1, 0.15)), 'contrary');
  assert.equal(trackRecord('distribution', stats(0.05, 0.08)), 'proven');
  assert.equal(trackRecord('distribution', stats(0.95, 0.9)), 'contrary');
  assert.equal(trackRecord('accumulation', stats(0.99, null)), 'unclear');
});

test('judgeTiming: サンプル不足と差なし', () => {
  assert.equal(judgeTiming('accumulation', { percentile: null }), 'insufficient');
  assert.equal(judgeTiming('accumulation', { percentile: 0.5 }), 'flat');
  assert.equal(judgeTiming('accumulation', { percentile: 0.85 }), 'good');
  assert.equal(judgeTiming('distribution', { percentile: 0.85 }), 'bad');
});

test('timingReport: 増えた日と減った日に分ける', () => {
  const index = pricesFrom(300, (n) => 100 + n);
  const txs = [
    tx('a', day(10), [], [out(ME, 3e8)]),
    tx('b', day(50), [input('a', 0, ME, 3e8)], [out('x', 3e8)]),
  ];
  const report = timingReport(ME, txs, index, day(0), day(299));
  assert.equal(report.accumulation.days, 1);
  assert.equal(report.accumulation.btc, 3);
  assert.equal(report.distribution.days, 1);
  assert.equal(report.accumulation.stats.length, 3);
  assert.ok(Math.abs(report.accumulation.stats[0].mean - 7 / 110) < 1e-9);
});

test('netFlowSince', () => {
  const items = [[100, 5], [200, -2], [300, 10]];
  assert.equal(netFlowSince(items, 150), 8);
  assert.equal(netFlowSince(items, 0), 13);
  assert.equal(netFlowSince([], 0), 0);
});

test('holdingsCost: 数量で加重した平均取得単価と含み損益', () => {
  const index = pricesFrom(1500, (n) => (n < 1000 ? 100 : 400));
  const now = day(1400);
  const utxos = [
    { value: 3e8, status: { confirmed: true, block_time: day(100) } },
    { value: 1e8, status: { confirmed: true, block_time: day(1390) } },
    { value: 9e8, status: { confirmed: false } }, // 未確定は対象外
  ];
  const holdings = holdingsCost(utxos, index, now, 350);
  assert.equal(holdings.btc, 4);
  assert.equal(holdings.averageCost, 175);
  assert.equal(holdings.unrealizedRatio, 1);
  assert.equal(holdings.unrealizedUsd, 700);
  assert.equal(holdings.averageAgeDays, (3 * 1300 + 10) / 4);
  assert.deepEqual(holdings.buckets.map((b) => b.btc), [1, 0, 0, 0, 3]);
  assert.equal(holdingsCost([], index, now, 350), null);
});

test('describeTx: 最大の入力と送金元・送金先の一覧', () => {
  const detail = describeTx({
    vin: [input('small', 0, 'A', 100), input('big', 2, 'B', 300)],
    vout: [out('C', 350), out('A', 40)],
  });
  assert.deepEqual(detail.mainInput, { txid: 'big', share: 0.75 });
  assert.deepEqual(detail.senders, ['B', 'A']);
  assert.deepEqual(detail.receivers, ['C']);
});

test('flowDirection: ラベル付きアドレスとの向き', () => {
  const categories = { EX: 'exchange', EX2: 'exchange', GOV: 'government' };
  const categoryOf = (address) => categories[address] ?? null;
  const flow = (senders, receivers) => flowDirection({ senders, receivers }, categoryOf);
  assert.equal(flow(['user'], ['EX']), 'to_exchange');
  assert.equal(flow(['EX'], ['user']), 'from_exchange');
  assert.equal(flow(['EX'], ['EX2', 'user']), 'exchange_internal');
  assert.equal(flow(['GOV'], ['user']), 'government_out');
  assert.equal(flow(['GOV'], ['EX']), 'to_exchange');
  assert.equal(flow(['a'], ['b']), null);
});

test('formatAge', () => {
  assert.equal(formatAge(0.2), '1日未満');
  assert.equal(formatAge(45.4), '45日');
  assert.equal(formatAge(365 * 3.25), '3.3年');
});
