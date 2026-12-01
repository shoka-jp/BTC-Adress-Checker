// クジラ観測用の純粋ロジック（DOM・ネットワーク非依存）。

export const SATS = 1e8;

// 公開情報で広く帰属が知られている大口アドレス。ラベルは推定であり、残高は実行時に取得する。
export const KNOWN_WHALES = [
  { address: '34xp4vRoCGJym3xR7yCVPFHoCNxv4Twseo', label: 'Binance コールドウォレット' },
  { address: '3M219KR5vEneNb47ewrPfWyb5jQ2DjxRP6', label: 'Binance コールドウォレット 2' },
  { address: '3LYJfcfHPXYJreMsASk2jkn69LWEYKzexb', label: 'Binance BTCB 準備金' },
  { address: 'bc1qgdjqv0av3q56jvd82tkdjpy7gdp9ut8tlqmgrpmv24sq90ecnvqqjwvw97', label: 'Bitfinex コールドウォレット' },
  { address: 'bc1ql49ydapnjafl5t2cp9zqpjwe6pdgmxy98859v2', label: 'Robinhood' },
  { address: 'bc1qjasf9z3h7w3jspkhtgatgpyvvzgpa2wwd2lr0eh5tx44reyn2k7sfc27a4', label: 'Tether 準備金' },
  { address: 'bc1qazcm763858nkj2dj986etajv6wquslv8uxwczt', label: '米国政府（Bitfinex ハック押収分）' },
  { address: 'bc1qa5wkgaew2dkv56kfvj49j0av5nml45x9ek9hz6', label: '米国政府（Silk Road 押収分）' },
  { address: '1Ay8vMC7R1UbyCCZRVULMV7iQpHSAbguJP', label: '"Mr. 100"（Upbit と推定）' },
  { address: '1FeexV6bAHb8ybZjqQMjJrcCrHGW9sb6uF', label: 'Mt.Gox ハッカー（休眠）' },
  { address: '1LdRcdxfbSnmCYYNdeYpUnztiYzVfBEQeC', label: '未特定の大口（休眠）' },
  { address: 'bc1q8yj0herd4r4yxszw3nkfvt53433thk0f5qst4g', label: '未特定の大口' },
];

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
    addresses: [...senders, ...outputs.map((o) => o.address)],
  };
}

export const KIND_LABELS = {
  transfer: '送金',
  self: 'ほぼお釣り',
  consolidation: '集約',
  batch: '一括出金',
};
