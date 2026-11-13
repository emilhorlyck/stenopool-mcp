/**
 * Login state and data access for one person. In demo mode there is nothing to
 * log in to. In live mode, MitID runs in the background (the person may need
 * minutes in the app), as in minsp-mcp. Only cookies and the session token are
 * stored, 0600, and never logged.
 */

import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import QRCode from 'qrcode';
import { DemoSource } from './demo-source.ts';
import { StenopoolLoginClient } from './stenopool-login.ts';
import { SessionExpiredError, TidepoolSource } from './tidepool-source.ts';
import type { DataSource } from './types.ts';
import { AulaCookieJar } from './vendor/aula-auth/cookies.ts';
import { AulaHttpClient } from './vendor/aula-auth/http.ts';
import { type Logger, silentLogger } from './vendor/aula-auth/logger.ts';

export class LoginRequiredError extends Error {
  override readonly name = 'LoginRequiredError';
}
export class ConfigRequiredError extends Error {
  override readonly name = 'ConfigRequiredError';
}

export type LoginState =
  | { state: 'demo' }
  | { state: 'idle' }
  | { state: 'starting' }
  | { state: 'waiting_for_app'; qrPage: string; otp?: string; qrRequested: boolean }
  | { state: 'finishing' }
  | { state: 'logged_in'; via: string }
  | { state: 'failed'; error: string };

export interface SessionConfig {
  mode: 'demo' | 'live';
  apiUrl?: string | undefined;
  loginUrl?: string | undefined;
  /** Copied from your own signed-in browser session, as a way in if MitID automation can't work. */
  sessionToken?: string | undefined;
  userId?: string | undefined;
  dir?: string | undefined;
  logger?: Logger | undefined;
}

export interface Probe {
  mode: 'demo' | 'live';
  checks: Array<{ check: string; status: number | string; note?: string }>;
}

interface Stored {
  jar: string;
  token?: string;
  username?: string;
}

export class Session {
  readonly mode: 'demo' | 'live';
  private readonly dir: string;
  private readonly file: string;
  private readonly logger: Logger;
  private readonly demo = new DemoSource();
  private jar = new AulaCookieJar();
  private token: string | undefined;
  private username: string | undefined;
  private loaded = false;
  private state: LoginState;
  private run: Promise<void> | undefined;
  private qrServer: Server | undefined;
  private qrPort = 0;
  private qr: { svgs: string[] } = { svgs: [] };

  constructor(private readonly config: SessionConfig) {
    this.mode = config.mode;
    this.state = config.mode === 'demo' ? { state: 'demo' } : { state: 'idle' };
    this.dir = config.dir ?? join(homedir(), '.config', 'stenopool-mcp');
    this.file = join(this.dir, 'session.json');
    this.logger = config.logger ?? silentLogger;
    this.token = config.sessionToken;
  }

  get status(): LoginState {
    return this.state;
  }

  /** Runs a query, retrying once through a silent NemLog-in re-login if the session expired. */
  async withSource<T>(fn: (source: DataSource) => Promise<T>): Promise<T> {
    if (this.mode === 'demo') return fn(this.demo);
    await this.load();
    try {
      return await fn(this.live());
    } catch (e) {
      if (!(e instanceof SessionExpiredError)) throw e;
    }
    if (!this.config.loginUrl || !(await this.silentLogin())) {
      throw new LoginRequiredError('The Stenopool session has expired or does not exist');
    }
    return fn(this.live());
  }

  async startLogin(username?: string): Promise<LoginState> {
    if (this.mode === 'demo') return this.state;
    if (!this.config.loginUrl) {
      throw new ConfigRequiredError('Set STENOPOOL_LOGIN_URL to start a MitID login');
    }
    await this.load();
    if (this.run) return this.state;
    if (username) this.username = username;
    this.username ??= process.env.STENOPOOL_MITID_USERNAME?.trim().startsWith('${')
      ? undefined
      : process.env.STENOPOOL_MITID_USERNAME?.trim() || undefined;
    this.state = { state: 'starting' };
    let ready: () => void = () => {};
    const isReady = new Promise<void>((r) => {
      ready = r;
    });
    this.run = this.runLogin(ready).finally(() => {
      this.run = undefined;
      ready();
    });
    await isReady;
    return this.state;
  }

  async waitForLogin(seconds: number): Promise<LoginState> {
    if (this.run) await Promise.race([this.run, sleep(seconds * 1000)]);
    return this.state;
  }

  async logout(): Promise<void> {
    this.jar = new AulaCookieJar();
    this.token = this.config.sessionToken;
    this.state = this.mode === 'demo' ? { state: 'demo' } : { state: 'idle' };
    await rm(this.file, { force: true });
  }

  /** Reports status codes and whether calls worked, never response content. */
  async diagnose(): Promise<Probe> {
    if (this.mode === 'demo') {
      return { mode: 'demo', checks: [{ check: 'demo_data', status: 'ok', note: 'Synthetic data; Stenopool is not contacted.' }] };
    }
    await this.load();
    const checks: Probe['checks'] = [];
    const { apiUrl, loginUrl } = this.config;
    checks.push({ check: 'STENOPOOL_API_URL', status: apiUrl ? 'set' : 'missing' });
    checks.push({ check: 'STENOPOOL_LOGIN_URL', status: loginUrl ? 'set' : 'missing' });
    checks.push({ check: 'session_token', status: this.token ? 'present' : 'none' });
    if (!apiUrl) return { mode: 'live', checks };
    const source = this.live();
    checks.push(...(await source.probe()));
    return { mode: 'live', checks };
  }

