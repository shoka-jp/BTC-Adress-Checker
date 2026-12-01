// クジラ観測用の純粋ロジック（DOM・ネットワーク非依存）。

export const SATS = 1e8;

// 公開情報で広く帰属が知られている大口アドレス。ラベルは推定であり、残高は実行時に取得する。
export const KNOWN_WHALES = [
  { address: '34xp4vRoCGJym3xR7yCVPFHoCNxv4Twseo', label: 'Binance コールドウォレット', category: 'exchange' },
  { address: '3M219KR5vEneNb47ewrPfWyb5jQ2DjxRP6', label: 'Binance コールドウォレット 2', category: 'exchange' },
  { address: '3LYJfcfHPXYJreMsASk2jkn69LWEYKzexb', label: 'Binance BTCB 準備金', category: 'exchange' },
  { address: 'bc1qgdjqv0av3q56jvd82tkdjpy7gdp9ut8tlqmgrpmv24sq90ecnvqqjwvw97', label: 'Bitfinex コールドウォレット', category: 'exchange' },
  { address: 'bc1ql49ydapnjafl5t2cp9zqpjwe6pdgmxy98859v2', label: 'Robinhood', category: 'exchange' },
  { address: '1Ay8vMC7R1UbyCCZRVULMV7iQpHSAbguJP', label: '"Mr. 100"（Upbit と推定）', category: 'exchange' },
  { address: 'bc1qjasf9z3h7w3jspkhtgatgpyvvzgpa2wwd2lr0eh5tx44reyn2k7sfc27a4', label: 'Tether 準備金', category: 'company' },
  { address: 'bc1qazcm763858nkj2dj986etajv6wquslv8uxwczt', label: '米国政府（Bitfinex ハック押収分）', category: 'government' },
  { address: 'bc1qa5wkgaew2dkv56kfvj49j0av5nml45x9ek9hz6', label: '米国政府（Silk Road 押収分）', category: 'government' },
  { address: '1FeexV6bAHb8ybZjqQMjJrcCrHGW9sb6uF', label: 'Mt.Gox ハッカー（休眠）', category: 'other' },
  { address: '1LdRcdxfbSnmCYYNdeYpUnztiYzVfBEQeC', label: '未特定の大口（休眠）', category: 'other' },
  { address: 'bc1q8yj0herd4r4yxszw3nkfvt53433thk0f5qst4g', label: '未特定の大口', category: 'other' },
];

export const CATEGORY_LABELS = {
  exchange: '取引所',
  government: '政府',
  company: '事業者',
  other: 'その他',
};

const ADDRESS_RE = /^(bc1[02-9ac-hj-np-z]{11,87}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/;

/** メインネットのアドレスとして形が正しいか（チェックサムまでは見ない）。 */
export function isValidAddress(address) {
  return ADDRESS_RE.test(address);
}

/** ブロックの取引サマリーから threshold 以上の取引を金額の大きい順に返す（コインベースは除く）。 */
export function pickWhales(summary, thresholdSats) {
  return summary
    .slice(1)
    .filter((tx) => tx.value >= thresholdSats)
    .map(({ txid, value, fee }) => ({ txid, value, fee }))
    .sort((a, b) => b.value - a.value);
}

const sumByAddress = (entries) => {
  const map = new Map();
  for (const [address, value] of entries) map.set(address, (map.get(address) ?? 0) + value);
  return [...map].map(([address, value]) => ({ address, value })).sort((a, b) => b.value - a.value);
};

/**
 * 取引の中身から「誰から誰へ、実質いくら動いたか」を要約する。
 * 入力と同じアドレスに戻る出力はお釣りとして移動額から除く。
 * 新しいアドレスへのお釣りは外部送金と区別できないので、moved は上限値になる。
 */
export function describeTx(tx) {
  const inputs = sumByAddress(
    tx.vin.filter((i) => i.prevout).map((i) => [i.prevout.scriptpubkey_address ?? '(非標準)', i.prevout.value]),
  );
  const senders = new Set(inputs.map((i) => i.address));
  const outputs = sumByAddress(
    tx.vout.filter((o) => o.value > 0).map((o) => [o.scriptpubkey_address ?? '(非標準)', o.value]),
  );
  const external = outputs.filter((o) => !senders.has(o.address));
  const total = outputs.reduce((acc, o) => acc + o.value, 0);
  const moved = external.reduce((acc, o) => acc + o.value, 0);

  // コインの保有期間は、いちばん大きい入力がいつ作られたかで代表させる
  const totalIn = tx.vin.reduce((acc, i) => acc + (i.prevout?.value ?? 0), 0);
  const largest = tx.vin.reduce((a, b) => ((a?.prevout?.value ?? 0) >= (b.prevout?.value ?? 0) ? a : b), null);

  let kind = 'transfer';
  if (moved < total * 0.01) kind = 'self';
  else if (tx.vin.length >= 5 && external.length <= 2) kind = 'consolidation';
  else if (external.length >= 10) kind = 'batch';

  return {
    kind,
    total,
    moved,
    from: inputs.slice(0, 2),
    fromCount: inputs.length,
    to: external.slice(0, 3),
    toCount: external.length,
    senders: [...senders],
    receivers: external.map((o) => o.address),
    mainInput: largest?.prevout ? { txid: largest.txid, share: largest.prevout.value / totalIn } : null,
  };
}

export const FLOW_LABELS = {
  to_exchange: '登録済みの取引所アドレスへ',
  from_exchange: '登録済みの取引所アドレスから',
  exchange_internal: '登録済みの取引所アドレスどうし',
  government_out: '登録済みの政府アドレスから',
};

/**
 * ラベル付きアドレスとの関係から資金の向きを判定する。該当しなければ null。
 * @param {(address: string) => string|null} categoryOf アドレスの分類（未登録は null）
 */
export function flowDirection(detail, categoryOf) {
  const from = new Set(detail.senders.map(categoryOf));
  const to = new Set(detail.receivers.map(categoryOf));
  if (from.has('exchange') && to.has('exchange')) return 'exchange_internal';
  if (to.has('exchange')) return 'to_exchange';
  if (from.has('exchange')) return 'from_exchange';
  if (from.has('government')) return 'government_out';
  return null;
}

/** 保有期間（日）を「3.2年」「45日」のように表す。 */
export function formatAge(days) {
  if (days >= 365) return `${(days / 365).toFixed(1)}年`;
  if (days >= 1) return `${Math.round(days)}日`;
  return '1日未満';
}

export const KIND_LABELS = {
  transfer: '送金',
  self: 'ほぼお釣り',
  consolidation: '集約',
  batch: '一括出金',
};
