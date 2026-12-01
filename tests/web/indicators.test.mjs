// 実行: node --test tests/web/*.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPriceIndex, priceAtOrBefore } from '../../docs/js/analyzer.js';
import { buildIndicators, evaluateSignals, expandingRank, rolling, rsi, SIGNALS, sma } from '../../docs/js/indicators.js';
import { mergeToJpy, mergeUsdHistory, tableUsdJpy } from '../../docs/js/market.js';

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
  const result = evaluateSignals(closes, { horizons: [30] });
  const cheap = signalById(result, 'cheap');
  assert.ok(cheap.days > 100);
  const [stat] = cheap.stats;
  assert.ok(stat.mean > stat.baselineMean + 0.2);
  // 底の少し後に買うほうがさらに良いので、ずらした場合との比較では満点にはならない
  assert.ok(stat.percentile > 0.6 && stat.percentile < 0.95);
  const overheated = signalById(result, 'overheated');
  assert.ok(overheated.stats[0].mean < overheated.stats[0].baselineMean);
});

test('勢いと出来高の兆候', () => {
  // 100 日横ばい → 1 日で +10%（売買代金 5 倍）→ 横ばい → 1 日で -10%（売買代金 5 倍）
  const closes = [...Array(100).fill(100), 110, ...Array(40).fill(110), 99, 99];
  const volumes = closes.map((_, i) => (i === 100 || i === 141 ? 500 : 100));
  const x = buildIndicators(closes, volumes);
  const on = (id, i) => SIGNALS.find((s) => s.id === id).test(x, i);
  assert.equal(on('volume_up', 100), true);
  assert.equal(on('volume_up', 101), false);
  assert.equal(on('volume_down', 141), true);
  assert.equal(on('volume_down', 100), false);
  // 出来高が増えていなければ、大きく動いても点かない
  assert.equal(SIGNALS.find((s) => s.id === 'volume_up').test(buildIndicators(closes, closes.map(() => 100)), 100), false);
  // 出来高のデータが無くても落ちない
  assert.equal(SIGNALS.find((s) => s.id === 'volume_up').test(buildIndicators(closes), 100), false);

  assert.equal(on('momentum_90_up', 120), true); // 30 日目（100）より高い
  assert.equal(on('momentum_90_down', 120), false);
  assert.equal(on('momentum_90_up', 50), false); // 90 日そろう前
  assert.equal(on('momentum_30_up', 120), false); // +10% では足りない
  const rally = [...Array(40).fill(100), ...Array.from({ length: 30 }, (_, i) => 100 * 1.01 ** (i + 1))];
  assert.equal(SIGNALS.find((s) => s.id === 'momentum_30_up').test(buildIndicators(rally), 69), true);
  const slump = rally.map((v) => 20000 / v);
  assert.equal(SIGNALS.find((s) => s.id === 'momentum_30_down').test(buildIndicators(slump), 69), true);
});

