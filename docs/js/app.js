import { api, EXPLORER, fetchAddressTxs } from './api.js';
import { analyze, BEHAVIOR_LABELS, priceAt, txDelta, WEIGHTS } from './analyzer.js';
import { formatDate, renderChart } from './chart.js';
import { evaluateRules, evaluateSignals, RULE_FEE, ruleTriggers, SIGNAL_HORIZONS } from './indicators.js';
import { ASSETS, DATA_TTL_MS, getPriceIndex, loadDailySeries, SOURCE_NOTE } from './market.js';
import { holdingsCost, judgeTiming, MIN_FLOW_SATS, MIN_SAMPLE_DAYS, netFlowSince, timingReport, trackRecord, VERDICT_LABELS } from './signals.js';
import {
  CATEGORY_LABELS,
  describeTx,
  FLOW_LABELS,
  flowDirection,
  formatAge,
  isValidAddress,
  KIND_LABELS,
  KNOWN_WHALES,
  pickWhales,
  SATS,
} from './whales.js';

// ---------- 共通ユーティリティ ----------

const $ = (selector) => document.querySelector(selector);

/** DOM 要素を作る。文字列は必ずテキストノードになるので API 由来の値をそのまま渡してよい。 */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat().filter((child) => child != null && child !== false));
  return el;
}

const store = {
  get(key, fallback) {
    try {
      return JSON.parse(localStorage.getItem(`whale.${key}`)) ?? fallback;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(`whale.${key}`, JSON.stringify(value));
    } catch {
      // 保存できない環境（プライベートモードなど）でも表示は続ける
    }
  },
};

const number = (value, digits = 0) =>
  value.toLocaleString('ja-JP', { minimumFractionDigits: digits, maximumFractionDigits: digits });
const btc = (sats, digits = Math.abs(sats) > 0 && Math.abs(sats) < SATS ? 4 : 2) => `${number(sats / SATS, digits)} BTC`;
const signedBtc = (sats) => `${sats > 0 ? '+' : sats < 0 ? '−' : ''}${btc(Math.abs(sats))}`;
const pct = (value) => `${number(value * 100, 1)}%`;
const signedPct = (value) => `${value > 0 ? '+' : value < 0 ? '−' : ''}${number(Math.abs(value) * 100, 1)}%`;
const signClass = (value) => (value > 0 ? 'pos' : value < 0 ? 'neg' : 'muted');
const localTime = (ts) =>
  new Date(ts * 1000).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
function usd(value) {
  if (value == null) return '—';
  const abs = Math.abs(value);
  if (abs >= 1e9) return `$${number(value / 1e9, 2)}B`;
  if (abs >= 1e6) return `$${number(value / 1e6, 1)}M`;
  return `$${number(value, abs < 10 ? 2 : 0)}`;
}
const yen = (value) => `¥${number(value, value < 100 ? 2 : 0)}`;
/** 軸の目盛り用の短い円表記（例: ¥978万、¥1.2億）。 */
function yenShort(value) {
  if (value >= 1e8) return `¥${number(value / 1e8, 2)}億`;
  if (value >= 1e4) return `¥${number(value / 1e4, value < 1e6 ? 1 : 0)}万`;
  return yen(value);
}
const clock = (ts) => new Date(ts * 1000).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
const dateTime = (ts) => `${formatDate(ts)} ${new Date(ts * 1000).toISOString().slice(11, 16)}`;
function ago(ts) {
  const seconds = Math.max(0, Date.now() / 1000 - ts);
  if (seconds < 90) return 'たった今';
  if (seconds < 3600) return `${Math.round(seconds / 60)}分前`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}時間前`;
  return `${Math.round(seconds / 86400)}日前`;
}
const shortAddress = (address) => (address.length > 20 ? `${address.slice(0, 8)}…${address.slice(-6)}` : address);
const errorText = (err) => (err?.status === 400 ? 'アドレスが正しくありません' : err?.message || '取得に失敗しました');

function setStatus(el, text, isError = false) {
  el.textContent = text;
  el.classList.toggle('error', isError);
}

// ---------- ウォッチリスト（ラベルの元データ） ----------

const FLOW_CACHE_VERSION = 4; // 保存形式を変えたら上げる

/** 保存してある入出金のうち、いまの形式のものだけを読み込む。古い形式は捨てて取り直す。 */
function loadFlowCache() {
  const saved = store.get('flows', {});
  return Object.fromEntries(
    Object.entries(saved ?? {}).filter(([, flow]) => flow?.version === FLOW_CACHE_VERSION && Array.isArray(flow.items)),
  );
}

const watch = {
  custom: store.get('custom', []),
  hidden: store.get('hidden', []),
  snapshots: store.get('snapshots', {}),
  changes: store.get('changes', {}),
  flows: loadFlowCache(), // address -> {version, txCount, items: [[ts, delta]], coveredSince}
  rows: new Map(),
  loadedAt: 0,
  loading: false,
};

const watchlist = () => [
  ...KNOWN_WHALES.filter((w) => !watch.hidden.includes(w.address)),
  ...watch.custom.map((w) => ({ ...w, custom: true })),
];
const watchEntry = (address) => watchlist().find((w) => w.address === address);
const labelOf = (address) => watchEntry(address)?.label ?? null;
const categoryOf = (address) => {
  const entry = watchEntry(address);
  return entry ? (entry.category ?? 'other') : null;
};

function addressLink(address) {
  if (!isValidAddress(address)) return h('span', { class: 'addr muted' }, address);
  const label = labelOf(address);
  return h(
    'span',
    { class: 'party' },
    label && h('span', { class: 'label-chip' }, label),
    h('a', { class: 'addr', href: `#/analyze?address=${address}`, title: `${address} を分析` }, shortAddress(address)),
  );
}

// ---------- ヘッダーの価格・ブロック表示 ----------

let priceUsd = null;
let tip = null;

function renderTicker() {
  $('#ticker').replaceChildren(
    ...(priceUsd ? ['BTC ', h('b', {}, usd(priceUsd))] : []),
    ...(tip ? [' ・ ブロック ', h('b', {}, number(tip.height)), `（${ago(tip.timestamp)}）`] : []),
  );
}

async function refreshPrice() {
  try {
    priceUsd = (await api('/v1/prices')).USD;
    renderTicker();
    scheduleFeedRender();
  } catch {
    // 価格が取れなくても BTC 建ての表示は続ける
  }
}

// ---------- 大口送金フィード ----------

const KEEP_SATS = 50 * SATS; // しきい値の選択肢の最小値。これ未満は保持しない
const BLOCKS_PER_LOAD = 6;
const MAX_BLOCKS = 72;
const POLL_MS = 30_000;

const feed = {
  blocks: new Map(), // height -> {height, id, timestamp, txCount, pool, whales}
  threshold: store.get('threshold', 100),
  netOnly: store.get('netOnly', true),
  notify: store.get('notify', false),
  tipHash: null,
  floor: null, // この高さ以上のブロックは読み込んでおく
  seenTip: null, // 最後まで読み込めた確認の時点での最新の高さ。初回の読み込みが済むまでは null
  unannounced: new Set(), // 新着として通知する予定のブロックの id。読み込みが途中で失敗しても次の確認まで持ち越す
  busy: false,
  renderQueued: false,
};

async function loadBlocks(metas) {
  for (const meta of metas) {
    if (feed.blocks.get(meta.height)?.id === meta.id) continue;
    const summary = await api(`/v1/block/${meta.id}/summary`);
    feed.blocks.set(meta.height, {
      height: meta.height,
      id: meta.id,
      timestamp: meta.timestamp,
      txCount: meta.tx_count,
      pool: meta.extras?.pool?.name ?? null,
      whales: pickWhales(summary, KEEP_SATS),
    });
    const heights = [...feed.blocks.keys()].sort((a, b) => b - a);
    for (const stale of heights.slice(MAX_BLOCKS)) feed.blocks.delete(stale);
    scheduleFeedRender();
  }
}

