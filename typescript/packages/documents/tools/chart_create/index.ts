/**
 * chart_create tool
 * Mirrors: python/packages/documents/src/matimo_documents/tools/chart_create/executor.py
 */

import {
  checkNotExisting,
  hasControlCharacters,
  invalid,
  resolvePath,
  saveFile,
} from '../shared/files.js';
import path from 'path';
import { MAX_POINTS, MAX_SERIES, MAX_SLICES, TYPES, renderChart } from '../shared/chart.js';
import { renderPng } from '../shared/png.js';

interface Params {
  filePath: string;
  chartType: string;
  labels: unknown;
  series: unknown;
  seriesNames?: unknown;
  title?: string;
  xLabel?: string;
  yLabel?: string;
  overwrite?: boolean;
}

function texts(value: unknown, name: string): string[] {
  if (
    !Array.isArray(value) ||
    !value.every((v) => typeof v === 'string' && v.length <= 200 && !hasControlCharacters(v))
  ) {
    throw invalid(`Invalid ${name}`, {
      reason: `${name} takes short texts of 200 characters at most, such as ["Jan","Feb"].`,
    });
  }
  return value as string[];
}

export default async function chartCreate(params: Params) {
  const { chartType, series } = params;
  const resolved = resolvePath(params.filePath, 'filePath', ['.png', '.svg']);
  if (!TYPES.includes(chartType)) {
    throw invalid('Unknown chartType', {
      chartType,
      supportedTypes: TYPES,
      reason: 'Use bar, line, pie or scatter.',
    });
  }
  const labels = texts(params.labels, 'labels');
  const maxPoints = chartType === 'pie' ? MAX_SLICES : MAX_POINTS;
  if (labels.length === 0 || labels.length > maxPoints) {
    throw invalid('Invalid labels', {
      count: labels.length,
      max: maxPoints,
      reason: `A ${chartType} chart takes 1 to ${maxPoints} labels and there are ${labels.length}.`,
    });
  }
  const maxSeries = chartType === 'pie' ? 1 : MAX_SERIES;
  const badSeries = (reason: string) => invalid('Invalid series', { reason });
  if (!Array.isArray(series) || series.length === 0 || !series.every(Array.isArray)) {
    throw badSeries('series is a list of lists of numbers, such as [[12, 3, 7]].');
  }
  const rows = series as unknown[][];
  // [[12], [3], [7]] for three labels is the usual mistake.
  if (labels.length > 1 && rows.length === labels.length && rows.every((r) => r.length === 1)) {
    throw badSeries(
      `Each series is one list with a number per label. Send [[${rows.map((r) => r[0]).join(', ')}]].`
    );
  }
  if (rows.length > maxSeries) {
    throw badSeries(
      `A ${chartType} chart takes ${maxSeries === 1 ? 'one series' : `${maxSeries} series at most`} and there are ${rows.length}.`
    );
  }
  rows.forEach((row, i) => {
    if (row.length !== labels.length) {
      throw badSeries(
        `Series ${i + 1} has ${row.length} numbers for ${labels.length} labels. Give one number per label.`
      );
    }
    if (!row.every((v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1e12)) {
      throw badSeries(`Series ${i + 1} must hold only numbers, up to 1e12 in size.`);
    }
  });
  const names = params.seriesNames === undefined ? [] : texts(params.seriesNames, 'seriesNames');
  if (names.length && names.length !== rows.length) {
    throw invalid('Invalid seriesNames', {
      reason: `Give one name per series: there are ${rows.length} series and ${names.length} names.`,
    });
  }
  const [title, xLabel, yLabel] = texts(
    [params.title ?? '', params.xLabel ?? '', params.yLabel ?? ''],
    'title'
  );
  checkNotExisting(resolved, params.overwrite === true);
  const png = path.extname(resolved).toLowerCase() === '.png';

  const svg = renderChart({
    type: chartType,
    labels,
    series: rows as number[][],
    names,
    title,
    xLabel,
    yLabel,
  });
  const data = png
    ? renderPng(svg, [...labels, ...names, title, xLabel, yLabel])
    : Buffer.from(svg, 'utf8');
  saveFile(resolved, data);
  return { success: true, filePath: resolved, bytes: data.length };
}
