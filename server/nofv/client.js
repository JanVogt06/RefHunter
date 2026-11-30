const API_BASE = 'https://api.tenant.frontend.vod.filmwerte.de';
const API_VERSION = 'v19';
const DOMAIN = 'nofv.filmwerte.de';
const CLIENT_ID = 'filmwerte-vod-frontend';
const PAGE_SIZE = 24;
const TOKEN_MARGIN_MS = 60000;
const REQUEST_TIMEOUT_MS = 30000;
const RETRIES = 6;

/**
 * Error raised by the portal client. The code tells the caller what went
 * wrong without parsing the message.
 */
class NofvError extends Error {
  /**
   * @param {string} code One of credentials, not-found, unavailable.
   * @param {string} message Message meant for display in the interface.
   */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * Waits for a while unless the signal aborts first.
 *
 * @param {number} ms Time to wait.
 * @param {AbortSignal} [signal] Cancels the wait.
 * @returns {Promise<void>} Resolves after the time or on abort.
 */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (signal) {
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    }
  });
}

/**
 * Talks to the API behind nofv.filmwerte.de, the referee training portal of
 * the NOFV. It signs in with the stored account the same way the portal's own
 * page does and keeps the access token in memory only.
 */
class NofvClient {
  /**
   * @param {{account: function(): ?{username: string, password: string},
   *   onThrottle: function(number): void}} options Supplies the stored account
   *   and is told how long the portal asked to wait.
   */
  constructor(options) {
    this.account = options.account;
    this.onThrottle = options.onThrottle || (() => {});
    this.tenantId = null;
    this.provider = null;
    this.token = null;
  }

  /**
   * Sends one request and retries on throttling and server errors.
   *
   * @param {string} url Absolute URL.
   * @param {Object} init Fetch options.
   * @param {AbortSignal} [signal] Cancels the request.
   * @returns {Promise<Response>} The response, any status below 500 except 429.
   */
  async send(url, init, signal) {
    let lastError = null;
    for (let attempt = 0; attempt < RETRIES; attempt += 1) {
      if (signal && signal.aborted) {
        throw new NofvError('cancelled', 'Abgebrochen.');
      }
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let response;
      try {
        response = await fetch(url, { ...init, signal: combined });
      } catch (error) {
        lastError = error;
        await sleep(2000 * (attempt + 1), signal);
        continue;
      }
      if (response.status === 429 || response.status >= 500) {
        const seconds = Number(response.headers.get('retry-after')) || 5 * (attempt + 1);
        if (response.status === 429) {
          this.onThrottle(seconds);
        }
        lastError = new Error(`Status ${response.status}`);
        await sleep(seconds * 1000, signal);
        continue;
      }
      return response;
    }
    throw new NofvError('unavailable',
      `Das NOFV-Portal ist gerade nicht erreichbar: ${lastError ? lastError.message : 'keine Antwort'}`);
  }

  /**
   * Reads the JSON body of a response.
   *
   * @param {Response} response The response.
   * @returns {Promise<*>} Parsed body.
   */
  async json(response) {
    try {
      return await response.json();
    } catch (error) {
      throw new NofvError('unavailable', 'Das NOFV-Portal hat keine gültigen Daten geliefert.');
    }
  }

  /**
   * Looks up the id of the NOFV tenant and its login provider once.
   *
   * @param {AbortSignal} [signal] Cancels the requests.
   */
  async prepare(signal) {
    if (this.tenantId && this.provider) {
      return;
    }
    const tenant = await this.send(`${API_BASE}/${API_VERSION}/${DOMAIN}`, {}, signal);
    if (!tenant.ok) {
      throw new NofvError('unavailable', `Das NOFV-Portal antwortet mit Status ${tenant.status}.`);
    }
    this.tenantId = (await this.json(tenant)).id;

    const signIn = await this.send(`${API_BASE}/${API_VERSION}/${this.tenantId}/sign-in`, {}, signal);
    if (!signIn.ok) {
      throw new NofvError('unavailable', `Das NOFV-Portal antwortet mit Status ${signIn.status}.`);
    }
    const body = await this.json(signIn);
    this.provider = body.local && body.local.provider;
    if (!this.provider) {
      throw new NofvError('unavailable', 'Das NOFV-Portal bietet keine Anmeldung mit Passwort an.');
    }
  }

