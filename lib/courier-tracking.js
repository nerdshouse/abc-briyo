/**
 * Shiprocket tracking - every failed delivery attempt (NDR), its reason, and RTO, read straight from Shiprocket.
 *
 * Shopify only hears the first "delivery attempted" of a Shiprocket parcel and never its RTO, so the mirror
 * (lib/delta-velocity.js) cannot follow a parcel after that. This job asks Shiprocket itself, every
 * SHIPROCKET_POLL_MINUTES (default 15, at least 10), about every Shiprocket parcel that has not ended. Each answer
 * holds the parcel's whole history, so after any downtime the next run catches up by itself: nothing is lost.
 *
 *   - what Shiprocket says is kept on the shipment (track_*, ndr_*, rto_received_at) for the AWB it was read for
 *     (track_awb): after a rebooking with a new AWB the old answer no longer counts;
 *   - the shipment moves forward through applyShipmentUpdate, as a person saving it: in transit, out for delivery,
 *     delivered, and RTO once Shiprocket starts the return. Never over Delivered or Cancelled; a person's Delivery
 *     failed only moves to RTO. A parcel whose stock had not left is reserved by FEFO first, as the mirror does;
 *   - stock is NOT added back on RTO: a person checks the parcel and records the return ("RTO back, add stock").
 *
 * Nothing is ever sent to Shiprocket. Each parcel is its own transaction, locked order first (lib/orders.js lockOrders).
 */
import { getPool, getSystemState, recordSystemEvent } from './db.js';
import { ensureInventorySchema, autoReserveShipmentStockTx } from './inventory.js';
import { inTransaction, logEvent, lockOrders, applyShipmentUpdate, SHIPPED } from './orders.js';
import { SHIPROCKET_PROVIDER, TRACK_RTO, TRACK_RTO_BACK, TRACK_FINAL } from './courier-check.js';
import { createShiprocketClient, shiprocketConfigured, AWBS_PER_CALL } from './shiprocket.js';

const ACTOR = 'Shiprocket tracking';
const LAST_SYNC = 'shiprocket_last_sync';
const LAST_ERROR = 'shiprocket_last_error';
/** Parcels older than this are no longer asked about: a courier has long ended them one way or the other. */
const MAX_AGE_DAYS = 90;

/** Shiprocket shipment status id → what to show. Ids not listed show Shiprocket's own label. */
const LABELS = {
  6: 'Shipped', 7: 'Delivered', 8: 'Booking cancelled', 9: 'RTO started', 10: 'RTO delivered back', 12: 'Lost', 14: 'RTO received back',
  17: 'Out for delivery', 18: 'In transit', 21: 'Delivery failed, not yet returned', 22: 'Delayed', 24: 'Destroyed', 25: 'Damaged',
  38: 'At the destination hub', 39: 'Sent to the wrong place', 40: 'RTO delivery failed', 41: 'RTO out for delivery to us', 42: 'Picked up',
  46: 'RTO on its way back', 74: 'RTO requested', 76: 'Courier cannot trace it', 77: 'Problem at the customer\'s end', 78: 'RTO reached our city',
};
const MOVES = { 6: 'in_transit', 18: 'in_transit', 21: 'in_transit', 22: 'in_transit', 38: 'in_transit', 39: 'in_transit', 42: 'in_transit',
  77: 'in_transit', 17: 'out_for_delivery', 7: 'delivered' };
const RANK = { not_ready: 0, packed: 0, dispatched: 1, in_transit: 2, out_for_delivery: 3, delivered: 4 };

/** Shiprocket's times are IST with no offset ("2026-12-21 10:22:00"). Returns an ISO instant, or null. */
export function istToIso(v) {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(String(v || ''));
  const d = m ? new Date(`${m[1]}T${m[2]}+05:30`) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : null;
}

