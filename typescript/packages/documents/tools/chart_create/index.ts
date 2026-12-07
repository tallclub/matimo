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
import { MAX_POINTS, MAX_SERIES, MAX_SLICES, TYPES, renderChart } from '../shared/chart.js';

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
    throw invalid(`Invalid ${name}`, { reason: `${name} must be a list of short texts` });
  }
  return value as string[];
}

export default async function chartCreate(params: Params) {
  const { chartType, series } = params;
  const resolved = resolvePath(params.filePath, 'filePath', ['.svg']);
  if (!TYPES.includes(chartType)) {
    throw invalid('Unknown chartType', { chartType, supportedTypes: TYPES });
  }
  const labels = texts(params.labels, 'labels');
  const maxPoints = chartType === 'pie' ? MAX_SLICES : MAX_POINTS;
  if (labels.length === 0 || labels.length > maxPoints) {
    throw invalid('Invalid labels', { count: labels.length, max: maxPoints });
  }
  const maxSeries = chartType === 'pie' ? 1 : MAX_SERIES;
  if (!Array.isArray(series) || series.length === 0 || series.length > maxSeries) {
    throw invalid('Invalid series', { reason: `give 1 to ${maxSeries} lists of numbers` });
  }
  for (const row of series) {
    if (
      !Array.isArray(row) ||
      row.length !== labels.length ||
      !row.every((v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1e12)
    ) {
      throw invalid('Invalid series', {
        reason: 'each series needs one number per label, up to 1e12 in size',
      });
    }
  }
  const names = params.seriesNames === undefined ? [] : texts(params.seriesNames, 'seriesNames');
  if (names.length && names.length !== series.length) {
    throw invalid('Invalid seriesNames', { reason: 'give one name per series' });
  }
  const [title, xLabel, yLabel] = texts(
    [params.title ?? '', params.xLabel ?? '', params.yLabel ?? ''],
    'title'
  );
  checkNotExisting(resolved, params.overwrite === true);

  const svg = renderChart({
    type: chartType,
    labels,
    series: series as number[][],
    names,
    title,
    xLabel,
    yLabel,
  });
  const data = Buffer.from(svg, 'utf8');
  saveFile(resolved, data);
  return { success: true, filePath: resolved, bytes: data.length };
}
