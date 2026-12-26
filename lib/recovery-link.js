/**
 * Automatic recovery link: an abandoned cart is "recovered by order" when the same phone placed a real Shopify
 * order after the cart. This is kept apart from the caller's own outcome (the cart's status, e.g.
 * "Called – Recovered"), so the board can show both and flag where they disagree.
 *
 * Rule (pure, see linkCartsToOrders):
 *   - phones compared on their last 10 digits (+91, spaces and dashes ignored);
 *   - an order matches a cart when it was created at or after the cart was abandoned, within 7 days
 *     (RECOVERY_LINK_WINDOW_DAYS), and it is not cancelled;
 *   - each order is linked to one cart only: the most recent cart before it. Older carts on the same phone that the
 *     order could also have matched are marked superseded (by that cart), not recovered;
 *   - a cart takes the earliest order that picks it.
 *
 * Already ordered (see priorOrders): a live order from the same phone in the minutes BEFORE the cart
 * (PRIOR_ORDER_MINUTES, default 15) means they had already bought when the cart was logged. It is not a recovery; it is
 * kept on the cart (prior_order_id / _name / _at) and takes the cart out of To call. The status is left alone.
 *
 * Where the link is written: abandoned_carts.recovered_order_id (Shopify's numeric order id),
 * recovered_order_name (#4304), recovered_at (when the order was placed), recovery_superseded_by,
 * recovery_link_source = 'shopify_order'. The cart's status is never changed here.
 *
 * Orders come from the local orders table (channel 'website'), which the Shopify import keeps current (orders/create
 * webhook, the 15 minute poll and manual syncs). Triggers: after an orders/create delivery is imported
 * (lib/shopify-webhooks.js), an hourly job over orders updated in the last 48 hours (startRecoveryLinkJob), and
 * scripts/backfill-recovery-links.js. A cancelled order drops out of the rule, so the next run clears its link.
 */
import { getPool, ensureSchema } from './db.js';

export const LINK_SOURCE = 'shopify_order';
export const RECOVERED_STATUS = 'Called – Recovered';
export const ALREADY_ORDERED_STATUS = 'Called – Already ordered';
export const windowDays = () => {
  const n = Number(process.env.RECOVERY_LINK_WINDOW_DAYS);
  return Number.isFinite(n) && n >= 1 && n <= 60 ? n : 7;
};

export const priorMinutes = () => {
  const n = Number(process.env.PRIOR_ORDER_MINUTES);
  return Number.isFinite(n) && n >= 1 && n <= 1440 ? n : 15;
};

/** Last 10 digits of a phone: "+91 98765-43210" → "9876543210"; fewer than 10 digits → null. */
export function last10(v) {
  const d = String(v ?? '').replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-10) : null;
}

const time = (v) => { if (v === null || v === undefined || v === '') return null; const t = v instanceof Date ? v.getTime() : new Date(v).getTime(); return Number.isFinite(t) ? t : null; };

/**
 * The matching itself: pure and deterministic.
 *   carts:  [{ id, phone, abandoned_at }]
 *   orders: [{ id, name, created_at, cancelled, phones: [..] }]   (id = Shopify's numeric order id)
 * Returns Map(cartId → { state: 'linked', order } | { state: 'superseded', by: cartId, order } | { state: null }).
 */
export function linkCartsToOrders(carts, orders, { days = 7 } = {}) {
  const W = days * 86400000;
  const result = new Map(carts.map((c) => [String(c.id), { state: null }]));
  const cartsByPhone = new Map();
  for (const c of carts) {
    const p = last10(c.phone); const t = time(c.abandoned_at);
    if (!p || t === null) continue;
    if (!cartsByPhone.has(p)) cartsByPhone.set(p, []);
    cartsByPhone.get(p).push({ ...c, t, key: String(c.id) });
  }
  const live = orders
    .filter((o) => !o.cancelled && time(o.created_at) !== null)
    .map((o) => ({ ...o, t: time(o.created_at), keys: [...new Set((o.phones || []).map(last10).filter(Boolean))] }))
    .sort((a, b) => a.t - b.t || String(a.id).localeCompare(String(b.id)));
  for (const o of live) {
    // Every cart on any of the order's phones that this order could recover, newest first.
    const seen = new Set();
    const eligible = o.keys.flatMap((p) => cartsByPhone.get(p) || [])
      .filter((c) => !seen.has(c.key) && seen.add(c.key))
      .filter((c) => c.t <= o.t && o.t - c.t <= W && result.get(c.key).state !== 'linked')
      .sort((a, b) => b.t - a.t || Number(b.id) - Number(a.id));
    if (!eligible.length) continue;
    const [winner, ...older] = eligible;
    result.set(winner.key, { state: 'linked', order: o });
    for (const c of older) if (result.get(c.key).state === null) result.set(c.key, { state: 'superseded', by: winner.id, order: o });
  }
  return result;
}

