/* eslint-disable camelcase */

'use strict';

const Homey = require('homey');
const { OAuth2Client, OAuth2Error } = require('homey-oauth2app');
const SungrowOAuth2Token = require('./SungrowOAuth2Token');

const getEnv = (key) => {
  return (Homey.env && key in Homey.env) ? Homey.env[key] : undefined;
};

// Cross-session refresh lock, keyed on the refresh token itself.
//
// iSolarCloud ROTATES the refresh token on use: the moment one refresh succeeds, the old token is
// dead. homey-oauth2app's own guard (`_refreshingToken`) is per client *instance*, and this app
// deliberately shares one account's token across several sessions (see SungrowApp.saveOAuth2Client),
// so two sessions could refresh the same token concurrently -- whichever lost the race got
// `invalid_grant`, permanently bricking the account until the user re-authorized by hand. Observed
// in a user diagnostics report (2026-08-10): sessions adf186c2 and 76e853d7 both refreshed
// `2de7eaa6-...` within 7ms of each other and the token was invalid seconds later.
//
// Keyed module-wide rather than per-instance because the instances are exactly what we're
// coordinating between.
const refreshLocks = new Map(); // refresh_token -> Promise<OAuth2Token>

module.exports = class MyBrandOAuth2Client extends OAuth2Client {

  static CLIENT_ID = getEnv('CLIENT_ID') || getEnv('CLIENT_ID_EU');
  static CLIENT_SECRET = getEnv('CLIENT_SECRET') || getEnv('CLIENT_SECRET_EU');
  static API_URL = null;
  static TOKEN_URL = null;
  static AUTHORIZATION_URL = null;
  static REDIRECT_URL = 'https://gruijter.github.io/sungrow-oauth-redirect/';
  // static SCOPES = [] // Optional:
  static TOKEN = SungrowOAuth2Token;

  // iSolarCloud sometimes answers with 200 + headers and then stalls before sending the body.
  // `fetch()` resolves on headers, so without a signal the *body* read hangs forever: no error,
  // no log, no retry. Every request therefore carries an AbortSignal.
  static REQUEST_TIMEOUT = 20000;

  // Homey aborts a pair handler after 30s. During pairing we work to a budget that expires first,
  // so the user gets a real error instead of "Timeout after 30000ms".
  static PAIR_BUDGET = 25000;
  static PAIR_REQUEST_TIMEOUT = 10000;

  // Don't start a request that cannot plausibly finish inside what's left of the budget.
  static MIN_REQUEST_HEADROOM = 2000;

  static RATE_LIMIT_RETRY_DELAY = 15000;
  static MAX_RATE_LIMIT_RETRIES = 3;

  // The gateway reports its own recovery time in `x-ratelimit-reset` (seconds); prefer that over a
  // fixed wait. Jitter matters as much as the delay: the appkey's burst budget is shared by every
  // user of this app, so sessions that collided must not wake in lockstep and collide again.
  static RATE_LIMIT_MIN_DELAY = 2000;
  static RATE_LIMIT_MAX_DELAY = 20000;
  static RATE_LIMIT_JITTER = 2000;

  // 3 x 15s of backoff cannot fit in a 30s pair budget, so pairing retries once, briefly.
  static PAIR_RATE_LIMIT_RETRY_DELAY = 3000;
  static PAIR_MAX_RATE_LIMIT_RETRIES = 1;

  constructor(...args) {
    super(...args);
    this._deviceBatchQueue = [];
    this._deviceBatchTimer = null;
    this._plantBatchQueue = [];
    this._plantBatchTimer = null;
    this._deadline = null;
    this._authFailed = false;
  }

  // Bound the total time spent inside a pair session's list_devices handler.
  startPairBudget(ms = MyBrandOAuth2Client.PAIR_BUDGET) {
    this._deadline = Date.now() + ms;
    return this._deadline;
  }

  clearPairBudget() {
    this._deadline = null;
  }

  get _budgetRemaining() {
    return this._deadline === null ? Infinity : this._deadline - Date.now();
  }

  // Timeout for the next request: the per-request cap, shortened by whatever budget is left.
  _requestTimeout() {
    if (this._deadline === null) return MyBrandOAuth2Client.REQUEST_TIMEOUT;
    // Never negative: AbortSignal.timeout() throws a RangeError below 0.
    return Math.max(0, Math.min(MyBrandOAuth2Client.PAIR_REQUEST_TIMEOUT, this._budgetRemaining));
  }

  // True if a `delay`-second wait still leaves room for another attempt.
  _budgetAllows(delay) {
    if (this._deadline === null) return true;
    return this._budgetRemaining > delay + MyBrandOAuth2Client.MIN_REQUEST_HEADROOM;
  }

  // Translate, falling back to English.
  //
  // The fallback is load-bearing, not defensive padding: homey.__() returns NULL for a key it
  // cannot resolve, and this message is emitted straight into the pair dialog. Without the
  // fallback a lookup miss shows the user nothing at all. Keys resolve only while
  // locales/*.json keeps them NESTED -- see the note in common_device.js.
  _t(key, fallback) {
    try {
      if (this.homey && typeof this.homey.__ === 'function') {
        const translated = this.homey.__(key);
        if (translated && translated !== key) return translated;
      }
    } catch {
      // fall through
    }
    return fallback;
  }

  // Surfaced to the user by the pair dialog, so it must be translated. The path stays appended
  // untranslated - it is what makes a diagnostics report actionable.
  _timeoutError(path) {
    const where = path ? ` (${path})` : '';
    const message = this._t('error.api_timeout', 'iSolarCloud did not respond in time. Please try again.');
    return new Error(`${message}${where}`);
  }

  static _isAbortError(err) {
    return !!err && (err.name === 'TimeoutError' || err.name === 'AbortError');
  }

  // A refresh token iSolarCloud has rejected stays rejected -- only a fresh authorization fixes it.
  // Retrying it forever just burns the shared appkey's rate limit for every other user of the app.
  get authFailed() {
    return this._authFailed === true;
  }

  _markAuthFailed(reason) {
    if (this._authFailed) return;
    this._authFailed = true;
    this.error('Authorization is no longer valid, re-authorization required:', reason);
    this.emit('auth_failed', reason);
  }

  _clearAuthFailed() {
    if (!this._authFailed) return;
    this._authFailed = false;
    this.log('Authorization restored');
  }

  // Check persisted storage to recover if a sibling session has already refreshed the token.
  _getLatestStoredToken() {
    try {
      if (this.homey && this.homey.app && typeof this.homey.app.getSavedOAuth2Sessions === 'function') {
        const sessions = this.homey.app.getSavedOAuth2Sessions();
        if (this._sessionId && sessions && sessions[this._sessionId]?.token) {
          return sessions[this._sessionId].token;
        }
        if (sessions) {
          const myPsList = this._token && Array.isArray(this._token.auth_ps_list) ? this._token.auth_ps_list : null;
          for (const sess of Object.values(sessions)) {
            if (!sess || !sess.token) continue;
            const isSameRegion = (sess.configId === this._configId || (this._configId === 'default' && sess.configId === 'eu') || (this._configId === 'eu' && sess.configId === 'default'));
            if (!isSameRegion) continue;
            const targetPsList = Array.isArray(sess.token.auth_ps_list) ? sess.token.auth_ps_list : null;
            if (myPsList && targetPsList && myPsList.some((id) => targetPsList.includes(id))) {
              if (sess.token.refresh_token && sess.token.refresh_token !== this._token?.refresh_token) {
                return sess.token;
              }
            }
          }
        }
      }
    } catch (err) {
      this.error('Error checking latest stored token:', err);
    }
    return null;
  }

  // Carries a flag rather than relying on message matching, so devices can react precisely.
  _reauthError() {
    const message = this._t('error.reauthorize_required', 'Login expired. Repair this device to log in again.');
    const err = new Error(message);
    err.reauthRequired = true;
    return err;
  }

  // A new usable token (a re-pair, or a sibling session's refresh synced in by the app) revives us.
  setToken({ token }) {
    super.setToken({ token });
    if (token && token.access_token) {
      this._clearAuthFailed();
      this.log('using token:', this._tokenInfo());
    }
  }

  // Delay calculation for 429 retries.
  // Note: unit of x-ratelimit-reset from iSolarCloud is an unverified assumption (SKILL.md §0).
  // We handle both delta-seconds and epoch timestamps, clamping within safe bounds.
  _rateLimitDelay(response, fallback) {
    const rawReset = Number(response.headers.get('x-ratelimit-reset') || response.headers.get('retry-after'));
    let base = fallback;
    if (Number.isFinite(rawReset) && rawReset > 0) {
      if (rawReset > 1e11) {
        base = Math.max(0, rawReset - Date.now());
      } else if (rawReset > 1e8) {
        base = Math.max(0, (rawReset * 1000) - Date.now());
      } else {
        base = rawReset * 1000;
      }
    }
    const jitter = Math.round(Math.random() * MyBrandOAuth2Client.RATE_LIMIT_JITTER);
    const clamped = Math.max(MyBrandOAuth2Client.RATE_LIMIT_MIN_DELAY, Math.min(MyBrandOAuth2Client.RATE_LIMIT_MAX_DELAY, base || fallback));
    return clamped + jitter;
  }

  // Attach an abort signal to every request built by the library. This covers both the connect
  // phase and the body read, which is where the stall actually happens.
  async onBuildRequest(req) {
    if (this._requestTimeout() <= 0) throw this._timeoutError(req && req.path);
    const built = await super.onBuildRequest(req);
    const timeout = this._requestTimeout();
    if (timeout <= 0) throw this._timeoutError(req && req.path);
    built.opts.signal = AbortSignal.timeout(timeout);
    return built;
  }

  // homey-oauth2app issues requests via node-fetch@2, whose abort handling is unusable here:
  // aborting a stalled body raises an uncaught 'error' on the body stream (which kills the app),
  // and silencing that stream makes the read hang instead. node-fetch's own `timeout` option only
  // covers the connect phase, not a body that stops mid-stream -- which is exactly our failure.
  // Node's built-in fetch aborts cleanly in both phases, and the token calls in this file already
  // use it on-device, so requests go through it instead.
  // Mirrors OAuth2Client._executeRequest (homey-oauth2app@3.7.2) -- re-check on upgrade.
  async _executeRequest(req, didRefreshToken = false) {
    const { url, opts } = await this.onBuildRequest(req);

    if (this._refreshingToken) {
      await this._refreshingToken;
    }

    this.debug('[req]', opts.method, url);
    for (const key of Object.keys(opts.headers)) {
      const lower = key.toLowerCase();
      const val = (lower === 'authorization' || lower === 'x-access-key') ? '[REDACTED]' : opts.headers[key];
      this.debug('[req]', `${key}: ${val}`);
    }
    if (opts.body) {
      this.debug('[req]', opts.body);
    }

    let response;
    try {
      response = await fetch(url, opts);
    } catch (err) {
      return this.onRequestError({
        req,
        url,
        opts,
        err,
      });
    }

    // The library calls Response#buffer() (node-fetch only) for image/* bodies.
    if (typeof response.buffer !== 'function') {
      response.buffer = async () => Buffer.from(await response.arrayBuffer());
    }

    return this.onRequestResponse({
      req,
      url,
      opts,
      response,
      didRefreshToken,
    });
  }

  // Turn the raw TimeoutError/AbortError into something a user can act on.
  async post(args) {
    try {
      return await super.post(args);
    } catch (err) {
      if (MyBrandOAuth2Client._isAbortError(err)) throw this._timeoutError(args && args.path);
      throw err;
    }
  }

  // Overload what needs to be overloaded here
  async onHandleNotOK({ body }) {
    this.error('OAuth2Client.onHandleNotOK', body);
    throw new OAuth2Error(body.error);
  }

  // Per-region token endpoint, derived from the active config's apiUrl
  get tokenUrl() {
    return `${this._apiUrl}/openapi/apiManage/token`;
  }

  // Per-region refresh endpoint, derived from the active config's apiUrl
  get refreshUrl() {
    return `${this._apiUrl}/openapi/apiManage/refreshToken`;
  }

  async onRequestHeaders({ headers }) {
    // Fail fast rather than sending a request we know will 401 and trigger yet another refresh.
    if (this._authFailed) {
      const stored = this._getLatestStoredToken();
      if (stored && stored.access_token && stored.refresh_token !== this._token?.refresh_token) {
        this.log('Recovering from auth failure with fresh stored token');
        this.setToken({ token: new this._tokenConstructor(stored) });
      } else {
        throw this._reauthError();
      }
    }
    if (this._token && typeof this._token.isExpired === 'function' && this._token.isExpired() && this._token.isRefreshable()) {
      this.log('Token is expired or about to expire, refreshing before request...');
      // Deliberately NOT swallowed. Continuing with a token we already know is stale guarantees a
      // 401, which triggers a second refresh -- the loop that produced the 429 storms in the
      // diagnostics reports.
      await this.refreshToken();
    }
    return super.onRequestHeaders({ headers });
  }

  // Override onRequestResponse to implement an automatic retry mechanism when encountering 429 Rate Limit
  async onRequestResponse({
    req,
    url,
    opts,
    response,
    didRefreshToken,
  }) {
    if (response.status === 429) {
      const pairing = this._deadline !== null;
      const maxRetries = pairing ? MyBrandOAuth2Client.PAIR_MAX_RATE_LIMIT_RETRIES : MyBrandOAuth2Client.MAX_RATE_LIMIT_RETRIES;
      const fallback = pairing ? MyBrandOAuth2Client.PAIR_RATE_LIMIT_RETRY_DELAY : MyBrandOAuth2Client.RATE_LIMIT_RETRY_DELAY;
      const delay = this._rateLimitDelay(response, fallback);
      req.retryCount = (req.retryCount || 0) + 1;
      if (req.retryCount <= maxRetries && this._budgetAllows(delay)) {
        this.log(`Request is rate limited (429). Retry attempt ${req.retryCount}/${maxRetries} in ${(delay / 1000).toFixed(1)} seconds...`);
        await new Promise((resolve) => {
          this.homey.setTimeout(resolve, delay);
        });
        return this._executeRequest(req, didRefreshToken);
      }
      this.error(`Request was rate limited ${req.retryCount} time(s), giving up.`);
    }
    return super.onRequestResponse({
      req,
      url,
      opts,
      response,
      didRefreshToken,
    });
  }

  async onShouldRefreshToken(response) {
    return response.status === 401;
  }

  async onHandleResult({ result }) {
    if (result && typeof result === 'object' && result.result_code !== undefined) {
      if (result.result_code !== '1' && result.result_code !== 1) {
        throw new Error(result.result_msg || `API error code ${result.result_code}`);
      }
    }
    return result;
  }

  async onHandleGetTokenByCodeResponse({ response }) {
    const json = await response.json();
    const hasAccessToken = !!(json.access_token || json.result_data?.access_token);
    this.log('onHandleGetTokenByCodeResponse status:', {
      result_code: json.result_code,
      result_msg: json.result_msg,
      hasAccessToken,
    });
    if (!hasAccessToken && json.result_code !== '1' && json.result_code !== 1) {
      throw new Error(json.result_msg || 'Failed to exchange token');
    }
    const expiresIn = json.result_data?.expires_in || json.expires_in;
    const expiresInSec = typeof expiresIn === 'number' && expiresIn > 0 ? expiresIn : (Number(expiresIn) || 7200);
    return new this._tokenConstructor({
      access_token: json.result_data?.access_token || json.access_token,
      expires_in: expiresInSec,
      access_token_expires_at: Date.now() + (expiresInSec * 1000),
      refresh_token: json.result_data?.refresh_token || json.refresh_token || null,
      auth_ps_list: json.result_data?.auth_ps_list || json.auth_ps_list || null,
    });
  }

  async onHandleRefreshTokenResponse({ response }) {
    const json = await response.json();
    const hasAccessToken = !!(json.access_token || json.result_data?.access_token);
    this.log('onHandleRefreshTokenResponse status:', {
      result_code: json.result_code,
      result_msg: json.result_msg,
      hasAccessToken,
    });
    if (!hasAccessToken && json.result_code !== '1' && json.result_code !== 1) {
      const reason = json.result_msg || json.error_description || 'Failed to refresh token';
      // result_code 5 / invalid_grant == the refresh token is gone for good. Distinguish it from a
      // transient failure so we stop retrying instead of hammering with a token that can't work.
      if (json.error === 'invalid_grant' || String(json.result_code) === '5' || /invalid refresh token/i.test(reason)) {
        const stored = this._getLatestStoredToken();
        if (stored && stored.refresh_token && stored.refresh_token !== this._token?.refresh_token) {
          this.log('Refresh token was rejected, but newer token found in storage. Adopting...');
          this.setToken({ token: new this._tokenConstructor(stored) });
          return this.getToken();
        }
        this._markAuthFailed(reason);
        throw this._reauthError();
      }
      throw new Error(reason);
    }
    const expiresIn = json.result_data?.expires_in || json.expires_in || this._token?.expires_in;
    const expiresInSec = typeof expiresIn === 'number' && expiresIn > 0 ? expiresIn : (Number(expiresIn) || 7200);
    return new this._tokenConstructor({
      access_token: json.result_data?.access_token || json.access_token,
      expires_in: expiresInSec,
      access_token_expires_at: Date.now() + (expiresInSec * 1000),
      refresh_token: json.result_data?.refresh_token || json.refresh_token || this._token?.refresh_token || null,
      auth_ps_list: json.result_data?.auth_ps_list || json.auth_ps_list || this._token?.auth_ps_list || null,
    });
  }

  async onGetTokenByCode({ code }) {
    this.log('got authorization code');
    const timeout = this._requestTimeout();
    if (timeout <= 0) throw this._timeoutError(this.tokenUrl);

    // Make call to token endpoint with right body / headers
    const options = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-access-key': this._clientSecret,
      },
      body: JSON.stringify({
        appkey: this._clientId,
        grant_type: 'authorization_code',
        code,
        redirect_uri: this._redirectUrl,
      }),
    };
    this.log('onGetTokenByCode tokenUrl:', this.tokenUrl, 'grant_type: authorization_code');
    let response;
    try {
      response = await fetch(this.tokenUrl, { ...options, signal: AbortSignal.timeout(timeout) });
    } catch (err) {
      if (MyBrandOAuth2Client._isAbortError(err)) throw this._timeoutError(this.tokenUrl);
      throw err;
    }
    this.log('onGetTokenByCode response status:', response.status, 'statusText:', response.statusText);
    if (!response.ok) {
      this.log(response);
      return this.onHandleGetTokenByCodeError({ response });
    }
    this._token = await this.onHandleGetTokenByCodeResponse({ response });
    this.log('got token: success', this._tokenInfo());
    return this.getToken();
  }

  // Enough to match a later "Invalid refresh token: <id>" to the refresh that issued it, and to
  // compare reports: different users can hold the same token. Plants: count only, ids are private.
  _tokenInfo() {
    const t = this._token || {};
    return {
      refresh_token: t.refresh_token ? `${String(t.refresh_token).slice(0, 8)}...` : null,
      expires_in: t.expires_in,
      expires_at: t.access_token_expires_at ? new Date(t.access_token_expires_at).toISOString() : null,
      plants: Array.isArray(t.auth_ps_list) ? t.auth_ps_list.length : null,
    };
  }

  async onRefreshToken() {
    if (this._authFailed) {
      const stored = this._getLatestStoredToken();
      if (stored && stored.access_token && stored.refresh_token !== this._token?.refresh_token) {
        this.log('Found fresh token in storage, recovering from auth failure...');
        this.setToken({ token: new this._tokenConstructor(stored) });
      } else {
        throw this._reauthError();
      }
    }

    const refreshToken = this._token && this._token.refresh_token;
    if (!refreshToken) {
      this._markAuthFailed('no refresh token available');
      throw this._reauthError();
    }

    // Check if another session has already refreshed and stored a newer token
    const stored = this._getLatestStoredToken();
    if (stored && stored.refresh_token && stored.refresh_token !== refreshToken) {
      this.log('Stored token was already refreshed by another session, adopting...');
      this.setToken({ token: new this._tokenConstructor(stored) });
      return this.getToken();
    }

    // Another session is already spending this exact refresh token. Wait for its result and adopt
    // it instead of racing -- a second request would invalidate the token for both of us.
    const inFlight = refreshLocks.get(refreshToken);
    if (inFlight) {
      this.log('Another session is already refreshing this token, waiting for its result...');
      const token = await inFlight.catch((err) => {
        // The holder's failure is ours too - we were about to spend the same token. Adopt its
        // verdict rather than retrying, or we'd put the dead token back on the wire next poll.
        if (err && err.reauthRequired) this._markAuthFailed(err.message);
        throw err;
      });
      this.setToken({ token });
      this.log('adopted token refreshed by another session');
      this.save();
      this.emit('token_updated');
      return this.getToken();
    }

    const pending = this._requestRefreshedToken(refreshToken);
    refreshLocks.set(refreshToken, pending);
    try {
      this._token = await pending;
      this.log('got token: success', this._tokenInfo());
      this.save();
      this.emit('token_updated');
      return this.getToken();
    } finally {
      refreshLocks.delete(refreshToken);
    }
  }

  // The network half of onRefreshToken, split out so the cross-session lock wraps exactly one
  // in-flight request and every waiter resolves from its result.
  async _requestRefreshedToken(refreshToken) {
    this.log('refreshing token...');
    // Make call to token endpoint with right body / headers
    const options = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-access-key': this._clientSecret,
      },
      body: JSON.stringify({
        appkey: this._clientId,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
    };
    let response;
    for (let attempt = 0; ; attempt += 1) {
      this.log('onRefreshToken refreshUrl:', this.refreshUrl, 'grant_type: refresh_token');
      const remaining = this._requestTimeout();
      if (remaining <= 0) throw this._timeoutError(this.refreshUrl);
      try {
        response = await fetch(this.refreshUrl, { ...options, signal: AbortSignal.timeout(remaining) });
      } catch (err) {
        if (MyBrandOAuth2Client._isAbortError(err)) throw this._timeoutError(this.refreshUrl);
        throw err;
      }
      this.log('onRefreshToken response status:', response.status, 'statusText:', response.statusText);
      if (response.status !== 429) break;
      // Seen twice (2026-12-04, 2026-12-06): a refresh answered with 429 left its refresh token
      // invalid five minutes later. Retry within seconds, while the token may still be usable.
      const delay = this._rateLimitDelay(response, MyBrandOAuth2Client.PAIR_RATE_LIMIT_RETRY_DELAY);
      if (attempt >= MyBrandOAuth2Client.MAX_RATE_LIMIT_RETRIES || !this._budgetAllows(delay)) {
        this.error('Token refresh was rate limited (429); giving up for now.');
        throw new Error(this._t('error.rate_limited', 'Rate limited (429). Please try again later.'));
      }
      this.log(`Token refresh rate limited (429). Retry ${attempt + 1}/${MyBrandOAuth2Client.MAX_RATE_LIMIT_RETRIES} in ${(delay / 1000).toFixed(1)} seconds...`);
      await new Promise((resolve) => {
        this.homey.setTimeout(resolve, delay);
      });
    }
    if (!response.ok) {
      this.error(response);
      return this.onHandleRefreshTokenError({ response });
    }
    return this.onHandleRefreshTokenResponse({ response });
  }

  // async onGetTokenByCode({ code }) {
  //   this.log({ code });
  //   const x = super.onGetTokenByCode({ code });
  //   console.log(await this.getToken());
  //   return x.catch(this.error.bind(this));
  // }

  // async onHandleRefreshTokenResponse({ response }) {
  //   const body = await response.text();
  //   console.log({ body });
  // }

  // // force token refresh
  // async onShouldRefreshToken({ status }) {
  //   return true;
  // }

  async getPlantList() {
    return this.post({
      path: '/openapi/platform/queryPowerStationList',
      headers: {
        'Content-Type': 'application/json',
        'x-access-key': this._clientSecret,
      },
      body: JSON.stringify({
        appkey: this._clientId,
        lang: '_en_US',
        // ps_type: '1,3,4,5,6,7,8',
        ps_name: '',
        valid_flag: '1,2,3',
        page: 1,
        size: 1000,
      }),
    });
  }

  async getBasicPlantInfo({ psId }) {
    return this.post({
      path: '/openapi/platform/getPowerStationDetail',
      headers: {
        'Content-Type': 'application/json',
        'x-access-key': this._clientSecret,
      },
      body: JSON.stringify({
        appkey: this._clientId,
        lang: '_en_US',
        ps_ids: `${psId}`, // Comma-separated list of power station IDs
      }),
    });
  }

  async getDeviceList({ psId }) {
    return this.post({
      path: '/openapi/platform/getDeviceListByPsId',
      headers: {
        'Content-Type': 'application/json',
        'x-access-key': this._clientSecret,
      },
      body: JSON.stringify({
        appkey: this._clientId,
        lang: '_en_US',
        ps_id: `${psId}`,
        page: 1,
        size: 1000,
      }),
    });
  }

  getPlantRealTimeData({ psIdList, pointIdList }) {
    return new Promise((resolve, reject) => {
      this._plantBatchQueue.push({
        psIdList,
        pointIdList,
        resolve,
        reject,
      });

      if (!this._plantBatchTimer) {
        this._plantBatchTimer = this.homey.setTimeout(() => {
          this._plantBatchTimer = null;
          this._processPlantBatch().catch((err) => this.error('processPlantBatch error', err));
        }, 50);
      }
    });
  }

  async _processPlantBatch() {
    const queue = this._plantBatchQueue;
    this._plantBatchQueue = [];

    const allIds = [];
    const allPoints = [];

    for (const item of queue) {
      if (item.psIdList) allIds.push(...item.psIdList);
      if (item.pointIdList) allPoints.push(...item.pointIdList);
    }

    const uniqueIds = [...new Set(allIds)];
    const uniquePoints = [...new Set(allPoints)];

    try {
      const response = await this.post({
        path: '/openapi/platform/getPowerStationRealTimeData',
        headers: {
          'Content-Type': 'application/json',
          'x-access-key': this._clientSecret,
        },
        body: JSON.stringify({
          appkey: this._clientId,
          lang: '_en_US',
          ps_id_list: uniqueIds,
          point_id_list: uniquePoints,
        }),
      });

      for (const item of queue) {
        item.resolve(response);
      }
    } catch (err) {
      for (const item of queue) {
        item.reject(err);
      }
    }
  }

  getDeviceRealTimeData({
    psKeyList, snList, deviceType, pointIdList,
  }) {
    return new Promise((resolve, reject) => {
      this._deviceBatchQueue.push({
        psKeyList,
        snList,
        deviceType,
        pointIdList,
        resolve,
        reject,
      });

      if (!this._deviceBatchTimer) {
        this._deviceBatchTimer = this.homey.setTimeout(() => {
          this._deviceBatchTimer = null;
          this._processDeviceBatch().catch((err) => this.error('processDeviceBatch error', err));
        }, 50);
      }
    });
  }

  async _processDeviceBatch() {
    const queue = this._deviceBatchQueue;
    this._deviceBatchQueue = [];

    // Group items by deviceType
    const groups = {};
    for (const item of queue) {
      const typeKey = String(item.deviceType);
      if (!groups[typeKey]) {
        groups[typeKey] = [];
      }
      groups[typeKey].push(item);
    }

    // Process each group
    for (const [deviceTypeStr, items] of Object.entries(groups)) {
      const deviceType = Number(deviceTypeStr);
      const allKeys = [];
      const allPoints = [];

      for (const item of items) {
        if (item.psKeyList) allKeys.push(...item.psKeyList);
        if (item.pointIdList) allPoints.push(...item.pointIdList);
      }

      const uniqueKeys = [...new Set(allKeys)];
      const uniquePoints = [...new Set(allPoints)];

      try {
        const response = await this.post({
          path: '/openapi/platform/getDeviceRealTimeData',
          headers: {
            'Content-Type': 'application/json',
            'x-access-key': this._clientSecret,
          },
          body: JSON.stringify({
            appkey: this._clientId,
            lang: '_en_US',
            ps_key_list: uniqueKeys,
            point_id_list: uniquePoints,
            device_type: deviceType,
          }),
        });

        // Resolve all requests in this group with the combined response
        for (const item of items) {
          item.resolve(response);
        }
      } catch (err) {
        for (const item of items) {
          item.reject(err);
        }
      }
    }
  }

  async getOpenPointInfo({ deviceType = 1, snList }) {
    return this.post({
      path: '/openapi/platform/getOpenPointInfo',
      headers: {
        'Content-Type': 'application/json',
        'x-access-key': this._clientSecret,
      },
      body: JSON.stringify({
        appkey: this._clientId,
        // lang: '_en_US',
        // ps_ids: `${psId}`, // Comma-separated list of power station IDs
        device_type: deviceType, // 1-55 see https://developer-api.isolarcloud.com/#/document/md?id=12135&project_id=1&version=V2
        sn_list: snList,
        page: 1,
        size: 1000,
      }),
    });
  }

};
