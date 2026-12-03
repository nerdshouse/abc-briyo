import express from 'express';
import {
  normalisePhone, isAllowed, activeUsers, nameFor, checkRateLimit, createOtp, verifyOtp,
  resolveAccess, maskPhone, redactPhones,
} from './otp.js';
import { capabilitiesOf, can, homeFor, legacyRole, MODULES, ROLE_LABELS, GRANTS } from './permissions.js';
import { sendOtp, driver } from './whatsapp.js';
import { issueSession, setSessionCookie, clearSessionCookie, verifySession, COOKIE } from './session.js';
import { ensureSchema, recordLogin, touchLastSeen } from './db.js';
import { rateLimit } from './rate-limit.js';
import { getProfile } from './profile.js';

export const router = express.Router();

/**
 * Deliberately generic response. Telling a caller whether a number is on the
 * allowlist would let anyone enumerate who works here, so an unknown number gets
 * the same reply as a known one — it just never receives a message.
 */
const GENERIC = 'If that number is authorised, a code has been sent to it on WhatsApp.';

const OTP_IP_LIMIT = Number(process.env.OTP_IP_LIMIT || 10);
const OTP_IP_WINDOW_MS = 3600 * 1000;

const clientIp = (req) => (req.ip || req.socket?.remoteAddress || 'unknown');

/** Best-effort audit; a logging failure must never block a login. */
const audit = (entry) => recordLogin(entry).catch((e) => console.error('login_log write failed:', e.message));

const SEND_FAILED = 'Could not send the code right now. Try again in a few minutes.';

router.post('/request-otp', async (req, res) => {
  // Per-IP, on top of the per-phone limit — otherwise rotating numbers burns
  // 11za credits and risks the WhatsApp sender being flagged.
  const limitIp = rateLimit({ key: `otp:${clientIp(req)}`, limit: OTP_IP_LIMIT, windowMs: OTP_IP_WINDOW_MS });
  if (!limitIp.ok) {
    console.warn(`OTP rate limit hit from ${clientIp(req)}`);
    res.set('Retry-After', String(limitIp.retryAfter));
    return res.status(429).json({ ok: false, error: 'Too many requests. Try again later.' });
  }

  const phone = normalisePhone(req.body?.phone);
  if (!phone) {
    return res.status(400).json({ ok: false, error: 'Enter a valid 10-digit Indian mobile number.' });
  }

  // Identical response shape to the success path, so the two are indistinguishable.
  if (!(await isAllowed(phone))) {
    // Include what IS loaded, so the log says why rather than just that it failed.
    // Numbers are masked here and in every log below: last four digits only.
    const loaded = [...(await activeUsers()).keys()].map(maskPhone);
    console.warn(
      `Login attempt from non-allowlisted number: ${maskPhone(phone)}. ` +
      `Allowlist currently holds ${loaded.length}: [${loaded.join(', ')}]`);
    audit({ phone, ok: false, reason: 'not allowlisted', ip: clientIp(req) });
    return res.json({ ok: true, message: GENERIC, consoleMode: driver() === 'console' });
  }

  // Every read and write of OTP state is inside the try: an uncaught database
  // error here (e.g. Neon refusing connections) would take the whole server down.
  let limit;
  let code;
  try {
    await ensureSchema();
    limit = await checkRateLimit(phone);
    if (limit.ok) code = await createOtp(phone);
  } catch (err) {
    console.error('Cannot reach the database for OTP state:', err.message);
    return res.status(503).json({ ok: false, error: 'Login is temporarily unavailable. Try again shortly.' });
  }

  if (!limit.ok) {
    return res.status(429).json({
      ok: false,
      error: limit.tooMany
        ? 'Too many code requests for this number. Try again in an hour.'
        : `Please wait ${limit.retryAfter}s before requesting another code.`,
    });
  }

  try {
    const result = await sendOtp(phone, code, await nameFor(phone));
    return res.json({
      ok: true,
      message: GENERIC,
      // Only ever true in console mode; never leaks the code itself.
      consoleMode: driver() === 'console',
    });
  } catch (err) {
    // 11za's error text can echo the request back, number included. The details
    // stay in the log; the client gets a fixed message, never provider or config text.
    console.error(`OTP send failed for ${maskPhone(phone)}:`, redactPhones(err?.stack || err));
    return res.status(502).json({ ok: false, error: SEND_FAILED });
  }
});

// Code guesses per IP, across numbers (each code also allows only a few attempts of its own).
const VERIFY_IP_LIMIT = Number(process.env.OTP_VERIFY_IP_LIMIT || 30);