test('出来高を伴う兆候は、途中経過の当日ではなく確定した前日で判定する', () => {
  // 最後から2日目に、売買代金 5 倍で +10%。最終日（当日）は売買代金がまだ少ない
  const closes = [...Array(60).fill(100), 110, 110];
  const volumes = [...Array(60).fill(100), 500, 10];
  const result = evaluateSignals(closes, { volumes });
  const volumeUp = signalById(result, 'volume_up');
  assert.equal(volumeUp.active, true);
  assert.equal(volumeUp.asOf, 60);
  assert.equal(volumeUp.streak, 1);
  assert.equal(volumeUp.fullDay, true);
  // ほかの兆候は当日の値で判定する
  assert.equal(signalById(result, 'breakout_up').asOf, 61);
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

test('tableUsdJpy: 月の 15 日がその月の平均、間は直線、表の外は端の値', () => {
  const at = (y, m, d) => Date.UTC(y, m - 1, d) / 1000;
  assert.equal(tableUsdJpy(at(2017, 8, 15)), 109.9);
  assert.equal(tableUsdJpy(at(2010, 1, 1)), 109.9);
  assert.equal(tableUsdJpy(at(2022, 10, 15)), 147.0);
  assert.equal(tableUsdJpy(at(2030, 1, 1)), 155.9);
  // 2022-10-15 (147.0) と 2022-11-15 (142.2) の間
  const between = tableUsdJpy(at(2022, 10, 31));
  assert.ok(between < 147.0 && between > 142.2);
  // 月をまたいでも値が飛ばない
  for (let ts = at(2017, 8, 1); ts < at(2024, 6, 1); ts += DAY) {
    assert.ok(Math.abs(tableUsdJpy(ts + DAY) / tableUsdJpy(ts) - 1) < 0.005);
  }
});

test('mergeToJpy: USDT 建て × ドル円。円建てペアが始まる前は表の値を、ペアの水準に合わせて使う', () => {
  const kline = (day, close, volume = 0) => [day * DAY * 1000, '0', '0', '0', String(close), '0', 0, String(volume)];
  const usdt = [kline(1, 10, 5), kline(2, 20, 6), kline(3, 30, 7), kline(4, 40, 8)];
  // 3日目から円建てペアがあり、そこから求めたドル円は 165。表は 150 → 表の区間は 1.1 倍して使う
  const jpy = [kline(3, 4950), kline(4, 6600)];
  const merged = mergeToJpy(usdt, jpy, () => 150);
  assert.deepEqual(merged.days, [1 * DAY, 2 * DAY, 3 * DAY, 4 * DAY]);
  assert.deepEqual(merged.closes.map(Math.round), [1650, 3300, 4950, 6600]);
  assert.deepEqual(merged.volumes, [5, 6, 7, 8]);
  assert.equal(merged.lastPrice, 6600);
  // つなぎ目の前後で、騰落率が USDT 建てと一致する（見かけの値動きが無い）
  assert.ok(Math.abs(merged.closes[2] / merged.closes[1] - 30 / 20) < 1e-12);
  // 円建てペアが無ければ表のドル円のまま
  assert.deepEqual(mergeToJpy(usdt, [], () => 100).closes, [1000, 2000, 3000, 4000]);
  assert.equal(mergeToJpy(usdt, [], () => 100).lastPrice, null);
});

test('mergeToJpy: 円建てペアの 1 日だけの値のずれや欠けた足で、見かけの値動きを作らない', () => {
  const kline = (day, close) => [day * DAY * 1000, '0', '0', '0', String(close), '0', 0, '0'];
  const usdt = Array.from({ length: 12 }, (_, i) => kline(i + 1, 100));
  // ドル円 150 のはずが、6日目だけ取引が薄くて 4% 安い。9日目は円建ての足が無い
  const jpy = usdt.map((k, i) => kline(i + 1, i + 1 === 6 ? 14400 : 15000)).filter((_, i) => i + 1 !== 9);
  const merged = mergeToJpy(usdt, jpy, () => 150);
  assert.deepEqual(merged.closes.map(Math.round), Array(12).fill(15000));
  // 最初の重なりの日がずれていても、過去の水準は中央値で決まる
  const badFirst = mergeToJpy([kline(1, 100), ...usdt.map((k, i) => kline(i + 2, 100))], [kline(2, 14000), ...usdt.slice(1).map((k, i) => kline(i + 3, 15000))], () => 150);
  assert.equal(Math.round(badFirst.closes[0]), 15000);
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
  // チャートに売買の位置を出すための、日ごとの保有状態
  assert.equal(byId.above_200.held.length, 900);
  assert.equal(byId.above_200.held[500], true);
  assert.equal(byId.above_200.held[899], false);
});

test('ruleTriggers: 当日の終値が水準を越えると、ルールの状態が実際に切り替わる', async () => {
  const { evaluateRules, ruleTriggers } = await import('../../docs/js/indicators.js');
  let seed = 7;
  const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let trial = 0; trial < 40; trial += 1) {
    let price = 100;
    const closes = Array.from({ length: 320 + trial }, () => (price *= Math.exp(0.06 * (random() - 0.48))));
    const { rules } = evaluateRules(closes);
    const triggers = ruleTriggers(closes, rules);
    for (const rule of rules.filter((r) => r.id !== 'hold')) {
      const trigger = triggers[rule.id];
      if (!trigger) continue;
      assert.equal(trigger.crossing, rule.heldNow ? 'below' : 'above');
      const withLast = (close) => evaluateRules([...closes.slice(0, -1), close]).rules.find((r) => r.id === rule.id).heldNow;
      const beyond = trigger.crossing === 'above' ? trigger.level * 1.001 : trigger.level * 0.999;
      const short = trigger.crossing === 'above' ? trigger.level * 0.999 : trigger.level * 1.001;
      assert.equal(withLast(beyond), !rule.heldNow, `${rule.id}: 水準を越えたら切り替わる`);
      assert.equal(withLast(short), rule.heldNow, `${rule.id}: 水準の手前では変わらない`);
    }
  }
});

test('ruleTriggers: 履歴が足りないルールは null', async () => {
  const { evaluateRules, ruleTriggers } = await import('../../docs/js/indicators.js');
  const closes = Array.from({ length: 50 }, (_, i) => 100 + i);
  const triggers = ruleTriggers(closes, evaluateRules(closes).rules);
  assert.equal(triggers.above_200, null);
  assert.equal(triggers.golden_cross, null);
  assert.deepEqual(triggers.channel, { level: 129, crossing: 'below' });
});