async function pollTip() {
  if (feed.busy) return;
  feed.busy = true;
  try {
    const hash = await api('/blocks/tip/hash', { text: true });
    if (hash !== feed.tipHash) {
      const latest = await api('/v1/blocks');
      const initial = feed.floor == null;
      const loadedTip = feed.blocks.size ? Math.max(...feed.blocks.keys()) : null;
      // 長く止まっていて、一覧に載っている範囲より古い側に穴が空いたら、古い分は捨てて連続した範囲だけにする
      const gap = loadedTip != null && latest[latest.length - 1].height > loadedTip + 1;
      if (gap) {
        feed.blocks.clear();
        scheduleFeedRender();
      }
      // floor = ここより新しいブロックはすべて読んでおく、という下限
      if (initial || gap) feed.floor = latest[0].height - BLOCKS_PER_LOAD + 1;
      const first = feed.blocks.size === 0;
      // まだ読めていないブロック（前回失敗した分を含む）と、同じ高さで入れ替わったブロックを読む
      const fresh = latest.filter((b) => b.height >= feed.floor && feed.blocks.get(b.height)?.id !== b.id);
      // 新着として通知するのは、前回までに確認した最新より新しいブロックと、同じ高さで入れ替わったブロック。
      // 初回の読み込みや、読み直した古いブロックは含めない
      if (feed.seenTip != null) {
        for (const b of fresh) if (b.height > feed.seenTip || feed.blocks.has(b.height)) feed.unannounced.add(b.id);
      }
      tip = latest[0];
      renderTicker();
      setStatus($('#whale-status'), first ? '直近のブロックを読み込み中…' : '新しいブロックを読み込み中…');
      await loadBlocks(fresh);
      // ブロック一覧は最新ハッシュより数秒遅れて更新されることがある。
      // 一覧にまだ載っていなければ「確認済み」にせず、次の確認で取り直す
      if (latest[0].id === hash) feed.tipHash = hash;
      // ここまで来たら floor 以上はすべて読めている。前回の確認が途中で失敗していた分も、まとめて通知する
      feed.seenTip = latest[0].height;
      const arrived = [...feed.blocks.values()].filter((b) => feed.unannounced.has(b.id)).sort((x, y) => y.height - x.height);
      feed.unannounced.clear();
      if (arrived.length) {
        announce(arrived);
        if (currentView === 'watch') refreshWatch();
      }
    }
    setStatus($('#whale-status'), `監視中（${clock(Date.now() / 1000)} 確認）`);
  } catch (err) {
    setStatus($('#whale-status'), `${errorText(err)}。30秒後に再試行します`, true);
  } finally {
    feed.busy = false;
    renderTicker();
  }
}

async function loadOlder() {
  const button = $('#load-older');
  if (!feed.blocks.size) return;
  feed.loadingOlder = true;
  button.disabled = true;
  try {
    const oldest = Math.min(...feed.blocks.keys());
    const metas = await api(`/v1/blocks/${oldest - 1}`);
    const older = metas.slice(0, Math.min(BLOCKS_PER_LOAD, MAX_BLOCKS - feed.blocks.size));
    if (older.length) feed.floor = Math.min(feed.floor, older[older.length - 1].height);
    await loadBlocks(older);
  } catch (err) {
    setStatus($('#whale-status'), errorText(err), true);
  } finally {
    feed.loadingOlder = false;
    scheduleFeedRender();
  }
}

function announce(metas) {
  const threshold = feed.threshold * SATS;
  // 通知は内訳の取得を待たずに出すので、出力合計で判定する
  const found = metas.flatMap((m) => feed.blocks.get(m.height)?.whales ?? []).filter((tx) => tx.value >= threshold);
  if (!found.length || !feed.notify || !document.hidden || Notification.permission !== 'granted') return;
  const largest = found.reduce((a, b) => (a.value > b.value ? a : b));
  new Notification(`🐋 大口送金 ${found.length} 件`, {
    body: `最大 ${btc(largest.value)}（ブロック ${number(metas[0].height)}）`,
    tag: 'whale',
  });
}

function loadDetail(tx) {
  if (tx.detail || tx.pending || tx.failed) return;
  tx.pending = true;
  api(`/tx/${tx.txid}`)
    .then((raw) => {
      tx.detail = describeTx(raw);
      tx.flow = flowDirection(tx.detail, categoryOf);
    })
    .catch(() => {
      tx.failed = true;
    })
    .finally(() => {
      tx.pending = false;
      scheduleFeedRender();
    });
}

let feedPrices = null;

/** 動いたコインがいつからそこにあったか（最大の入力が作られた時刻）を調べる。 */
function loadSource(tx) {
  const input = tx.detail?.mainInput;
  if (!input || tx.source || tx.sourcePending) return;
  tx.sourcePending = true;
  api(`/tx/${input.txid}/status`)
    .then((status) => {
      tx.source = { ts: status.block_time ?? null };
      // 取得時の価格を出すための価格履歴。一定時間ごとに取り直される
      getPriceIndex()
        .then((index) => {
          if (feedPrices === index) return;
          feedPrices = index;
          scheduleFeedRender();
        })
        .catch(() => {});
    })
    .catch(() => {
      tx.source = { ts: null };
    })
    .finally(() => {
      tx.sourcePending = false;
      scheduleFeedRender();
    });
}

const YEAR_DAYS = 365;
/** 送金時点でのコインの保有日数。まだ分からなければ null。 */
const coinAgeDays = (tx, block) => (tx.source?.ts ? Math.max(0, (block.timestamp - tx.source.ts) / 86400) : null);

function scheduleFeedRender() {
  if (feed.renderQueued) return;
  feed.renderQueued = true;
  requestAnimationFrame(() => {
    feed.renderQueued = false;
    if (currentView === 'whales') renderFeed();
  });
}

/** しきい値以上の候補。netOnly のときは内訳が分かるまで判定できないので pending に分ける。 */
function selectWhales(block) {
  const threshold = feed.threshold * SATS;
  const candidates = block.whales.filter((tx) => tx.value >= threshold);
  candidates.forEach(loadDetail);
  const shown = feed.netOnly
    ? candidates
        .filter((tx) => tx.failed || tx.detail?.moved >= threshold)
        .sort((a, b) => (b.detail?.moved ?? b.value) - (a.detail?.moved ?? a.value))
    : candidates;
  shown.forEach(loadSource);
  return {
    shown,
    pending: feed.netOnly ? candidates.filter((tx) => !tx.detail && !tx.failed).length : 0,
  };
}

function coinAgeCell(tx, block) {
  const age = coinAgeDays(tx, block);
  if (age == null) return h('span', { class: 'muted' }, tx.sourcePending ? '…' : '—');
  const then = feedPrices && priceAt(feedPrices, tx.source.ts);
  // 価格履歴より新しいブロックは、いまの価格で評価する
  const lastPriceTime = feedPrices?.times[feedPrices.times.length - 1];
  const now = feedPrices && (block.timestamp > lastPriceTime && priceUsd ? priceUsd : priceAt(feedPrices, block.timestamp));
  const share = tx.detail.mainInput.share;
  return [
    h('span', { class: age >= YEAR_DAYS ? 'chip chip-strong' : null }, formatAge(age)),
    // 置かれてすぐのコインは値動きがほぼ無く、情報にならないので出さない
    age >= 30 && then && now && h('span', { class: 'sub' }, `${usd(then)} で取得 `, h('span', { class: signClass(now / then - 1) }, signedPct(now / then - 1))),
    share < 0.9 && h('span', { class: 'sub' }, `最大の入力（全体の ${number(share * 100, 0)}%）`),
  ];
}

function whaleRow(tx, block) {
  const detail = tx.detail;
  const watched = detail && [...detail.senders, ...detail.receivers].some((address) => labelOf(address));
  const more = (count, shown) => (count > shown ? h('span', { class: 'muted' }, `ほか ${number(count - shown)} 件`) : null);
  const flow = detail
    ? h(
        'div',
        { class: 'flow' },
        detail.from.map(({ address }) => addressLink(address)),
        more(detail.fromCount, detail.from.length),
        h('span', { class: 'arrow' }, '→'),
        detail.to.length
          ? detail.to.map(({ address, value }) =>
              h('span', { class: 'party' }, addressLink(address), h('span', { class: 'muted' }, btc(value))),
            )
          : h('span', { class: 'muted' }, '送金元と同じアドレス'),
        more(detail.toCount, detail.to.length),
      )
    : h('span', { class: 'muted' }, tx.failed ? '詳細を取得できませんでした' : tx.pending ? '詳細を取得中…' : '—');

  return h(
    'tr',
    { class: watched ? 'watched' : null },
    h('td', { class: 'num' }, h('b', {}, btc(tx.value)), priceUsd && h('span', { class: 'sub' }, usd((tx.value / SATS) * priceUsd))),
    h('td', { class: 'num' }, detail ? btc(detail.moved) : '—'),
    h(
      'td',
      {},
      detail ? h('span', { class: 'chip' }, KIND_LABELS[detail.kind]) : '',
      tx.flow && h('span', { class: 'chip chip-strong' }, FLOW_LABELS[tx.flow]),
    ),
    h('td', {}, detail ? coinAgeCell(tx, block) : ''),
    h('td', {}, flow),
    h('td', {}, h('a', { href: `${EXPLORER}/tx/${tx.txid}`, target: '_blank', rel: 'noopener' }, `${tx.txid.slice(0, 8)}…`)),
  );
}