/** The courier's remark in plain words; the remark itself is kept beside it. First match wins. */
const REASONS = [
  [/not attempted/i, 'Courier did not attempt'],
  [/resched|future delivery|another day/i, 'Customer asked for another day'],
  [/refus|cancel|otp not shared/i, 'Customer refused or cancelled'],
  [/amount not ready|cash not|cod not/i, 'Cash not ready'],
  [/collect from|self ?collect/i, 'Customer will collect from the branch'],
  [/not accessible|out of delivery area|pincode/i, 'Area not covered'],
  [/address|no such|shifted/i, 'Address problem'],
  [/unavailable|not available|not reachable|closed|not contactable/i, 'Customer not available'],
  [/time constraint/i, 'Courier ran out of time'],
];
export function plainReason(remark) {
  const r = String(remark || '').trim();
  if (!r) return null;
  const hit = REASONS.find(([re]) => re.test(r));
  if (hit) return hit[1];
  const t = r.replace(/^pending\s*-\s*/i, '').replace(/\s+/g, ' ').slice(0, 120);
  return t === t.toUpperCase() ? t[0] + t.slice(1).toLowerCase() : t;
}

/**
 * One AWB's tracking_data → what Briyo keeps, or null when it says nothing. Failed attempts are counted in days: one
 * visit often makes two scans a minute apart ("OTP Validation Successful", then "Consignee refused"), and a scan that
 * says the courier did not attempt is a reason, not an attempt.
 */
export function readTracking(td) {
  const id = Number(td?.shipment_status);
  if (!Number.isInteger(id) || id <= 0) return null;
  const head = td.shipment_track?.[0] || {};
  const scans = (Array.isArray(td.shipment_track_activities) ? td.shipment_track_activities : [])
    .map((a) => ({ at: istToIso(a.date), day: String(a.date || '').slice(0, 10), id: Number(a['sr-status']), text: String(a.activity || '').trim(), label: a['sr-status-label'] }))
    .filter((a) => a.at).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  const failed = scans.filter((a) => a.id === 21 && !/^otp validation/i.test(a.text));
  const back = scans.find((a) => TRACK_RTO_BACK.includes(a.id));
  const own = scans.find((a) => a.id === id && a.label && a.label !== 'NA')?.label || head.current_status;
  return {
    track_status_id: id,
    track_status: LABELS[id] || (own ? String(own).slice(0, 80) : `Status ${id}`),
    track_status_at: scans[0]?.at || null,
    ndr_attempts: new Set(failed.filter((a) => !/not attempted/i.test(a.text)).map((a) => a.day)).size,
    ndr_reason: plainReason(failed[0]?.text),
    ndr_remark: failed[0]?.text.slice(0, 300) || null,
    ndr_last_at: failed[0]?.at || null,
    rto_received_at: TRACK_RTO_BACK.includes(id) ? istToIso(head.rto_delivered_date) || back?.at || scans[0]?.at || null : null,
    picked_up_at: istToIso(head.pickup_date),
    delivered_at: id === 7 ? istToIso(head.delivered_date) : null,
  };
}

/** The Briyo status Shiprocket's status moves this shipment to, or null to leave it. */
export function nextStatus(trackId, current) {
  if (TRACK_RTO.includes(trackId)) return current === 'delivery_failed' || RANK[current] < RANK.delivered ? 'rto' : null;
  const want = MOVES[trackId];
  return want && RANK[want] > (RANK[current] ?? 99) ? want : null;
}

const KEPT = ['track_status_id', 'track_status', 'track_status_at', 'ndr_attempts', 'ndr_reason', 'ndr_remark', 'ndr_last_at', 'rto_received_at'];
const TIMES = new Set(['track_status_at', 'ndr_last_at', 'rto_received_at']);
const same = (k, a, b) => (a == null || b == null ? a == b : TIMES.has(k) ? new Date(a).getTime() === new Date(b).getTime() : a === b);   // eslint-disable-line eqeqeq
const unchanged = (row, t) => row.track_awb === row.tracking_id && KEPT.every((k) => same(k, row[k], t[k]));

