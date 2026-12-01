// 日足の終値から「買い寄り・退避寄りの兆候」を作り、その兆候が過去に当たっていたかを検証する。
// DOM・ネットワーク非依存。配列はすべて日付昇順で、値が定まらない位置は null。

import { compareToBaseline } from './signals.js';

/** 検証を始めるまでに必要な日数。「過去の分布の中での位置」を出すのに1年分を使う。 */
export const WARMUP_DAYS = 365;
export const SIGNAL_HORIZONS = [30, 90];

export function sma(values, window) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i];
    if (i >= window) sum -= values[i - window];
    if (i >= window - 1) out[i] = sum / window;
  }
  return out;
}

/** Wilder の RSI。 */
export function rsi(values, period = 14) {
  const out = new Array(values.length).fill(null);
  let gain = 0;
  let loss = 0;
  for (let i = 1; i < values.length; i += 1) {
    const change = values[i] - values[i - 1];
    const up = Math.max(change, 0);
    const down = Math.max(-change, 0);
    if (i <= period) {
      gain += up / period;
      loss += down / period;
    } else {
      gain = (gain * (period - 1) + up) / period;
      loss = (loss * (period - 1) + down) / period;
    }
    if (i >= period) out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

/** 当日を含む直近 window 日の最大（pick = Math.min なら最小）。window に満たない序盤は、ある分だけで出す。 */
export function rolling(values, window, pick = Math.max) {
  return values.map((_, i) => pick(...values.slice(Math.max(0, i - window + 1), i + 1)));
}

/**
 * その日までの値の中で、当日の値が下から何割の位置にあるか（0〜1）。
 * 当日より後の値は使わないので、検証で未来の情報を覗かない。
 */
export function expandingRank(values, minHistory = WARMUP_DAYS) {
  const out = new Array(values.length).fill(null);
  const seen = [];
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    if (value == null) continue;
    if (seen.length >= minHistory) {
      let below = 0;
      for (const past of seen) if (past < value) below += 1;
      out[i] = below / seen.length;
    }
    seen.push(value);
  }
  return out;
}

/** 出来高の急増とみなす倍率（前日までの 20 日平均に対して）と、そのときの値動きの大きさ。 */
const VOLUME_SURGE = 2;
const SURGE_MOVE = 0.03;
/** 「強い勢い」とみなす 30 日間の騰落率。 */
const STRONG_MOVE_30 = 0.2;

/**
 * @param {number[]} closes  日足の終値
 * @param {number[]} [volumes] 日ごとの売買代金。無ければ出来高を使う兆候は点灯しない
 */
export function buildIndicators(closes, volumes = []) {
  const sma50 = sma(closes, 50);
  const sma200 = sma(closes, 200);
  const ratio200 = closes.map((close, i) => (sma200[i] ? close / sma200[i] : null));
  const high365 = rolling(closes, 365);
  const drawdown = closes.map((close, i) => close / high365[i] - 1);
  // 「更新」は前日までの 20 日と比べる
  const previousHigh20 = [null, ...rolling(closes, 20).slice(0, -1)];
  const previousLow20 = [null, ...rolling(closes, 20, Math.min).slice(0, -1)];
  const change = (days) => closes.map((close, i) => (i >= days ? close / closes[i - days] - 1 : null));
  const averageVolume = sma(volumes, 20);
  return {
    closes,
    change1: change(1),
    change30: change(30),
    change90: change(90),
    // 当日の売買代金が、前日までの 20 日平均の何倍か
    volumeRatio: closes.map((_, i) => (i >= 1 && averageVolume[i - 1] ? volumes[i] / averageVolume[i - 1] : null)),
    sma50,
    sma200,
    ratio200,
    ratioRank: expandingRank(ratio200),
    drawdown,
    drawdownRank: expandingRank(drawdown),
    rsi14: rsi(closes, 14),
    previousHigh20,
    previousLow20,
  };
}

/**
 * 兆候の定義。side が buy なら「その後に上がる」ほど、exit なら「その後に下がる」ほど当たり。
 * test は必要な指標がまだ無い日には false を返す。
 * fullDay の兆候は 1 日分の売買代金がそろわないと判定できないので、現在の状態は確定済みの前日で見る。
 */
export const SIGNALS = [
  {
    id: 'above_200',
    side: 'buy',
    label: '200日線の上にある',
    hint: '長期の上昇トレンド',
    test: (x, i) => x.sma200[i] != null && x.closes[i] > x.sma200[i],
  },
  {
    id: 'golden_cross',
    side: 'buy',
    label: '50日線が200日線の上（ゴールデンクロス中）',
    hint: '中期の勢いが長期を上回っている',
    test: (x, i) => x.sma200[i] != null && x.sma50[i] > x.sma200[i],
  },
  {
    id: 'breakout_up',
    side: 'buy',
    label: '20日高値を更新',
    hint: '直近の値幅を上に抜けた',
    test: (x, i) => i >= 20 && x.closes[i] > x.previousHigh20[i],
  },
  {
    id: 'momentum_30_up',
    side: 'buy',
    label: '30日で20%以上の上昇',
    hint: '強い上昇の勢い',
    test: (x, i) => x.change30[i] != null && x.change30[i] >= STRONG_MOVE_30,
  },
  {
    id: 'momentum_90_up',
    side: 'buy',
    label: '90日前より高い',
    hint: '3か月の流れが上向き',
    test: (x, i) => x.change90[i] != null && x.change90[i] > 0,
  },
  {
    id: 'volume_up',
    side: 'buy',
    label: '出来高を伴う上昇',
    hint: '売買代金が20日平均の2倍超で、前日比3%以上の上昇',
    fullDay: true,
    test: (x, i) => x.volumeRatio[i] != null && x.volumeRatio[i] > VOLUME_SURGE && x.change1[i] >= SURGE_MOVE,
  },
  {
    id: 'cheap',
    side: 'buy',
    label: '200日線に対して割安（過去の下位20%）',
    hint: '長期平均からの下振れが大きい',
    test: (x, i) => x.ratioRank[i] != null && x.ratioRank[i] <= 0.2,
  },
  {
    id: 'deep_drawdown',
    side: 'buy',
    label: '1年高値からの下落が深い（過去の下位20%）',
    hint: '大きく売られたあとの水準',
    test: (x, i) => x.drawdownRank[i] != null && x.drawdownRank[i] <= 0.2,
  },
  {
    id: 'oversold',
    side: 'buy',
    label: '売られすぎ（RSI 30未満）',
    hint: '短期的に下げが続いた',
    test: (x, i) => x.rsi14[i] != null && x.rsi14[i] < 30,
  },
  {
    id: 'below_200',
    side: 'exit',
    label: '200日線の下にある',
    hint: '長期の下降トレンド',
    test: (x, i) => x.sma200[i] != null && x.closes[i] < x.sma200[i],
  },
  {
    id: 'dead_cross',
    side: 'exit',
    label: '50日線が200日線の下（デッドクロス中）',
    hint: '中期の勢いが長期を下回っている',
    test: (x, i) => x.sma200[i] != null && x.sma50[i] < x.sma200[i],
  },
  {
    id: 'breakdown',
    side: 'exit',
    label: '20日安値を更新',
    hint: '直近の値幅を下に抜けた',
    test: (x, i) => i >= 20 && x.closes[i] < x.previousLow20[i],
  },
  {
    id: 'momentum_30_down',
    side: 'exit',
    label: '30日で20%以上の下落',
    hint: '強い下落の勢い',
    test: (x, i) => x.change30[i] != null && x.change30[i] <= -STRONG_MOVE_30,
  },
  {
    id: 'momentum_90_down',
    side: 'exit',
    label: '90日前より安い',
    hint: '3か月の流れが下向き',
    test: (x, i) => x.change90[i] != null && x.change90[i] < 0,
  },
  {
    id: 'volume_down',
    side: 'exit',
    label: '出来高を伴う下落',
    hint: '売買代金が20日平均の2倍超で、前日比3%以上の下落',
    fullDay: true,
    test: (x, i) => x.volumeRatio[i] != null && x.volumeRatio[i] > VOLUME_SURGE && x.change1[i] <= -SURGE_MOVE,
  },
  {
    id: 'overheated',
    side: 'exit',
    label: '200日線に対して過熱（過去の上位20%）',
    hint: '長期平均からの上振れが大きい',
    test: (x, i) => x.ratioRank[i] != null && x.ratioRank[i] >= 0.8,
  },
  {
    id: 'overbought',
    side: 'exit',
    label: '買われすぎ（RSI 70超）',
    hint: '短期的に上げが続いた',
    test: (x, i) => x.rsi14[i] != null && x.rsi14[i] > 70,
  },
];

/**
 * 終値の系列について、各兆候の現在の点灯状況と過去の実績を出す。
 * 実績は「その兆候が出ていた日」の horizon 日後の騰落率を、全日の平均と比べたもの。
 *
 * @param {number[]} closes 日足の終値（最後の要素が最新。当日の途中経過でもよい）
 * @param {{volumes?: number[], horizons?: number[]}} [options] volumes は closes と同じ並びの売買代金
 * @returns {{indicators, firstIndex, signals: {id, side, label, hint, active, streak, days, stats}[]}}
 *   asOf は現在の状態を見た日の位置、streak はその状態（点灯または消灯）が続いている日数
 */
export function evaluateSignals(closes, { volumes = [], horizons = SIGNAL_HORIZONS } = {}) {
  const indicators = buildIndicators(closes, volumes);
  const last = closes.length - 1;
  // 過去の分布を使う指標が出そろう位置から検証する
  const firstIndex = Math.min(WARMUP_DAYS + 200, Math.max(0, last));

  const signals = SIGNALS.map((signal) => {
    const on = closes.map((_, i) => signal.test(indicators, i));
    // 現在の状態を見る日。途中経過の当日では判定できない兆候は、確定済みの前日
    const asOf = signal.fullDay ? Math.max(0, last - 1) : last;
    // その状態（点灯 or 消灯）が何日続いているか
    let streak = 0;
    while (streak <= asOf && on[asOf - streak] === on[asOf]) streak += 1;

    const stats = horizons.map((horizon) => {
      const baseline = [];
      for (let i = firstIndex; i + horizon <= last; i += 1) baseline.push(closes[i + horizon] / closes[i] - 1);
      const indexes = [];
      for (let i = firstIndex; i + horizon <= last; i += 1) if (on[i]) indexes.push(i - firstIndex);
      return compareToBaseline(baseline, indexes, horizon);
    });
    return {
      id: signal.id,
      side: signal.side,
      label: signal.label,
      hint: signal.hint,
      active: on[asOf] === true,
      asOf,
      fullDay: signal.fullDay === true,
      streak,
      days: on.slice(firstIndex).filter(Boolean).length,
      stats,
    };
  });
  return { indicators, firstIndex, signals };
}

// ---------- 退避ルールの検証 ----------

/** 売買1回あたりの手数料の想定（0.1%）。 */
export const RULE_FEE = 0.001;

/**
 * 保有・退避を機械的に切り替えるルール。held(x) は各日の終値時点で「保有しているべきか」を返す。
 * どれも当日までの値だけで決まる。
 */
export const RULES = [
  { id: 'hold', label: 'ずっと保有（比較用）', held: (x) => x.closes.map(() => true) },
  {
    id: 'above_200',
    label: '終値が200日線の上にある間だけ保有',
    held: (x) => x.closes.map((close, i) => x.sma200[i] != null && close > x.sma200[i]),
  },
  {
    id: 'golden_cross',
    label: '50日線が200日線の上にある間だけ保有',
    held: (x) => x.closes.map((_, i) => x.sma200[i] != null && x.sma50[i] > x.sma200[i]),
  },
  {
    id: 'channel',
    label: '20日高値の更新で買い、20日安値の更新で退避',
    held: (x) => {
      let holding = false;
      return x.closes.map((close, i) => {
        if (i >= 20 && close > x.previousHigh20[i]) holding = true;
        else if (i >= 20 && close < x.previousLow20[i]) holding = false;
        return holding;
      });
    },
  },
];

/**
 * ルールどおりに売買していた場合の成績。
 * 終値で判断し、その終値で売買できたと仮定する（翌日の値動きから反映）。税金は含めない。
 *
 * @param {number[]} closes
 * @param {boolean[]} held   各日の終値時点で保有しているか
 * @param {number} firstIndex 検証を始める位置
 * @returns {{multiple, annualReturn, maxDrawdown, exposure, switches, equity: number[]}}
 *   equity[i] は firstIndex + i 日目の資産（開始時 1）
 */
export function backtestRule(closes, held, firstIndex, fee = RULE_FEE) {
  const last = closes.length - 1;
  const equity = [1];
  let value = 1;
  let peak = 1;
  let maxDrawdown = 0;
  let switches = 0;
  let heldDays = 0;
  for (let i = firstIndex; i < last; i += 1) {
    // 前日と保有状態が変わった日に売買が発生する。開始日に保有していれば最初の買いも数える
    if (held[i] !== (i > firstIndex ? held[i - 1] : false)) {
      switches += 1;
      value *= 1 - fee;
    }
    if (held[i]) {
      value *= closes[i + 1] / closes[i];
      heldDays += 1;
    }
    peak = Math.max(peak, value);
    maxDrawdown = Math.min(maxDrawdown, value / peak - 1);
    equity.push(value);
  }
  const days = last - firstIndex;
  return {
    multiple: value,
    annualReturn: days > 0 ? value ** (365 / days) - 1 : 0,
    maxDrawdown,
    exposure: days > 0 ? heldDays / days : 0,
    switches,
    equity,
  };
}

/**
 * 各ルールの成績と現在の状態。
 * @returns {{firstIndex, rules: {id, label, heldNow, streak, held, multiple, annualReturn, maxDrawdown, exposure, switches, equity}[]}}
 *   held は各日の終値時点で保有しているか
 *   streak は現在の状態（保有または退避）が続いている日数
 */
export function evaluateRules(closes) {
  const indicators = buildIndicators(closes);
  const last = closes.length - 1;
  // 200日線が出そろってから始める
  const firstIndex = Math.min(200, Math.max(0, last));
  const rules = RULES.map((rule) => {
    const held = rule.held(indicators);
    let streak = 0;
    while (streak <= last && held[last - streak] === held[last]) streak += 1;
    return { id: rule.id, label: rule.label, heldNow: held[last], streak, held, ...backtestRule(closes, held, firstIndex) };
  });
  return { firstIndex, rules };
}

/**
 * 各ルールが切り替わる価格水準。当日の終値がこの水準を越えると、いまの状態（保有／退避）が反対に変わる。
 * 移動平均には当日の終値自身も含まれるので、それを織り込んで解いた値を返す。
 *
 * @param {number[]} closes 最後の要素が当日（途中経過でもよい）
 * @param {{id: string, heldNow: boolean, held: boolean[]}[]} rules evaluateRules の結果
 * @returns {Object<string, {level: number, crossing: 'above'|'below'}|null>}
 *   crossing が above なら「終値が level を上回ると切り替わる」。level が 0 以下なら、どんな終値でも
 *   切り替わらない。履歴が足りず計算できないときは null
 */
export function ruleTriggers(closes, rules) {
  const last = closes.length - 1;
  const sumBefore = (count) => closes.slice(last - count, last).reduce((a, b) => a + b, 0);
  const triggers = {};
  for (const rule of rules) {
    let level = null;
    if (rule.id === 'above_200' && last >= 199) {
      // close > (S199 + close) / 200  ⟺  close > S199 / 199
      level = sumBefore(199) / 199;
    } else if (rule.id === 'golden_cross' && last >= 199) {
      // (S49 + close) / 50 > (S199 + close) / 200  ⟺  close > (S199 − 4·S49) / 3
      level = (sumBefore(199) - 4 * sumBefore(49)) / 3;
    } else if (rule.id === 'channel' && last >= 20) {
      const window = closes.slice(last - 20, last);
      const high = Math.max(...window);
      const low = Math.min(...window);
      // このルールは前日の状態を引き継ぐ: 高値を上回れば保有、安値を下回れば退避、その間なら前日のまま。
      // だから当日すでに切り替わっている場合は、越えたばかりの線に戻るだけで元の状態に戻る
      const flippedToday = rule.held[last - 1] !== rule.heldNow;
      level = rule.heldNow === flippedToday ? high : low;
    }
    // 保有中は下回ると退避、退避中は上回ると保有
    triggers[rule.id] = level != null ? { level, crossing: rule.heldNow ? 'below' : 'above' } : null;
  }
  return triggers;
}