function renderFeed() {
  const blocks = [...feed.blocks.values()].sort((a, b) => b.height - a.height);
  // 上限まで読んだら、それ以上は読めない。古い分を捨てたあとはまた読める
  $('#load-older').disabled = feed.loadingOlder === true || blocks.length === 0 || blocks.length >= MAX_BLOCKS;
  const selected = new Map(blocks.map((block) => [block.height, selectWhales(block)]));
  const all = blocks.flatMap((block) => selected.get(block.height).shown);
  const amount = (tx) => tx.detail?.moved ?? tx.value;
  const totalMoved = all.reduce((acc, tx) => acc + amount(tx), 0);
  const largest = all.reduce((a, b) => (a && amount(a) >= amount(b) ? a : b), null);
  const blockOf = new Map(blocks.flatMap((block) => selected.get(block.height).shown.map((tx) => [tx, block])));
  // 保有期間が分かるのは最大の入力だけなので、その入力が占める分だけを数える
  const oldCoins = all
    .filter((tx) => coinAgeDays(tx, blockOf.get(tx)) >= YEAR_DAYS)
    .reduce((acc, tx) => acc + amount(tx) * Math.min(1, tx.detail.mainInput.share), 0);

  const tile = (key, value, sub) =>
    h('div', { class: 'tile' }, h('div', { class: 'k' }, key), h('div', { class: 'v' }, value), h('div', { class: 's' }, sub ?? ' '));
  $('#whale-tiles').replaceChildren(
    tile('BTC 価格', usd(priceUsd)),
    tile(`大口送金（直近 ${blocks.length} ブロック）`, `${number(all.length)} 件`, `${feed.netOnly ? '実質移動' : '出力合計'} ${number(feed.threshold)} BTC 以上`),
    tile('実質移動の合計', btc(totalMoved, 0), priceUsd && usd((totalMoved / SATS) * priceUsd)),
    tile('最大の送金', largest ? btc(amount(largest), 0) : '—', largest && priceUsd && usd((amount(largest) / SATS) * priceUsd)),
    tile('1年以上動いていなかったコイン', btc(oldCoins, 0), '最大の入力が該当する分のみ'),
  );

  $('#whale-feed').replaceChildren(
    ...blocks.map((block) => {
      const { shown: whales, pending } = selected.get(block.height);
      return h(
        'div',
        { class: 'block' },
        h(
          'div',
          { class: 'block-head' },
          h('span', {}, 'ブロック ', h('a', { href: `${EXPLORER}/block/${block.id}`, target: '_blank', rel: 'noopener' }, h('b', {}, number(block.height)))),
          h('span', {}, `${localTime(block.timestamp)}（${ago(block.timestamp)}）`),
          block.pool && h('span', {}, block.pool),
          h('span', {}, `大口 ${whales.length} 件 / 全 ${number(block.txCount)} 取引${pending ? `（${pending} 件を判定中…）` : ''}`),
        ),
        whales.length
          ? h(
              'div',
              { class: 'scroll' },
              h(
                'table',
                {},
                h(
                  'thead',
                  {},
                  h('tr', {}, h('th', { class: 'num' }, '出力合計'), h('th', { class: 'num' }, '実質移動'), h('th', {}, '種別'), h('th', {}, '保有期間'), h('th', {}, '送金元 → 送金先'), h('th', {}, 'Tx')),
                ),
                h('tbody', {}, whales.map((tx) => whaleRow(tx, block))),
              ),
            )
          : h('div', { class: 'empty' }, pending ? '内訳を確認中…' : 'しきい値以上の送金はありません'),
      );
    }),
  );
}

function initWhales() {
  const threshold = $('#threshold');
  threshold.value = String(feed.threshold);
  threshold.addEventListener('change', () => {
    feed.threshold = Number(threshold.value);
    store.set('threshold', feed.threshold);
    renderFeed();
  });

  const netOnly = $('#net-only');
  netOnly.checked = feed.netOnly;
  netOnly.addEventListener('change', () => {
    feed.netOnly = netOnly.checked;
    store.set('netOnly', feed.netOnly);
    renderFeed();
  });

  const notify = $('#notify');
  const canNotify = 'Notification' in window;
  notify.disabled = !canNotify;
  notify.checked = canNotify && feed.notify && Notification.permission === 'granted';
  notify.addEventListener('change', async () => {
    if (notify.checked && (await Notification.requestPermission()) !== 'granted') {
      notify.checked = false;
      setStatus($('#whale-status'), 'ブラウザの設定で通知が許可されていません', true);
    }
    feed.notify = notify.checked;
    store.set('notify', feed.notify);
  });

  $('#load-older').addEventListener('click', loadOlder);
  pollTip();
  setInterval(pollTip, POLL_MS);
  refreshPrice();
  setInterval(refreshPrice, 60_000);
}

// ---------- ウォッチリスト画面 ----------

async function refreshWatch() {
  if (watch.loading) return;
  watch.loading = true;
  $('#watch-refresh').disabled = true;
  setStatus($('#watch-status'), '残高を取得中…');
  let failed = 0;
  await Promise.all(
    watchlist().map(async ({ address }) => {
      try {
        const info = await api(`/address/${address}`);
        const balance = info.chain_stats.funded_txo_sum - info.chain_stats.spent_txo_sum;
        const now = Math.floor(Date.now() / 1000);
        const previous = watch.snapshots[address];
        // 少額の送り付けで、前に検知した大きな動きの表示を上書きしない
        if (previous && Math.abs(balance - previous.balance) >= MIN_FLOW_SATS) {
          watch.changes[address] = { delta: balance - previous.balance, at: now };
        }
        watch.snapshots[address] = { balance, at: now };
        watch.rows.set(address, {
          balance,
          txCount: info.chain_stats.tx_count,
          pending: info.mempool_stats.funded_txo_sum - info.mempool_stats.spent_txo_sum,
          pendingCount: info.mempool_stats.tx_count,
        });
        renderWatch();
        await loadRecentFlows(address, info.chain_stats.tx_count).catch(() => {
          watch.rows.get(address).flowError = true;
        });
      } catch (err) {
        failed += 1;
        watch.rows.set(address, { error: errorText(err) });
      }
      renderWatch();
    }),
  );
  store.set('snapshots', watch.snapshots);
  store.set('changes', watch.changes);
  store.set('flows', watch.flows);
  watch.loadedAt = Date.now();
  watch.loading = false;
  $('#watch-refresh').disabled = false;
  setStatus($('#watch-status'), failed ? `${failed} 件を取得できませんでした` : `${clock(Date.now() / 1000)} 更新`, failed > 0);
}

const FLOW_WINDOW_DAYS = 30;
const FLOW_MAX_TXS = 200;

/** 直近 30 日の入出金を取得する。取引数が前回と同じなら取得済みのものを使う。 */
async function loadRecentFlows(address, txCount) {
  const now = Math.floor(Date.now() / 1000);
  const cached = watch.flows[address];
  if (cached?.txCount === txCount) {
    // 新しい取引は無いので、取得済みの入出金がいまの時点でも正しい
    cached.at = now;
    return;
  }
  const since = now - FLOW_WINDOW_DAYS * 86400;
  const { txs, truncated } = await fetchAddressTxs(address, { maxTxs: FLOW_MAX_TXS, startTs: since });
  const times = txs.map((tx) => tx.status.block_time);
  watch.flows[address] = {
    version: FLOW_CACHE_VERSION,
    txCount,
    at: now, // この時点まで確認済み
    items: txs.map((tx) => [tx.status.block_time, txDelta(address, tx)]).filter(([ts, delta]) => ts >= since && delta !== 0),
    // 取引が多すぎて 30 日分に届かなかった場合、どこまで取得できたか
    coveredSince: truncated ? Math.min(...times) : null,
  };
}

/**
 * 最後に確認した時点からさかのぼって days 日の純増減。
 * 確認したあとの取引は知らないので、「いま」ではなく確認時点を基準にする。
 * 取得できていない期間が含まれるときは partial を立てる。
 */
function recentFlow(address, days) {
  const flow = watch.flows[address];
  if (!flow) return null;
  const since = flow.at - days * 86400;
  return { sats: netFlowSince(flow.items, since), partial: flow.coveredSince != null && flow.coveredSince > since };
}

function removeFromWatch(entry) {
  if (entry.custom) {
    watch.custom = watch.custom.filter((w) => w.address !== entry.address);
    store.set('custom', watch.custom);
  } else {
    watch.hidden.push(entry.address);
    store.set('hidden', watch.hidden);
  }
  renderWatch();
}

