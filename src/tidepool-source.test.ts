import { afterAll, expect, test } from 'bun:test';
import { SessionExpiredError, TidepoolSource } from './tidepool-source.ts';
import { AulaHttpClient } from './vendor/aula-auth/http.ts';

const seen: { url: string; method: string; token: string | null }[] = [];
let authorized = true;
const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(req) {
    seen.push({ url: req.url, method: req.method, token: req.headers.get('x-tidepool-session-token') });
    if (!authorized) return new Response('{}', { status: 401 });
    if (new URL(req.url).pathname === '/auth/user') return Response.json({ userid: 'abc123' });
    return Response.json([{ type: 'cbg', time: '2026-06-01T00:00:00Z', value: 6 }]);
  },
});
afterAll(() => server.stop(true));

const source = () =>
  new TidepoolSource({ http: new AulaHttpClient(), apiUrl: `http://127.0.0.1:${server.port}/`, token: 'tok' });
const start = new Date('2026-05-01T00:00:00Z');
const end = new Date('2026-06-01T00:00:00Z');

test('reads in 14-day windows with GET and the session token', async () => {
  seen.length = 0;
  const records = await source().fetch({ types: ['cbg', 'bolus'], start, end });
  const data = seen.filter((r) => new URL(r.url).pathname === '/data/abc123');
  expect(data).toHaveLength(3);
  expect(records).toHaveLength(3);
  expect(seen.every((r) => r.method === 'GET')).toBe(true);
  expect(seen.every((r) => r.token === 'tok')).toBe(true);
  expect(new URL(data[0]?.url ?? '').searchParams.get('type')).toBe('cbg,bolus');
});

test('an unauthorized response means the session expired', async () => {
  authorized = false;
  await expect(source().fetch({ types: ['cbg'], start, end })).rejects.toBeInstanceOf(SessionExpiredError);
  authorized = true;
});

test('the probe reports status without content', async () => {
  const out = JSON.stringify(await source().probe());
  expect(out).toContain('data_latest_cbg');
  expect(out).not.toContain('"value"');
});