router.post('/verify-otp', async (req, res) => {
  const limitIp = rateLimit({ key: `verify:${clientIp(req)}`, limit: VERIFY_IP_LIMIT, windowMs: OTP_IP_WINDOW_MS });
  if (!limitIp.ok) {
    console.warn(`OTP verify rate limit hit from ${clientIp(req)}`);
    res.set('Retry-After', String(limitIp.retryAfter));
    return res.status(429).json({ ok: false, error: 'Too many attempts. Try again later.' });
  }
  const phone = normalisePhone(req.body?.phone);
  if (!phone) return res.status(400).json({ ok: false, error: 'Enter a valid mobile number.' });

  const code = String(req.body?.code ?? '').trim();
  if (!/^\d{6}$/.test(code)) return res.status(400).json({ ok: false, error: 'Enter the 6-digit code.' });

  // Re-check the allowlist: it may have changed since the code was issued.
  // The same answer as an authorised number that asked for no code, so this never tells anyone who is on the team.
  if (!(await isAllowed(phone))) {
    audit({ phone, ok: false, reason: 'not allowlisted', ip: clientIp(req) });
    return res.status(401).json({ ok: false, error: 'No code was requested for this number. Request a new one.' });
  }

  let result;
  try {
    await ensureSchema();
    result = await verifyOtp(phone, code);
  } catch (err) {
    console.error(`OTP verification failed for ${maskPhone(phone)}:`, redactPhones(err?.message));
    return res.status(503).json({ ok: false, error: 'Login is temporarily unavailable. Try again shortly.' });
  }
  if (!result.ok) {
    audit({ phone, ok: false, reason: result.reason, ip: clientIp(req) });
    return res.status(401).json({ ok: false, error: result.reason });
  }

  setSessionCookie(res, issueSession(phone));
  console.log(`Login succeeded for ${maskPhone(phone)}`);
  audit({ phone, ok: true, reason: null, ip: clientIp(req) });
  return res.json({ ok: true });
});

router.post('/logout', (req, res) => {
  clearSessionCookie(res);
  res.json({ ok: true });
});

router.get('/me', async (req, res) => {
  const session = verifySession(req.cookies?.[COOKIE]);
  let access = { allowed: false, admin: false, superAdmin: false, roles: {} };
  if (session) {
    try { access = await membership(session.phone); }
    catch { return res.status(503).json({ ok: false, error: 'Access could not be checked. Try again shortly.' }); }
  }
  const caps = capabilitiesOf(access);
  // Every page waits on this: the member list and the profile are read together, not one after the other.
  const [team, profile] = await Promise.all([
    activeUsers(),
    session && access.allowed ? getProfile(session.phone).catch(() => null) : null,
  ]);
  res.json({
    ok: true,
    authenticated: Boolean(session),
    phone: session?.phone ?? null,
    isAdmin: Boolean(session && access.allowed && access.admin),
    superAdmin: Boolean(session && access.superAdmin),
    modules: access.allowed ? access.roles : {},
    caps,
    home: homeFor(caps),
    moduleCatalog: Object.fromEntries(Object.entries(MODULES).map(([k, m]) => [k, { label: m.label, roles: m.roles.map((r) => ({ key: r, label: ROLE_LABELS[r], caps: GRANTS[k]?.[r] || [] })) }])),
    // Compatibility fields from before module roles (one release).
    role: session && access.allowed ? legacyRole(access) : null,
    canOrders: can(caps, ['logistics.view', 'inventory.view']),
    canRecovery: can(caps, 'support.work'),
    name: session ? team.get(session.phone) || 'Team' : null,
    // Briyo OS profile: name, email, photo; phone is the WhatsApp number used to sign in.
    profile,
    profileComplete: Boolean(session && access.allowed && access.profileComplete !== false),
    // true: this member must complete their profile before using Briyo OS (everyone whose profile is incomplete).
    profileRequired: Boolean(session && access.allowed && access.profileComplete === false),
    driver: driver(),
    allowlistConfigured: team.size > 0,
  });
});

/**
 * Gate for everything that exposes customer data. Also attaches the session to
 * the request so routes can attribute changes to whoever is signed in, without
 * asking them to pick a name.
 */
/**
 * Membership is re-checked on each request, cached briefly.
 *
 * Sessions are stateless, so without this a removed member would keep working
 * until their token expired — which makes "Remove" in the admin panel a lie.
 * The cache keeps it to roughly one query per member per minute rather than one
 * per request; SESSION_EPOCH remains the instant, global lever.
 */
const MEMBERSHIP_TTL_MS = 60_000;
const membershipCache = new Map();

/**
 * Read strictly (see resolveAccess): a failed lookup throws and the request is
 * refused. It is never turned into access, and a failure is not cached.
 */
async function membership(phone) {
  const hit = membershipCache.get(phone);
  if (hit && Date.now() < hit.expires) return hit.value;
  const value = await (lookupOverride || resolveAccess)(phone);
  membershipCache.set(phone, { value, expires: Date.now() + MEMBERSHIP_TTL_MS });

  // Piggy-backs on the cache miss, so presence costs one write per person per
  // minute rather than one per request.
  if (value.allowed) touchLastSeen(phone).catch(() => {});
  return value;
}

/** Test seam: replaces the lookup (e.g. to simulate a database failure). */
export function _setMembershipLookup(fn) { lookupOverride = fn; membershipCache.clear(); }
let lookupOverride = null;

/** Called after a member change so the panel's effect is immediate. */
export function invalidateMembership(phone) {
  if (phone) membershipCache.delete(phone); else membershipCache.clear();
}