function renderWatch() {
  const entries = watchlist().sort(
    (a, b) => (watch.rows.get(b.address)?.balance ?? -1) - (watch.rows.get(a.address)?.balance ?? -1),
  );
  const flowCell = (address, days) => {
    const flow = recentFlow(address, days);
    if (!flow) {
      const data = watch.rows.get(address);
      return h('td', { class: 'num muted' }, data?.error ? '' : data?.flowError ? '取得できず' : '…');
    }
    return h(
      'td',
      { class: 'num' },
      flowSpan(flow.sats),
      flow.partial && h('span', { class: 'sub', title: '取引が多く、この期間の一部しか取得できていません' }, '一部のみ'),
    );
  };
  const row = (entry) => {
    const data = watch.rows.get(entry.address);
    const change = watch.changes[entry.address];
    const flows = watch.flows[entry.address];
    const moves = flows?.items.filter(([, delta]) => Math.abs(delta) >= MIN_FLOW_SATS) ?? [];
    const lastTs = moves.length ? Math.max(...moves.map(([ts]) => ts)) : null;
    return h(
      'tr',
      {},
      h(
        'td',
        {},
        entry.label || h('span', { class: 'muted' }, 'ラベルなし'),
        ' ',
        h('span', { class: 'chip' }, CATEGORY_LABELS[entry.category ?? 'other']),
        h('a', { class: 'addr sub', href: `${EXPLORER}/address/${entry.address}`, target: '_blank', rel: 'noopener', title: entry.address }, shortAddress(entry.address)),
      ),
      h(
        'td',
        { class: 'num' },
        data?.error ? h('span', { class: 'neg' }, data.error) : data ? h('b', {}, btc(data.balance)) : '…',
        data?.balance != null && priceUsd && h('span', { class: 'sub' }, usd((data.balance / SATS) * priceUsd)),
      ),
      flowCell(entry.address, 7),
      flowCell(entry.address, 30),
      h('td', {}, lastTs ? [formatDate(lastTs), h('span', { class: 'sub' }, ago(lastTs))] : flows && h('span', { class: 'muted' }, `${FLOW_WINDOW_DAYS}日以上なし`)),
      h(
        'td',
        {},
        data?.pendingCount
          ? h('span', { class: data.pending < 0 ? 'neg' : 'pos' }, `未確定 ${signedBtc(data.pending)}（${data.pendingCount} 件）`)
          : null,
        change
          ? h('span', { class: change.delta < 0 ? 'neg' : 'pos' }, signedBtc(change.delta), h('span', { class: 'sub' }, `${ago(change.at)}に検知`))
          : !data?.pendingCount && h('span', { class: 'muted' }, '変化なし'),
      ),
      h(
        'td',
        {},
        h('a', { href: `#/analyze?address=${entry.address}` }, '分析'),
        ' ',
        h('button', { type: 'button', class: 'small', onclick: () => removeFromWatch(entry) }, '外す'),
      ),
    );
  };
  $('#watch-table').replaceChildren(
    h(
      'thead',
      {},
      h('tr', {}, h('th', {}, 'ラベル / アドレス'), h('th', { class: 'num' }, '残高'), h('th', { class: 'num' }, '直近7日の純増減'), h('th', { class: 'num' }, '直近30日の純増減'), h('th', {}, '最後の入出金'), h('th', {}, '前回確認からの変化'), h('th', {}, '')),
    ),
    h('tbody', {}, entries.map(row)),
  );

  const groups = categoryTotals();
  $('#watch-tiles').replaceChildren(
    ...groups.map((group) =>
      h(
        'div',
        { class: 'tile' },
        h('div', { class: 'k' }, `${CATEGORY_LABELS[group.category]}（${group.count} アドレス）`),
        h('div', { class: 'v' }, btc(group.balance, 0)),
        h('div', { class: 's' }, '7日 ', flowSpan(group.week), ' ・ 30日 ', flowSpan(group.month), group.partial && '（一部のみ）'),
      ),
    ),
  );
}

function initWatch() {
  $('#watch-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const address = $('#watch-address').value.trim();
    const label = $('#watch-label').value.trim();
    if (!isValidAddress(address)) return setStatus($('#watch-status'), 'アドレスの形式が正しくありません', true);
    if (watchlist().some((w) => w.address === address)) return setStatus($('#watch-status'), 'すでに登録されています', true);
    watch.custom.push({ address, label, category: $('#watch-category').value });
    store.set('custom', watch.custom);
    event.target.reset();
    renderWatch();
    refreshWatch();
  });
  $('#watch-refresh').addEventListener('click', refreshWatch);
  $('#watch-reset').addEventListener('click', () => {
    watch.hidden = [];
    store.set('hidden', watch.hidden);
    renderWatch();
    refreshWatch();
  });
}

// ---------- アドレス分析画面 ----------

const analysis = { key: null, controller: null, dispose: [] };

const dayStart = (value) => (value ? Date.parse(`${value}T00:00:00Z`) / 1000 : null);

async function runAnalysis({ address, start, end, max }) {
  analysis.controller?.abort();
  const controller = new AbortController();
  analysis.controller = controller;
  const { signal } = controller;
  const status = $('#an-status');
  const button = $('#analyze-form button[type="submit"]');

  // 進行中だった分析はここで打ち切ったので、入力の誤りで戻るときもボタンは押せる状態にする
  const reject = (message) => {
    button.disabled = false;
    setStatus(status, message, true);
  };
  if (!isValidAddress(address)) return reject('アドレスの形式が正しくありません');
  const startTs = dayStart(start);
  const endTs = end ? dayStart(end) + 86399 : Math.floor(Date.now() / 1000);
  if (startTs != null && startTs > endTs) return reject('開始日は終了日より前にしてください');

  button.disabled = true;
  $('#an-result').replaceChildren();
  setStatus(status, '取引履歴を取得中…');
  try {
    const [info, utxos, fetched, priceIndex] = await Promise.all([
      api(`/address/${address}`, { signal }),
      // UTXO が多すぎるアドレスでは API がエラーを返すので、その場合は取得単価の表示だけ省く
      api(`/address/${address}/utxo`, { signal, retries: 1 }).catch(() => null),
      fetchAddressTxs(address, {
        maxTxs: max,
        startTs,
        signal,
        onProgress: (count) => signal.aborted || setStatus(status, `取引履歴を取得中… ${number(count)} 件`),
      }),
      getPriceIndex(),
    ]);
    // 取得中に別のアドレスの分析が始まっていたら、その結果を上書きしない
    if (signal.aborted) return;
    const result = analyze({ address, info, txs: fetched.txs, priceIndex, startTs, endTs });
    result.coarsePrices = priceIndex.coarse === true;
    result.timing = timingReport(address, fetched.txs, priceIndex, result.start_ts, endTs);
    const now = Math.floor(Date.now() / 1000);
    result.holdings = utxos && holdingsCost(utxos, priceIndex, now, priceUsd ?? priceAt(priceIndex, now));
    renderAnalysis(result, fetched.truncated, utxos == null);
    setStatus(status, '');
  } catch (err) {
    if (!signal.aborted) setStatus(status, errorText(err), true);
  } finally {
    if (analysis.controller === controller) button.disabled = false;
  }
}