  dispose(): void {
    this.stopQr();
  }

  private live(): TidepoolSource {
    if (!this.config.apiUrl) throw new ConfigRequiredError('Set STENOPOOL_API_URL to use live mode');
    return new TidepoolSource({
      http: new AulaHttpClient({ jar: this.jar, logger: this.logger }),
      apiUrl: this.config.apiUrl,
      ...(this.token ? { token: this.token } : {}),
      ...(this.config.userId ? { userId: this.config.userId } : {}),
    });
  }

  private loginClient(): StenopoolLoginClient {
    return new StenopoolLoginClient(
      new AulaHttpClient({ jar: this.jar, logger: this.logger }),
      this.config.loginUrl as string,
      { logger: this.logger },
    );
  }

  private async runLogin(ready: () => void): Promise<void> {
    try {
      const result = await this.loginClient().login({
        ...(this.username ? { username: this.username } : {}),
        appCallbacks: {
          onWaiting: () => {
            void this.startQr()
              .then(() => {
                this.state = {
                  state: 'waiting_for_app',
                  qrPage: `http://localhost:${this.qrPort}`,
                  qrRequested: false,
                };
              })
              .finally(ready);
          },
          onOtp: (otp) => {
            if (this.state.state === 'waiting_for_app') this.state.otp = otp;
          },
          onQr: async ({ qr1Json, qr2Json }) => {
            this.qr.svgs = await Promise.all(
              [qr1Json, qr2Json].map((t) => QRCode.toString(t, { type: 'svg', margin: 2, width: 360 })),
            );
            if (this.state.state === 'waiting_for_app') this.state.qrRequested = true;
          },
          onVerified: () => {
            this.qr.svgs = [];
            this.state = { state: 'finishing' };
          },
        },
      });
      if (result.sessionToken) this.token = result.sessionToken;
      await this.save();
      this.state = { state: 'logged_in', via: result.via };
    } catch (e) {
      const message = (e as Error).message;
      this.state = {
        state: 'failed',
        error: /no username/i.test(message)
          ? 'MitID is needed and no username is known. Call login with your MitID username, or set STENOPOOL_MITID_USERNAME.'
          : message,
      };
      this.logger.warn('stenopool.login.failed', { message });
    } finally {
      this.stopQr();
    }
  }

  private async silentLogin(): Promise<boolean> {
    if (this.run) return false;
    try {
      const result = await this.loginClient().login();
      if (result.sessionToken) this.token = result.sessionToken;
      await this.save();
      this.state = { state: 'logged_in', via: result.via };
      return true;
    } catch {
      return false;
    }
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const stored = JSON.parse(await readFile(this.file, 'utf8')) as Stored;
      this.jar = await AulaCookieJar.deserialize(stored.jar);
      this.token ??= stored.token;
      this.username = stored.username;
    } catch {
      // No saved session yet.
    }
  }

  private async save(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const stored: Stored = {
      jar: await this.jar.serialize(),
      ...(this.token ? { token: this.token } : {}),
      ...(this.username ? { username: this.username } : {}),
    };
    await writeFile(this.file, JSON.stringify(stored), { mode: 0o600 });
    await chmod(this.file, 0o600);
  }

  private async startQr(): Promise<void> {
    if (this.qrServer) return;
    this.qr = { svgs: [] };
    const server = createServer((req, res) => {
      if (new URL(req.url ?? '/', 'http://localhost').pathname === '/qr') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ...this.qr, state: this.state.state }));
      } else {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(QR_PAGE);
      }
    });
    this.qrServer = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    this.qrPort = (server.address() as AddressInfo).port;
  }

  private stopQr(): void {
    this.qrServer?.closeAllConnections();
    this.qrServer?.close();
    this.qrServer = undefined;
  }
}

const QR_PAGE = `<!doctype html><meta charset="utf-8"><title>MitID - Stenopool</title>
<body style="display:grid;place-items:center;height:100vh;margin:0;font-family:system-ui,sans-serif">
<div style="text-align:center"><div id="qr" style="width:360px;height:360px;margin:auto"></div>
<p id="s">Waiting for MitID...</p></div>
<script>
let svgs = [], i = 0;
const text = { waiting_for_app: 'Open the MitID app. If it asks for a QR scan, scan the code above.', finishing: 'Approved, finishing login...', logged_in: 'Logged in. You can close this page.', failed: 'Login failed. Check the agent for details.' };
setInterval(async () => { try { const j = await (await fetch('/qr')).json(); svgs = j.svgs; document.getElementById('s').textContent = text[j.state] ?? 'Waiting for MitID...'; if (!svgs.length) document.getElementById('qr').innerHTML = ''; } catch { document.getElementById('s').textContent = 'Login finished. You can close this page.'; } }, 1000);
setInterval(() => { if (svgs.length) document.getElementById('qr').innerHTML = svgs[i++ % svgs.length]; }, 1000);
</script>`;
