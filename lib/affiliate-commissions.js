import { getPool } from './db.js';
import { rateAt, logAffiliateEvent, bad, tx } from './affiliates.js';
// "Last 30 days" = the last 30 IST calendar days, today included, from 00:00 IST (lib/timezone.js).
import { lastIstDaysSql } from './timezone.js';

/**
 * Affiliate commissions — the ledger (Phase 2A). Tables: lib/affiliate-referrals.js
 * (created with the attribution tables they reference).
 *
 *   affiliate_commissions        one per attribution (UNIQUE attribution_id). Its rate, base and amount are
 *                                fixed when it is created — a later rate change or order edit never touches
 *                                it (database trigger). Only the status moves.
 *   affiliate_commission_events  every status, including the first, with actor, reason and time. Append-only.
 *
 * When: with the attribution, in the same transaction (attributeOrder). Never for a click alone.
 * Rate: the affiliate's rate in effect when the attribution was created (affiliate_rates via rateAt at
 *       attributed_at), stored as rate_bps with the rate row it came from.
 * Base: "Shopify net subtotal excluding recorded tax" = current_subtotal − current_total_tax on the order's
 *       latest financial snapshot at that moment, in its shop currency, computed in SQL (NUMERIC, no floats).
 *       current_subtotal is after discounts and excludes shipping. Shopify's checkout data can book the GST on
 *       shipping onto product lines, so this is not a perfectly tax-exclusive merchandise value — no tax is
 *       estimated, no rate is assumed. Amount = round(base × rate_bps / 10000, 2).
 * Not created — and logged as commission_not_created with the reason — when: the affiliate has no rate for that
 * time (no_rate), the order has no financial record (no_financial_snapshot), the shop currency is not a valid
 * ISO code (invalid_currency), the recorded tax exceeds the subtotal (negative_base), or the order is already
 * cancelled / voided (order_cancelled). Never a guessed or ₹0 commission; currencies are never mixed.
 * backfillAffiliateCommissions() only retries attributions that were skipped and logged that way — never one
 * made before this ledger (e.g. #2809, attributed before commissions existed and since voided in Shopify).
 *
 * Statuses: pending → approved → paid; pending / approved / paid → reversed (needs a reason). A reversal keeps
 * the original row and amounts; nothing is deleted or recalculated. approved → paid happens only through a payout
 * batch (lib/affiliate-payouts.js), never by hand, so every paid commission has its TDS and bank reference.
 * A pending or approved commission on an order that is later cancelled is reversed automatically
 * (reverseCommissionsOnCancelledOrders); a paid one is left for finance.
 */

export const COMMISSION_STATUSES = ['pending', 'approved', 'paid', 'reversed'];
export const COMMISSION_TRANSITIONS = {
  pending: ['approved', 'reversed'],
  approved: ['paid', 'reversed'],
  paid: ['reversed'],
  reversed: [],
};
/** Which capability moves a commission to a status: approving and reversing is commission work; paying is payout work. */
export const COMMISSION_STATUS_CAP = { approved: 'affiliate.commissions', reversed: 'affiliate.commissions', paid: 'affiliate.payouts' };

/**
 * Creates the commission for one attribution, in the caller's transaction. Idempotent: an attribution that
 * already has one returns it unchanged (UNIQUE attribution_id guards concurrent calls too).
 */
