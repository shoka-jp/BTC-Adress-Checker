// 依存ライブラリなしの SVG 折れ線チャート（イベントマーカーとホバー表示つき）。

const SVG_NS = 'http://www.w3.org/2000/svg';
const BASE_MARGIN = { top: 12, right: 16, bottom: 28 };
const MAX_MARKERS = 1500;

const svg = (tag, attrs = {}) => {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
};

const pad2 = (n) => String(n).padStart(2, '0');
const dateParts = (ts) => {
  const d = new Date(ts * 1000);
  return [d.getUTCFullYear(), pad2(d.getUTCMonth() + 1), pad2(d.getUTCDate())];
};
export const formatDate = (ts) => dateParts(ts).join('-');

/** 年・月・日の区切りに合わせた目盛り。 */
function xTicks(t0, t1, count) {
  const span = t1 - t0;
  const first = new Date(t0 * 1000);
  const year = first.getUTCFullYear();
  const ticks = [];
  const push = (ms, label) => {
    const ts = ms / 1000;
    if (ts >= t0 && ts <= t1) ticks.push({ ts, label });
    return ts <= t1;
  };
  if (span > 3 * 365 * 86400) {
    const stride = Math.ceil(span / (365 * 86400) / count);
    for (let y = year; push(Date.UTC(y, 0, 1), String(y)); y += stride);
  } else if (span > 90 * 86400) {
    const stride = Math.ceil(span / (30 * 86400) / count);
    for (let m = first.getUTCMonth(); ; m += stride) {
      const ms = Date.UTC(year, m, 1);
      if (!push(ms, dateParts(ms / 1000).slice(0, 2).join('-'))) break;
    }
  } else {
    const stride = Math.max(1, Math.ceil(span / 86400 / count)) * 86400;
    for (let ts = Math.ceil(t0 / 86400) * 86400; ts <= t1; ts += stride) {
      push(ts * 1000, dateParts(ts).slice(1).join('-'));
    }
  }
  return ticks;
}

function linearTicks(min, max, count = 5) {
  const rawStep = (max - min) / count || 1;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const step = [1, 2, 5, 10].map((m) => m * magnitude).find((s) => s >= rawStep);
  const ticks = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) ticks.push(v);
  return ticks;
}

function logTicks(min, max) {
  const ticks = [];
  for (let e = Math.floor(Math.log10(min)); e <= Math.ceil(Math.log10(max)); e += 1) {
    for (const m of [1, 2, 5]) {
      const v = m * 10 ** e;
      if (v >= min && v <= max) ticks.push(v);
    }
  }
  return ticks.length > 8 ? ticks.filter((v) => /^1/.test(v.toExponential())) : ticks;
}

/**
 * @param {HTMLElement} container
 * @param {object} opts
 * @param {[number, number][]} opts.series  [ts, value] の時刻昇順
 * @param {string} opts.seriesName
 * @param {string} opts.color               線の色（CSS 値）
 * @param {boolean} [opts.step]             階段状に描く
 * @param {(v: number) => string} opts.format 値の表示形式
 * @param {{ts: number, value: number, kind: 'in'|'out', weight: number, text: string}[]} [opts.markers]
 * @param {number} [opts.markerSize] 印の大きさを固定する（省略時は weight に応じて変える）
 * @param {{name: string, color: string, series: [number, number][]}[]} [opts.lines] 同じ軸に重ねる線
 */
export function renderChart(container, opts) {
  const draw = () => drawChart(container, opts);
  draw();
  const observer = new ResizeObserver(draw);
  observer.observe(container);
  return () => observer.disconnect();
}

