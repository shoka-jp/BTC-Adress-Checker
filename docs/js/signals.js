// 投資判断の材料にするための検証ロジック（DOM・ネットワーク非依存）。時刻は UNIX 秒。
//
// - そのアドレスが買い増した日・減らした日の「その後」の価格を、同じ期間の任意の日と比べる
// - いま保有しているコインの平均取得単価と含み損益

import { priceAt, priceAtOrBefore, txDelta } from './analyzer.js';

const DAY = 86400;
export const HORIZONS = [7, 30, 90];
/** これ未満の日数では平均が偶然に左右されすぎるので、判定を出さない。 */
export const MIN_SAMPLE_DAYS = 20;
/** 対象日が期間に占める割合がこれを超えたら、判定を出さない。 */
export const MAX_COVERAGE = 0.8;

const dayOf = (ts) => Math.floor(ts / DAY) * DAY;
const mean = (values) => values.reduce((a, b) => a + b, 0) / values.length;
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * 日ごとの残高の純増減 [{day, sats}]（日付昇順、増減ゼロの日は含めない）。
 * 受取と支出を別々に数えると、自分に戻るお釣りが「受取」に見えてしまうので純額で見る。
 */
export function dailyNetFlows(address, txs, startTs = -Infinity, endTs = Infinity) {
  const days = new Map();
  for (const tx of txs) {
    const ts = tx.status?.block_time;
    if (ts == null || ts < startTs || ts > endTs) continue;
    const day = dayOf(ts);
    days.set(day, (days.get(day) ?? 0) + txDelta(address, tx));
  }
  return [...days]
    .filter(([, sats]) => sats !== 0)
    .map(([day, sats]) => ({ day, sats }))
    .sort((a, b) => a.day - b.day);
}

/** 1日の増減がこれ未満なら、少額の送り付けとみなして数えない（0.01 BTC）。 */
export const MIN_FLOW_SATS = 1e6;

/**
 * 意味のある大きさで動いた日だけを残す: 0.01 BTC 以上、かつ最大の日の 1% 以上。
 * 有名なアドレスには少額の送り付けが毎日のように届くので、それを「買い増した日」に数えないため。
 */
export function significantDays(flows, { minSats = MIN_FLOW_SATS, minShareOfLargest = 0.01 } = {}) {
  const largest = Math.max(0, ...flows.map((f) => Math.abs(f.sats)));
  const floor = Math.max(minSats, largest * minShareOfLargest);
  return flows.filter((f) => Math.abs(f.sats) >= floor);
}

/**
 * day の終わり（翌日 0 時）から horizon 日後までの騰落率。先の価格がまだ無ければ null。
 * その日の取引がすべて済んだ時点から測るので、取引より前の値動きは成績に入らない。
 * 価格は各時点以前で最後の値を使い、未来の値を覗かない。
 */
function forwardReturn(priceIndex, day, horizon) {
  const lastTime = priceIndex.times[priceIndex.times.length - 1];
  const start = day + DAY;
  const later = start + horizon * DAY;
  if (later > lastTime) return null;
  const from = priceAtOrBefore(priceIndex, start);
  const to = priceAtOrBefore(priceIndex, later);
  return from && to ? to / from - 1 : null;
}

/**
 * 対象日の「その後」の騰落率を、期間内のすべての日（ベースライン）と比べる。
 *
 * percentile は「対象日をまとめて同じ日数だけ前後にずらしたとき、その平均が実際の平均より
 * 低くなる割合」。ずらし方は期間内で取りうるすべて（末尾を越えたら先頭に回す）を試す。
 * 日を1つずつランダムに選び直す方法と違い、対象日が特定の時期に固まっていることを保ったまま
 * 比べるので、「たまたま上昇相場の時期に該当していただけ」を偶然の側に数えられる。
 *
 * @param {number[]} baseline 期間内の各日の騰落率（日付順）
 * @param {number[]} indexes  対象日の baseline 上の位置
 * @returns {{horizon, n, mean, median, winRate, baselineMean, baselineMedian, baselineWinRate, percentile}}
 */
export function compareToBaseline(baseline, indexes, horizon) {
  const length = baseline.length;
  const picked = [...new Set(indexes)].filter((i) => i >= 0 && i < length);
  const returns = picked.map((i) => baseline[i]);

  const stat = { horizon, n: returns.length, mean: null, median: null, winRate: null, baselineMean: null, baselineMedian: null, baselineWinRate: null, percentile: null };
  if (length) {
    stat.baselineMean = mean(baseline);
    stat.baselineMedian = median(baseline);
    stat.baselineWinRate = baseline.filter((r) => r > 0).length / length;
  }
  if (!returns.length) return stat;
  stat.mean = mean(returns);
  stat.median = median(returns);
  stat.winRate = returns.filter((r) => r > 0).length / returns.length;

  // 対象日が期間の大半を占めると、ずらしてもほぼ同じ日を見ることになり比較にならない
  if (returns.length >= MIN_SAMPLE_DAYS && returns.length <= length * MAX_COVERAGE) {
    let below = 0;
    for (let shift = 1; shift < length; shift += 1) {
      let sum = 0;
      for (const i of picked) sum += baseline[(i + shift) % length];
      if (sum / picked.length < stat.mean) below += 1;
    }
    stat.percentile = below / (length - 1);
  }
  return stat;
}

/**
 * アドレスが動いた日（UTC 0時の UNIX 秒）について、その後の騰落率をベースラインと比べる。
 */