/** Applies one parcel's tracking. Returns { ndr, moved, held } (all false when another change got there first). */
async function applyOne(shipmentId, orderId, awb, t) {
  return inTransaction(async (client) => {
    await lockOrders(client, [orderId]);
    const one = async () => (await client.query(
      'SELECT *, expected_delivery_date::text AS expected_delivery_date FROM order_shipments WHERE id = $1 FOR UPDATE', [shipmentId])).rows[0];
    let cur = await one();
    const out = { ndr: false, moved: null, held: false };
    if (!cur || cur.external_provider !== SHIPROCKET_PROVIDER || String(cur.tracking_id || '').trim() !== awb || cur.shipment_status === 'cancelled') return out;
    const prev = cur.track_awb === cur.tracking_id ? cur : {};

    await client.query(
      `UPDATE order_shipments SET track_awb = tracking_id, ${KEPT.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`,
      [cur.id, ...KEPT.map((k) => t[k])]);

    const want = nextStatus(t.track_status_id, cur.shipment_status);
    let held = null;
    if (want) {
      const next = { shipment_status: want };
      if (!cur.dispatch_date && t.picked_up_at) next.dispatch_date = t.picked_up_at;
      const input = want === 'delivered' && t.delivered_at ? { delivered_at: t.delivered_at } : {};
      if (input.delivered_at) next.delivered_at = input.delivered_at;
      await client.query('SAVEPOINT track_status');
      try {
        if (!SHIPPED.has(cur.shipment_status) && cur.courier_partner_id) await autoReserveShipmentStockTx(client, cur.id, { actor: ACTOR, source: 'shiprocket' });
        if ((await applyShipmentUpdate(client, orderId, cur, next, input, ACTOR)).changed) out.moved = want;
        await client.query('RELEASE SAVEPOINT track_status');
      } catch (err) {
        if (!err.status || err.status >= 500) throw err;
        await client.query('ROLLBACK TO SAVEPOINT track_status');
        held = err.message;   // stock could not leave: the parcel is already in "Courier updates to check", and the next run tries again
        out.held = true;
      }
      cur = await one();
    }

    if (t.ndr_last_at && (!prev.ndr_last_at || new Date(t.ndr_last_at) > new Date(prev.ndr_last_at))) {
      out.ndr = true;
      await logEvent(client, orderId, 'delivery_attempt_failed', ACTOR, { shipment_id: Number(cur.id), attempts: t.ndr_attempts, reason: t.ndr_reason, remark: t.ndr_remark, at: t.ndr_last_at });
    }
    if (t.rto_received_at && !prev.rto_received_at) await logEvent(client, orderId, 'rto_received_back', ACTOR, { shipment_id: Number(cur.id), at: t.rto_received_at });
    if (held && prev.track_status_id !== t.track_status_id) {
      await logEvent(client, orderId, 'courier_update_to_check', ACTOR, { provider: SHIPROCKET_PROVIDER, shipment_id: Number(cur.id), reason: 'left_not_dispatched',
        courier_status: t.track_status, shipment_status: cur.shipment_status, not_applied: held });
    }
    return out;
  });
}

let shared = null;
let running = false;
export const shiprocketSyncBusy = () => running;

/**
 * Asks Shiprocket about every Shiprocket parcel that has not ended and applies what changed. `shipmentIds` limits it.
 * Returns { parcels, answered, unknown, changed, ndrs, rto, delivered, held, errors }.
 */
