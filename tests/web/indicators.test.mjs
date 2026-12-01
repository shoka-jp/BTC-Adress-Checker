// 実行: node --test tests/web/*.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPriceIndex } from '../../docs/js/analyzer.js';
import { buildIndicators, evaluateSignals, expandingRank, rolling, rsi, SIGNALS, sma } from '../../docs/js/indicators.js';
import { mergeToJpy, mergeUsdHistory, priceAtOrBefore } from '../../docs/js/market.js';

const DAY = 86400;
const signalById = (result, id) => result.signals.find((s) => s.id === id);

test('sma: 窓がそろうまでは null', () => {
  assert.deepEqual(sma([1, 2, 3, 4, 5], 3), [null, null, 2, 3, 4]);
});

test('rsi: 上げ続ければ 100、下げ続ければ 0、交互なら 50 付近', () => {
  const up = rsi(Array.from({ length: 30 }, (_, i) => 100 + i));
  assert.equal(up[13], null);
  assert.equal(up[29], 100);
  assert.equal(rsi(Array.from({ length: 30 }, (_, i) => 100 - i))[29], 0);
  const flat = rsi(Array.from({ length: 200 }, (_, i) => 100 + (i % 2)))[199];
  assert.ok(Math.abs(flat - 50) < 5);
});

test('rolling: 当日を含む直近 window 日の最大・最小', () => {
  assert.deepEqual(rolling([3, 1, 4, 1, 5], 2), [3, 3, 4, 4, 5]);
  assert.deepEqual(rolling([3, 1, 4, 1, 5], 2, Math.min), [3, 1, 1, 1, 1]);
});

test('expandingRank: 当日より前の値だけと比べる', () => {
  const ranks = expandingRank([1, 2, 3, 4, 0, 5, 2.5], 3);
  assert.deepEqual(ranks, [null, null, null, 1, 0, 1, 0.5]);
  // 後から大きい値が来ても、過去の順位は変わらない
  assert.equal(expandingRank([1, 2, 3, 4, 999], 3)[3], 1);
  // null は履歴に数えない
  assert.deepEqual(expandingRank([null, 1, 2, null, 3, 4], 3), [null, null, null, null, null, 1]);
});

test('buildIndicators: 20日高値の更新は前日までと比べる', () => {
  const closes = [...Array.from({ length: 25 }, () => 100), 101, 101, 99];
  const x = buildIndicators(closes);
  const breakout = SIGNALS.find((s) => s.id === 'breakout_up');
  const breakdown = SIGNALS.find((s) => s.id === 'breakdown');
  assert.equal(breakout.test(x, 25), true);
  assert.equal(breakout.test(x, 26), false); // 同値は更新ではない
  assert.equal(breakdown.test(x, 27), true);
  assert.equal(breakout.test(x, 5), false); // 20 日そろう前は判定しない
});

test('evaluateSignals: 上がり続ける相場ではトレンド系が点灯し、退避系は点灯しない', () => {
  const closes = Array.from({ length: 1200 }, (_, i) => 100 * 1.002 ** i);
  const result = evaluateSignals(closes);
  assert.equal(signalById(result, 'above_200').active, true);
  assert.equal(signalById(result, 'golden_cross').active, true);
  assert.equal(signalById(result, 'breakout_up').active, true);
  assert.equal(signalById(result, 'below_200').active, false);
  assert.equal(signalById(result, 'breakdown').active, false);
  assert.equal(signalById(result, 'overbought').active, true);
  assert.equal(signalById(result, 'above_200').streak, 1200 - 199);
  // ずっと点灯している兆候は、ずらして比べようがないので判定しない
  assert.equal(signalById(result, 'above_200').stats[0].percentile, null);
  assert.equal(signalById(result, 'below_200').days, 0);
  // 消灯中の兆候の streak は、消灯が続いている日数
  assert.equal(signalById(result, 'below_200').streak, 1200);
});

test('evaluateSignals: 周期的な相場では「割安」のあとに上がり、「過熱」のあとに下がる', () => {
  // 200日周期で 100〜300 を行き来する
  const closes = Array.from({ length: 3000 }, (_, i) => 200 - 100 * Math.cos((2 * Math.PI * i) / 200));
  const result = evaluateSignals(closes, [30]);
  const cheap = signalById(result, 'cheap');
  assert.ok(cheap.days > 100);
  const [stat] = cheap.stats;
  assert.ok(stat.mean > stat.baselineMean + 0.2);
  // 底の少し後に買うほうがさらに良いので、ずらした場合との比較では満点にはならない
  assert.ok(stat.percentile > 0.6 && stat.percentile < 0.95);
  const overheated = signalById(result, 'overheated');
  assert.ok(overheated.stats[0].mean < overheated.stats[0].baselineMean);
});

test('evaluateSignals: 履歴が短くても落ちない', () => {
  const result = evaluateSignals(Array.from({ length: 50 }, (_, i) => 100 + i));
  assert.equal(result.signals.length, SIGNALS.length);
  assert.equal(signalById(result, 'above_200').active, false);
  assert.equal(signalById(result, 'above_200').stats[0].n, 0);
});