export function forwardStats(days, priceIndex, { startTs, endTs, horizons = HORIZONS }) {
  // 価格データが始まる前の日は検証できないので、そこからは数えない
  const firstDay = Math.max(dayOf(startTs), dayOf(priceIndex.times[0] ?? startTs));
  const indexes = days.map((day) => Math.round((day - firstDay) / DAY));
  return horizons.map((horizon) => {
    // baseline[i] = firstDay から i 日目の騰落率。先の価格がまだ無い日で打ち切る
    const baseline = [];
    for (let day = firstDay; day <= endTs; day += DAY) {
      const r = forwardReturn(priceIndex, day, horizon);
      if (r == null) break;
      baseline.push(r);
    }
    return compareToBaseline(baseline, indexes, horizon);
  });
}

/**
 * アドレスの売買タイミングの検証。
 * @returns {{accumulation: {days, btc, stats}, distribution: {days, btc, stats}}}
 */
export function timingReport(address, txs, priceIndex, startTs, endTs) {
  const flows = dailyNetFlows(address, txs, startTs, endTs);
  const side = (keep) => {
    const kept = significantDays(flows.filter(keep));
    return {
      days: kept.length,
      btc: kept.reduce((acc, f) => acc + Math.abs(f.sats), 0) / 1e8,
      stats: forwardStats(kept.map((f) => f.day), priceIndex, { startTs, endTs }),
    };
  };
  return { accumulation: side((f) => f.sats > 0), distribution: side((f) => f.sats < 0) };
}

/** 期間ごとの純増減（satoshi）。items は [ts, delta] の配列。 */
/** 「実績あり」とみなす基準。両方の期間でこの水準以上なら、偶然で満たす兆候は約 4% にとどまる。 */
export const PROVEN_SKILL = 0.9;
export const LEANING_SKILL = 0.8;

/**
 * 複数の期間の検証結果をまとめた、兆候の実績の強さ。
 * どれか1つの期間だけ良い、という基準だと偶然でも 4 つに 1 つが当てはまるので、すべての期間で揃うことを求める。
 * @returns {'proven'|'leaning'|'contrary'|'unclear'}
 */
export function trackRecord(side, stats) {
  const skills = stats.map((stat) => (stat.percentile == null ? null : side === 'accumulation' ? stat.percentile : 1 - stat.percentile));
  if (skills.some((skill) => skill == null)) return 'unclear';
  if (skills.every((skill) => skill >= PROVEN_SKILL)) return 'proven';
  if (skills.every((skill) => skill >= LEANING_SKILL)) return 'leaning';
  if (skills.every((skill) => skill <= 1 - LEANING_SKILL)) return 'contrary';
  return 'unclear';
}

export function netFlowSince(items, sinceTs) {
  return items.reduce((acc, [ts, delta]) => (ts >= sinceTs ? acc + delta : acc), 0);
}

export const AGE_BUCKETS = [
  { label: '1か月未満', maxDays: 30 },
  { label: '1〜6か月', maxDays: 182 },
  { label: '6か月〜1年', maxDays: 365 },
  { label: '1〜3年', maxDays: 1095 },
  { label: '3年以上', maxDays: Infinity },
];

/**
 * いま保有しているコイン（UTXO）の取得単価と保有期間。
 * 取得単価は「そのコインがこのアドレスに着いた時点の BTC 価格」で、購入価格とは限らない
 * （取引所の内部移動や他のウォレットからの移し替えでも更新される）。
 */
export function holdingsCost(utxos, priceIndex, nowTs, currentPrice) {
  let sats = 0;
  let cost = 0;
  let ageDays = 0;
  const buckets = AGE_BUCKETS.map((b) => ({ ...b, sats: 0 }));
  for (const utxo of utxos) {
    const ts = utxo.status?.block_time;
    const price = ts != null ? priceAt(priceIndex, ts) : null;
    if (price == null) continue;
    const age = (nowTs - ts) / DAY;
    sats += utxo.value;
    cost += utxo.value * price;
    ageDays += utxo.value * age;
    buckets.find((b) => age < b.maxDays).sats += utxo.value;
  }
  if (!sats) return null;
  const averageCost = cost / sats;
  return {
    btc: sats / 1e8,
    count: utxos.length,
    averageCost,
    unrealizedRatio: currentPrice ? currentPrice / averageCost - 1 : null,
    unrealizedUsd: currentPrice ? (currentPrice - averageCost) * (sats / 1e8) : null,
    averageAgeDays: ageDays / sats,
    buckets: buckets.map((b) => ({ label: b.label, btc: b.sats / 1e8, share: b.sats / sats })),
  };
}

export const VERDICT_LABELS = {
  insufficient: 'サンプル不足',
  unjudged: '判定不可（該当日が多すぎる）',
  strong_good: '偶然より明確に良い',
  good: 'やや良い',
  flat: '差は見られない',
  bad: 'やや悪い',
  strong_bad: '偶然より明確に悪い',
};

/**
 * 検証結果の判定。買い増しは「その後に上がる」ほど良く、放出は「その後に下がる」ほど良い。
 * @param {'accumulation'|'distribution'} side
 */
export function judgeTiming(side, stat) {
  if (stat.percentile == null) return stat.n >= MIN_SAMPLE_DAYS ? 'unjudged' : 'insufficient';
  const skill = side === 'accumulation' ? stat.percentile : 1 - stat.percentile;
  if (skill >= 0.95) return 'strong_good';
  if (skill >= 0.8) return 'good';
  if (skill <= 0.05) return 'strong_bad';
  if (skill <= 0.2) return 'bad';
  return 'flat';
}
