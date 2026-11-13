/**
 * MitID login for Stenopool, adapted from minsp-mcp.
 *
 * UNTESTED AGAINST STENOPOOL. It assumes Stenopool sends patients through
 * NemLog-in with a SAML response, as MyChart does. The paper only says "MitID",
 * so a different broker would stop in `walkToIdp` and name the page it reached.
 */

import {
  buildMitidCompletionForm,
  extractSamlForm,
  parseMitidVerificationToken,
} from './vendor/aula-auth/aula-saml-flow.ts';
import { AulaAuthError } from './vendor/aula-auth/errors.ts';
import { extractMetaRefreshUrl } from './vendor/aula-auth/html.ts';
import type { AulaHttpClient, AulaResponse } from './vendor/aula-auth/http.ts';
import { type Logger, silentLogger } from './vendor/aula-auth/logger.ts';
import {
  type AppAuthCallbacks,
  MitidClient,
  parseAuxResponse,
} from './vendor/aula-auth/mitid-client.ts';
import { mitidUrls } from './vendor/aula-auth/mitid-urls.ts';
import { sanitizeUrl } from './vendor/aula-auth/wire-tracer.ts';

export class StenopoolLoginError extends AulaAuthError {
  override readonly name: string = 'StenopoolLoginError';
}

export interface LoginOptions {
  username?: string;
  appCallbacks?: AppAuthCallbacks;
  signal?: AbortSignal;
}

export type LoginResult = { via: 'mitid-app' | 'nemlogin-sso'; sessionToken?: string };

type Landing =
  | { kind: 'mitid'; page: AulaResponse }
  | { kind: 'saml'; samlResponse: string; relayState: string; action: string };

export class StenopoolLoginClient {
  private readonly logger: Logger;

  constructor(
    private readonly http: AulaHttpClient,
    private readonly loginUrl: string,
    opts: { logger?: Logger } = {},
  ) {
    this.logger = opts.logger ?? silentLogger;
  }

  async login(opts: LoginOptions = {}): Promise<LoginResult> {
    const landing = await this.walkToIdp();
    if (landing.kind === 'saml') {
      return { via: 'nemlogin-sso', ...(await this.postAcs(landing)) };
    }
    if (!opts.username) {
      throw new StenopoolLoginError('NemLog-in wants MitID and no username was given');
    }
    const verificationToken = parseMitidVerificationToken(landing.page.body);
    const init = await this.http.request(mitidUrls.loginMitidInitialize, {
      method: 'POST',
      headers: {
        accept: '*/*',
        'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
        origin: 'https://nemlog-in.mitid.dk',
        referer: 'https://nemlog-in.mitid.dk/login/mitid',
        'x-requested-with': 'XMLHttpRequest',
      },
      body: new URLSearchParams({ __RequestVerificationToken: verificationToken }),
    });
    if (init.status !== 200) {
      throw new StenopoolLoginError(`MitID initialize failed (status ${init.status})`);
    }
    const mitid = await MitidClient.create({
      http: this.http,
      aux: parseAuxResponse(init.body),
      logger: this.logger,
    });
    const available = await mitid.identifyAsUser(opts.username);
    if (available.APP == null) {
      throw new StenopoolLoginError('The MitID app is not offered for this user');
    }
    await mitid.authenticateWithApp(opts.appCallbacks ?? {}, {
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    const code = await mitid.finalize();
    const saml = await this.completeMitid(verificationToken, code);
    return { via: 'mitid-app', ...(await this.postAcs(saml)) };
  }

  private async walkToIdp(): Promise<Landing> {
    let url = this.loginUrl;
    for (let hop = 0; hop < 15; hop++) {
      const res = await this.http.request(url);
      const safe = sanitizeUrl(url);
      this.logger.debug('stenopool.walk.hop', { hop, status: res.status, url: safe });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location) throw new StenopoolLoginError(`${res.status} without Location at ${safe}`);
        url = new URL(location, url).toString();
        continue;
      }
      if (res.status !== 200) {
        throw new StenopoolLoginError(`Login chain got ${res.status} at ${safe}`);
      }
      if (/name=["']SAMLResponse["']/i.test(res.body)) {
        return { kind: 'saml', ...extractSamlForm(res.body) };
      }
      if (new URL(url).host === 'nemlog-in.mitid.dk' && /__RequestVerificationToken/.test(res.body)) {
        return { kind: 'mitid', page: res };
      }
      const meta = extractMetaRefreshUrl(res.body);
      if (meta) {
        url = new URL(meta, url).toString();
        continue;
      }
      throw new StenopoolLoginError(
        `Login stopped at ${safe}, which is neither NemLog-in nor a SAML response. Stenopool may use another MitID broker or a browser-only login.`,
      );
    }
    throw new StenopoolLoginError('Login chain exceeded 15 hops');
  }

  private async completeMitid(verificationToken: string, authorizationCode: string) {
    const jar = this.http.jar;
    const body = buildMitidCompletionForm({
      verificationToken,
      authorizationCode,
      sessionStorageActiveSessionUuid:
        (await jar.getCookieValue(mitidUrls.loginMitid, 'SessionUuid')) ?? '',
      sessionStorageActiveChallenge:
        (await jar.getCookieValue(mitidUrls.loginMitid, 'Challenge')) ?? '',
    });
    const { final } = await this.http.followRedirects(mitidUrls.loginMitid, { method: 'POST', body });
    if (final.url.startsWith(mitidUrls.loginOption)) {
      throw new StenopoolLoginError('NemLog-in asked to pick an identity; not supported');
    }
    return extractSamlForm(final.body);
  }

  private async postAcs(form: {
    samlResponse: string;
    relayState: string;
    action: string;
  }): Promise<{ sessionToken?: string }> {
    if (!form.action) throw new StenopoolLoginError('SAML form had no action');
    const acs = new URL(form.action, 'https://nemlog-in.mitid.dk/').toString();
    const { final } = await this.http.followRedirects(acs, {
      method: 'POST',
      headers: { origin: 'https://nemlog-in.mitid.dk', referer: 'https://nemlog-in.mitid.dk/' },
      body: new URLSearchParams({ SAMLResponse: form.samlResponse, RelayState: form.relayState }),
    });
    if (final.status >= 400) {
      throw new StenopoolLoginError(`SAML ACS failed with status ${final.status}`);
    }
    const token = final.headers.get('x-tidepool-session-token');
    return token ? { sessionToken: token } : {};
  }
}