function download(filename, type, text) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  h('a', { href: url, download: filename }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function eventRows(result) {
  return [
    ...result.receive_events.map((ev) => ({ ...ev, type: 'receive' })),
    ...result.spend_events.map((ev) => ({ ...ev, type: 'spend' })),
  ].sort((a, b) => b.timestamp - a.timestamp);
}

function exportCsv(result) {
  const header = ['type', 'datetime_utc', 'txid', 'amount_btc', 'btc_price_usd', 'receive_price_usd', 'realized_gain_ratio', 'realized_pnl_usd', 'behavior'];
  const lines = eventRows(result).map((ev) =>
    [
      ev.type,
      new Date(ev.timestamp * 1000).toISOString(),
      ev.txid,
      ev.amount_btc,
      ev.btc_price_usd ?? '',
      ev.receive_price_usd ?? '',
      ev.realized_gain_ratio ?? '',
      ev.realized_pnl_fiat ?? '',
      ev.behavior,
    ].join(','),
  );
  download(`${result.address}_events.csv`, 'text/csv', [header.join(','), ...lines].join('\n'));
}

function exportJson(result) {
  const { prices, balance, ...rest } = result;
  download(`${result.address}_analysis.json`, 'application/json', JSON.stringify(rest, null, 2));
}

function timingPanel(timing) {
  const side = (key, title, hint) => {
    const { days, btc: amount, stats } = timing[key];
    return [
      h('tr', { class: 'group' }, h('th', { colspan: 8 }, `${title}（${number(days)} 日・計 ${number(amount, amount < 100 ? 2 : 0)} BTC）`, h('span', { class: 'sub' }, hint))),
      ...stats.map((stat) => {
        const verdict = judgeTiming(key, stat);
        const diff = stat.mean != null && stat.baselineMean != null ? stat.mean - stat.baselineMean : null;
        const cell = (value, format = signedPct, colored = true) =>
          h('td', { class: `num ${value != null && colored ? signClass(value) : ''}` }, value != null ? format(value) : '—');
        return h(
          'tr',
          {},
          h('td', {}, `${stat.horizon} 日後`),
          h('td', { class: 'num' }, number(stat.n)),
          cell(stat.mean),
          cell(stat.median),
          cell(stat.winRate, pct, false),
          cell(stat.baselineMean),
          cell(diff),
          h('td', {}, h('span', { class: `chip verdict-${verdict}` }, VERDICT_LABELS[verdict]), stat.percentile != null && h('span', { class: 'sub' }, `時期をずらした場合の ${pct(stat.percentile)} を上回る`)),
        );
      }),
    ];
  };
  return h(
    'div',
    { class: 'panel' },
    h('h2', {}, '売買タイミングの検証', h('small', {}, 'このアドレスが動いた後、価格はどうなったか')),
    h(
      'div',
      { class: 'scroll' },
      h(
        'table',
        {},
        h(
          'thead',
          {},
          h('tr', {}, h('th', {}, '期間'), h('th', { class: 'num' }, '対象日数'), h('th', { class: 'num' }, '平均'), h('th', { class: 'num' }, '中央値'), h('th', { class: 'num' }, '上昇した割合'), h('th', { class: 'num' }, '同じ期間の全日平均'), h('th', { class: 'num' }, '差'), h('th', {}, '判定')),
        ),
        h(
          'tbody',
          {},
          side('accumulation', '残高が増えた日', 'その後に上がっていれば、買い増しのタイミングが良い'),
          side('distribution', '残高が減った日', 'その後に下がっていれば、放出のタイミングが良い'),
        ),
      ),
    ),
    h(
      'p',
      { class: 'note' },
      `1日ごとの残高の純増減で日を分け、0.01 BTC 未満の日と、最大の日の 1% に満たない日は除いています。判定は対象日が ${MIN_SAMPLE_DAYS} 日以上あり、期間の 8 割以下のときだけ出します。その後の値動きは、動いた日の終値（日本時間 翌朝9時）から測っています。`,
      '判定は、動いた日をまとめて前後にずらした場合と比べたものです。上昇相場の時期に動いていただけなら「差は見られない」になります。',
      '取引所や保管用のアドレスでは、増減は顧客の入出金であって運用判断ではありません。過去の成績は将来を保証しません。',
    ),
  );
}

function holdingsPanel(holdings, unavailable, kv) {
  if (unavailable) {
    return h('div', { class: 'panel' }, h('h2', {}, '保有コインの取得単価'), h('p', { class: 'muted' }, '未使用の出力（UTXO）が多すぎて API から取得できないため、このアドレスでは計算できません。'));
  }
  if (!holdings) return null;
  return h(
    'div',
    { class: 'panel' },
    h('h2', {}, '保有コインの取得単価', h('small', {}, `いま残っている ${number(holdings.count)} 個の UTXO から計算`)),
    h(
      'div',
      { class: 'grid-2' },
      h(
        'div',
        {},
        kv('平均取得単価', usd(holdings.averageCost)),
        kv(
          '現在価格との差（含み損益）',
          holdings.unrealizedRatio != null
            ? h('span', { class: signClass(holdings.unrealizedRatio) }, `${signedPct(holdings.unrealizedRatio)}（${usd(holdings.unrealizedUsd)}）`)
            : '—',
        ),
        kv('平均保有期間', formatAge(holdings.averageAgeDays)),
      ),
      h(
        'div',
        { class: 'bars' },
        holdings.buckets.flatMap((bucket) => [
          h('span', {}, bucket.label),
          h('div', { class: 'bar-track' }, h('div', { class: 'bar-fill', style: `width:${bucket.share * 100}%` })),
          h('span', { class: 'val' }, `${btc(bucket.btc * SATS)}（${pct(bucket.share)}）`),
        ]),
      ),
    ),
    h('p', { class: 'note' }, '取得単価は「そのコインがこのアドレスに着いた時点の価格」です。取引所の内部移動やウォレット間の移し替えでも更新されるので、購入価格とは限りません。'),
  );
}

function renderAnalysis(result, truncated, holdingsUnavailable) {
  analysis.dispose.forEach((dispose) => dispose());
  analysis.dispose = [];

  const { stats, metrics, score_breakdown: score } = result;
  const label = labelOf(result.address);
  const kv = (key, value) => h('div', { class: 'kv' }, h('span', {}, key), h('span', {}, value));
  const bar = (name, value, weight, penalty = false) => [
    h('span', {}, name),
    h('div', { class: 'bar-track' }, h('div', { class: `bar-fill${penalty ? ' penalty' : ''}`, style: `width:${(value / (Math.abs(weight) * 100)) * 100}%` })),
    h('span', { class: 'val' }, `${penalty && value > 0 ? '−' : ''}${number(value, 1)} / ${number(Math.abs(weight) * 100, 0)}`),
  ];

  const priceChart = h('div', { class: 'chart' });
  const balanceChart = h('div', { class: 'chart' });
  const marker = (ev, kind) => ({
    ts: ev.timestamp,
    value: ev.btc_price_usd,
    kind,
    weight: ev.amount_btc,
    text: `${kind === 'in' ? '受取' : '支出'} ${number(ev.amount_btc, 4)} BTC @ ${usd(ev.btc_price_usd)}`,
  });
  const markers = [
    ...result.receive_events.filter((ev) => ev.btc_price_usd).map((ev) => marker(ev, 'in')),
    ...result.spend_events.filter((ev) => ev.btc_price_usd).map((ev) => marker(ev, 'out')),
  ];

  const rows = eventRows(result);
  const PAGE = 100;
  let shown = 0;
  const tbody = h('tbody');
  const moreButton = h('button', { type: 'button', onclick: () => appendRows() }, 'さらに表示');
  function appendRows() {
    tbody.append(
      ...rows.slice(shown, shown + PAGE).map((ev) =>
        h(
          'tr',
          {},
          h('td', {}, dateTime(ev.timestamp)),
          h('td', {}, ev.type === 'receive' ? '▲ 受取' : '▼ 支出'),
          h('td', { class: 'num' }, number(ev.amount_btc, 4)),
          h('td', { class: 'num' }, usd(ev.btc_price_usd)),
          h('td', { class: 'num' }, ev.type === 'spend' ? usd(ev.receive_price_usd) : ''),
          h('td', { class: 'num' }, ev.realized_gain_ratio != null ? `${number(ev.realized_gain_ratio, 2)}x` : ''),
          h('td', {}, BEHAVIOR_LABELS[ev.behavior]),
          h('td', {}, h('a', { href: `${EXPLORER}/tx/${ev.txid}`, target: '_blank', rel: 'noopener' }, `${ev.txid.slice(0, 8)}…`)),
        ),
      ),
    );
    shown = Math.min(shown + PAGE, rows.length);
    moreButton.hidden = shown >= rows.length;
    moreButton.textContent = `さらに表示（残り ${number(rows.length - shown)} 件）`;
  }
  appendRows();

  $('#an-result').replaceChildren(
    result.coarsePrices &&
      h('div', { class: 'warn' }, 'Binance の日足を取得できなかったため、2022年以前の価格は週1点の粗いデータで計算しています。時間をおいて分析し直すと解消することがあります。'),
    truncated &&
      h(
        'div',
        { class: 'warn' },
        `このアドレスの取引は全 ${number(stats.tx_count)} 件ありますが、新しい順に ${number(stats.analyzed_tx_count)} 件だけを分析しています。`,
        'それより前に受け取ったコインの支出は取得単価が分からないため、損益の判定から外れます。',
      ),
    h(
      'div',
      { class: 'panel' },
      h(
        'h2',
        {},
        label ? `${label} ` : '',
        h('a', { class: 'addr', href: `${EXPLORER}/address/${result.address}`, target: '_blank', rel: 'noopener' }, result.address),
        h('small', {}, `${formatDate(result.start_ts)} 〜 ${formatDate(result.end_ts)}`),
      ),
      h(
        'div',
        { class: 'score-head' },
        h('div', {}, h('div', { class: 'muted' }, 'Smartness Score'), h('div', { class: 'score-num' }, number(score.total, 1), h('small', {}, ' / 100'))),
        h('p', { class: 'score-verdict' }, result.verdict),
      ),
      h(
        'div',
        { class: 'bars' },
        bar('利確らしい支出', score.take_profit_component, WEIGHTS.take_profit_ratio),
        bar('安値圏での受取', score.dip_buy_component, WEIGHTS.dip_buy_ratio),
        bar('高値圏での流出', score.high_dist_component, WEIGHTS.high_price_distribution_ratio),
        bar('再蓄積', score.re_accumulation_component, WEIGHTS.re_accumulation_ratio),
        bar('保有効率', score.holding_efficiency_component, WEIGHTS.holding_efficiency),
        bar('損切りペナルティ', score.stop_loss_penalty, WEIGHTS.stop_loss_penalty, true),
      ),
      h('p', { class: 'note' }, 'このスコアは期間全体の価格分布を後から見て付けた評価です。予測力があるかどうかは、下の「売買タイミングの検証」で確かめてください。'),
    ),
    timingPanel(result.timing),
    holdingsPanel(result.holdings, holdingsUnavailable, kv),
    h(
      'div',
      { class: 'panel grid-2' },
      h(
        'div',
        {},
        kv('現在残高', `${btc(stats.current_balance_btc * SATS, 4)}${priceUsd ? `（${usd(stats.current_balance_btc * priceUsd)}）` : ''}`),
        kv('累計受取', btc(stats.total_received_btc * SATS, 4)),
        kv('累計支出', btc(stats.total_spent_btc * SATS, 4)),
        kv('取引数（全期間 / 分析対象）', `${number(stats.tx_count)} / ${number(stats.analyzed_tx_count)}`),
        kv('受取 / 支出イベント', `${number(stats.receive_count)} / ${number(stats.spend_count)}`),
        kv('取得範囲の最初 / 最後の取引', stats.first_seen ? `${formatDate(stats.first_seen)} / ${formatDate(stats.last_seen)}` : '—'),
      ),
      h(
        'div',
        {},
        kv('利確らしい支出の比率', pct(metrics.take_profit_ratio)),
        kv('損切りらしい支出の比率', pct(metrics.stop_loss_ratio)),
        kv('安値圏での受取の比率', pct(metrics.dip_buy_ratio)),
        kv('高値圏での流出の比率', pct(metrics.high_price_distribution_ratio)),
        kv('再蓄積の比率', pct(metrics.re_accumulation_ratio)),
        kv('安値圏 / 高値圏の境界', result.price_low_threshold != null ? `${usd(result.price_low_threshold)} / ${usd(result.price_high_threshold)}` : '—'),
      ),
    ),
    h(
      'div',
      { class: 'panel' },
      h('h2', {}, 'BTC 価格と入出金'),
      h(
        'div',
        { class: 'legend' },
        h('span', {}, h('i', { class: 'line', style: 'background:var(--text-2)' }), 'BTC 価格（USD）'),
        h('span', {}, h('i', { class: 'tri-in' }), '受取'),
        h('span', {}, h('i', { class: 'tri-out' }), '支出'),
        h('span', {}, '印の大きさ = 数量'),
      ),
      priceChart,
    ),
    h('div', { class: 'panel' }, h('h2', {}, '残高の推移', h('small', {}, '取得できた取引の範囲')), balanceChart),
    h(
      'div',
      { class: 'panel' },
      h(
        'h2',
        {},
        `入出金イベント（${number(rows.length)} 件）`,
        h('small', {}, h('button', { type: 'button', class: 'small', onclick: () => exportCsv(result) }, 'CSV'), ' ', h('button', { type: 'button', class: 'small', onclick: () => exportJson(result) }, 'JSON')),
      ),
      rows.length
        ? h(
            'div',
            { class: 'scroll' },
            h(
              'table',
              {},
              h(
                'thead',
                {},
                h('tr', {}, h('th', {}, '日時 (UTC)'), h('th', {}, '種別'), h('th', { class: 'num' }, '数量 BTC'), h('th', { class: 'num' }, '当時の価格'), h('th', { class: 'num' }, '取得時の価格'), h('th', { class: 'num' }, '倍率'), h('th', {}, '分類'), h('th', {}, 'Tx')),
              ),
              tbody,
            ),
          )
        : h('p', { class: 'muted' }, 'この期間に確定済みの入出金はありません。'),
      h('div', { class: 'center' }, moreButton),
    ),
  );

  // 要素が画面に入って幅が決まってから描く
  analysis.dispose.push(
    renderChart(priceChart, {
      series: result.prices,
      seriesName: 'BTC 価格',
      color: 'var(--text-2)',
      format: usd,
      markers,
    }),
    renderChart(balanceChart, {
      series: [...result.balance, [Math.max(result.end_ts, result.balance.at(-1)?.[0] ?? 0), stats.current_balance_btc]],
      seriesName: '残高',
      color: 'var(--accent)',
      step: true,
      format: (v) => `${number(v, v < 100 ? 2 : 0)} BTC`,
    }),
  );
}

function initAnalyze() {
  $('#analyze-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const params = new URLSearchParams({ address: $('#an-address').value.trim() });
    if ($('#an-start').value) params.set('start', $('#an-start').value);
    if ($('#an-end').value) params.set('end', $('#an-end').value);
    params.set('max', $('#an-max').value);
    const hash = `#/analyze?${params}`;
    if (location.hash === hash) {
      analysis.key = null;
      route();
    } else {
      location.hash = hash;
    }
  });
}