export async function currentUserName(req) {
  const phone = req.session?.phone;
  if (!phone) return null;
  try {
    return await nameFor(phone);
  } catch {
    return `+${phone}`;   // never block a save just because the lookup failed
  }
}

/**
 * Gate for member management. Everyone allowlisted can work the board; only
 * admins can change who has access to it — otherwise the allowlist stops being
 * a boundary, since any caller could add anyone.
 */
/**
 * Capability gates. `cap` may be one capability or a list (any of them).
 * APIs answer 403; pages send the member to the first place they can use —
 * never a page they cannot open, so there is no redirect loop — or to the
 * "No module access yet" page.
 */
export function requirePermission(cap) {
  return (req, res, next) => {
    if (can(req.session?.caps || [], cap)) return next();
    return res.status(403).json({ ok: false, error: 'You do not have access to this. Ask an admin.' });
  };
}
export function requirePage(cap) {
  return (req, res, next) => {
    const caps = req.session?.caps || [];
    if (can(caps, cap)) return next();
    return res.redirect(homeFor(caps));
  };
}

/** Kept for existing imports: the module areas as capabilities. */
export const requireOrders = requirePermission(['logistics.view', 'inventory.view']);
export const requireRecovery = requirePermission('support.work');

/**
 * Every member completes their profile (name, email, photo — lib/profile.js missingFields) before using Briyo OS,
 * existing members included; completeness is worked out from the saved row on every request (requireAuth →
 * membership), so an admin's edit that empties a field holds the member at their next request. Disabled members
 * never get here (requireAuth signs them out first). Runs after requireAuth; public hosts (careers, referral
 * redirects) and /auth are served before it. Pages go to /profile?next=<the page asked for>; APIs answer 403 with
 * code PROFILE_INCOMPLETE (never 401, which pages read as "signed out").
 * Open while incomplete: the profile page and its API, member photos, sign-out
 * and /auth (mounted earlier), and the shared assets the profile page loads.
 */
const PROFILE_OPEN = [/^\/profile(\.js)?$/, /^\/api\/profile(\/|$)/, /^\/api\/members\/[^/]+\/photo$/, /^\/no-access$/,
  /^\/ui\.css$/, /^\/ui\//, /^\/styles\.css$/, /^\/favicon/];
export function requireCompleteProfile(req, res, next) {
  if (!req.session || req.session.profileComplete !== false) return next();
  if (PROFILE_OPEN.some((re) => re.test(req.path))) return next();
  if (req.path.startsWith('/api/')) {
    return res.status(403).json({ ok: false, code: 'PROFILE_INCOMPLETE', missing: req.session.profileMissing,
      error: 'Complete your profile first: add your name, email and a profile photo.' });
  }
  // Back to the page they asked for once complete: a same-site path only (never another site, never /profile itself).
  const back = req.method === 'GET' ? safeNext(req.originalUrl) : null;
  return res.redirect(back ? `/profile?next=${encodeURIComponent(back)}` : '/profile');
}

/** A same-site page path to return to, or null: never another host, the profile page, sign-in or an API. */
export function safeNext(v) {
  const s = String(v ?? '');
  if (!s.startsWith('/') || s.startsWith('//') || /[\\\s]/.test(s) || s.length > 500) return null;
  const path = s.split(/[?#]/)[0];
  if (/^\/(profile|login|logout|auth|api|no-access)(\/|\.|$)/.test(path)) return null;
  return s;
}

export function requireAdmin(req, res, next) {
  if (req.session?.isAdmin) return next();
  return res.status(403).json({ ok: false, error: 'Admins only.' });
}

export async function requireAuth(req, res, next) {
  const session = verifySession(req.cookies?.[COOKIE]);
  if (session) {
    let access;
    try {
      access = await membership(session.phone);
    } catch (err) {
      // Fail closed: if who-may-do-what cannot be read, nothing is allowed.
      console.error('Membership lookup failed:', err.message);
      if (req.path.startsWith('/api/')) {
        return res.status(503).json({ ok: false, error: 'Access could not be checked. Try again shortly.' });
      }
      return res.status(503).type('text').send('Access could not be checked. Try again shortly.');
    }
    if (!access.allowed) {
      // Removed or deactivated since the token was issued.
      clearSessionCookie(res);
      if (req.path.startsWith('/api/')) {
        return res.status(401).json({ ok: false, error: 'Your access has been removed.' });
      }
      return res.redirect('/login');
    }
    const caps = capabilitiesOf(access);
    req.session = {
      ...session, isAdmin: access.admin, superAdmin: access.superAdmin, roles: access.roles, caps, role: legacyRole(access),
      profileComplete: access.profileComplete !== false, profileMissing: access.profileMissing || [],
      // Must complete it now: every member with an incomplete profile (the old profile_required flag no longer exempts anyone).
      profileRequired: access.profileComplete === false,
    };
    return next();
  }
  if (req.path.startsWith('/api/')) {
    return res.status(401).json({ ok: false, error: 'Not signed in.' });
  }
  return res.redirect('/login');
}
