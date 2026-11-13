import { expect, test } from 'bun:test';
import { DemoSource } from './demo-source.ts';

const NOW = Date.parse('2026-11-09T12:00:00Z');
const query = { types: ['cbg' as const], start: new Date(NOW - 86_400_000), end: new Date(NOW + 86_400_000) };

test('is deterministic', async () => {
  const a = await new DemoSource(() => NOW).fetch(query);
  const b = await new DemoSource(() => NOW).fetch(query);
  expect(a).toEqual(b);
  expect(a.length).toBeGreaterThan(200);
});

test('returns only requested types and nothing from the future', async () => {
  const r = await new DemoSource(() => NOW).fetch(query);
  expect(r.every((x) => x.type === 'cbg')).toBe(true);
  expect(r.every((x) => Date.parse(x.time) < NOW)).toBe(true);
});
