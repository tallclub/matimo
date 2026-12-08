/**
 * The number formats the TEXT function understands: plain numbers, percentages and dates.
 * Any other format is reported, not approximated.
 * Mirrors: python/packages/spreadsheet/src/matimo_spreadsheet/_formula_text.py
 */

import { Unsupported } from './formula-parse.js';
import { toDate } from './formula-dates.js';
import { round15 } from './formula-values.js';

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const NUMERIC = /^(\$|₹|€|£)?(#,##)?(0+)(\.(0+))?(%)?$/;
const DATE = /^(yyyy|yy|mmmm|mmm|mm|m|dddd|ddd|dd|d|[-/ .,])+$/i;

function formatNumber(value: number, match: RegExpExecArray): string {
  const [, currency = '', grouped, zeros, , decimals = '', percent = ''] = match;
  const places = decimals.length;
  const factor = 10 ** places;
  const scaled = round15(Math.abs(value) * (percent ? 100 : 1) * factor);
  const digits = String(Math.round(scaled)).padStart(places + zeros.length, '0');
  let integer = digits.slice(0, digits.length - places);
  if (integer.includes('e')) throw new Unsupported('TEXT of a number this large');
  if (grouped) integer = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const fraction = places ? `.${digits.slice(digits.length - places)}` : '';
  const sign = value < 0 && Math.round(scaled) !== 0 ? '-' : '';
  return `${sign}${currency}${integer}${fraction}${percent}`;
}

function formatDate(date: Date, format: string): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const month = date.getUTCMonth();
  const day = date.getUTCDate();
  const week = date.getUTCDay();
  const parts: Record<string, string> = {
    yyyy: String(date.getUTCFullYear()),
    yy: pad(date.getUTCFullYear() % 100),
    mmmm: MONTHS[month],
    mmm: MONTHS[month].slice(0, 3),
    mm: pad(month + 1),
    m: String(month + 1),
    dddd: DAYS[week],
    ddd: DAYS[week].slice(0, 3),
    dd: pad(day),
    d: String(day),
  };
  return format.replace(/yyyy|yy|mmmm|mmm|mm|m|dddd|ddd|dd|d/gi, (t) => parts[t.toLowerCase()]);
}

export function formatValue(value: number, format: string, date1904: boolean): string {
  const numeric = NUMERIC.exec(format);
  if (numeric) return formatNumber(value, numeric);
  if (DATE.test(format) && /[ymd]/i.test(format)) {
    return formatDate(toDate(Math.floor(value), date1904), format);
  }
  throw new Unsupported(`TEXT with the format "${format}"`);
}
