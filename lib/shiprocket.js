/**
 * Shiprocket API v1 - the client. Read only: it signs in and reads tracking, nothing else.
 *
 *   SHIPROCKET_EMAIL      an API user made for Briyo OS (Shiprocket → Settings → API Users), never a person's own login
 *   SHIPROCKET_PASSWORD   that API user's password
 *   SHIPROCKET_API_BASE   optional, default https://apiv2.shiprocket.in/v1/external
 *
 * POST /auth/login          → a token (about 10 days), kept in memory; a 401 signs in once more
 * POST /courier/track/awbs  → tracking for up to 50 AWBs; free, changes nothing
 * Shiprocket has no test environment: every call reaches the live account, so no call that books, cancels, charges or
 * acts on an NDR belongs here. Nothing here logs the token, the password or a customer's details.
 */
import { withRetry, markThrottled, markTransient, connectionFailure, classifyStatus } from './http-retry.js';

export const shiprocketConfigured = () => Boolean(process.env.SHIPROCKET_EMAIL && process.env.SHIPROCKET_PASSWORD);
export const AWBS_PER_CALL = 50;
const bad = (message, status = 502, extra = {}) => Object.assign(new Error(message), { status, ...extra });

/** `transport(url, init)` is fetch by default; tests pass a fake. */
export function createShiprocketClient({ transport = (url, init) => fetch(url, init), email = process.env.SHIPROCKET_EMAIL,
  password = process.env.SHIPROCKET_PASSWORD, apiBase = process.env.SHIPROCKET_API_BASE || 'https://apiv2.shiprocket.in/v1/external', wait } = {}) {
  const base = String(apiBase).replace(/\/+$/, '');
  const retry = { throttleAttempts: 2, ...(wait ? { wait } : {}) };
  let token = null;

  async function call(path, body, label, auth) {
    let res;
    try {
      res = await transport(`${base}${path}`, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(45000),
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) } });
    } catch (err) { throw connectionFailure(err, 'Shiprocket'); }
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (!res.ok) {
      const why = String(json?.message || '').replace(/\s+/g, ' ').slice(0, 200);
      const err = bad(`Shiprocket ${label} failed (HTTP ${res.status})${why ? `: ${why}` : ''}`, 502, { httpStatus: res.status });
      // 429 may carry Retry-After in seconds; without it Shiprocket says to wait a minute.
      if (classifyStatus(res.status) === 'throttled') {
        const after = Number(res.headers?.get?.('retry-after'));
        Object.assign(markThrottled(err), { retryAfterMs: after > 0 ? after * 1000 : 60000 });
      } else if (res.status >= 500) markTransient(err);
      if (res.status === 401) err.unauthorized = true;
      throw err;
    }
    return json;
  }

  async function signIn() {
    if (token) return token;
    if (!email || !password) throw bad('Shiprocket is not connected: SHIPROCKET_EMAIL and SHIPROCKET_PASSWORD are not set.', 400);
    const json = await withRetry(() => call('/auth/login', { email, password }, 'sign-in'), retry);
    if (!json?.token) throw bad('Shiprocket sign-in returned no token. Check SHIPROCKET_EMAIL and SHIPROCKET_PASSWORD.');
    token = json.token;
    return token;
  }

  return {
    /** Tracking for at most AWBS_PER_CALL AWBs: a Map of AWB → its tracking_data. An AWB Shiprocket does not know is left out. */
    async trackAwbs(awbs) {
      if (awbs.length > AWBS_PER_CALL) throw new Error(`trackAwbs takes at most ${AWBS_PER_CALL} AWBs`);
      let json;
      for (let attempt = 0; ; attempt += 1) {
        const t = await signIn();
        try {
          json = await withRetry(() => call('/courier/track/awbs', { awbs }, 'tracking', t), retry);
          break;
        } catch (err) {
          if (!err.unauthorized || attempt > 0) throw err;
          token = null;
        }
      }
      if (!json || typeof json !== 'object') throw bad('Shiprocket tracking sent an answer that could not be read.');
      const out = new Map();
      for (const awb of awbs) {
        const td = json[awb]?.tracking_data;
        if (td && typeof td === 'object') out.set(awb, td);
      }
      return out;
    },
  };
}
