import { describe, expect, test } from 'bun:test';
import {
  type Reading,
  carbEntries,
  dedupe,
  findEpisodes,
  glucoseStats,
  insulinCarbSummary,
  localDayStart,
  localParts,
  matchesFilter,
  resolvePeriod,
} from './analytics.ts';
import type { DeviceRecord } from './types.ts';

const T0 = Date.parse('2026-06-10T00:00:00Z');
const series = (values: number[]): Reading[] =>
  values.map((value, i) => ({ ms: T0 + i * 5 * 60_000, value }));

describe('time handling', () => {
  test('local day starts respect daylight saving', () => {
    expect(new Date(localDayStart('2026-07-01')).toISOString()).toBe('2026-06-30T22:00:00.000Z');
    expect(new Date(localDayStart('2026-01-01')).toISOString()).toBe('2025-12-31T23:00:00.000Z');
  });

  test('a period ends now, not at future midnight', () => {
    const now = Date.parse('2026-06-10T10:00:00Z');
    const p = resolvePeriod({ days: 7 }, now);
    expect(p.start).toBe('2026-06-04');
    expect(p.end).toBe('2026-06-10');
    expect(p.endMs).toBe(now);
  });

  test('rejects reversed and overlong periods', () => {
    expect(() => resolvePeriod({ start: '2026-02-01', end: '2026-01-01' }, T0)).toThrow(RangeError);
    expect(() => resolvePeriod({ start: '2025-01-01', end: '2026-01-01' }, T0)).toThrow(RangeError);
  });

  test('hour filters wrap midnight', () => {
    const at = (iso: string) => Date.parse(iso);
    const night = { hours: { from: 22, to: 6 } };
    expect(matchesFilter(at('2026-06-10T21:30:00Z'), night)).toBe(true); // 23:30 local
    expect(matchesFilter(at('2026-06-10T10:00:00Z'), night)).toBe(false); // 12:00 local
    expect(localParts(at('2026-06-10T21:30:00Z')).hour).toBe(23);
  });
});

describe('glucoseStats', () => {
  test('uses consensus range boundaries', () => {
    const s = glucoseStats(series([3.8, 3.9, 7.8, 7.9, 10, 10.1, 2.9, 14]));
    expect(s?.below_3_9_pct).toBe(25);
    expect(s?.very_low_below_3_0_pct).toBe(12.5);
    expect(s?.tir_3_9_10_pct).toBe(50);
    expect(s?.tight_3_9_7_8_pct).toBe(25);
    expect(s?.above_10_pct).toBe(25);
    expect(s?.very_high_above_13_9_pct).toBe(12.5);
  });

  test('GMI matches the published formula', () => {
    const s = glucoseStats(series([8, 8, 8]));
    expect(s?.gmi_mmol_mol).toBe(50.4);
    expect(s?.gmi_pct).toBe(6.8);
  });

  test('no readings gives null, not zeros', () => {
    expect(glucoseStats([])).toBeNull();
  });
});

describe('findEpisodes', () => {
  const low = { kind: 'low' as const, threshold: 3.9, minMinutes: 15 };

  test('finds an episode and its lowest value', () => {
    const e = findEpisodes(series([5, 3.7, 3.2, 3.5, 3.8, 5, 5, 5, 5, 5]), low);
    expect(e).toHaveLength(1);
    expect(e[0]?.extreme).toBe(3.2);
    expect(e[0]?.endedByDataGap).toBe(false);
  });

  test('ignores dips shorter than the minimum', () => {
    expect(findEpisodes(series([5, 3.7, 3.8, 5, 5, 5, 5, 5]), low)).toHaveLength(0);
  });

  test('a brief recovery does not split an episode', () => {
    expect(findEpisodes(series([3.5, 3.5, 3.5, 3.5, 4.2, 3.5, 3.5, 3.5, 3.5, 5, 5, 5, 5, 5]), low)).toHaveLength(1);
  });

  test('flags episodes cut off by missing data', () => {
    const r = series([3.5, 3.5, 3.5, 3.5, 3.5]);
    r.push({ ms: T0 + 120 * 60_000, value: 6 });
    expect(findEpisodes(r, low)[0]?.endedByDataGap).toBe(true);
  });
});

describe('dedupe', () => {
  const cbg = (time: string, value: number, id: string): DeviceRecord => ({ type: 'cbg', time, value, id });

  test('removes the same reading arriving by two routes', () => {
    const { records, duplicates_removed } = dedupe([
      cbg('2026-06-10T08:00:00Z', 6.1, 'a'),
      cbg('2026-06-10T08:00:20Z', 6.1, 'b'),
    ]);
    expect(records).toHaveLength(1);
    expect(duplicates_removed).toBe(1);
  });

  test('keeps separate readings', () => {
    expect(dedupe([cbg('2026-06-10T08:00:00Z', 6.1, 'a'), cbg('2026-06-10T08:05:00Z', 6.1, 'b')]).records).toHaveLength(2);
  });

  test('removes a repeated bolus but not two different ones', () => {
    const bolus = (id: string, normal: number): DeviceRecord => ({ type: 'bolus', subType: 'normal', time: '2026-06-10T08:00:00Z', normal, id });
    expect(dedupe([bolus('a', 2), bolus('b', 2), bolus('c', 3)]).records).toHaveLength(2);
  });
});

describe('insulin and carbs', () => {
  test('does not count a meal twice from wizard and food', () => {
    const records: DeviceRecord[] = [
      { type: 'wizard', time: '2026-06-10T08:00:00Z', carbInput: 40 },
      { type: 'food', time: '2026-06-10T08:01:00Z', nutrition: { carbohydrate: { net: 40 } } },
      { type: 'food', time: '2026-06-10T12:00:00Z', nutrition: { carbohydrate: { net: 20 } } },
    ];
    expect(carbEntries(records).map((c) => c.grams)).toEqual([40, 20]);
  });

  test('splits basal across local days and clips to the period', () => {
    const period = resolvePeriod({ start: '2026-06-10', end: '2026-06-10' }, Date.parse('2026-06-20T00:00:00Z'));
    const records: DeviceRecord[] = [
      // 23:00 local on the 9th, for two hours: only the second hour is inside.
      { type: 'basal', time: '2026-06-09T21:00:00Z', duration: 7_200_000, rate: 1 },
      { type: 'bolus', time: '2026-06-10T08:00:00Z', normal: 3 },
    ];
    const s = insulinCarbSummary(records, period, {});
    expect(s.avg_basal_units_per_day).toBe(1);
    expect(s.avg_bolus_units_per_day).toBe(3);
    expect(s.avg_total_units_per_day).toBe(4);
    expect(s.basal_pct).toBe(25);
  });
});
