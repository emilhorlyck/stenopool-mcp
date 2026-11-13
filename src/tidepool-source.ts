/**
 * Reads device data over Tidepool's API. UNTESTED AGAINST STENOPOOL: whether
 * Stenopool exposes these paths, and accepts this auth, is unconfirmed. `probe`
 * exists to find that out. Read-only: it only ever sends GET.
 *
 * Tidepool documents no pagination, so longer periods are fetched in windows.
 */

import type { DataSource, DeviceRecord, FetchQuery } from './types.ts';
import type { AulaHttpClient, AulaResponse } from './vendor/aula-auth/http.ts';

export class SessionExpiredError extends Error {
  override readonly name = 'SessionExpiredError';
}

const WINDOW_MS = 14 * 86_400_000;
const JSON_HEADERS = { accept: 'application/json' };

export class TidepoolSource implements DataSource {
  readonly mode = 'live' as const;
  private readonly http: AulaHttpClient;
  private readonly api: string;
  private readonly token: string | undefined;
  private userId: string | undefined;

  constructor(opts: { http: AulaHttpClient; apiUrl: string; token?: string; userId?: string }) {
    this.http = opts.http;
    this.api = opts.apiUrl.replace(/\/+$/, '');
    this.token = opts.token;
    this.userId = opts.userId;
  }

  private get(path: string): Promise<AulaResponse> {
    return this.http.request(`${this.api}${path}`, {
      headers: {
        ...JSON_HEADERS,
        ...(this.token ? { 'x-tidepool-session-token': this.token } : {}),
      },
    });
  }

  private async user(): Promise<string> {
    if (this.userId) return this.userId;
    const res = await this.get('/auth/user');
    if (res.status === 401 || res.status === 403) throw new SessionExpiredError('Not signed in');
    if (res.status !== 200) throw new Error(`GET /auth/user returned ${res.status}`);
    const userid = (JSON.parse(res.body) as { userid?: string }).userid;
    if (!userid) throw new Error('GET /auth/user returned no user id');
    this.userId = userid;
    return userid;
  }

  async fetch({ types, start, end }: FetchQuery): Promise<DeviceRecord[]> {
    const userId = await this.user();
    const out: DeviceRecord[] = [];
    for (let from = start.getTime(); from < end.getTime(); from += WINDOW_MS) {
      const to = Math.min(from + WINDOW_MS, end.getTime());
      const query = new URLSearchParams({
        type: types.join(','),
        startDate: new Date(from).toISOString(),
        endDate: new Date(to - 1).toISOString(),
      });
      const res = await this.get(`/data/${encodeURIComponent(userId)}?${query}`);
      if (res.status === 401 || res.status === 403) throw new SessionExpiredError('Not signed in');
      if (res.status !== 200) throw new Error(`Data request returned ${res.status}`);
      const body = JSON.parse(res.body) as unknown;
      if (!Array.isArray(body)) throw new Error('Data request did not return a list');
      out.push(...(body as DeviceRecord[]));
    }
    return out;
  }

  /** Which of the expected endpoints answer. Reports status only, never content. */
  async probe(): Promise<Array<{ check: string; status: number | string; note?: string }>> {
    const attempt = async (check: string, path: string, note: string) => {
      try {
        const res = await this.get(path);
        const isJson = /json/i.test(res.headers.get('content-type') ?? '');
        return { check, status: res.status, note: `${note}; response is ${isJson ? 'JSON' : 'not JSON'}` };
      } catch (e) {
        return { check, status: 'network_error', note: (e as Error).name };
      }
    };
    const results = [await attempt('auth_user', '/auth/user', 'Tidepool identity endpoint')];
    try {
      const userId = await this.user();
      results.push(
        await attempt(
          'data_latest_cbg',
          `/data/${encodeURIComponent(userId)}?type=cbg&latest=true`,
          'Tidepool data endpoint',
        ),
      );
    } catch (e) {
      results.push({ check: 'data_latest_cbg', status: 'skipped', note: `No user id: ${(e as Error).name}` });
    }
    return results;
  }
}