function drawChart(container, { series, seriesName, color, step = false, format, markers = [], markerSize = null, lines = [] }) {
  container.replaceChildren();
  if (series.length < 2) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = 'チャートを描くにはデータが足りません。';
    container.append(empty);
    return;
  }

  const width = Math.max(container.clientWidth, 320);
  const height = 300;
  const t0 = series[0][0];
  const t1 = series[series.length - 1][0];
  const values = [series, ...lines.map((line) => line.series)].flat().map(([, v]) => v);
  let min = Math.min(...values);
  let max = Math.max(...values);
  const useLog = min > 0 && max / min > 20;
  if (!useLog) {
    const padding = (max - min) * 0.06 || Math.abs(max) * 0.1 || 1;
    min = min >= 0 && min - padding < 0 ? 0 : min - padding;
    max += padding;
  }

  const yTicks = useLog ? logTicks(min, max) : linearTicks(min, max);
  const left = 16 + 6.5 * Math.max(...yTicks.map((v) => format(v).length), 4);
  const MARGIN = { ...BASE_MARGIN, left };
  const plotW = width - MARGIN.left - MARGIN.right;
  const plotH = height - MARGIN.top - MARGIN.bottom;

  const x = (ts) => MARGIN.left + ((ts - t0) / (t1 - t0 || 1)) * plotW;
  const scale = useLog ? Math.log10 : (v) => v;
  const y = (v) => MARGIN.top + plotH - ((scale(v) - scale(min)) / (scale(max) - scale(min) || 1)) * plotH;

  const root = svg('svg', { width, height, viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': seriesName });

  for (const v of yTicks) {
    root.append(svg('line', { class: 'grid', x1: MARGIN.left, x2: width - MARGIN.right, y1: y(v), y2: y(v) }));
    const label = svg('text', { class: 'tick', x: MARGIN.left - 8, y: y(v) + 4, 'text-anchor': 'end' });
    label.textContent = format(v);
    root.append(label);
  }
  for (const tick of xTicks(t0, t1, Math.max(3, Math.floor(plotW / 110)))) {
    const nearEdge = x(tick.ts) > width - MARGIN.right - 28;
    const label = svg('text', { class: 'tick', x: x(tick.ts), y: height - 8, 'text-anchor': nearEdge ? 'end' : 'middle' });
    label.textContent = tick.label;
    root.append(label);
  }
  root.append(
    svg('line', { class: 'axis', x1: MARGIN.left, x2: width - MARGIN.right, y1: MARGIN.top + plotH, y2: MARGIN.top + plotH }),
  );

  let path = '';
  series.forEach(([ts, v], i) => {
    if (i === 0) path += `M${x(ts).toFixed(1)},${y(v).toFixed(1)}`;
    else if (step) path += `H${x(ts).toFixed(1)}V${y(v).toFixed(1)}`;
    else path += `L${x(ts).toFixed(1)},${y(v).toFixed(1)}`;
  });
  for (const line of lines) {
    const d = line.series.map(([ts, v], i) => `${i ? 'L' : 'M'}${x(ts).toFixed(1)},${y(v).toFixed(1)}`).join('');
    root.append(svg('path', { d, fill: 'none', style: `stroke:${line.color}`, 'stroke-width': 1.5, 'stroke-linejoin': 'round' }));
  }
  root.append(svg('path', { d: path, fill: 'none', style: `stroke:${color}`, 'stroke-width': 2, 'stroke-linejoin': 'round' }));

  // マーカーは大きい取引を優先して描き、小さいものを上に重ねる
  const shown = [...markers]
    .filter((m) => m.ts >= t0 && m.ts <= t1 && (!useLog || m.value > 0))
    .sort((a, b) => b.weight - a.weight)
    .slice(0, MAX_MARKERS);
  const maxWeight = shown.length ? shown[0].weight : 1;
  const placed = shown.map((m) => {
    const size = markerSize ?? 5 + 7 * Math.sqrt(m.weight / maxWeight);
    const cx = x(m.ts);
    const cy = y(m.value);
    const dir = m.kind === 'in' ? -1 : 1;
    const points = `${cx},${cy + dir * size} ${cx - size},${cy - dir * size * 0.7} ${cx + size},${cy - dir * size * 0.7}`;
    root.append(svg('polygon', { class: `marker marker-${m.kind}`, points }));
    return { ...m, cx, cy };
  });

  const crosshair = svg('line', { class: 'crosshair', y1: MARGIN.top, y2: MARGIN.top + plotH, visibility: 'hidden' });
  const dot = svg('circle', { r: 4, style: `fill:${color}`, class: 'hover-dot', visibility: 'hidden' });
  const hit = svg('rect', { x: MARGIN.left, y: MARGIN.top, width: plotW, height: plotH, fill: 'transparent' });
  root.append(crosshair, dot, hit);

  const tooltip = document.createElement('div');
  tooltip.className = 'chart-tooltip';
  tooltip.hidden = true;
  container.append(root, tooltip);

  const nearestPoint = (points, ts) => {
    let lo = 0;
    let hi = points.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (points[mid][0] < ts) lo = mid + 1;
      else hi = mid;
    }
    if (step) return points[points[lo][0] > ts && lo > 0 ? lo - 1 : lo];
    return lo > 0 && ts - points[lo - 1][0] < points[lo][0] - ts ? points[lo - 1] : points[lo];
  };
  const pointAt = (ts) => nearestPoint(series, ts);

  const hide = () => {
    tooltip.hidden = true;
    crosshair.setAttribute('visibility', 'hidden');
    dot.setAttribute('visibility', 'hidden');
  };
  const move = (event) => {
    const box = root.getBoundingClientRect();
    const px = event.clientX - box.left;
    const py = event.clientY - box.top;
    const ts = t0 + ((px - MARGIN.left) / plotW) * (t1 - t0);
    const [pts, pv] = pointAt(ts);

    let nearest = null;
    let best = 14 ** 2;
    for (const m of placed) {
      const distance = (m.cx - px) ** 2 + (m.cy - py) ** 2;
      if (distance < best) {
        best = distance;
        nearest = m;
      }
    }

    const cx = nearest ? nearest.cx : x(step ? Math.max(ts, t0) : pts);
    crosshair.setAttribute('x1', cx);
    crosshair.setAttribute('x2', cx);
    crosshair.setAttribute('visibility', 'visible');
    dot.setAttribute('cx', cx);
    dot.setAttribute('cy', y(nearest ? nearest.value : pv));
    dot.setAttribute('visibility', nearest ? 'hidden' : 'visible');

    const rows = nearest
      ? [formatDate(nearest.ts), nearest.text]
      : [
          formatDate(step ? ts : pts),
          `${seriesName}: ${format(pv)}`,
          ...lines.filter((line) => line.series.length && pts >= line.series[0][0]).map((line) => `${line.name}: ${format(nearestPoint(line.series, pts)[1])}`),
        ];
    tooltip.replaceChildren(
      ...rows.map((line, i) => {
        const row = document.createElement('div');
        if (i === 0) row.className = 'muted';
        row.textContent = line;
        return row;
      }),
    );
    tooltip.hidden = false;
    const flip = cx > width - 190;
    tooltip.style.left = flip ? '' : `${cx + 12}px`;
    tooltip.style.right = flip ? `${width - cx + 12}px` : '';
    tooltip.style.top = `${Math.max(4, Math.min(py - 12, height - 70))}px`;
  };
  hit.addEventListener('pointermove', move);
  hit.addEventListener('pointerdown', move);
  hit.addEventListener('pointerleave', hide);
}