/**
 * Pure: for each cart, the latest live order from its phone placed before it, at most `minutes` earlier (or null).
 * Same inputs as linkCartsToOrders; returns Map(cartId → order | null).
 */
export function priorOrders(carts, orders, { minutes = 15 } = {}) {
  const byPhone = new Map();
  for (const o of orders) {
    const t = time(o.created_at);
    if (o.cancelled || t === null) continue;
    for (const p of new Set((o.phones || []).map(last10).filter(Boolean))) {
      if (!byPhone.has(p)) byPhone.set(p, []);
      byPhone.get(p).push({ ...o, t });
    }
  }
  return new Map(carts.map((c) => {
    const p = last10(c.phone); const t = time(c.abandoned_at);
    const hits = p && t !== null ? (byPhone.get(p) || []).filter((o) => o.t < t && t - o.t <= minutes * 60000) : [];
    return [String(c.id), hits.sort((a, b) => b.t - a.t)[0] || null];
  }));
}

/** The two ways the caller's outcome and the real result can disagree (the board's "Check" flag). */
export function checkFlag({ status, recovered_order_id: orderId }) {
  const manual = status === RECOVERED_STATUS;
  if (manual && !orderId) return 'marked Recovered, but no order from this phone within 7 days of the cart';
  // "Already ordered" agrees with an order: they bought by themselves before the call.
  if (!manual && orderId && status !== ALREADY_ORDERED_STATUS) return 'an order was placed from this phone, but the cart is not marked Recovered';
  return null;
}

/* ------------------------------------------------------------------ schema */

/** The columns are additive and live in the cart schema (lib/db.js ensureSchema; migrations/20261220_auto_recovery_link.*.sql). */
export const ensureRecoveryLinkSchema = () => ensureSchema();

/* ------------------------------------------------------------------ data */

const PHONE_SQL = (expr) => `right(regexp_replace(coalesce(${expr}, ''), '\\D', '', 'g'), 10)`;
const ORDER_PHONES = [
  'o.customer_phone',
  "o.source_payload->'shopify'->'ship_to'->>'phone'",
  "o.source_payload->'shopify'->'bill_to'->>'phone'",
];
const ORDER_CREATED = `coalesce(nullif(o.source_payload->'shopify'->>'created_at', '')::timestamptz, o.order_date, o.created_at)`;