export async function createCommissionForAttribution(client, attributionId, { actor = null } = {}) {
  const { rows: [have] } = await client.query('SELECT id FROM affiliate_commissions WHERE attribution_id = $1', [attributionId]);
  if (have) return { created: false, id: Number(have.id), reason: 'exists' };
  const { rows: [t] } = await client.query(
    `SELECT t.id, t.affiliate_id, t.order_id, t.attributed_at, o.order_status, o.source_payload->'shopify'->>'name' AS order_name
     FROM affiliate_order_attributions t JOIN orders o ON o.id = t.order_id WHERE t.id = $1`, [attributionId]);
  if (!t) throw bad('No such attribution.', 404);
  const skip = async (reason) => {
    await logAffiliateEvent(client, t.affiliate_id, 'commission_not_created', actor, { order: t.order_name, skipped: reason }, 'order', t.order_name);
    return { created: false, reason };
  };
  const rate = await rateAt(client, t.affiliate_id, t.attributed_at);
  if (!rate) return skip('no_rate');
  const { rows: [snap] } = (await client.query(`SELECT to_regclass('order_financial_snapshots') AS t`)).rows[0].t
    ? await client.query(`SELECT id, shop_currency, cancelled_at, (current_subtotal - current_total_tax)::text AS base
                          FROM order_financial_snapshots WHERE order_id = $1 ORDER BY sequence DESC LIMIT 1`, [t.order_id])
    : { rows: [] };
  if (!snap) return skip('no_financial_snapshot');
  if (!/^[A-Z]{3}$/.test(String(snap.shop_currency || ''))) return skip('invalid_currency');
  if (t.order_status === 'cancelled' || snap.cancelled_at) return skip('order_cancelled');
  if (Number(snap.base) < 0) return skip('negative_base');
  const { rows: [c] } = await client.query(
    `INSERT INTO affiliate_commissions (affiliate_id, attribution_id, order_id, snapshot_id, currency, rate_id, rate_bps, base_amount, commission_amount, created_by, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7::int, $8::numeric, round($8::numeric * $7::int / 10000, 2), $9, $9)
     ON CONFLICT (attribution_id) DO NOTHING
     RETURNING id, base_amount::text, commission_amount::text`,
    [t.affiliate_id, t.id, t.order_id, snap.id, snap.shop_currency, rate.id, rate.rate_bps, snap.base, actor]);
  if (!c) return { created: false, reason: 'exists' };
  await client.query(`INSERT INTO affiliate_commission_events (commission_id, from_status, to_status, actor, reason) VALUES ($1, NULL, 'pending', $2, 'created with the attribution')`, [c.id, actor]);
  await logAffiliateEvent(client, t.affiliate_id, 'commission_created', actor, {
    order: t.order_name, currency: snap.shop_currency, commission_rate_bps: rate.rate_bps, base_amount: c.base_amount, commission_amount: c.commission_amount,
  }, 'order', t.order_name);
  return { created: true, id: Number(c.id) };
}

/**
 * Retries attributions whose commission was skipped and logged (commission_not_created) — e.g. the financial
 * record arrived later. Never an attribution made before the ledger existed (it has no such log), so a
 * pre-ledger order such as #2809 is never backfilled. Idempotent; never touches an existing commission; the
 * same rules apply again (a cancelled order still gets none). An explicit action, not run on start.
 */
export async function backfillAffiliateCommissions({ actor } = {}) {
  const { rows } = await getPool().query(
    `SELECT t.id FROM affiliate_order_attributions t JOIN orders o ON o.id = t.order_id
     WHERE NOT EXISTS (SELECT 1 FROM affiliate_commissions c WHERE c.attribution_id = t.id)
       AND EXISTS (SELECT 1 FROM affiliate_events e WHERE e.affiliate_id = t.affiliate_id AND e.action = 'commission_not_created'
                   AND e.entity = 'order' AND e.entity_id = o.source_payload->'shopify'->>'name')
     ORDER BY t.id`);
  const out = { checked: rows.length, created: 0, skipped: {} };
  for (const r of rows) {
    const res = await tx((client) => createCommissionForAttribution(client, r.id, { actor }));
    if (res.created) out.created += 1;
    else out.skipped[res.reason] = (out.skipped[res.reason] || 0) + 1;
  }
  return out;
}

