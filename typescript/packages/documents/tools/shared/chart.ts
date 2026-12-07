/**
 * Bar, line, pie and scatter charts as SVG. The two SDKs write the same bytes.
 * Mirrors: python/packages/documents/src/matimo_documents/_chart.py
 */

import { encodeXml, invalid } from './files.js';

export const TYPES = ['bar', 'line', 'pie', 'scatter'];
const COLOURS = [
  '#2563eb',
  '#ea580c',
  '#16a34a',
  '#9333ea',
  '#dc2626',
  '#0891b2',
  '#ca8a04',
  '#4b5563',
];
const WIDTH = 800;
const HEIGHT = 480;
const LEFT = 70;
const RIGHT = 20;
const TOP = 60;
const BOTTOM = 80;
export const MAX_SERIES = 8;
export const MAX_POINTS = 500;
export const MAX_SLICES = 24;

export interface Chart {
  type: string;
  labels: string[];
  series: number[][];
  names: string[];
  title: string;
  xLabel: string;
  yLabel: string;
}

/** Two decimals at most, without trailing zeros; halves round up in both SDKs. */
export function fmt(value: number): string {
  const scaled = Math.floor(Math.abs(value) * 100 + 0.5);
  const sign = value < 0 && scaled > 0 ? '-' : '';
  const whole = Math.floor(scaled / 100);
  const fraction = String(scaled % 100)
    .padStart(2, '0')
    .replace(/0+$/, '');
  return `${sign}${whole}${fraction ? `.${fraction}` : ''}`;
}

/** A round step that gives about five ticks across the span. */
function niceStep(span: number): number {
  const raw = span / 5;
  let power = 1;
  while (power * 10 <= raw) power *= 10;
  while (power > raw) power /= 10;
  for (const factor of [1, 2, 5, 10]) {
    if (raw <= factor * power) return factor * power;
  }
  return 10 * power;
}

function axis(low: number, high: number): { min: number; max: number; ticks: number[] } {
  if (low === high) {
    low -= 1;
    high += 1;
  }
  const step = niceStep(high - low);
  const first = Math.floor(low / step);
  const last = Math.ceil(high / step);
  const ticks: number[] = [];
  for (let i = first; i <= last; i++) ticks.push(i * step);
  return { min: ticks[0], max: ticks[ticks.length - 1], ticks };
}

function text(
  x: number,
  y: number,
  value: string,
  anchor = 'middle',
  size = 12,
  extra = ''
): string {
  return `<text x="${fmt(x)}" y="${fmt(y)}" font-size="${size}" text-anchor="${anchor}"${extra}>${encodeXml(value)}</text>`;
}

function legend(names: string[]): string[] {
  const out: string[] = [];
  let x = LEFT;
  names.forEach((name, i) => {
    out.push(
      `<rect x="${fmt(x)}" y="${HEIGHT - 20}" width="10" height="10" fill="${COLOURS[i % COLOURS.length]}"/>`,
      text(x + 14, HEIGHT - 11, name, 'start')
    );
    x += 14 + name.length * 7 + 18;
  });
  return out;
}

function pie(chart: Chart): string[] {
  const values = chart.series[0];
  const total = values.reduce((sum, v) => sum + v, 0);
  if (values.some((v) => v < 0) || total <= 0) {
    throw invalid('Invalid values', {
      reason: 'A pie chart needs values of zero or more, not all zero.',
    });
  }
  const cx = 280;
  const cy = 260;
  const r = 170;
  const out: string[] = [];
  let before = 0;
  values.forEach((value, i) => {
    const colour = COLOURS[i % COLOURS.length];
    const share = value / total;
    if (share >= 1) out.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${colour}"/>`);
    else if (share > 0) {
      const point = (part: number) => {
        const angle = part * 2 * Math.PI - Math.PI / 2;
        return `${fmt(cx + r * Math.cos(angle))} ${fmt(cy + r * Math.sin(angle))}`;
      };
      out.push(
        `<path d="M ${cx} ${cy} L ${point(before / total)} A ${r} ${r} 0 ${share > 0.5 ? 1 : 0} 1 ${point((before + value) / total)} Z" fill="${colour}"/>`
      );
    }
    before += value;
    out.push(
      `<rect x="500" y="${90 + i * 16}" width="10" height="10" fill="${colour}"/>`,
      text(516, 99 + i * 16, `${chart.labels[i]} (${fmt(share * 100)}%)`, 'start')
    );
  });
  return out;
}

