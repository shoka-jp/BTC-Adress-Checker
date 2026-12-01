// Smartness Score の分析ロジック（Python版 services/analyzer.py・scorer.py の移植）。
// DOM にもネットワークにも依存しない純粋関数だけを置く。時刻はすべて UNIX 秒。

export const SATS = 1e8;
export const LOW_PRICE_PERCENTILE = 25;
export const HIGH_PRICE_PERCENTILE = 75;
export const RE_ACCUMULATION_DAYS = 30;
const DAY = 86400;
/**
 * これ未満の入出金（0.0001 BTC）はスコアの対象にしない。有名なアドレスには少額の送り付けが
 * 大量に届き、件数で数えるスコアがそれだけで決まってしまうため。
 */
export const DUST_SATS = 1e4;

export const WEIGHTS = {
  take_profit_ratio: 0.3,
  dip_buy_ratio: 0.2,
  high_price_distribution_ratio: 0.2,
  re_accumulation_ratio: 0.15,
  holding_efficiency: 0.1,
  stop_loss_penalty: -0.15,
};

export const BEHAVIOR_LABELS = {
  accumulation: '安値圏受取',
  distribution: '高値圏流出',
  take_profit_like: '利確らしい',
  stop_loss_like: '損切りらしい',
  re_accumulation: '再蓄積',
  neutral: '—',
};

export const clamp = (v, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, v));
const ratio = (n, d, fallback = 0) => (d === 0 ? fallback : n / d);
const round = (v, digits) => Math.round(v * 10 ** digits) / 10 ** digits;

export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = (p / 100) * (sorted.length - 1);
  const lower = Math.floor(idx);
  if (lower + 1 >= sorted.length) return sorted[sorted.length - 1];
  const frac = idx - lower;
  return sorted[lower] * (1 - frac) + sorted[lower + 1] * frac;
}

// ---------- 価格 ----------

/**
 * mempool.space の historical-price 応答（[{time, USD}]、順不同）を検索用の索引にする。
 * value で取り出す値を変えられる（円建てなら (p) => p.JPY）。
 */
export function buildPriceIndex(prices, value = (p) => p.USD) {
  const rows = prices.filter((p) => value(p) > 0).sort((a, b) => a.time - b.time);
  return { times: rows.map((p) => p.time), values: rows.map(value) };
}

/** ts に最も近い時点の価格。価格データが始まる前（2010年7月以前）は null。 */
export function priceAt(index, ts) {
  const { times, values } = index;
  if (!times.length || ts < times[0] - 7 * DAY) return null;
  let lo = 0;
  let hi = times.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] < ts) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && ts - times[lo - 1] <= times[lo] - ts) lo -= 1;
  return values[lo];
}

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

/** [startTs, endTs] を step 秒刻み（既定は1日）にした価格系列 [[ts, price], ...]。 */
export function dailyPrices(index, startTs, endTs, step = DAY) {
  const out = [];
  for (let t = startTs; t <= endTs; t += step) {
    const p = priceAt(index, t);
    if (p != null) out.push([t, p]);
  }
  return out;
}

// ---------- イベント抽出 ----------

const txTime = (tx) => tx.status?.block_time ?? null;

/** この取引でアドレスの残高がどれだけ増減したか（satoshi）。 */
export function txDelta(address, tx) {
  let delta = 0;
  for (const out of tx.vout ?? []) {
    if (out.scriptpubkey_address === address) delta += out.value ?? 0;
  }
  for (const inp of tx.vin ?? []) {
    if (inp.prevout?.scriptpubkey_address === address) delta -= inp.prevout.value ?? 0;
  }
  return delta;
}

/**
 * 取引一覧から受取/支出イベントを作る。
 * 支出は入力が参照する出力（txid:vout）で元の受取と正確に対応付ける。
 * 元の受取が取得範囲の外にある支出は、取得単価が分からないので損益を出さない。
 */