/** Moves a commission's status along COMMISSION_TRANSITIONS, with a reason when reversing. Amounts never change. */
export async function setCommissionStatus(publicId, commissionId, { status, reason = '', actor, version } = {}) {
  const to = String(status || '');
  if (!COMMISSION_STATUSES.includes(to)) throw bad('Unknown commission status.', 400, { field: 'status' });
  const why = String(reason ?? '').trim();
  if (to === 'reversed' && !why) throw bad('Give a reason for reversing a commission.', 400, { field: 'reason' });
  if (why.length > 500) throw bad('Keep the reason under 500 characters.', 400, { field: 'reason' });
  return tx(async (client) => {
    const { rows: [c] } = await client.query(
      `SELECT c.*, a.public_id, o.source_payload->'shopify'->>'name' AS order_name FROM affiliate_commissions c
       JOIN affiliates a ON a.id = c.affiliate_id JOIN orders o ON o.id = c.order_id WHERE c.id = $1 FOR UPDATE OF c`, [commissionId]);
    if (!c || c.public_id !== String(publicId || '').toUpperCase()) throw bad('No such commission.', 404);
    if (version !== undefined && Number(version) !== c.version) throw bad('This commission was changed by someone else. Reload and try again.', 409, { conflict: true });
    if (!COMMISSION_TRANSITIONS[c.status].includes(to)) throw bad(`A ${c.status} commission cannot become ${to}.`, 409);
    // Paid only through a payout batch (lib/affiliate-payouts.js), which records the TDS and the bank's reference.
    if (to === 'paid') throw bad('Commissions are paid through a payout batch (Affiliate payouts), which records the TDS and the bank reference.', 409);
    // A commission in a payout the bank has not settled yet stays as it is until that payout is paid, failed or cancelled.
    if ((await client.query(`SELECT to_regclass('affiliate_payout_items') AS t`)).rows[0].t) {
      const { rows: [open] } = await client.query(
        `SELECT p.public_id FROM affiliate_payout_items i JOIN affiliate_payouts p ON p.id = i.payout_id WHERE i.commission_id = $1 AND i.active AND p.status = 'pending'`, [c.id]);
      if (open) throw bad(`This commission is in payout ${open.public_id}, which is waiting for the bank. Mark that payout failed (or cancel its batch) first.`, 409);
    }
    await client.query(`UPDATE affiliate_commissions SET status = $2, status_reason = $3, version = version + 1, updated_at = now(), updated_by = $4 WHERE id = $1`,
      [c.id, to, why || null, actor]);
    await client.query('INSERT INTO affiliate_commission_events (commission_id, from_status, to_status, actor, reason) VALUES ($1, $2, $3, $4, $5)', [c.id, c.status, to, actor, why || null]);
    await logAffiliateEvent(client, c.affiliate_id, `commission_${to}`, actor, { order: c.order_name, from: c.status, to, reason: why || null, commission_amount: c.commission_amount, currency: c.currency }, 'order', c.order_name);
    return { id: Number(c.id), status: to, version: c.version + 1 };
  });
}

/** Who an automatic reversal is recorded as, in the commission's history and the affiliate's activity log. */
export const AUTO_REVERSAL_ACTOR = 'Briyo OS (automatic)';

/**
 * Reverses the commission of every cancelled order automatically — "cancelled" exactly as the affiliate page and the
 * report read it: the order is cancelled in Briyo OS, or its latest Shopify financial record is cancelled / voided.
 *
 *   Only pending and approved commissions. A paid commission on a cancelled order is left for finance (the money has
 *   gone; recovering it is not automated) and stays reported as "on cancelled orders". A commission in a payout still
 *   waiting for the bank is held: it is reversed by a later run once that payout fails or is cancelled (if it is paid,
 *   the commission is paid and left for finance).
 *   Each reversal is the same as a person's (status reversed, the reason, a commission event, an activity-log entry),
 *   recorded as AUTO_REVERSAL_ACTOR with "reversed automatically" in the reason. Idempotent and safe to run
 *   concurrently: each commission is locked and re-checked before it changes.
 *
 * Runs after every Shopify order sync that writes (lib/shopify-orders.js), after an order is cancelled in Briyo OS
 * (lib/orders.js updateOrder), and hourly (startAffiliateAutoReversal) for any other path. `orderIds` limits it to
 * those orders. Returns { checked, reversed, held: [{ order, payout }] }.
 */