test('priceAtOrBefore: 未来の点は使わない', () => {
  const index = buildPriceIndex([{ time: 100, USD: 1 }, { time: 200, USD: 2 }]);
  assert.equal(priceAtOrBefore(index, 99), null);
  assert.equal(priceAtOrBefore(index, 100), 1);
  assert.equal(priceAtOrBefore(index, 199), 1);
  assert.equal(priceAtOrBefore(index, 500), 2);
});

test('mergeToJpy: 円建ての上場前はドル建て×ドル円、上場後は実データ', () => {
  const kline = (day, close) => [day * DAY * 1000, '0', '0', '0', String(close)];
  const usdt = [kline(1, 10), kline(2, 20), kline(3, 30)];
  const jpy = [kline(3, 4600)];
  const merged = mergeToJpy(usdt, jpy, (ts) => (ts >= 2 * DAY ? 150 : null));
  assert.deepEqual(merged, { days: [1 * DAY, 2 * DAY, 3 * DAY], closes: [1500, 3000, 4600] });
  // ドル円が無い時期は捨てる
  assert.deepEqual(mergeToJpy(usdt, [], () => null), { days: [], closes: [] });
});

test('mergeUsdHistory: 週次しかない期間を日足で置き換え、細かい期間は元のまま使う', () => {
  const kline = (day, close) => [day * DAY * 1000, '0', '0', '0', String(close)];
  const mempool = [
    { time: 1 * DAY, USD: 10 }, // 日足が始まる前 → 残す
    { time: 12 * DAY, USD: 999 }, // 日足がある期間の週次の点 → 捨てる
    { time: 20 * DAY, USD: 50 }, // 細かい期間 → 残す
    { time: 20 * DAY + 3600, USD: 51 },
  ];
  const klines = [kline(10, 30), kline(11, 31), kline(19, 49), kline(20, 77)];
  const index = mergeUsdHistory(mempool, klines, 20 * DAY);
  assert.deepEqual(index.times, [1 * DAY, 11 * DAY, 12 * DAY, 20 * DAY, 20 * DAY + 3600]);
  assert.deepEqual(index.values, [10, 30, 31, 50, 51]);
  // Binance が取れなかったときは mempool の履歴だけ
  assert.deepEqual(mergeUsdHistory(mempool, [], 20 * DAY).values, [10, 999, 50, 51]);
});

test('backtestRule: ずっと保有なら値動きそのまま（最初の買い手数料だけ引かれる）', async () => {
  const { backtestRule } = await import('../../docs/js/indicators.js');
  const closes = [100, 110, 55, 110];
  const result = backtestRule(closes, [true, true, true, true], 0, 0.01);
  assert.ok(Math.abs(result.multiple - 1.1 * 0.99) < 1e-12);
  assert.equal(result.switches, 1);
  assert.equal(result.exposure, 1);
  assert.ok(Math.abs(result.maxDrawdown + 0.5) < 1e-12);
  assert.equal(result.equity.length, 4);
});

test('backtestRule: 退避中は値動きの影響を受けず、切り替えのたびに手数料がかかる', async () => {
  const { backtestRule } = await import('../../docs/js/indicators.js');
  // 2日目の終値で退避 → 暴落を避け、3日目の終値で戻る
  const closes = [100, 120, 60, 90];
  const result = backtestRule(closes, [true, false, true, true], 0, 0);
  assert.ok(Math.abs(result.multiple - 1.2 * 1.5) < 1e-12);
  assert.equal(result.switches, 3);
  assert.ok(Math.abs(result.exposure - 2 / 3) < 1e-12);
  assert.equal(result.maxDrawdown, 0);
  // 判断はその日の終値まで。当日の値動きを先取りしない
  const late = backtestRule(closes, [true, true, false, true], 0, 0);
  assert.ok(Math.abs(late.multiple - 1.2 * 0.5 * 1) < 1e-12);
});

test('evaluateRules: 上げ相場のあと暴落する系列で、200日線ルールは下落を浅くする', async () => {
  const { evaluateRules } = await import('../../docs/js/indicators.js');
  const up = Array.from({ length: 600 }, (_, i) => 100 * 1.003 ** i);
  const down = Array.from({ length: 300 }, (_, i) => up[599] * 0.995 ** (i + 1));
  const { rules, firstIndex } = evaluateRules([...up, ...down]);
  assert.equal(firstIndex, 200);
  const byId = Object.fromEntries(rules.map((r) => [r.id, r]));
  assert.equal(byId.hold.heldNow, true);
  assert.equal(byId.above_200.heldNow, false);
  assert.equal(byId.channel.heldNow, false);
  assert.ok(byId.above_200.maxDrawdown > byId.hold.maxDrawdown);
  assert.ok(byId.above_200.multiple > byId.hold.multiple);
  assert.ok(byId.above_200.exposure < 1);
  assert.equal(byId.hold.switches, 1);
});