function plot(chart: Chart): string[] {
  const { type, labels, series } = chart;
  const values = series.flat();
  // Bars start at zero; lines and points use the range of the data.
  const y =
    type === 'bar'
      ? axis(Math.min(0, ...values), Math.max(0, ...values))
      : axis(Math.min(...values), Math.max(...values));
  const plotWidth = WIDTH - LEFT - RIGHT;
  const plotHeight = HEIGHT - TOP - BOTTOM;
  const py = (v: number) => TOP + plotHeight - ((v - y.min) / (y.max - y.min)) * plotHeight;

  const out: string[] = [];
  for (const tick of y.ticks) {
    out.push(
      `<line x1="${LEFT}" y1="${fmt(py(tick))}" x2="${WIDTH - RIGHT}" y2="${fmt(py(tick))}" stroke="#e5e7eb"/>`,
      text(LEFT - 8, py(tick) + 4, fmt(tick), 'end')
    );
  }

  // Too many labels would overlap, so show every nth one.
  const every = Math.max(1, Math.ceil(labels.length / 12));
  if (type === 'scatter') {
    const xs = labels.map((label) => Number(label));
    if (labels.some((label, i) => label.trim() === '' || !Number.isFinite(xs[i]))) {
      throw invalid('Invalid labels', {
        reason: 'A scatter chart needs numbers as labels. For text labels use bar or line.',
      });
    }
    const x = axis(Math.min(...xs), Math.max(...xs));
    const px = (v: number) => LEFT + ((v - x.min) / (x.max - x.min)) * plotWidth;
    for (const tick of x.ticks) out.push(text(px(tick), TOP + plotHeight + 18, fmt(tick)));
    series.forEach((row, s) => {
      row.forEach((v, i) => {
        out.push(
          `<circle cx="${fmt(px(xs[i]))}" cy="${fmt(py(v))}" r="4" fill="${COLOURS[s % COLOURS.length]}"/>`
        );
      });
    });
    return out;
  }

  const slot = plotWidth / labels.length;
  const px = (i: number) => LEFT + slot * (i + 0.5);
  labels.forEach((label, i) => {
    if (i % every === 0) out.push(text(px(i), TOP + plotHeight + 18, label));
  });
  series.forEach((row, s) => {
    const colour = COLOURS[s % COLOURS.length];
    if (type === 'bar') {
      const width = (slot * 0.8) / series.length;
      row.forEach((v, i) => {
        const top = Math.min(py(v), py(0));
        out.push(
          `<rect x="${fmt(LEFT + slot * i + slot * 0.1 + width * s)}" y="${fmt(top)}" width="${fmt(width)}" height="${fmt(Math.abs(py(v) - py(0)))}" fill="${colour}"/>`
        );
      });
    } else {
      const points = row.map((v, i) => `${fmt(px(i))},${fmt(py(v))}`).join(' ');
      out.push(`<polyline points="${points}" fill="none" stroke="${colour}" stroke-width="2"/>`);
      row.forEach((v, i) =>
        out.push(`<circle cx="${fmt(px(i))}" cy="${fmt(py(v))}" r="3" fill="${colour}"/>`)
      );
    }
  });
  return out;
}

export function renderChart(chart: Chart): string {
  const out = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" font-family="sans-serif" fill="#111827">`,
    `<rect width="${WIDTH}" height="${HEIGHT}" fill="#ffffff"/>`,
  ];
  if (chart.title) out.push(text(WIDTH / 2, 30, chart.title, 'middle', 18));
  if (chart.type === 'pie') out.push(...pie(chart));
  else {
    out.push(...plot(chart));
    if (chart.xLabel) out.push(text(LEFT + (WIDTH - LEFT - RIGHT) / 2, HEIGHT - 34, chart.xLabel));
    if (chart.yLabel) {
      out.push(
        text(
          18,
          TOP + (HEIGHT - TOP - BOTTOM) / 2,
          chart.yLabel,
          'middle',
          12,
          ` transform="rotate(-90 18 ${fmt(TOP + (HEIGHT - TOP - BOTTOM) / 2)})"`
        )
      );
    }
    if (chart.names.length) out.push(...legend(chart.names));
  }
  out.push('</svg>');
  return `${out.join('\n')}\n`;
}