export async function syncShiprocketTracking({ client = null, shipmentIds = null } = {}) {
  if (running) throw Object.assign(new Error('A Shiprocket check is already running.'), { status: 409 });
  running = true;
  try {
    await ensureInventorySchema();
    const api = client || (shared ||= createShiprocketClient());
    const { rows } = await getPool().query(
      `SELECT s.id, s.order_id, s.tracking_id, s.shipment_status, s.track_awb, ${KEPT.map((k) => `s.${k}`).join(', ')}
       FROM order_shipments s
       WHERE s.external_provider = $1 AND coalesce(btrim(s.tracking_id), '') <> '' AND s.shipment_status NOT IN ('delivered', 'cancelled')
         AND s.created_at > now() - interval '${MAX_AGE_DAYS} days'
         AND NOT (s.track_awb IS NOT DISTINCT FROM s.tracking_id AND coalesce(s.track_status_id, 0) = ANY($2))
         AND ($3::bigint[] IS NULL OR s.id = ANY($3))
       ORDER BY s.id`, [SHIPROCKET_PROVIDER, TRACK_FINAL, shipmentIds]);
    const out = { parcels: rows.length, answered: 0, unknown: 0, changed: 0, ndrs: 0, rto: 0, delivered: 0, held: 0, errors: 0 };
    for (let i = 0; i < rows.length; i += AWBS_PER_CALL) {
      const batch = rows.slice(i, i + AWBS_PER_CALL);
      const answers = await api.trackAwbs([...new Set(batch.map((r) => r.tracking_id.trim()))]);
      for (const row of batch) {
        const awb = row.tracking_id.trim();
        const t = readTracking(answers.get(awb));
        if (!t) { out.unknown += 1; continue; }   // not known to this Shiprocket account, or no scans yet: what we had stays
        out.answered += 1;
        if (unchanged(row, t) && !nextStatus(t.track_status_id, row.shipment_status)) continue;
        try {
          const r = await applyOne(row.id, Number(row.order_id), awb, t);
          out.changed += 1;
          if (r.ndr) out.ndrs += 1;
          if (r.moved === 'rto') out.rto += 1;
          if (r.moved === 'delivered') out.delivered += 1;
          if (r.held) out.held += 1;
        } catch (err) {
          // One parcel's failure never stops the rest; the next run tries it again.
          out.errors += 1;
          console.error(`Shiprocket tracking: shipment ${row.id} not updated:`, String(err.message).slice(0, 200));
        }
      }
    }
    if (!shipmentIds) await recordSystemEvent(LAST_SYNC, JSON.stringify({ at: new Date().toISOString(), ...out }));
    return out;
  } catch (err) {
    if (!shipmentIds) await recordSystemEvent(LAST_ERROR, JSON.stringify({ at: new Date().toISOString(), message: String(err.message).slice(0, 300) })).catch(() => {});
    throw err;
  } finally { running = false; }
}

const pollMinutes = () => Math.max(10, Number(process.env.SHIPROCKET_POLL_MINUTES) || 15);
const switchedOff = () => process.env.SHIPROCKET_SYNC_ENABLED === 'false';

/** For the NDR list: is it connected, when it last finished, and whether it has stopped (`late`: no finished run for three intervals). */
export async function shiprocketStatus({ now = Date.now() } = {}) {
  const parse = (r) => { try { return r?.value ? JSON.parse(r.value) : null; } catch { return null; } };
  const connected = shiprocketConfigured() && !switchedOff();
  const last = parse(await getSystemState(LAST_SYNC));
  const error = parse(await getSystemState(LAST_ERROR));
  return { connected, every_minutes: pollMinutes(), last_sync: last, last_error: error && (!last || error.at > last.at) ? error : null,
    late: Boolean(connected && last && now - new Date(last.at).getTime() > 3 * pollMinutes() * 60000) };
}

/** Starts the timer. Off until SHIPROCKET_EMAIL and SHIPROCKET_PASSWORD are set, or with SHIPROCKET_SYNC_ENABLED=false. */
export function startShiprocketTracking() {
  if (switchedOff()) { console.log('Shiprocket tracking: off (SHIPROCKET_SYNC_ENABLED=false)'); return null; }
  if (!shiprocketConfigured()) { console.log('Shiprocket tracking: off (Shiprocket is not connected)'); return null; }
  const tick = async () => {
    if (running) return;
    try {
      const r = await syncShiprocketTracking();
      if (r.changed || r.errors) console.log(`Shiprocket tracking: ${r.parcels} parcels, ${r.changed} changed (${r.ndrs} failed attempts, ${r.rto} to RTO, ${r.delivered} delivered), ${r.held} held, ${r.errors} errors`);
    } catch (err) { console.error('Shiprocket tracking failed:', String(err.message).slice(0, 200)); }
  };
  const timer = setInterval(tick, pollMinutes() * 60000);
  timer.unref?.();
  setTimeout(tick, 120000).unref?.();
  console.log(`Shiprocket tracking: every ${pollMinutes()} min`);
  return timer;
}