  /**
   * Signs in with a user name and password and keeps the token.
   *
   * @param {string} username E-mail address of the portal account.
   * @param {string} password Password of the portal account.
   * @param {AbortSignal} [signal] Cancels the request.
   * @returns {Promise<void>} Resolves once signed in.
   */
  async signIn(username, password, signal) {
    await this.prepare(signal);
    const form = new URLSearchParams({
      client_id: CLIENT_ID,
      grant_type: 'password',
      username,
      password,
      scope: 'offline_access',
      provider: this.provider,
    });
    const response = await this.send(`${API_BASE}/connect/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    }, signal);
    if (response.status === 400 || response.status === 401) {
      this.token = null;
      throw new NofvError('credentials', 'Anmeldung beim NOFV-Portal fehlgeschlagen: '
        + 'E-Mail-Adresse oder Passwort stimmen nicht.');
    }
    if (!response.ok) {
      throw new NofvError('unavailable', `Die Anmeldung antwortet mit Status ${response.status}.`);
    }
    const body = await this.json(response);
    if (!body.access_token) {
      throw new NofvError('unavailable', 'Das NOFV-Portal hat keinen Zugang erteilt.');
    }
    this.token = {
      header: `${body.token_type || 'Bearer'} ${body.access_token}`,
      expiresAt: Date.now() + (Number(body.expires_in) || 3600) * 1000,
      username,
    };
  }

  /**
   * Drops the token, for example after the account changed.
   */
  forget() {
    this.token = null;
  }

  /**
   * Returns a valid authorization header, signing in again when needed.
   *
   * @param {AbortSignal} [signal] Cancels the request.
   * @returns {Promise<string>} Value of the Authorization header.
   */
  async authorization(signal) {
    const account = this.account();
    if (!account) {
      throw new NofvError('credentials', 'Für das NOFV-Portal sind keine Zugangsdaten hinterlegt.');
    }
    const fresh = this.token && this.token.username === account.username
      && this.token.expiresAt - TOKEN_MARGIN_MS > Date.now();
    if (!fresh) {
      await this.signIn(account.username, account.password, signal);
    }
    return this.token.header;
  }

  /**
   * Fetches a JSON resource of the tenant with the account's token. A token
   * the portal no longer accepts is replaced once.
   *
   * @param {string} path Path below the tenant, with query string.
   * @param {AbortSignal} [signal] Cancels the request.
   * @returns {Promise<*>} Parsed body.
   */
  async get(path, signal) {
    await this.prepare(signal);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await this.send(`${API_BASE}/${API_VERSION}/${this.tenantId}/${path}`, {
        headers: {
          Accept: 'application/json',
          'Accept-Language': 'de',
          Authorization: await this.authorization(signal),
        },
      }, signal);
      if (response.status === 401 && attempt === 0) {
        this.forget();
        continue;
      }
      if (response.status === 404) {
        throw new NofvError('not-found', 'Diesen Clip gibt es im NOFV-Portal nicht mehr.');
      }
      if (!response.ok) {
        throw new NofvError('unavailable', `Das NOFV-Portal antwortet mit Status ${response.status}.`);
      }
      return this.json(response);
    }
    throw new NofvError('credentials', 'Das NOFV-Portal lehnt die Anmeldung ab.');
  }

  /**
   * Lists every clip of the portal, newest first.
   *
   * @param {AbortSignal} [signal] Cancels the requests.
   * @param {function(number, number): void} [onPage] Told how many clips are
   *   known so far and how many there are in total.
   * @returns {Promise<Array<Object>>} Clips as listed by the search.
   */
  async listClips(signal, onPage) {
    const clips = [];
    let total = Infinity;
    while (clips.length < total) {
      const query = new URLSearchParams({
        totalCount: 'true',
        orderBy: 'Date',
        sortDirection: 'Descending',
        skip: String(clips.length),
        take: String(PAGE_SIZE),
        kinds: 'SportsVideo',
      });
      const page = await this.get(`search?${query}`, signal);
      total = Number(page.totalCount) || 0;
      const results = (page.results || []).map((entry) => entry.sportsVideo).filter(Boolean);
      if (!results.length) {
        break;
      }
      clips.push(...results);
      if (onPage) {
        onPage(clips.length, total);
      }
    }
    return clips;
  }

  /**
   * Loads the full record of one clip, including game situations, referee and
   * the explanation of the correct decision.
   *
   * @param {string} uriId Slug of the clip.
   * @param {AbortSignal} [signal] Cancels the request.
   * @returns {Promise<Object>} The clip.
   */
  clip(uriId, signal) {
    return this.get(`sports-videos/${encodeURIComponent(uriId)}`, signal);
  }

  /**
   * Looks up the stream addresses of one clip.
   *
   * @param {string} id Id of the clip.
   * @param {AbortSignal} [signal] Cancels the request.
   * @returns {Promise<{hls: ?string, mpegDash: ?string}>} Stream manifests.
   */
  streams(id, signal) {
    return this.get(`sports-videos/${encodeURIComponent(id)}/uri`, signal);
  }
}

module.exports = { NofvClient, NofvError, DOMAIN };
