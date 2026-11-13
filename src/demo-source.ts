/**
 * Synthetic data, so the server can be connected and tried with no access to
 * Stenopool and no real health data. Deterministic per day. It models one
 * invented pump-and-CGM user, including a sensor gap, so the warnings show up.
 */

import type { DataSource, DeviceRecord, FetchQuery } from './types.ts';

const MINUTE = 60_000;
const DAY = 86_400_000;
const CGM = 'DEMO-CGM:0001';
const PUMP = 'DEMO-PUMP:0001';

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const iso = (ms: number) => new Date(ms).toISOString();

const generated = new Map<number, DeviceRecord[]>();

function generateDay(dayIndex: number): DeviceRecord[] {
  const cached = generated.get(dayIndex);
  if (cached) return cached;
  const random = rng(dayIndex * 7919);
  const dayStart = dayIndex * DAY;
  const records: DeviceRecord[] = [];

  const meals = [
    { hour: 7 + random(), carbs: 35 + Math.round(random() * 20) },
    { hour: 11 + random() * 1.5, carbs: 40 + Math.round(random() * 25) },
    { hour: 17 + random() * 2, carbs: 50 + Math.round(random() * 35) },
  ];
  const nightLow = random() < 0.2;
  const lowHour = 2 + random() * 2;
  const sensorGap = dayIndex % 37 === 0;

  for (let m = 0; m < 1440; m += 5) {
    const hour = m / 60;
    let value = 7 + 1.1 * Math.exp(-((hour - 6) ** 2) / 3);
    for (const meal of meals) {
      const after = hour - meal.hour;
      if (after > 0 && after < 4) value += (meal.carbs / 12) * after * Math.exp(1 - after * 1.6);
    }
    if (nightLow) value -= 3.8 * Math.exp(-((hour - lowHour) ** 2) / 0.25);
    value += Math.sin(hour * 1.7 + dayIndex) * 0.5 + (random() - 0.5) * 0.3;
    if (sensorGap && hour > 8) continue;
    const t = dayStart + m * MINUTE;
    records.push({
      id: `d${dayIndex}c${m}`,
      type: 'cbg',
      time: iso(t),
      value: Math.max(2.3, Math.round(value * 10) / 10),
      deviceId: CGM,
    });
  }

  for (let h = 0; h < 24; h++) {
    const dawn = h >= 3 && h < 8 ? 0.25 : 0;
    records.push({
      id: `d${dayIndex}b${h}`,
      type: 'basal',
      deliveryType: 'scheduled',
      time: iso(dayStart + h * 3_600_000),
      duration: 3_600_000,
      rate: Math.round((0.75 + dawn) * 100) / 100,
      deviceId: PUMP,
    });
  }

  meals.forEach((meal, i) => {
    const time = iso(dayStart + Math.round(meal.hour * 60) * MINUTE);
    records.push({
      id: `d${dayIndex}w${i}`,
      type: 'wizard',
      time,
      carbInput: meal.carbs,
      deviceId: PUMP,
    });
    records.push({
      id: `d${dayIndex}n${i}`,
      type: 'bolus',
      subType: 'normal',
      time,
      normal: Math.round((meal.carbs / 10) * 10) / 10,
      deviceId: PUMP,
    });
  });

  if (dayIndex % 3 === 0) {
    records.push({
      id: `d${dayIndex}s`,
      type: 'deviceEvent',
      subType: 'prime',
      primeTarget: 'cannula',
      time: iso(dayStart + 19 * 3_600_000),
      deviceId: PUMP,
    });
    records.push({
      id: `d${dayIndex}r`,
      type: 'deviceEvent',
      subType: 'reservoirChange',
      time: iso(dayStart + 19 * 3_600_000 - 5 * MINUTE),
      deviceId: PUMP,
    });
  }
  if (random() < 0.25) {
    records.push({
      id: `d${dayIndex}a`,
      type: 'deviceEvent',
      subType: 'alarm',
      alarmType: random() < 0.5 ? 'low_insulin' : 'occlusion',
      time: iso(dayStart + Math.floor(random() * 1440) * MINUTE),
      deviceId: PUMP,
    });
  }
  records.push(
    { id: `u${dayIndex}c`, type: 'upload', time: iso(dayStart), deviceId: CGM, deviceModel: 'Demo CGM', deviceManufacturers: ['Demo'], deviceTags: ['cgm'] },
    { id: `u${dayIndex}p`, type: 'upload', time: iso(dayStart), deviceId: PUMP, deviceModel: 'Demo Pump', deviceManufacturers: ['Demo'], deviceTags: ['insulin-pump'] },
  );

  generated.set(dayIndex, records);
  return records;
}

export class DemoSource implements DataSource {
  readonly mode = 'demo' as const;

  constructor(private readonly now: () => number = Date.now) {}

  async fetch({ types, start, end }: FetchQuery): Promise<DeviceRecord[]> {
    const from = start.getTime();
    const to = Math.min(end.getTime(), this.now());
    // Basal segments can start before the requested window, but only by up to an hour here.
    const out: DeviceRecord[] = [];
    for (let d = Math.floor(from / DAY); d <= Math.floor(to / DAY); d++) {
      for (const r of generateDay(d)) {
        const ms = Date.parse(r.time);
        if (ms >= from && ms < to && (types as string[]).includes(r.type)) out.push(r);
      }
    }
    return out;
  }
}
