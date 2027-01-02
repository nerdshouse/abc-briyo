/**
 * When a Delta Velocity or Shiprocket shipment (or any parcel of a website order Shopify cancelled after dispatch) needs a person — shared by the mirror (lib/delta-velocity.js), the order API
 * (each shipment's courier_check) and, as SQL, the "Courier updates to check" queue (lib/orders.js LOGISTICS_VIEWS).
 * A leaf module: it imports nothing, so lib/orders.js can use it without an import cycle.
 */
export const DV_PROVIDER = 'deltavelocity';
export const SHIPROCKET_PROVIDER = 'shiprocket';
/** Shipping aggregators whose bookings come in from Shopify as our own parcels (lib/delta-velocity.js mirrors them). */
export const AGGREGATOR_PROVIDERS = [DV_PROVIDER, SHIPROCKET_PROVIDER];
export const AGGREGATOR_LABELS = { [DV_PROVIDER]: 'Delta Velocity', [SHIPROCKET_PROVIDER]: 'Shiprocket' };
export const isAggregator = (provider) => AGGREGATOR_PROVIDERS.includes(provider);
/** Shopify display statuses that mean the parcel has left the warehouse. */
export const DV_LEFT = ['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED', 'ATTEMPTED_DELIVERY', 'FAILURE', 'NOT_DELIVERED'];
/** Delivery tried and not done: a flag, never a status. */
export const DV_ATTEMPTED = ['ATTEMPTED_DELIVERY', 'FAILURE', 'NOT_DELIVERED'];
const SENT = new Set(['dispatched', 'in_transit', 'out_for_delivery', 'delivered', 'delivery_failed', 'rto']);
const up = (s) => (s ? String(s).trim().toUpperCase() : null);

/**
 * A website order Shopify cancelled after its parcel was dispatched. Earlier than that, the Shopify sync cancels the order
 * and its shipment itself (lib/shopify-orders.js followShopifyCancellations); from dispatch on, stock has left, so the order
 * stays open until a person confirms — completing or cancelling it here clears this. SQL twin: SHOPIFY_CANCELLED_AFTER_DISPATCH_SQL.
 */
export function shopifyCancelledAfterDispatch(order, ship) {
  return Boolean(order && ship && order.channel === 'website' && ['new', 'confirmed'].includes(order.order_status)
    && order.shopify_cancelled_at && SENT.has(ship.shipment_status));
}
/** The same test as SQL, on an order `o` and its shipment `s` (lib/orders.js LOGISTICS_VIEWS.courier_check). */
export const SHOPIFY_CANCELLED_AFTER_DISPATCH_SQL = `(o.channel = 'website' AND o.order_status IN ('new','confirmed')
  AND coalesce(o.source_payload->'shopify'->>'cancelled_at', '') <> ''
  AND s.shipment_status IN (${[...SENT].map((x) => `'${x}'`).join(',')}))`;

/**
 * 'booking_cancelled' — the aggregator cancelled the booking (rebooked, or the parcel is not going);
 * 'left_not_dispatched' — the courier has it, but its stock has not left here: the batches could not be reserved for
 *   it by FEFO (an unmapped line, not enough stock, no inventory lines) or it has no courier: fix that, confirm the
 *   batches, then set the status;
 * 'delivery_attempted' — delivery tried and not done;
 * 'cancelled_in_shopify' — any parcel (ours or an aggregator's) whose website order Shopify cancelled after it was
 *   dispatched: stock has left, so Briyo leaves the order open for a person to confirm whether the parcel left and to
 *   record the return (needs `order`: { channel, order_status, shopify_cancelled_at });
 * null — nothing to do.
 */
export function courierCheckReason(ship, order = null) {
  if (!ship || ship.shipment_status === 'cancelled') return null;
  if (shopifyCancelledAfterDispatch(order, ship)) return 'cancelled_in_shopify';
  if (!isAggregator(ship.external_provider)) return null;
  const display = up(ship.external_display_status);
  if (up(ship.external_status) === 'CANCELLED' || display === 'CANCELED') return 'booking_cancelled';
  if (DV_LEFT.includes(display) && !SENT.has(ship.shipment_status)) return 'left_not_dispatched';
  if (DV_ATTEMPTED.includes(display) && !['delivered', 'delivery_failed', 'rto'].includes(ship.shipment_status)) return 'delivery_attempted';
  return null;
}

/** Shiprocket shipment status ids (lib/courier-tracking.js keeps them as track_status_id). */
export const TRACK_NDR = [21, 77];                        // delivery failed, a person can still save it
export const TRACK_RTO = [9, 10, 14, 40, 41, 46, 78];     // coming back, or back
export const TRACK_RTO_BACK = [10, 14];                   // back at our warehouse
export const TRACK_FINAL = [7, 8, 10, 12, 14, 23, 24, 25, 44];   // ended: not asked about again
/** What Shiprocket said counts only for the AWB it was read for (a rebooked parcel starts again). SQL, on a shipment `s`. */
const TRACKED_SQL = `(s.track_status_id IS NOT NULL AND s.track_awb IS NOT DISTINCT FROM s.tracking_id)`;
/**
 * NDR: delivery failed and the parcel is not delivered, returned or closed. From Shiprocket where it is known; otherwise
 * (Buy with Amazon, Delta Velocity, a parcel Shiprocket has not answered for) from the status Shopify last got. Shopify
 * often never hears how such a parcel ended, so those leave the list NDR_SHOPIFY_DAYS after the order date; one Shiprocket
 * still reports as failed stays, whatever its age. SQL on an order `o` and its shipment `s`.
 */
export const NDR_SHOPIFY_DAYS = 45;
export const NDR_SQL = `(s.shipment_status NOT IN ('delivered','delivery_failed','rto','cancelled') AND (
  (${TRACKED_SQL} AND s.track_status_id IN (${TRACK_NDR.join(',')}))
  OR (NOT ${TRACKED_SQL} AND s.external_provider IN ('bwa','deltavelocity','shiprocket')
      AND coalesce(o.order_date, o.created_at) >= now() - interval '${NDR_SHOPIFY_DAYS} days'
      AND upper(coalesce(s.external_display_status, '')) IN (${DV_ATTEMPTED.map((x) => `'${x}'`).join(',')}))))`;
/** RTO the courier has delivered back to us, with no return recorded on the order yet: its stock is waiting to be added. */
export const RTO_BACK_SQL = `(s.shipment_status = 'rto' AND ${TRACKED_SQL} AND s.track_status_id IN (${TRACK_RTO_BACK.join(',')})
  AND NOT EXISTS (SELECT 1 FROM order_events e WHERE e.order_id = s.order_id AND e.event_type = 'stock_returned'))`;