export async function reverseCommissionsOnCancelledOrders({ orderIds = null, actor = AUTO_REVERSAL_ACTOR } = {}) {
  const pool = getPool();
  const { rows: [have] } = await pool.query(
    `SELECT to_regclass('affiliate_commissions') AS c, to_regclass('order_financial_snapshots') AS f, to_regclass('affiliate_payout_items') AS i`);
  const out = { checked: 0, reversed: 0, held: [] };
  if (!have.c) return out;
  const ids = orderIds === null ? null : [...new Set(orderIds.map(Number).filter(Number.isInteger))];
  if (ids && !ids.length) return out;
  // The latest Shopify financial record of the order, as the affiliate page reads it.
  const latest = have.f
    ? `LEFT JOIN LATERAL (SELECT f.cancelled_at FROM order_financial_snapshots f WHERE f.order_id = o.id ORDER BY f.sequence DESC LIMIT 1) f ON true`
    : 'LEFT JOIN LATERAL (SELECT NULL::timestamptz AS cancelled_at) f ON true';
  const { rows } = await pool.query(
    `SELECT c.id FROM affiliate_commissions c JOIN orders o ON o.id = c.order_id ${latest}
     WHERE c.status IN ('pending', 'approved') AND (o.order_status = 'cancelled' OR f.cancelled_at IS NOT NULL)
       ${ids ? 'AND c.order_id = ANY($1)' : ''}
     ORDER BY c.id`, ids ? [ids] : []);
  out.checked = rows.length;
  for (const { id } of rows) {
    const r = await tx(async (client) => {
      const { rows: [c] } = await client.query(
        `SELECT c.*, o.order_status, f.cancelled_at AS shopify_cancelled_at, o.source_payload->'shopify'->>'name' AS order_name
         FROM affiliate_commissions c JOIN orders o ON o.id = c.order_id ${latest} WHERE c.id = $1 FOR UPDATE OF c`, [id]);
      // Changed since the list was read (by a person or another run): nothing to do.
      if (!c || !['pending', 'approved'].includes(c.status) || !(c.order_status === 'cancelled' || c.shopify_cancelled_at)) return { skipped: true };
      if (have.i) {
        const { rows: [open] } = await client.query(
          `SELECT p.public_id FROM affiliate_payout_items i JOIN affiliate_payouts p ON p.id = i.payout_id
           WHERE i.commission_id = $1 AND i.active AND p.status = 'pending'`, [c.id]);
        if (open) return { held: { order: c.order_name, payout: open.public_id } };
      }
      const why = `Order cancelled in ${c.order_status === 'cancelled' ? 'Briyo OS' : 'Shopify'}; reversed automatically`;
      await client.query(`UPDATE affiliate_commissions SET status = 'reversed', status_reason = $2, version = version + 1, updated_at = now(), updated_by = $3 WHERE id = $1`,
        [c.id, why, actor]);
      await client.query('INSERT INTO affiliate_commission_events (commission_id, from_status, to_status, actor, reason) VALUES ($1, $2, $3, $4, $5)',
        [c.id, c.status, 'reversed', actor, why]);
      await logAffiliateEvent(client, c.affiliate_id, 'commission_reversed', actor,
        { order: c.order_name, from: c.status, to: 'reversed', reason: why, automatic: true, commission_amount: c.commission_amount, currency: c.currency }, 'order', c.order_name);
      return { reversed: true };
    });
    if (r.reversed) out.reversed += 1;
    if (r.held) out.held.push(r.held);
  }
  return out;
}

/**
 * Hourly safety net for reverseCommissionsOnCancelledOrders: catches a cancellation made by any path the sync and the
 * order edit do not cover (and payouts released since). On by default; AFFILIATE_AUTO_REVERSAL_ENABLED=false turns it
 * off. The first run is two minutes after start.
 */
export function startAffiliateAutoReversal() {
  if (process.env.AFFILIATE_AUTO_REVERSAL_ENABLED === 'false') { console.log('Affiliate commissions: automatic reversal off (AFFILIATE_AUTO_REVERSAL_ENABLED=false)'); return null; }
  const tick = async () => {
    try {
      const r = await reverseCommissionsOnCancelledOrders();
      if (r.reversed || r.held.length) console.log(`Affiliate commissions: ${r.reversed} reversed on cancelled orders${r.held.length ? `, ${r.held.length} held in a payout waiting for the bank` : ''}`);
    } catch (err) { console.error('Affiliate automatic reversal failed:', String(err.message).slice(0, 200)); }
  };
  const timer = setInterval(tick, 60 * 60000);
  timer.unref?.();
  setTimeout(tick, 2 * 60000).unref?.();
  console.log('Affiliate commissions: cancelled orders reversed automatically (hourly check)');
  return timer;
}

/**
 * The affiliate's performance: clicks, attributed orders and, with `money`, each order's current value
 * (latest financial snapshot) and its commission. Without `money` the money fields are absent, not zero.
 * Current order value and commission are different things: the commission's base and rate are fixed at
 * creation; the order's value is Shopify's latest.
 */
