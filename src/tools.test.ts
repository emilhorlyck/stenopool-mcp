import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Session } from './session.ts';
import { INSTRUCTIONS, registerTools } from './tools.ts';

let client: Client;

async function call(name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as Array<{ text: string }>)[0]?.text ?? '';
  return { data: JSON.parse(text), isError: !!res.isError };
}

beforeAll(async () => {
  const mcp = new McpServer({ name: 'test', version: '0' }, { instructions: INSTRUCTIONS });
  registerTools(mcp, new Session({ mode: 'demo' }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test', version: '0' });
  await Promise.all([mcp.connect(a), client.connect(b)]);
});

afterAll(() => client.close());

describe('interface', () => {
  test('no tool takes a user id, and pump settings are not exposed', async () => {
    const { tools } = await client.listTools();
    expect(tools.length).toBe(12);
    for (const t of tools) {
      expect(Object.keys((t.inputSchema.properties ?? {}) as object).join()).not.toMatch(/user_?id/i);
      expect(t.name).not.toMatch(/setting/i);
    }
  });
});

describe('demo answers', () => {
  test('are labelled synthetic and carry coverage', async () => {
    const { data } = await call('get_glucose_summary', { days: 14 });
    expect(data.data_mode).toBe('demo');
    expect(data.notice).toContain('SYNTHETIC');
    expect(data.units).toBe('mmol/L');
    expect(data.coverage.days_with_data).toBeGreaterThan(0);
    expect(data.result.tir_3_9_10_pct).toBeGreaterThan(0);
  });

  test('every data tool answers', async () => {
    for (const [name, args] of [
      ['get_data_coverage', {}],
      ['list_devices', {}],
      ['get_glucose_pattern', { bucket: 'weekday' }],
      ['find_glucose_episodes', { kind: 'low', hours: { from: 22, to: 6 } }],
      ['get_insulin_carb_summary', { compare_to_previous: true }],
      ['get_device_events', {}],
      ['diagnose_connection', {}],
    ] as const) {
      const r = await call(name, args as Record<string, unknown>);
      expect(r.isError).toBe(false);
    }
  });

  test('a night filter changes the result', async () => {
    const all = await call('get_glucose_summary', { days: 30 });
    const night = await call('get_glucose_summary', { days: 30, hours: { from: 22, to: 6 } });
    expect(night.data.result.readings).toBeLessThan(all.data.result.readings);
  });

  test('a day timeline is downsampled', async () => {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const { data } = await call('get_day_timeline', { date: yesterday });
    expect(data.result.glucose.length).toBeLessThanOrEqual(48);
  });

  test('bad periods are reported, not thrown', async () => {
    const r = await call('get_glucose_summary', { start: '2026-02-01', end: '2026-01-01' });
    expect(r.isError).toBe(true);
    expect(r.data.error).toBe('invalid_period');
  });

  test('a future date is refused', async () => {
    const r = await call('get_day_timeline', { date: '2099-01-01' });
    expect(r.isError).toBe(true);
  });
});

test('live mode without configuration says what is missing', async () => {
  const mcp = new McpServer({ name: 'test', version: '0' });
  registerTools(mcp, new Session({ mode: 'live', dir: '/nonexistent-stenopool-test' }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: 'test', version: '0' });
  await Promise.all([mcp.connect(a), c.connect(b)]);
  const res = await c.callTool({ name: 'get_glucose_summary', arguments: {} });
  expect(res.isError).toBe(true);
  expect((res.content as Array<{ text: string }>)[0]?.text).toContain('config_required');
  await c.close();
});
