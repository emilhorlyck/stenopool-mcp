/**
 * Every number an agent reports comes from here, so the model never does the
 * arithmetic on health data itself. Pure functions; no I/O.
 *
 * Ranges follow the international time-in-range consensus: TIR 3.9-10.0,
 * below <3.9 (very low <3.0), above >10.0 (very high >13.9) mmol/L. Tight range
 * is 3.9-7.8. GMI uses the formula in Tidepool's summary docs.
 */

import type { DeviceRecord } from './types.ts';

export const TIME_ZONE = 'Europe/Copenhagen';
const MINUTE = 60_000;
const DAY = 86_400_000;

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Weekday = (typeof WEEKDAYS)[number];

export interface LocalParts {
  date: string;
  hour: number;
  minute: number;
  weekday: Weekday;
}

const partsFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIME_ZONE,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  weekday: 'short',
});

export function localParts(ms: number): LocalParts {
  const p: Record<string, string> = {};
  for (const { type, value } of partsFormat.formatToParts(ms)) p[type] = value;
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    hour: Number(p.hour),
    minute: Number(p.minute),
    weekday: (p.weekday ?? 'Mon').toLowerCase() as Weekday,
  };
}

/** The UTC instant at which a local calendar date starts (handles DST). */
export function localDayStart(date: string): number {
  const utcMidnight = Date.parse(`${date}T00:00:00Z`);
  let guess = utcMidnight;
  for (let i = 0; i < 3; i++) {
    const p = localParts(guess);
    const shown = Date.parse(
      `${p.date}T${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}:00Z`,
    );
    const next = guess - (shown - utcMidnight);
    if (next === guess) break;
    guess = next;
  }
  return guess;
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T12:00:00Z`) + days * DAY).toISOString().slice(0, 10);
}

export interface Period {
  start: string;
  end: string;
  startMs: number;
  /** Exclusive, and never later than now. */
  endMs: number;
  days: number;
}

export function resolvePeriod(
  input: { start?: string | undefined; end?: string | undefined; days?: number | undefined },
  now: number,
): Period {
  const today = localParts(now).date;
  const end = input.end ?? (input.start && input.days ? addDays(input.start, input.days - 1) : today);
  const days = input.days ?? 14;
  const start = input.start ?? addDays(end, -(days - 1));
  if (start > end) throw new RangeError('start must not be after end');
  const count = Math.round((Date.parse(end) - Date.parse(start)) / DAY) + 1;
  if (count > 180) throw new RangeError('A period can be at most 180 days');
  return {
    start,
    end,
    startMs: localDayStart(start),
    endMs: Math.min(localDayStart(addDays(end, 1)), now),
    days: count,
  };
}

export function previousPeriod(p: Period): Period {
  const end = addDays(p.start, -1);
  const start = addDays(end, -(p.days - 1));
  return { start, end, startMs: localDayStart(start), endMs: p.startMs, days: p.days };
}

export interface TimeFilter {
  /** Local hours, from inclusive, to exclusive. from > to wraps past midnight, e.g. 22 to 6. */
  hours?: { from: number; to: number } | undefined;
  weekdays?: Weekday[] | undefined;
}

export function matchesFilter(ms: number, filter: TimeFilter): boolean {
  const p = localParts(ms);
  if (filter.weekdays?.length && !filter.weekdays.includes(p.weekday)) return false;
  if (filter.hours) {
    const { from, to } = filter.hours;
    const inside = from <= to ? p.hour >= from && p.hour < to : p.hour >= from || p.hour < to;
    if (!inside) return false;
  }
  return true;
}

const round = (n: number, digits = 1): number => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};

const quantile = (sorted: number[], q: number): number => {
  const i = (sorted.length - 1) * q;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return (sorted[lo] ?? 0) + ((sorted[hi] ?? 0) - (sorted[lo] ?? 0)) * (i - lo);
};

export interface Reading {
  ms: number;
  value: number;
  deviceId?: string | undefined;
}

export interface Cleaned {
  records: DeviceRecord[];
  duplicates_removed: number;
}

/**
 * Stenopool can receive one device through several routes (cable and cloud),
 * so the same reading or bolus may appear twice with different ids.
 */
export function dedupe(records: DeviceRecord[]): Cleaned {
  const seenIds = new Set<string>();
  const seenKeys = new Set<string>();
  const out: DeviceRecord[] = [];
  let removed = 0;
  const sorted = [...records].sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
  const lastCbg: { ms: number; value: number }[] = [];
  for (const r of sorted) {
    if (r.id) {
      if (seenIds.has(r.id)) {
        removed++;
        continue;
      }
      seenIds.add(r.id);
    }
    const ms = Date.parse(r.time);
    if (r.type === 'cbg' && r.value !== undefined) {
      while (lastCbg[0] && ms - lastCbg[0].ms > 90_000) lastCbg.shift();
      const value = r.value;
      if (lastCbg.some((c) => Math.abs(c.value - value) < 0.15 && ms - c.ms < 60_000)) {
        removed++;
        continue;
      }
      lastCbg.push({ ms, value });
    } else if (r.type !== 'upload') {
      const second = Math.floor(ms / 1000);
      const key = [r.type, r.subType, second, r.normal, r.extended, r.rate, r.duration, r.carbInput, r.value, r.alarmType].join('|');
      if (seenKeys.has(key)) {
        removed++;
        continue;
      }
      seenKeys.add(key);
    }
    out.push(r);
  }
  return { records: out, duplicates_removed: removed };
}

export function glucoseReadings(records: DeviceRecord[], type: 'cbg' | 'smbg' = 'cbg'): Reading[] {
  return records
    .filter((r) => r.type === type && typeof r.value === 'number')
    .map((r) => ({ ms: Date.parse(r.time), value: r.value as number, deviceId: r.deviceId }))
    .sort((a, b) => a.ms - b.ms);
}

/** Typical minutes between sensor readings, snapped to the usual device intervals. */
export function sensorInterval(readings: Reading[]): number {
  const gaps: number[] = [];
  for (let i = 1; i < readings.length; i++) {
    const a = readings[i - 1];
    const b = readings[i];
    if (a && b) gaps.push((b.ms - a.ms) / MINUTE);
  }
  if (!gaps.length) return 5;
  gaps.sort((x, y) => x - y);
  const median = quantile(gaps, 0.5);
  return [1, 5, 15].reduce((best, v) => (Math.abs(v - median) < Math.abs(best - median) ? v : best), 5);
}

export function glucoseStats(readings: Reading[]) {
  const n = readings.length;
  if (!n) return null;
  const pct = (fn: (v: number) => boolean) => round((readings.filter((r) => fn(r.value)).length / n) * 100);
  const mean = readings.reduce((s, r) => s + r.value, 0) / n;
  const sd =
    n > 1 ? Math.sqrt(readings.reduce((s, r) => s + (r.value - mean) ** 2, 0) / (n - 1)) : 0;
  const gmiMmolMol = 12.71 + 4.70587 * mean;
  return {
    readings: n,
    mean_glucose: round(mean),
    sd: round(sd),
    cv_pct: round((sd / mean) * 100),
    gmi_mmol_mol: round(gmiMmolMol),
    gmi_pct: round(gmiMmolMol * 0.09148 + 2.152),
    tir_3_9_10_pct: pct((v) => v >= 3.9 && v <= 10),
    tight_3_9_7_8_pct: pct((v) => v >= 3.9 && v <= 7.8),
    below_3_9_pct: pct((v) => v < 3.9),
    very_low_below_3_0_pct: pct((v) => v < 3),
    above_10_pct: pct((v) => v > 10),
    very_high_above_13_9_pct: pct((v) => v > 13.9),
  };
}

export function glucosePattern(readings: Reading[], bucket: 'hour' | 'weekday') {
  const groups = new Map<number, number[]>();
  for (const r of readings) {
    const p = localParts(r.ms);
    const key = bucket === 'hour' ? p.hour : WEEKDAYS.indexOf(p.weekday);
    const list = groups.get(key);
    if (list) list.push(r.value);
    else groups.set(key, [r.value]);
  }
  const buckets = [...groups.entries()]
    .sort(([a], [b]) => a - b)
    .map(([key, values]) => {
      values.sort((a, b) => a - b);
      return {
        bucket: bucket === 'hour' ? `${String(key).padStart(2, '0')}:00` : WEEKDAYS[key],
        readings: values.length,
        p10: round(quantile(values, 0.1)),
        p25: round(quantile(values, 0.25)),
        median: round(quantile(values, 0.5)),
        p75: round(quantile(values, 0.75)),
        p90: round(quantile(values, 0.9)),
      };
    });
  const usable = buckets.filter((b) => b.readings >= 12);
  const byMedian = [...usable].sort((a, b) => a.median - b.median);
  return {
    buckets,
    lowest_bucket: byMedian[0]?.bucket ?? null,
    highest_bucket: byMedian.at(-1)?.bucket ?? null,
  };
}

export interface EpisodeOptions {
  kind: 'low' | 'high';
  threshold: number;
  minMinutes: number;
}

export interface Episode {
  startMs: number;
  endMs: number;
  extreme: number;
  endedByDataGap: boolean;
}

/**
 * An episode continues until glucose has been back in range for 15 minutes,
 * or until the data stops for over 30 minutes.
 */
export function findEpisodes(readings: Reading[], opts: EpisodeOptions): Episode[] {
  const beyond = (v: number) => (opts.kind === 'low' ? v < opts.threshold : v > opts.threshold);
  const more = (a: number, b: number) => (opts.kind === 'low' ? Math.min(a, b) : Math.max(a, b));
  const episodes: Episode[] = [];
  let cur: Episode | null = null;
  let recoveredAt: number | null = null;
  let previous: number | null = null;

  const close = (byGap: boolean) => {
    if (cur && cur.endMs - cur.startMs >= opts.minMinutes * MINUTE) {
      cur.endedByDataGap = byGap;
      episodes.push(cur);
    }
    cur = null;
    recoveredAt = null;
  };

  for (const r of readings) {
    if (cur && previous !== null && r.ms - previous > 30 * MINUTE) close(true);
    previous = r.ms;
    if (beyond(r.value)) {
      recoveredAt = null;
      if (cur) {
        const open: Episode = cur;
        open.endMs = r.ms;
        open.extreme = more(open.extreme, r.value);
      } else {
        cur = { startMs: r.ms, endMs: r.ms, extreme: r.value, endedByDataGap: false };
      }
    } else if (cur) {
      recoveredAt ??= r.ms;
      if (r.ms - recoveredAt >= 15 * MINUTE) close(false);
    }
  }
  close(false);
  return episodes;
}

const bolusUnits = (r: DeviceRecord): number => (r.normal ?? 0) + (r.extended ?? 0);

/** wizard carbs, plus food entries that aren't within two minutes of one, to avoid counting a meal twice. */
export function carbEntries(records: DeviceRecord[]): { ms: number; grams: number }[] {
  const wizard = records
    .filter((r) => r.type === 'wizard' && (r.carbInput ?? 0) > 0)
    .map((r) => ({ ms: Date.parse(r.time), grams: r.carbInput as number }));
  const food = records
    .filter((r) => r.type === 'food' && (r.nutrition?.carbohydrate?.net ?? 0) > 0)
    .map((r) => ({ ms: Date.parse(r.time), grams: r.nutrition?.carbohydrate?.net as number }))
    .filter((f) => !wizard.some((w) => Math.abs(w.ms - f.ms) < 2 * MINUTE));
  return [...wizard, ...food].sort((a, b) => a.ms - b.ms);
}

export function insulinCarbSummary(records: DeviceRecord[], period: Period, filter: TimeFilter) {
  const days = new Map<string, { basal: number; bolus: number; carbs: number }>();
  const day = (date: string) => {
    let d = days.get(date);
    if (!d) days.set(date, (d = { basal: 0, bolus: 0, carbs: 0 }));
    return d;
  };
  const inside = (ms: number) => ms >= period.startMs && ms < period.endMs && matchesFilter(ms, filter);
  let bolusCount = 0;
  let basalSegments = 0;

  for (const r of records) {
    if (r.type === 'bolus') {
      const ms = Date.parse(r.time);
      if (!inside(ms)) continue;
      day(localParts(ms).date).bolus += bolusUnits(r);
      bolusCount++;
    } else if (r.type === 'basal' && r.duration) {
      basalSegments++;
      const rate = r.rate ?? 0;
      const start = Date.parse(r.time);
      // Walk in 5-minute slices so a segment is split across days and hour filters.
      const step = 5 * MINUTE;
      for (let t = start; t < start + r.duration; t += step) {
        const slice = Math.min(step, start + r.duration - t);
        if (inside(t)) day(localParts(t).date).basal += (rate * slice) / 3_600_000;
      }
    }
  }
  for (const c of carbEntries(records)) {
    if (inside(c.ms)) day(localParts(c.ms).date).carbs += c.grams;
  }

  const entries = [...days.values()];
  const insulinDays = entries.filter((d) => d.basal + d.bolus > 0);
  const n = insulinDays.length;
  const sum = (f: (d: { basal: number; bolus: number; carbs: number }) => number) =>
    entries.reduce((s, d) => s + f(d), 0);
  const totalBasal = sum((d) => d.basal);
  const totalBolus = sum((d) => d.bolus);
  const total = totalBasal + totalBolus;
  return {
    days_with_insulin_data: n,
    bolus_count: bolusCount,
    has_basal_data: basalSegments > 0,
    avg_total_units_per_day: n ? round(total / n) : null,
    avg_basal_units_per_day: n ? round(totalBasal / n) : null,
    avg_bolus_units_per_day: n ? round(totalBolus / n) : null,
    basal_pct: total ? round((totalBasal / total) * 100) : null,
    avg_carbs_g_per_day: n ? round(sum((d) => d.carbs) / n) : null,
  };
}

export function coverage(records: DeviceRecord[], period: Period) {
  const cbg = glucoseReadings(records).filter((r) => r.ms >= period.startMs && r.ms < period.endMs);
  const interval = sensorInterval(cbg);
  const expected = Math.max(1, (period.endMs - period.startMs) / (interval * MINUTE));
  const dayKeys = new Set<string>();
  let latest = 0;
  for (const r of records) {
    if (r.type === 'upload') continue;
    const ms = Date.parse(r.time);
    if (ms < period.startMs || ms >= period.endMs) continue;
    dayKeys.add(localParts(ms).date);
    if (ms > latest) latest = ms;
  }
  return {
    days_with_data: dayKeys.size,
    days_in_period: period.days,
    sensor_interval_minutes: cbg.length ? interval : null,
    cgm_active_pct: round(Math.min(100, (cbg.length / expected) * 100)),
    data_through: latest ? new Date(latest).toISOString() : null,
  };
}

export function coverageWarnings(c: ReturnType<typeof coverage>, period: Period, now: number): string[] {
  const out: string[] = [];
  if (!c.data_through) return ['no_data_in_period'];
  if (c.sensor_interval_minutes !== null && c.cgm_active_pct < 70) out.push('low_cgm_coverage');
  if (c.sensor_interval_minutes === null) out.push('no_cgm_data');
  const lag = Math.min(now, period.endMs) - Date.parse(c.data_through);
  if (lag > 48 * 3_600_000) out.push(`no_data_after_${c.data_through.slice(0, 10)}`);
  if (c.days_with_data < c.days_in_period) out.push('days_missing_from_period');
  return out;
}

export function deviceEventSummary(records: DeviceRecord[]) {
  const label = (r: DeviceRecord): string | null => {
    if (r.subType === 'alarm') return 'alarm';
    if (r.subType === 'calibration') return 'calibration';
    if (r.subType === 'reservoirChange') return 'reservoir_change';
    if (r.subType === 'prime') return r.primeTarget === 'cannula' ? 'site_change' : 'tubing_prime';
    return null;
  };
  const events = records
    .filter((r) => r.type === 'deviceEvent')
    .flatMap((r) => {
      const kind = label(r);
      return kind ? [{ kind, ms: Date.parse(r.time), detail: r.alarmType }] : [];
    })
    .sort((a, b) => a.ms - b.ms);
  const counts: Record<string, number> = {};
  for (const e of events) counts[e.kind] = (counts[e.kind] ?? 0) + 1;
  // Site changes if the pump reports them, otherwise reservoir changes.
  const sites = events.filter((e) => e.kind === 'site_change');
  const changes = sites.length ? sites : events.filter((e) => e.kind === 'reservoir_change');
  const first = changes[0];
  const last = changes.at(-1);
  return {
    counts,
    avg_days_between_infusion_set_changes:
      first && last && changes.length > 1 ? round((last.ms - first.ms) / DAY / (changes.length - 1)) : null,
    events,
  };
}

export function timelineGlucose(readings: Reading[], minutes: number) {
  const groups = new Map<number, number[]>();
  for (const r of readings) {
    const p = localParts(r.ms);
    const slot = Math.floor((p.hour * 60 + p.minute) / minutes) * minutes;
    const list = groups.get(slot);
    if (list) list.push(r.value);
    else groups.set(slot, [r.value]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a - b)
    .map(([slot, values]) => ({
      time: `${String(Math.floor(slot / 60)).padStart(2, '0')}:${String(slot % 60).padStart(2, '0')}`,
      mean: round(values.reduce((s, v) => s + v, 0) / values.length),
      min: round(Math.min(...values)),
      max: round(Math.max(...values)),
    }));
}

export { bolusUnits };