export async function getAffiliatePerformance(publicId, { money = false } = {}) {
  const db = getPool();
  const { rows: [a] } = await db.query('SELECT id FROM affiliates WHERE public_id = $1', [String(publicId || '').toUpperCase()]);
  if (!a) return null;
  const [{ rows: [clicks] }, { rows }] = await Promise.all([
    db.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE clicked_at >= ${lastIstDaysSql(30)})::int AS last_30_days FROM affiliate_referral_clicks WHERE affiliate_id = $1`, [a.id]),
    db.query(`
      SELECT t.id AS attribution_id, t.attribution_method AS method, t.attributed_at, t.order_placed_at,
             o.source_payload->'shopify'->>'name' AS order_name, o.order_status,
             f.shop_currency AS currency, f.current_total_price::text AS order_value, f.cancelled_at IS NOT NULL AS shopify_cancelled,
             c.id AS commission_id, c.currency AS commission_currency, c.rate_bps, c.base_amount::text, c.commission_amount::text,
             c.status AS commission_status, c.status_reason, c.version AS commission_version, c.created_at AS commission_created_at
      FROM affiliate_order_attributions t JOIN orders o ON o.id = t.order_id
      LEFT JOIN order_financial_latest f ON f.order_id = t.order_id
      LEFT JOIN affiliate_commissions c ON c.attribution_id = t.id
      WHERE t.affiliate_id = $1 ORDER BY t.attributed_at DESC, t.id DESC`, [a.id]),
  ]);
  const orders = rows.map((r) => {
    const o = {
      order: r.order_name, method: r.method, attributed_at: r.attributed_at, order_placed_at: r.order_placed_at,
      cancelled: r.order_status === 'cancelled' || r.shopify_cancelled, has_financial_record: r.currency !== null, has_commission: r.commission_id !== null,
    };
    if (!money) return o;
    return {
      ...o,
      currency: r.currency, order_value: r.order_value === null ? null : Number(r.order_value),
      commission: r.commission_id === null ? null : {
        id: Number(r.commission_id), currency: r.commission_currency, rate_bps: r.rate_bps, base_amount: Number(r.base_amount),
        amount: Number(r.commission_amount), status: r.commission_status, reason: r.status_reason, version: r.commission_version, created_at: r.commission_created_at,
      },
    };
  });
  const out = { clicks, attributions: { total: rows.length, cancelled: orders.filter((o) => o.cancelled).length }, orders };
  if (!money) return out;
  // Totals per currency, in paise: order value of non-cancelled orders; commission earned = not reversed and the
  // order not cancelled. A commission on a cancelled order stays on record (reversed automatically unless paid) and is
  // reported apart as on_cancelled_orders — never silently dropped or counted as earned.
  const per = new Map();
  const cur = (k) => { if (!per.has(k)) per.set(k, { currency: k, order_value: 0, orders: 0, commission_earned: 0, on_cancelled_orders: 0, by_status: { pending: 0, approved: 0, paid: 0, reversed: 0 } }); return per.get(k); };
  const p = (v) => Math.round(v * 100);
  for (const o of orders) {
    if (o.currency && !o.cancelled) { const x = cur(o.currency); x.order_value += p(o.order_value); x.orders += 1; }
    if (o.commission) {
      const x = cur(o.commission.currency);
      // by_status.pending + approved + paid = commission_earned: an unreversed commission on a cancelled order is
      // reported only as on_cancelled_orders, never in the earned breakdown.
      if (o.commission.status !== 'reversed' && o.cancelled) x.on_cancelled_orders += p(o.commission.amount);
      else {
        x.by_status[o.commission.status] += p(o.commission.amount);
        if (o.commission.status !== 'reversed') x.commission_earned += p(o.commission.amount);
      }
    }
  }
  out.totals = {
    by_currency: [...per.values()].sort((x, y) => x.currency.localeCompare(y.currency)).map((x) => ({
      ...x, order_value: x.order_value / 100, commission_earned: x.commission_earned / 100, on_cancelled_orders: x.on_cancelled_orders / 100,
      by_status: Object.fromEntries(Object.entries(x.by_status).map(([k, v]) => [k, v / 100])),
    })),
    orders_without_financial_record: orders.filter((o) => !o.has_financial_record && !o.cancelled).length,
    orders_without_commission: orders.filter((o) => !o.has_commission).length,
  };
  return out;
}
