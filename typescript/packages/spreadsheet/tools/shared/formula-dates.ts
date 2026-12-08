/**
 * Excel counts days from the end of 1899. Dates before 1 March 1900 are not calculated, because
 * Excel believes 1900 had a 29 February.
 * Mirrors: python/packages/spreadsheet/src/matimo_spreadsheet/_formula_dates.py
 */

import { Unsupported } from './formula-parse.js';
import { NUM, VALUE, round15, type Scalar, type Value } from './formula-values.js';
import type { Context, ExcelFunction } from './formula-functions.js';

const DAY = 86_400_000;
const EPOCH = Date.UTC(1899, 11, 30);
const SHIFT_1904 = 1462;

/** The calendar date of a serial number, in UTC so that no time zone moves it. */
export function toDate(serial: number, date1904: boolean): Date {
  const days = serial + (date1904 ? SHIFT_1904 : 0);
  if (days < 0 || days >= 2_958_466) throw NUM;
  if (days < 61) throw new Unsupported('dates before 1 March 1900 are not calculated');
  // Round to the millisecond, so that 0.5625 is exactly 13:30.
  return new Date(EPOCH + Math.round(days * DAY));
}

export function toSerial(date: Date, date1904: boolean): number {
  return (date.getTime() - EPOCH) / DAY - (date1904 ? SHIFT_1904 : 0);
}

/** DATE as Excel does it: months and days past the end roll over. */
function dateSerial(year: number, month: number, day: number, date1904: boolean): number {
  const full = year >= 0 && year < 1900 ? year + 1900 : year;
  if (full < 1900 || full > 9999) throw NUM;
  if (Math.abs(month) > 32_767 || Math.abs(day) > 32_767) {
    throw new Unsupported('DATE with a month or day beyond 32767');
  }
  const date = new Date(Date.UTC(full, month - 1, 1));
  date.setUTCFullYear(full + Math.floor((month - 1) / 12));
  const serial = toSerial(date, date1904) + day - 1;
  // 2958465 is 31 December 9999, the last date Excel has.
  if (!(serial >= 0 && serial <= 2_958_465)) throw NUM;
  return serial;
}

/** The same day some months away, or the last day of that month when it is shorter. */
function addMonths(serial: number, months: number, date1904: boolean, end: boolean): number {
  const date = toDate(Math.floor(serial), date1904);
  const first = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months, 1);
  const target = new Date(first);
  const last = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)
  ).getUTCDate();
  target.setUTCDate(end ? last : Math.min(date.getUTCDate(), last));
  return toSerial(target, date1904);
}

interface Helpers {
  number(value: Value): number;
  whole(value: Value): number;
  strict(value: Value): number;
  scalar(value: Value): Scalar;
  optional(args: Value[], index: number, fallback: number): number;
  numbers(args: Value[], context: Context): number[];
  text(value: Value): string;
}

type Define = (
  names: string,
  min: number,
  max: number,
  takes: string,
  run: ExcelFunction['run']
) => void;

export function dateFunctions(define: Define, h: Helpers): void {
  const date = (value: Value, context: Context) => toDate(h.number(value), context.date1904);
  const today = (context: Context) => {
    const now = context.now;
    const local = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
    return toSerial(local, context.date1904);
  };
  define('DATE', 3, 3, 'v', ([y, m, d], context) =>
    dateSerial(h.whole(y), h.whole(m), h.whole(d), context.date1904)
  );
  define('YEAR', 1, 1, 'v', ([v], context) => date(v, context).getUTCFullYear());
  define('MONTH', 1, 1, 'v', ([v], context) => date(v, context).getUTCMonth() + 1);
  define('DAY', 1, 1, 'v', ([v], context) => date(v, context).getUTCDate());
  // Hours, minutes and seconds depend only on the fraction of a day.
  const seconds = (value: Value) => {
    const serial = h.number(value);
    if (serial < 0 || serial >= 2_958_466) throw NUM;
    return Math.round((serial - Math.floor(serial)) * 86_400) % 86_400;
  };
  define('HOUR', 1, 1, 'v', ([v]) => Math.floor(seconds(v) / 3600));
  define('MINUTE', 1, 1, 'v', ([v]) => Math.floor(seconds(v) / 60) % 60);
  define('SECOND', 1, 1, 'v', ([v]) => seconds(v) % 60);
  define('TIME', 3, 3, 'v', ([a, b, c]) => {
    const parts = [a, b, c].map((v) => h.whole(v));
    const total = parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (total < 0 || parts.some((p) => p > 32_767)) throw NUM;
    return (total % 86_400) / 86_400;
  });
  define('TODAY', 0, 0, 'v', (_, context) => today(context));
  define('NOW', 0, 0, 'v', (_, context) => {
    const now = context.now;
    return (
      today(context) + (now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds()) / 86_400
    );
  });
  define('WEEKDAY', 1, 2, 'v', (args, context) => {
    const day = date(args[0], context).getUTCDay(); // Sunday is 0
    const type = h.optional(args, 1, 1);
    if (type === 1) return day + 1;
    if (type === 2) return ((day + 6) % 7) + 1;
    if (type === 3) return (day + 6) % 7;
    throw NUM;
  });
  define(
    'DAYS',
    2,
    2,
    'v',
    ([end, start]) => Math.floor(h.number(end)) - Math.floor(h.number(start))
  );
  define('EDATE', 2, 2, 'v', ([start, months], context) =>
    addMonths(h.strict(start), Math.trunc(h.strict(months)), context.date1904, false)
  );
  define('EOMONTH', 2, 2, 'v', ([start, months], context) =>
    addMonths(h.strict(start), Math.trunc(h.strict(months)), context.date1904, true)
  );
  define('DATEDIF', 3, 3, 'v', ([from, to, unit], context) => {
    const first = Math.floor(h.number(from));
    const last = Math.floor(h.number(to));
    if (first > last) throw NUM;
    const kind = h.text(unit).toUpperCase();
    if (kind === 'D') return last - first;
    const a = toDate(first, context.date1904);
    const b = toDate(last, context.date1904);
    const months =
      (b.getUTCFullYear() - a.getUTCFullYear()) * 12 +
      b.getUTCMonth() -
      a.getUTCMonth() -
      (b.getUTCDate() < a.getUTCDate() ? 1 : 0);
    if (kind === 'M') return months;
    if (kind === 'Y') return Math.floor(months / 12);
    if (kind === 'YM') return months % 12;
    if (kind === 'MD' || kind === 'YD') {
      throw new Unsupported(`DATEDIF "${kind}" gives unreliable results in Excel`);
    }
    throw VALUE;
  });
  define('NETWORKDAYS', 2, 3, 'vva', (args, context) => {
    let first = Math.floor(round15(h.number(args[0])));
    let last = Math.floor(round15(h.number(args[1])));
    const sign = first > last ? -1 : 1;
    if (sign < 0) [first, last] = [last, first];
    context.spend(last - first);
    const holidays = new Set(
      args.length > 2 ? h.numbers([args[2]], context).map((v) => Math.floor(v)) : []
    );
    let days = 0;
    for (let serial = first; serial <= last; serial++) {
      const day = toDate(serial, context.date1904).getUTCDay();
      if (day !== 0 && day !== 6 && !holidays.has(serial)) days++;
    }
    return sign * days;
  });
}