// ---------- 兆候画面 ----------

const CHART_DAYS = 3 * 365;
const SIDE_LABELS = { buy: '買い寄りの兆候', exit: '退避寄りの兆候' };
/** judgeTiming は「増えた日 / 減った日」で向きを決めるので、兆候の向きをそれに対応させる。 */
const SIDE_TO_TIMING = { buy: 'accumulation', exit: 'distribution' };

const signalsView = {
  asset: store.get('asset', 'BTCJPY'),
  cache: new Map(), // asset -> {series, evaluated, loadedAt}
  dispose: null,
  token: 0,
  guideOpen: false,
  chartRule: store.get('chartRule', 'channel'), // 価格チャートに売買の位置を出すルール
};

const verdictOf = (signal, stat) => judgeTiming(SIDE_TO_TIMING[signal.side], stat);
/** すべての期間をまとめた実績の強さ（proven / leaning / contrary / unclear）。 */
const recordOf = (signal) => trackRecord(SIDE_TO_TIMING[signal.side], signal.stats);
const RECORD_TEXT = {
  proven: '過去はこの兆候のあと、期待どおりに動く傾向がはっきりあった',
  leaning: '過去はこの兆候のあと、期待どおりに動く傾向がやや見られた',
  contrary: '過去はこの兆候と逆に動くことが多かった',
  unclear: '過去の実績では、はっきりした差は見られない',
};

async function showSignals() {
  const asset = signalsView.asset;
  const token = ++signalsView.token;
  const status = $('#sig-status');
  $('#sig-assets').replaceChildren(
    ...Object.entries(ASSETS).map(([key, { label }]) =>
      h('button', { type: 'button', 'aria-pressed': String(key === asset), onclick: () => selectAsset(key) }, label),
    ),
  );

  let entry = signalsView.cache.get(asset);
  if (!entry || Date.now() - entry.loadedAt > DATA_TTL_MS) {
    setStatus(status, '価格履歴を取得中…');
    try {
      const series = await loadDailySeries(asset);
      entry = { series, evaluated: evaluateSignals(series.closes, { volumes: series.volumes }), rules: evaluateRules(series.closes), loadedAt: Date.now() };
      signalsView.cache.set(asset, entry);
    } catch (err) {
      if (token === signalsView.token) setStatus(status, `${errorText(err)}。時間をおいて開き直してください`, true);
      return;
    }
  }
  if (token !== signalsView.token) return;
  setStatus(status, `${localTime(entry.loadedAt / 1000)} 時点`);
  renderSignals(asset, entry);
}

function selectAsset(asset) {
  signalsView.asset = asset;
  store.set('asset', asset);
  location.hash = `#/signals?asset=${asset}`;
}

function signalRecord(signal, stat) {
  if (stat.mean == null) return h('span', { class: 'muted' }, '該当なし');
  const verdict = verdictOf(signal, stat);
  return [
    h('span', { class: signClass(stat.mean) }, signedPct(stat.mean)),
    h('span', { class: 'muted' }, `（全日 ${signedPct(stat.baselineMean)}）`),
    // 平均は急騰した時期に引っ張られるので、中央値と上昇した割合も並べる
    h('span', { class: 'sub' }, `中央値 ${signedPct(stat.median)}（全日 ${signedPct(stat.baselineMedian)}）`),
    h('span', { class: 'sub' }, `上昇した割合 ${pct(stat.winRate)}（全日 ${pct(stat.baselineWinRate)}）`),
    h('span', { class: 'sub' }, h('span', { class: `chip verdict-${verdict}` }, VERDICT_LABELS[verdict])),
  ];
}

/** 純増減の表示。少額の送り付けだけの増減は、動きなし（±0）として見せる。 */
function flowSpan(sats) {
  const quiet = Math.abs(sats) < MIN_FLOW_SATS;
  return h('span', { class: quiet ? 'muted' : signClass(sats) }, quiet ? '±0' : signedBtc(sats));
}

/** ウォッチリストの分類ごとの残高と純増減。取得が済んだアドレスだけを足す。 */
function categoryTotals() {
  const entries = watchlist();
  return Object.keys(CATEGORY_LABELS)
    .map((category) => {
      const members = entries.filter((entry) => (entry.category ?? 'other') === category);
      const total = (pick) => members.reduce((acc, entry) => acc + (pick(entry.address) ?? 0), 0);
      return {
        category,
        count: members.length,
        loaded: members.filter((entry) => watch.flows[entry.address]).length,
        balance: total((address) => watch.rows.get(address)?.balance ?? watch.snapshots[address]?.balance),
        week: total((address) => recentFlow(address, 7)?.sats),
        month: total((address) => recentFlow(address, 30)?.sats),
        partial: members.some((entry) => recentFlow(entry.address, 30)?.partial),
      };
    })
    .filter((group) => group.count);
}

function whaleContextPanel() {
  const groups = categoryTotals().filter((group) => group.loaded);
  // いちばん古い確認時点を表示する（それより新しい動きは反映されていないアドレスがある）
  const checkedAt = Math.min(Infinity, ...watchlist().map((entry) => watch.flows[entry.address]?.at ?? Infinity));
  return h(
    'div',
    { class: 'panel' },
    h('h2', {}, '大口アドレスの動き（参考）', h('small', {}, Number.isFinite(checkedAt) ? `${localTime(checkedAt)} に確認した時点までの 7 日・30 日` : '')),
    groups.length
      ? h(
          'div',
          { class: 'tiles' },
          groups.map((group) =>
            h(
              'div',
              { class: 'tile' },
              h('div', { class: 'k' }, `${CATEGORY_LABELS[group.category]}（${group.loaded} アドレス）`),
              h('div', { class: 'v' }, flowSpan(group.month)),
              h('div', { class: 's' }, '直近30日の純増減', group.partial && '（一部のみ）', ' ・ 7日 ', flowSpan(group.week)),
            ),
          ),
        )
      : h('p', { class: 'muted' }, 'まだ取得していません。'),
    h(
      'p',
      { class: 'note' },
      h('a', { href: '#/watch' }, 'ウォッチリスト'),
      'を開くと最新の状態に更新されます。取引所の残高が増える＝預け入れが増えている（売りに回りうる）、減る＝引き出されている、が一般的な見方ですが、登録しているのは一部のアドレスだけで、取引所内部の移動でも増減します。直近の大きな送金は',
      h('a', { href: '#/whales' }, '大口送金'),
      'で見られます。',
    ),
  );
}