export function extractEvents(address, txs, priceFn, startTs, endTs, minSats = DUST_SATS) {
  const confirmed = txs.filter((tx) => txTime(tx) != null).sort((a, b) => txTime(a) - txTime(b));

  const receivesByOutpoint = new Map();
  for (const tx of confirmed) {
    const ts = txTime(tx);
    tx.vout.forEach((out, idx) => {
      if (out.scriptpubkey_address !== address || !(out.value >= minSats)) return;
      receivesByOutpoint.set(`${tx.txid}:${idx}`, {
        txid: tx.txid,
        timestamp: ts,
        amount_btc: out.value / SATS,
        btc_price_usd: priceFn(ts),
        output_index: idx,
        behavior: 'neutral',
      });
    });
  }

  const inRange = (ts) => ts >= startTs && ts <= endTs;
  const receives = [...receivesByOutpoint.values()].filter((ev) => inRange(ev.timestamp));
  const spends = [];

  for (const tx of confirmed) {
    const ts = txTime(tx);
    if (!inRange(ts)) continue;
    const price = priceFn(ts);
    for (const inp of tx.vin) {
      const prevout = inp.prevout;
      if (prevout?.scriptpubkey_address !== address || !(prevout.value >= minSats)) continue;
      const amount = prevout.value / SATS;
      const source = receivesByOutpoint.get(`${inp.txid}:${inp.vout}`) ?? null;
      const ev = {
        txid: tx.txid,
        timestamp: ts,
        amount_btc: amount,
        btc_price_usd: price,
        receive_timestamp: source?.timestamp ?? null,
        receive_price_usd: source?.btc_price_usd ?? null,
        realized_gain_ratio: null,
        realized_pnl_btc: null,
        realized_pnl_fiat: null,
        behavior: 'neutral',
      };
      if (source?.btc_price_usd && price) {
        ev.realized_gain_ratio = price / source.btc_price_usd;
        ev.realized_pnl_fiat = (price - source.btc_price_usd) * amount;
        ev.realized_pnl_btc = ev.realized_pnl_fiat / price;
      }
      spends.push(ev);
    }
  }
  return { receives, spends };
}

// ---------- 行動分類 ----------

export function classifyEvents(receives, spends, lowThreshold, highThreshold, reAccDays = RE_ACCUMULATION_DAYS) {
  for (const ev of receives) {
    ev.behavior = ev.btc_price_usd != null && ev.btc_price_usd <= lowThreshold ? 'accumulation' : 'neutral';
  }
  for (const ev of spends) {
    if (ev.btc_price_usd == null) ev.behavior = 'neutral';
    else if (ev.btc_price_usd >= highThreshold) ev.behavior = 'distribution';
    else if (ev.realized_gain_ratio == null || ev.realized_gain_ratio === 1) ev.behavior = 'neutral';
    else ev.behavior = ev.realized_gain_ratio > 1 ? 'take_profit_like' : 'stop_loss_like';
  }
  // 支出のあと reAccDays 日以内にある最初の受取を「再蓄積」とみなす（receives は時刻昇順）。
  for (const spend of spends) {
    let lo = 0;
    let hi = receives.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (receives[mid].timestamp <= spend.timestamp) lo = mid + 1;
      else hi = mid;
    }
    const next = receives[lo];
    if (next && next.timestamp <= spend.timestamp + reAccDays * DAY) next.behavior = 're_accumulation';
  }
}

// ---------- 指標とスコア ----------

export function computeMetrics(receives, spends) {
  const count = (list, label) => list.filter((ev) => ev.behavior === label).length;
  const nSpend = spends.length;
  const nReceive = receives.length;
  const distribution = count(spends, 'distribution');

  const gains = spends.map((ev) => ev.realized_gain_ratio).filter((g) => g != null && g > 0);
  // 平均 gain ratio の [0.5, 2.0] を [0, 1] に写す。損益データが無ければ中立の 0.5。
  const holdingEfficiency = gains.length
    ? clamp((gains.reduce((a, b) => a + b, 0) / gains.length - 0.5) / 1.5)
    : 0.5;

  const sum = (list) => list.reduce((acc, ev) => acc + ev.amount_btc, 0);
  return {
    take_profit_ratio: ratio(count(spends, 'take_profit_like') + distribution, nSpend),
    stop_loss_ratio: ratio(count(spends, 'stop_loss_like'), nSpend),
    dip_buy_ratio: ratio(count(receives, 'accumulation'), nReceive),
    high_price_distribution_ratio: ratio(distribution, nSpend),
    re_accumulation_ratio: ratio(count(receives, 're_accumulation'), nReceive),
    holding_efficiency: holdingEfficiency,
    net_position_change: sum(receives) - sum(spends),
  };
}