const NEW_COLUMNS = ['recovery_superseded_by', 'recovery_link_source', 'prior_order_id', 'prior_order_name', 'prior_order_at'];
/** Reads tolerate a database without the new columns yet (a dry run never runs DDL). */
async function presentColumns(db) {
  const { rows } = await db.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'abandoned_carts' AND column_name = ANY($1)`, [NEW_COLUMNS]);
  return new Set(rows.map((r) => r.column_name));
}

async function loadByPhones(db, phones) {
  const have = await presentColumns(db);
  const col = (c) => (have.has(c) ? c : `NULL AS ${c}`);
  const { rows: carts } = await db.query(
    `SELECT id, phone, coalesce(abandoned_at, received_at) AS abandoned_at, status,
            recovered_order_id, recovered_order_name, recovered_at, ${col('recovery_superseded_by')}, ${col('recovery_link_source')},
            ${col('prior_order_id')}, ${col('prior_order_name')}, ${col('prior_order_at')}
       FROM abandoned_carts WHERE ${PHONE_SQL('phone')} = ANY($1)`, [phones]);
  const { rows: orders } = await db.query(
    `SELECT coalesce(o.source_payload->'shopify'->>'legacy_id', o.source_order_id) AS id,
            o.source_payload->'shopify'->>'name' AS name, ${ORDER_CREATED} AS created_at,
            (o.order_status = 'cancelled' OR nullif(o.source_payload->'shopify'->>'cancelled_at', '') IS NOT NULL) AS cancelled,
            ARRAY[${ORDER_PHONES.join(', ')}] AS phones
       FROM orders o
      WHERE o.channel = 'website' AND (${ORDER_PHONES.map((e) => `${PHONE_SQL(e)} = ANY($1)`).join(' OR ')})`, [phones]);
  return { carts, orders };
}

/**
 * What the rule says for every cart on the given phones, next to what each cart holds now. Read-only.
 * A link recorded some other way (recovery_link_source not ours, e.g. the GoKwik order event) is replaced only
 * when this rule finds an order, never cleared by it. `since` limits the result to carts abandoned on or after it
 * (matching still sees every cart on the phone, so "the most recent cart before the order" stays right).
 */
export async function planForPhones(phones, { db = getPool(), days = windowDays(), since = null } = {}) {
  const keys = [...new Set((phones || []).map(last10).filter(Boolean))];
  if (!keys.length) return [];
  const { carts, orders } = await loadByPhones(db, keys);
  const plan = linkCartsToOrders(carts, orders, { days });
  const priors = priorOrders(carts, orders, { minutes: priorMinutes() });
  const from = since ? time(since) : null;
  const out = [];
  for (const c of carts) {
    if (from !== null && time(c.abandoned_at) < from) continue;
    const want = plan.get(String(c.id));
    const ours = c.recovery_link_source === LINK_SOURCE;
    let next;
    if (want.state === 'linked') next = { id: String(want.order.id), name: want.order.name, at: new Date(want.order.created_at), by: null, source: LINK_SOURCE };
    else if (want.state === 'superseded') next = { id: null, name: null, at: null, by: Number(want.by), source: LINK_SOURCE };
    else if (ours || c.recovery_superseded_by) next = { id: null, name: null, at: null, by: null, source: null };
    else next = null;                                   // nothing found, and the cart holds no link of ours: leave it
    const same = !next || (String(c.recovered_order_id ?? '') === String(next.id ?? '') && (c.recovered_order_name ?? null) === (next.name ?? null)
      && time(c.recovered_at) === (next.at ? next.at.getTime() : null) && Number(c.recovery_superseded_by ?? 0) === Number(next.by ?? 0)
      && (c.recovery_link_source ?? null) === next.source);
    const kind = same ? null : next.id ? (c.recovered_order_id ? 'relinked' : 'linked') : next.by ? 'superseded' : 'unlinked';
    // The cart as it will be: the link (an existing non-rule link is kept when the rule finds nothing).
    const linkedOrder = next ? next.id : c.recovered_order_id;
    const po = priors.get(String(c.id));
    const prior = po ? { id: String(po.id), name: po.name ?? null, at: new Date(po.created_at) } : null;
    const priorKind = String(c.prior_order_id ?? '') === (prior?.id ?? '') ? null : prior ? 'alreadyOrdered' : 'alreadyOrderedCleared';
    out.push({ cart: c, state: want.state, next, kind, prior, priorKind, linkedOrder, flag: checkFlag({ status: c.status, recovered_order_id: linkedOrder }) });
  }
  return out;
}

/** Recomputes the link for every cart on the given phones and writes only what changed. Never changes a status. */
export async function relinkPhones(phones, { dryRun = false, db = getPool(), days = windowDays(), since = null } = {}) {
  if (!dryRun) await ensureRecoveryLinkSchema();
  const plan = await planForPhones(phones, { db, days, since });
  const out = { carts: plan.length, linked: 0, superseded: 0, changes: { linked: 0, unlinked: 0, superseded: 0, relinked: 0, alreadyOrdered: 0, alreadyOrderedCleared: 0 }, changed: [] };
  for (const p of plan) {
    if (p.state === 'linked') out.linked += 1;
    if (p.state === 'superseded') out.superseded += 1;
    if (p.priorKind) {
      out.changes[p.priorKind] += 1;
      if (!dryRun) {
        await db.query('UPDATE abandoned_carts SET prior_order_id = $2, prior_order_name = $3, prior_order_at = $4 WHERE id = $1',
          [p.cart.id, p.prior?.id ?? null, p.prior?.name ?? null, p.prior?.at ?? null]);
      }
    }
    if (!p.kind) continue;
    out.changes[p.kind] += 1;
    out.changed.push({ cart: Number(p.cart.id), kind: p.kind, order: p.next.name || null });
    if (dryRun) continue;
    const n = p.next;
    await db.query(
      `UPDATE abandoned_carts SET recovered_order_id = $2, recovered_order_name = $3, recovered_at = $4,
              recovery_superseded_by = $5, recovery_link_source = $6, recovery_linked_at = now()
        WHERE id = $1`, [p.cart.id, n.id, n.name, n.at, n.by, n.source]);
  }
  return out;
}

/** Phones behind the website orders with these Shopify ids / gids (for the orders/create webhook). */
export async function phonesOfOrders(orderGids, db = getPool()) {
  if (!orderGids?.length) return [];
  const { rows } = await db.query(
    `SELECT ARRAY[${ORDER_PHONES.join(', ')}] AS phones FROM orders o
      WHERE o.channel = 'website' AND (o.source_order_id = ANY($1) OR o.source_payload->'shopify'->>'id' = ANY($1))`, [orderGids]);
  return rows.flatMap((r) => r.phones);
}

/** Phones behind website orders changed in the last `hours`, plus carts received in that time. */
export async function recentPhones(hours = 48, db = getPool()) {
  const { rows } = await db.query(
    `SELECT ARRAY[${ORDER_PHONES.join(', ')}] AS phones FROM orders o
      WHERE o.channel = 'website' AND (o.updated_at >= now() - make_interval(hours => $1)
         OR nullif(o.source_payload->'shopify'->>'updated_at', '')::timestamptz >= now() - make_interval(hours => $1))
     UNION ALL
     SELECT ARRAY[phone] FROM abandoned_carts WHERE received_at >= now() - make_interval(hours => $1)`, [hours]);
  return rows.flatMap((r) => r.phones);
}

/** Every cart since a date (the backfill): phones of carts abandoned on or after `since`. */
export async function phonesSince(since, db = getPool()) {
  const { rows } = await db.query(
    `SELECT DISTINCT ${PHONE_SQL('phone')} AS p FROM abandoned_carts WHERE coalesce(abandoned_at, received_at) >= $1::timestamptz`, [since]);
  return rows.map((r) => r.p).filter(Boolean);
}

/** Counts for carts on or after `since`: total, linked by order, superseded, and both kinds of Check flag. */
export async function linkSummary(since, db = getPool()) {
  await ensureRecoveryLinkSchema();
  const { rows: [r] } = await db.query(
    `SELECT count(*)::int AS carts,
            count(*) FILTER (WHERE recovered_order_id IS NOT NULL)::int AS linked,
            count(*) FILTER (WHERE recovery_superseded_by IS NOT NULL)::int AS superseded,
            count(*) FILTER (WHERE status = $2 AND recovered_order_id IS NULL)::int AS flagged_no_order,
            count(*) FILTER (WHERE status IS DISTINCT FROM $2 AND recovered_order_id IS NOT NULL)::int AS flagged_not_marked,
            count(*) FILTER (WHERE status = $2 AND recovered_order_id IS NOT NULL)::int AS marked_and_linked
       FROM abandoned_carts WHERE coalesce(abandoned_at, received_at) >= $1::timestamptz`, [since, RECOVERED_STATUS]);
  return { ...r, flagged: r.flagged_no_order + r.flagged_not_marked };
}

/** Hourly backup to the webhook: re-checks every phone with an order changed (or a cart received) in 48 hours. */
export function startRecoveryLinkJob() {
  const tick = async () => {
    try {
      const r = await relinkPhones(await recentPhones(48));
      const n = Object.values(r.changes).reduce((a, b) => a + b, 0);
      if (n) console.log(`Recovery links: ${n} change(s) over ${r.carts} cart(s) (${JSON.stringify(r.changes)})`);
    } catch (err) { console.error('Recovery link job failed:', String(err.message).slice(0, 200)); }
  };
  const timer = setInterval(tick, 60 * 60000);
  timer.unref?.();
  setTimeout(tick, 2 * 60000).unref?.();
  return timer;
}