const RULE_COLORS = { hold: 'var(--text)', above_200: 'var(--accent)', golden_cross: 'var(--series-out)', channel: 'var(--series-in)' };
const times = (value) => `${number(value, value < 10 ? 2 : value < 100 ? 1 : 0)}倍`;

/** ルールが切り替わる価格水準の説明。いまの終値からの距離つき。 */
function triggerText(rule, trigger, close) {
  if (rule.id === 'hold') return null;
  if (!trigger) return '履歴が足りず、切り替わる水準を計算できません';
  // 水準が 0 以下なら、どんな終値でも切り替わらない
  if (trigger.level <= 0) return '本日の終値では切り替わりません';
  const distance = trigger.level / close - 1;
  // 現実的でないほど遠い水準は、数字を出しても意味がない
  if (Math.abs(distance) > 0.5) return `本日の終値では切り替わりません（水準まで ${signedPct(distance)}）`;
  return `本日の終値が ${yen(trigger.level)}（いまより ${signedPct(distance)}）を${trigger.crossing === 'above' ? '上回る' : '下回る'}と「${rule.heldNow ? '退避' : '保有'}」に切り替え`;
}

function rulesPanel(days, closes, { rules, firstIndex }, chart) {
  const hold = rules.find((rule) => rule.id === 'hold');
  const triggers = ruleTriggers(closes, rules);
  const close = closes[closes.length - 1];
  return h(
    'div',
    { class: 'panel' },
    h('h2', {}, '退避ルールに従っていた場合の成績', h('small', {}, `${formatDate(days[firstIndex])} に始めた場合`)),
    h(
      'div',
      { class: 'scroll' },
      h(
        'table',
        {},
        h(
          'thead',
          {},
          h('tr', {}, h('th', {}, 'ルール'), h('th', {}, 'いまの状態と、切り替わる水準'), h('th', { class: 'num' }, '資産の倍率'), h('th', { class: 'num' }, '年率'), h('th', { class: 'num' }, '最大の下落'), h('th', { class: 'num' }, '保有していた日'), h('th', { class: 'num' }, '売買回数')),
        ),
        h(
          'tbody',
          {},
          rules.map((rule) =>
            h(
              'tr',
              {},
              h('td', {}, h('i', { class: 'swatch', style: `background:${RULE_COLORS[rule.id]}` }), rule.label),
              h(
                'td',
                {},
                rule.id === 'hold'
                  ? h('span', { class: 'muted' }, '—')
                  : h('span', { class: `chip ${rule.heldNow ? 'verdict-good' : 'chip-strong'}` }, `${rule.heldNow ? '保有' : '退避'} ${rule.streak} 日目`),
                h('span', { class: 'sub' }, triggerText(rule, triggers[rule.id], close)),
              ),
              h('td', { class: 'num' }, times(rule.multiple)),
              h('td', { class: `num ${signClass(rule.annualReturn)}` }, signedPct(rule.annualReturn)),
              h('td', { class: 'num neg' }, signedPct(rule.maxDrawdown)),
              h('td', { class: 'num' }, pct(rule.exposure)),
              h('td', { class: 'num' }, number(rule.switches)),
            ),
          ),
        ),
      ),
    ),
    chart,
    h(
      'p',
      { class: 'note' },
      '「切り替わる水準」は本日の終値（日本時間 明朝9時に確定）に対するもので、日が変わると移動平均や20日の高値・安値が動くため水準も変わります。',
      `成績は、終値で判断し、その終値で売買できたと仮定しています。手数料は1回あたり ${number(RULE_FEE * 100, 1)}% を引いていますが、税金は含めていません（売却のたびに利益が課税対象になるため、売買回数の多いルールほど実際の手取りは下がります）。`,
      `この期間の「ずっと保有」は最大で ${signedPct(hold.maxDrawdown)} 下落しました。ルールは下落を浅くする代わりに、上昇の一部を取り逃がします。相場の大きな波は数回しか含まれておらず、今後も同じ結果になるとは限りません。`,
    ),
  );
}