export function computeScore(metrics) {
  const part = (key) => WEIGHTS[key] * clamp(metrics[key]);
  const takeProfit = part('take_profit_ratio');
  const dipBuy = part('dip_buy_ratio');
  const highDist = part('high_price_distribution_ratio');
  const reAcc = part('re_accumulation_ratio');
  const holding = part('holding_efficiency');
  const penalty = Math.abs(WEIGHTS.stop_loss_penalty) * clamp(metrics.stop_loss_ratio);
  const total = clamp(takeProfit + dipBuy + highDist + reAcc + holding - penalty) * 100;
  return {
    take_profit_component: round(takeProfit * 100, 2),
    dip_buy_component: round(dipBuy * 100, 2),
    high_dist_component: round(highDist * 100, 2),
    re_accumulation_component: round(reAcc * 100, 2),
    holding_efficiency_component: round(holding * 100, 2),
    stop_loss_penalty: round(penalty * 100, 2),
    total: round(total, 1),
  };
}

export function scoreToVerdict(score) {
  if (score >= 80) {
    return '上手いタイミングで蓄積と流出を行っている可能性が高い。安値圏での受取・高値圏での支出パターンが統計的に顕著。';
  }
  if (score >= 60) {
    return '一定の利確規律が見られる。全体的に平均を上回るタイミング判断を示している可能性がある。';
  }
  if (score >= 40) {
    return '判定困難または平均的なパターン。データ量が少ない場合や、短期間の分析では正確な評価が困難。';
  }
  return '高値掴み・安値売り傾向または分析不能。データ不足、または不利なタイミングでの取引パターンが検出された。';
}

// ---------- 残高推移 ----------

/**
 * 現在残高から取引を新しい順にさかのぼって残高推移 [[ts, btc], ...]（時刻昇順）を作る。
 * さかのぼる方式なので、古い取引を取得しきれていなくても取得済みの区間は正しい。
 */
export function balanceSeries(address, txs, currentBalanceSats) {
  const confirmed = txs.filter((tx) => txTime(tx) != null).sort((a, b) => txTime(b) - txTime(a));
  const points = [];
  let balance = currentBalanceSats;
  for (const tx of confirmed) {
    points.push([txTime(tx), balance / SATS]);
    balance -= txDelta(address, tx);
  }
  if (confirmed.length) points.push([txTime(confirmed[confirmed.length - 1]) - 1, balance / SATS]);
  return points.reverse();
}

// ---------- 全体 ----------

/**
 * @param {object} p
 * @param {string} p.address
 * @param {object} p.info      /address/:address の応答
 * @param {object[]} p.txs     /address/:address/txs/chain の応答を連結したもの
 * @param {object} p.priceIndex buildPriceIndex の戻り値
 * @param {number|null} p.startTs 省略時は取得できた最古の取引
 * @param {number} p.endTs
 */
export function analyze({ address, info, txs, priceIndex, startTs, endTs }) {
  const times = txs.map(txTime).filter((t) => t != null);
  const firstSeen = times.length ? Math.min(...times) : null;
  const lastSeen = times.length ? Math.max(...times) : null;
  const start = startTs ?? firstSeen ?? endTs;

  const priceFn = (ts) => priceAt(priceIndex, ts);
  const { receives, spends } = extractEvents(address, txs, priceFn, start, endTs);

  const prices = dailyPrices(priceIndex, start - DAY, endTs + DAY);
  const values = prices.map(([, p]) => p);
  const low = percentile(values, LOW_PRICE_PERCENTILE) ?? 0;
  const high = percentile(values, HIGH_PRICE_PERCENTILE) ?? Infinity;

  classifyEvents(receives, spends, low, high);
  const metrics = computeMetrics(receives, spends);
  const breakdown = computeScore(metrics);

  const chain = info?.chain_stats ?? {};
  const funded = chain.funded_txo_sum ?? 0;
  const spent = chain.spent_txo_sum ?? 0;

  return {
    address,
    start_ts: start,
    end_ts: endTs,
    stats: {
      total_received_btc: funded / SATS,
      total_spent_btc: spent / SATS,
      current_balance_btc: (funded - spent) / SATS,
      tx_count: chain.tx_count ?? 0,
      analyzed_tx_count: times.length,
      receive_count: receives.length,
      spend_count: spends.length,
      first_seen: firstSeen,
      last_seen: lastSeen,
    },
    receive_events: receives,
    spend_events: spends,
    metrics,
    score_breakdown: breakdown,
    smartness_score: breakdown.total,
    verdict: scoreToVerdict(breakdown.total),
    price_low_threshold: values.length ? low : null,
    price_high_threshold: values.length ? high : null,
    // チャート用。短い期間でも入出金の印が線に乗るよう、1時間〜1日の範囲で細かく刻む
    prices: dailyPrices(priceIndex, start - DAY, endTs, clamp(Math.round((endTs - start) / 1000), 3600, DAY)),
    balance: balanceSeries(address, txs, funded - spent),
  };
}