function renderSignals(asset, { series, evaluated, rules: ruleResult }) {
  signalsView.dispose?.();
  const { days, closes } = series;
  const { indicators: x, signals, firstIndex } = evaluated;
  const last = closes.length - 1;
  const { label } = ASSETS[asset];

  const tile = (key, value, sub) =>
    h('div', { class: 'tile' }, h('div', { class: 'k' }, key), h('div', { class: 'v' }, value), h('div', { class: 's' }, sub ?? ' '));
  const rankText = (rank) => (rank != null ? `過去の下から ${number(rank * 100, 0)}% の位置` : null);
  const dayChange = closes[last] / closes[last - 1] - 1;
  const tiles = h(
    'div',
    { class: 'tiles' },
    tile(
      `${label} 現在値`,
      yen(closes[last]),
      h('span', {}, h('span', { class: signClass(dayChange) }, `前日終値比 ${signedPct(dayChange)}`), series.converted && '（円建ての足が無く、USDT 建てから換算）'),
    ),
    tile('200日線との差', x.ratio200[last] != null ? signedPct(x.ratio200[last] - 1) : '—', rankText(x.ratioRank[last])),
    tile('1年高値からの下落', signedPct(x.drawdown[last]), rankText(x.drawdownRank[last])),
    tile('RSI（14日）', x.rsi14[last] != null ? number(x.rsi14[last], 0) : '—', '30未満で売られすぎ・70超で買われすぎ'),
  );

  const exitRuleStates = ruleResult.rules.filter((rule) => rule.id !== 'hold');
  const chartRule = exitRuleStates.find((rule) => rule.id === signalsView.chartRule) ?? exitRuleStates[0];
  const active = (side) => signals.filter((signal) => signal.side === side && signal.active);
  const activeList = (side) => {
    const list = active(side);
    return h(
      'div',
      {},
      h('h3', {}, `${SIDE_LABELS[side]}（${list.length} 件点灯）`),
      list.length
        ? list.map((signal) => {
            const record = recordOf(signal);
            return h(
              'div',
              { class: `sign sign-${record}` },
              h('div', {}, h('b', {}, signal.label), h('span', { class: 'muted' }, ` ${signal.streak} 日連続`)),
              h('div', { class: 'sub' }, signal.hint, ' ・ ', RECORD_TEXT[record]),
            );
          })
        : h('p', { class: 'muted' }, '点灯している兆候はありません'),
    );
  };

  // 直近で状態が変わった兆候。変わり目が「兆候をつかむ」うえでいちばん見たいところ
  const RECENT_DAYS = 14;
  /** その兆候がいまの状態に変わった日の位置 */
  const changedAt = (signal) => signal.asOf - signal.streak + 1;
  const changes = signals.filter((signal) => last - changedAt(signal) < RECENT_DAYS && changedAt(signal) > 0).sort((a, b) => changedAt(b) - changedAt(a));
  const recent = h(
    'div',
    {},
    h('h3', {}, `直近 ${RECENT_DAYS} 日の変化`),
    changes.length
      ? h(
          'ul',
          { class: 'changes' },
          changes.map((signal) =>
            h(
              'li',
              {},
              h('span', { class: 'muted' }, `${formatDate(days[changedAt(signal)])}（${last === changedAt(signal) ? '本日' : `${last - changedAt(signal)} 日前`}） `),
              h('span', { class: 'chip' }, signal.side === 'buy' ? '買い寄り' : '退避寄り'),
              ` ${signal.label} が`,
              h('b', {}, signal.active ? '点灯' : '消灯'),
            ),
          ),
        )
      : h('p', { class: 'muted' }, '状態の変わった兆候はありません'),
  );

  const provenCount = (side) => active(side).filter((signal) => recordOf(signal) === 'proven').length;
  const summary = h(
    'p',
    {},
    `買い寄りの兆候が ${active('buy').length} 件（うち過去の実績がはっきりしているもの ${provenCount('buy')} 件）、`,
    `退避寄りの兆候が ${active('exit').length} 件（同 ${provenCount('exit')} 件）点灯しています。`,
    ` 下の 3 つの退避ルールのうち、いま「保有」を示すのは ${exitRuleStates.filter((rule) => rule.heldNow).length} つ、「退避」を示すのは ${exitRuleStates.filter((rule) => !rule.heldNow).length} つです。`,
  );

  const guide = h(
    'details',
    { class: 'panel guide', open: signalsView.guideOpen, ontoggle: (event) => (signalsView.guideOpen = event.target.open) },
    h('summary', {}, 'この画面の読み方'),
    h(
      'ul',
      {},
      h('li', {}, '「兆候」は日足の終値から機械的に判定した状態です。買い寄り・退避寄りの数だけで決めず、それぞれの「過去の実績」を合わせて見てください。実績の無い兆候は、点いていても根拠になりません。'),
      h('li', {}, '線の色が緑の兆候は、過去に 30 日後・90 日後の両方で期待どおりに動いていたものです。赤は逆に動いていたもので、その兆候を理由に動くと裏目に出やすかったことを示します。'),
      h('li', {}, '「退避ルールの成績」は、実際にそのルールで売買していたらどうなったかです。資産の倍率だけでなく、最大の下落と売買回数（税金・手間）を見比べてください。'),
      h('li', {}, '日足は日本時間の午前 9 時に確定します。それまでの本日分は途中経過で、その日のうちに点いたり消えたりします。'),
      h('li', {}, '過去の検証は 2017 年以降の 2〜3 回の大きな相場の波に基づいています。今後も同じように動く保証はありません。'),
    ),
  );

  // BTC は大口アドレスの動きも参考になる。ウォッチリストで取得済みの分があれば要約する
  const whaleContext = asset === 'BTCJPY' ? whaleContextPanel() : null;

  const tableRows = (side) => [
    h('tr', { class: 'group' }, h('th', { colspan: 5 }, SIDE_LABELS[side], h('span', { class: 'sub' }, side === 'buy' ? 'その後の騰落率が全日平均より高ければ当たり' : 'その後の騰落率が全日平均より低ければ当たり'))),
    ...signals
      .filter((signal) => signal.side === side)
      .map((signal) =>
        h(
          'tr',
          { class: signal.active ? 'watched' : null },
          h('td', {}, signal.label, h('span', { class: 'sub' }, signal.hint, signal.fullDay && '（確定した前日までで判定）')),
          h('td', {}, signal.active ? h('span', { class: 'chip chip-strong' }, `点灯 ${signal.streak} 日目`) : h('span', { class: 'muted' }, '—')),
          h('td', { class: 'num' }, number(signal.days)),
          ...signal.stats.map((stat) => h('td', {}, signalRecord(signal, stat))),
        ),
      ),
  ];

  const chart = h('div', { class: 'chart' });
  const equityChart = h('div', { class: 'chart' });
  const equityPoints = (rule) => rule.equity.map((value, i) => [days[ruleResult.firstIndex + i], value]);
  const from = Math.max(0, last - CHART_DAYS);
  const points = (values) => days.map((day, i) => [day, values[i]]).slice(from).filter(([, v]) => v != null);

  $('#sig-result').replaceChildren(
    tiles,
    guide,
    h('div', { class: 'panel' }, h('h2', {}, 'いま出ている兆候', h('small', {}, '日足の終値で判定（本日分は途中経過）')), summary, h('div', { class: 'grid-2' }, activeList('buy'), activeList('exit')), recent),
    h(
      'div',
      { class: 'panel' },
      h('h2', {}, `${label} と売買の位置`, h('small', {}, '直近3年')),
      h(
        'div',
        { class: 'toolbar' },
        h(
          'label',
          {},
          '印を出すルール',
          h(
            'select',
            {
              onchange: (event) => {
                signalsView.chartRule = event.target.value;
                store.set('chartRule', signalsView.chartRule);
                renderSignals(asset, signalsView.cache.get(asset));
              },
            },
            exitRuleStates.map((rule) => h('option', { value: rule.id, selected: rule.id === chartRule.id }, rule.label)),
          ),
        ),
      ),
      h(
        'div',
        { class: 'legend' },
        h('span', {}, h('i', { class: 'line', style: 'background:var(--text)' }), '終値'),
        h('span', {}, h('i', { class: 'line', style: 'background:var(--text-2)' }), '50日線'),
        h('span', {}, h('i', { class: 'line', style: 'background:var(--accent)' }), '200日線'),
        h('span', {}, h('i', { class: 'tri-in' }), 'ルールが「買い」に切り替わった日'),
        h('span', {}, h('i', { class: 'tri-out' }), '「退避」に切り替わった日'),
      ),
      chart,
      h('p', { class: 'note' }, '印は、その日の終値でルールの状態が切り替わったことを示します（実際に売買できるのは、その終値が確定した日本時間 午前9時以降です）。'),
    ),
    rulesPanel(days, closes, ruleResult, equityChart),
    whaleContext,
    h(
      'div',
      { class: 'panel' },
      h('h2', {}, '兆候の一覧と過去の実績', h('small', {}, `${formatDate(days[firstIndex])} 以降の ${number(last - firstIndex)} 日で検証`)),
      h(
        'div',
        { class: 'scroll' },
        h(
          'table',
          {},
          h(
            'thead',
            {},
            h('tr', {}, h('th', {}, '兆候'), h('th', {}, '現在'), h('th', { class: 'num' }, '該当日数'), ...SIGNAL_HORIZONS.map((horizon) => h('th', {}, `${horizon}日後の騰落率（平均）`))),
          ),
          h('tbody', {}, tableRows('buy'), tableRows('exit')),
        ),
      ),
      h(
        'p',
        { class: 'note' },
        '実績は、その兆候が出ていた日の騰落率を全日の平均と比べたものです。判定は「該当日をまとめて前後にずらした場合」との比較で、相場全体が上がっていた時期にたまたま出ていただけの兆候は評価が下がります。',
        `${signals.length} 個の兆候を ${SIGNAL_HORIZONS.length} つの期間で調べているので、意味のない兆候でも 3〜4 個に 1 個はどちらかの期間で「やや良い」以上になります。上の「実績がはっきりしている」は両方の期間で上位 10% に入るものだけを数えており、偶然で当てはまるのは 2〜4% です。`,
        '判定は平均の騰落率にもとづきます。平均と中央値が大きく食い違う兆候は、少数の急騰・急落が平均を動かしています。ふだんの結果は中央値と「上昇した割合」、まれな大きな動きまで含めた結果は平均で見てください。',
        '「200日線の上／下」「ゴールデンクロス／デッドクロス」「90日前より高い／安い」は同じ情報の裏表なので、片方に実績があればもう片方にも実績が出ます。出来高は USDT 建ての売買代金です。1 日分がそろわないと比べられないので、「出来高を伴う」兆候だけは確定した前日までで判定しています。',
        '過去に当たっていた兆候が今後も当たるとは限りません。売買の判断はご自身の責任で行ってください。',
      ),
      h('p', { class: 'note' }, `データ: ${SOURCE_NOTE}（${label} は ${ASSETS[asset].listed}〜）`),
    ),
  );

  const [holdRule, ...exitRules] = ruleResult.rules;
  const disposeEquity = renderChart(equityChart, {
    series: equityPoints(holdRule),
    seriesName: 'ずっと保有',
    color: RULE_COLORS.hold,
    format: times,
    lines: exitRules.map((rule) => ({ name: rule.label, color: RULE_COLORS[rule.id], series: equityPoints(rule) })),
  });
  const disposePrice = renderChart(chart, {
    series: points(closes),
    seriesName: '終値',
    color: 'var(--text)',
    format: yenShort,
    lines: [
      { name: '50日線', color: 'var(--text-2)', series: points(x.sma50) },
      { name: '200日線', color: 'var(--accent)', series: points(x.sma200) },
    ],
    markerSize: 6,
    // ルールの保有状態が前日から変わった日
    markers: days
      .map((day, i) => ({ day, i }))
      .slice(Math.max(from, 1))
      .filter(({ i }) => chartRule.held[i] !== chartRule.held[i - 1])
      .map(({ day, i }) => ({
        ts: day,
        value: closes[i],
        kind: chartRule.held[i] ? 'in' : 'out',
        weight: 1,
        text: `${chartRule.held[i] ? '買い' : '退避'}に切り替え（終値 ${yen(closes[i])}）`,
      })),
  });
  signalsView.dispose = () => {
    disposeEquity();
    disposePrice();
  };
}

// ---------- ルーティング ----------

let currentView = null;

function route() {
  const [path, query = ''] = location.hash.slice(1).split('?');
  const params = new URLSearchParams(query);
  currentView = { '/whales': 'whales', '/watch': 'watch', '/analyze': 'analyze' }[path] ?? 'signals';

  for (const view of ['signals', 'whales', 'watch', 'analyze']) $(`#view-${view}`).hidden = view !== currentView;
  for (const link of document.querySelectorAll('.tabs a')) {
    if (link.dataset.view === currentView) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }

  if (currentView === 'signals') {
    if (ASSETS[params.get('asset')]) signalsView.asset = params.get('asset');
    showSignals();
  }
  if (currentView === 'whales') renderFeed();
  if (currentView === 'watch') {
    renderWatch();
    if (Date.now() - watch.loadedAt > 60_000) refreshWatch();
  }
  if (currentView === 'analyze' && params.get('address')) {
    const request = {
      address: params.get('address').trim(),
      start: params.get('start') ?? '',
      end: params.get('end') ?? '',
      max: Math.min(Number(params.get('max')) || 1000, 5000),
    };
    $('#an-address').value = request.address;
    $('#an-start').value = request.start;
    $('#an-end').value = request.end;
    $('#an-max').value = String(request.max);
    const key = JSON.stringify(request);
    if (key !== analysis.key) {
      analysis.key = key;
      runAnalysis(request);
    }
  }
}

initWhales();
initWatch();
initAnalyze();
// 開いたままでも兆候が古くならないよう、定期的に取り直す
setInterval(() => {
  const loadedAt = signalsView.cache.get(signalsView.asset)?.loadedAt ?? 0;
  if (currentView === 'signals' && !document.hidden && Date.now() - loadedAt > DATA_TTL_MS) showSignals();
}, 60_000);
window.addEventListener('hashchange', route);
route();
