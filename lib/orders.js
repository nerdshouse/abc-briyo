import { APP_TIMEZONE, formatDateTime, formatDate } from './timezone.js';
import { getPool, ensureSchema } from './db.js';
import { assertMarkerIn } from './env-guard.js';
import { LINE_UNITS_SQL } from './line-units.js';
import { courierCheckReason, SHOPIFY_CANCELLED_AFTER_DISPATCH_SQL } from './courier-check.js';
import {
  ensureInventorySchema, dispatchShipmentStock, releaseShipmentStock, shipmentHasDispatchedStock, orderHasItems,
  assertOrdersHaveInventoryLines, addMappingsTx, audit,
} from './inventory.js';
import { NDR_SQL, RTO_BACK_SQL } from './courier-check.js';   // the NDR and RTO lists

/**
 * Orders & Logistics — one normalized order model for every sales channel.
 *
 * An order is the commercial record (channel, money, payment, order status).
 * A shipment is the physical one (courier, AWB, shipment status, dates). An
 * order has one or more shipments; the UI shows the first for now. The two
 * lifecycles are independent: nothing here changes one because of the other.
 *
 * Channels and couriers are rows, not code. Nothing branches on a channel name,
 * and fulfillment type is its own field, never inferred from the channel.
 *
 * Operational history is never overwritten: every change writes an
 * order_events row in the same transaction, and a trigger rejects UPDATE and
 * DELETE on that table.
 *
 * Time: every timestamp is stored as timestamptz (UTC). Input without an
 * explicit offset is read as the team's wall-clock time (BOARD_TIMEZONE,
 * default Asia/Kolkata) — never the browser's.
 */

export const ORDER_STATUSES = ['new', 'confirmed', 'cancelled', 'completed'];
export const SHIPMENT_STATUSES = [
  'not_ready', 'packed', 'dispatched', 'in_transit', 'out_for_delivery',
  'delivered', 'delivery_failed', 'rto', 'cancelled',
];
export const PAYMENT_METHODS = ['prepaid', 'cod', 'marketplace', 'other'];
export const PAYMENT_STATUSES = [
  'pending', 'paid', 'partially_paid', 'refunded', 'partially_refunded', 'failed', 'voided',
];
export const FULFILLMENT_TYPES = ['merchant', 'marketplace', 'third_party'];
export const DOCUMENT_TYPES = [
  'dispatch_product_image', 'tax_invoice', 'courier_receipt', 'marketplace_invoice', 'credit_note', 'purchase_order', 'other',
];
/**
 * A customer PO (a B2B buyer's purchase order, e.g. Tata 1mg) is an order with a workflow stage. NULL = an ordinary
 * order. packing (warehouse) → review (operations) → invoice (accounts) → awb (warehouse) → dispatched; cancelled.
 */
export const PO_STAGES = ['packing', 'review', 'invoice', 'awb', 'dispatched', 'cancelled'];
/**
 * Accepted file formats per document type. Dispatch proof is photos only;
 * every other type keeps the formats it has always had. Anything not listed
 * uses the default (PDF, PNG, JPG).
 */
export const DOCUMENT_FORMATS = {
  dispatch_product_image: ['jpg', 'jpeg', 'png', 'webp'],
  // Buyers send POs as PDFs, scans or spreadsheets (Reliance, Zepto… export Excel).
  purchase_order: ['pdf', 'png', 'jpg', 'jpeg', 'xlsx', 'xls', 'csv'],
};

/** The business timezone: always IST (lib/timezone.js). Kept as a function for its many callers. */
export const teamTimezone = () => APP_TIMEZONE;

// Shipment states that mean a parcel has left with a courier. Reaching any of
// them needs a courier and an AWB, so a record is never "in transit" to nowhere.
export const SHIPPED = new Set(['dispatched', 'in_transit', 'out_for_delivery', 'delivered', 'delivery_failed', 'rto']);

/**
 * Courier pickups (the Overview's Pickups card and three Orders views). A parcel is booked when it is ours — any
 * shipment except Buy with Amazon (Amazon's stock) — has an AWB, is not cancelled and its order is not cancelled.
 * Booked at = when the aggregator booked it (the Shopify fulfilment's created time, for a Delta Velocity or Shiprocket
 * parcel) or else when the shipment was made here. Waiting = booked and not left yet (Not ready / Packed): within
 * 24 hours of booking it is waiting, after that it is delayed. Picked up today = left the warehouse today (dispatch
 * date, IST). Scheduled today = picked up today + waiting + delayed. A parcel the aggregator reports as left or cancelled
 * is neither waiting nor delayed, even while Briyo still shows it Packed (it is in "Courier updates to check").
 */
const PICKUP_TODAY = `((date_trunc('day', now() AT TIME ZONE '${APP_TIMEZONE}')) AT TIME ZONE '${APP_TIMEZONE}')`;
export const PICKUP_BOOKED = `(o.order_status <> 'cancelled' AND s.id IS NOT NULL AND s.shipment_status <> 'cancelled'
  AND coalesce(s.external_provider, '') <> 'bwa' AND coalesce(btrim(s.tracking_id), '') <> '')`;
export const PICKUP_BOOKED_AT = `coalesce((SELECT (f->>'created_at')::timestamptz FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof(o.source_payload->'shopify'->'fulfillments') = 'array' THEN o.source_payload->'shopify'->'fulfillments' ELSE '[]'::jsonb END) f
  WHERE s.external_fulfillment_id IS NOT NULL AND f->>'id' = s.external_fulfillment_id LIMIT 1), s.created_at)`;
// Not waiting for a pickup any more, whatever Briyo's status says: the aggregator reports the parcel has left (picked up,
// in transit, delivered, delivery attempted) or the booking was cancelled. Those are "Courier updates to check".
const PICKUP_GONE_OR_CANCELLED = `(upper(coalesce(s.external_status, '')) = 'CANCELLED'
  OR upper(coalesce(s.external_display_status, '')) IN ('CANCELED','PICKED_UP','IN_TRANSIT','OUT_FOR_DELIVERY','DELIVERED','ATTEMPTED_DELIVERY','FAILURE','NOT_DELIVERED'))`;
const PICKUP_WAITING = `${PICKUP_BOOKED} AND s.shipment_status IN ('not_ready','packed') AND NOT ${PICKUP_GONE_OR_CANCELLED}`;

/**
 * Logistics queues, as slices of the primary shipment (alias `s`) and order
 * status (alias `o`). Defined once; the list, the counts and the sidebar share them.
 */
export const LOGISTICS_VIEWS = {
  awaiting_dispatch: {
    label: 'Awaiting dispatch',
    // Shipment work the app runs: an open order whose in-app shipment is not yet
    // dispatched. An order with no in-app shipment (a marketplace or Shopify order
    // that may have been fulfilled elsewhere) is not counted as waiting.
    where: `o.order_status IN ('new','confirmed') AND s.id IS NOT NULL AND s.shipment_status IN ('not_ready','packed')`,
  },
  in_transit: { label: 'In transit', where: `s.shipment_status IN ('dispatched','in_transit','out_for_delivery')` },
  delivered: { label: 'Delivered', where: `s.shipment_status = 'delivered'` },
  // Failed deliveries that can still be saved, and returns that are back with no stock added yet (lib/courier-check.js).
  ndr: { label: 'NDR (delivery failed)', where: NDR_SQL },
  rto_back: { label: 'RTO back, add stock', where: RTO_BACK_SQL },
  failed: { label: 'Failed / RTO', where: `s.shipment_status IN ('delivery_failed','rto')` },
  pickup_waiting: { label: 'Waiting for pickup', where: `${PICKUP_WAITING} AND ${PICKUP_BOOKED_AT} >= now() - interval '24 hours'` },
  pickup_delayed: { label: 'Pickup delayed', where: `${PICKUP_WAITING} AND ${PICKUP_BOOKED_AT} < now() - interval '24 hours'` },
  picked_up_today: { label: 'Picked up today', where: `${PICKUP_BOOKED} AND s.dispatch_date >= ${PICKUP_TODAY}` },
  // Delta Velocity and Shiprocket parcels a person must look at (lib/courier-check.js courierCheckReason, same lists): left the
  // warehouse but not dispatched here (stock could not be reserved by FEFO, an unmapped line, no courier), delivery attempted, or a
  // booking Delta Velocity cancelled. Also any parcel of a website order Shopify cancelled after it was dispatched.
  courier_check: {
    label: 'Courier updates to check',
    where: `((s.external_provider IN ('deltavelocity', 'shiprocket') AND s.shipment_status <> 'cancelled' AND (
      upper(coalesce(s.external_status, '')) = 'CANCELLED' OR upper(coalesce(s.external_display_status, '')) = 'CANCELED'
      OR (upper(coalesce(s.external_display_status, '')) IN ('PICKED_UP','IN_TRANSIT','OUT_FOR_DELIVERY','DELIVERED','ATTEMPTED_DELIVERY','FAILURE','NOT_DELIVERED')
          AND s.shipment_status IN ('not_ready','packed'))
      OR (upper(coalesce(s.external_display_status, '')) IN ('ATTEMPTED_DELIVERY','FAILURE','NOT_DELIVERED')
          AND s.shipment_status NOT IN ('delivered','delivery_failed','rto'))))
      OR ${SHOPIFY_CANCELLED_AFTER_DISPATCH_SQL})`,
  },
};

/** Old view names still accepted in links (e.g. /orders?view=pending_dispatch). */
export const VIEW_ALIASES = { pending_dispatch: 'awaiting_dispatch' };
export const viewKey = (v) => VIEW_ALIASES[v] || v;

/**
 * How a shipment leaves: straight to a customer (Easy Ship), or as stock to a
 * warehouse, quick-commerce hub, partner or retailer. Everything but Easy Ship
 * goes to a named destination.
 */
export const DISPATCH_TYPES = ['easy_ship', 'warehouse', 'quick_commerce', 'partner', 'retailer'];
export const DISPATCH_TYPE_LABELS = {
  easy_ship: 'Easy Ship', warehouse: 'Warehouse', quick_commerce: 'Quick Commerce', partner: 'Partner', retailer: 'Retailer',
};
const needsDestination = (type) => Boolean(type) && type !== 'easy_ship';

// [key, label, sort, dispatch types it is used for] — from the logistics team's sheet.
const SEED_CHANNELS = [
  ['website', 'Website', 10, ['easy_ship']],
  ['amazon', 'Amazon', 20, ['easy_ship', 'warehouse']],
  ['flipkart', 'Flipkart', 30, ['easy_ship']],
  ['myntra', 'Myntra', 40, ['easy_ship']],
  ['pharmeasy', 'PharmEasy', 50, ['easy_ship']],
  ['tata_1mg', 'Tata 1mg', 60, ['easy_ship', 'warehouse']],
  ['hyugalife', 'HyugaLife', 70, ['easy_ship']],
  ['blinkit', 'Blinkit', 80, ['quick_commerce']],
  ['instamart', 'Instamart', 90, ['quick_commerce']],
  ['zepto', 'Zepto', 100, ['quick_commerce']],
  ['bigbasket', 'BigBasket', 110, ['partner']],
  ['nykaa', 'Nykaa', 120, ['partner']],
  ['netmeds', 'Netmeds', 130, ['partner']],
  ['retailers', 'Retailers', 140, ['retailer']],
];

// Destinations as the logistics team's sheet names them: [channel, type, names].
const SEED_DESTINATIONS = [
  ['tata_1mg', 'warehouse', ['TATA 1MG Health Care Solutions Private Limited - BEHRAMPUR',
    'TATA 1MG Health Care Solutions Private Limited - NOIDA', 'TATA 1MG Health Care Solutions Private Limited - BANGLORE',
    'TATA 1MG Health Care Solutions Private Limited - MUMBAI', 'TATA 1MG Health Care Solutions Private Limited - KOLKATA']],
  ['amazon', 'warehouse', ['AMD2', 'BLR7', 'BLR8', 'HYD3', 'HYD8', 'BOM5', 'CCX1', 'CCX2', 'CJB1', 'DEX3', 'LKO1', 'MAA4', 'PNQ2']],
  ['bigbasket', 'partner', ['INNOVATIVE RETAILL CONCEPTS PVT LTD- WMS-Noida-FC', 'INNOVATIVE RETAILL CONCEPTS PVT LTD- WMS-Kundli-FC',
    'INNOVATIVE RETAILL CONCEPTS PVT LTD- WMS-Bangalore-FC', 'INNOVATIVE RETAILL CONCEPTS PVT LTD- WMS-Kolkata-FC',
    'INNOVATIVE RETAILL CONCEPTS PVT LTD- WMS-Chennai-FC', 'INNOVATIVE RETAILL CONCEPTS PVT LTD-WMS-Ahmedabad-FC',
    'INNOVATIVE RETAILL CONCEPTS PVT LTD-WMS-Hyderabad-FC', 'INNOVATIVE RETAILL CONCEPTS PVT LTD-WMS-Pune-FC',
    'INNOVATIVE RETAILL CONCEPTS PVT LTD-WMS-Bangalore-FC2', 'INNOVATIVE RETAILL CONCEPTS PVT LTD-Mumbai-GM-NDC']],
  ['blinkit', 'quick_commerce', ['BLINK COMMERCE PRIVATE LIMITED-PUNE P3', 'BLINK COMMERCE PRIVATE LIMITED-BENGALURU B5',
    'BLINK COMMERCE PRIVATE LIMITED-RAJPURA R2', 'BLINK COMMERCE PRIVATE LIMITED-KUNDLI FEEDAR',
    'BLINK COMMERCE PRIVATE LIMITED-LUCKNOW L4', 'BLINK COMMERCE PRIVATE LIMITED-AHMEDABAD A2',
    'BLINK COMMERCE PRIVATE LIMITED-MUMBAI M12', 'BLINK COMMERCE PRIVATE LIMITED-KOLKATA K6',
    'BLINK COMMERCE PRIVATE LIMITED-NAGPUR N1', 'BLINK COMMERCE PRIVATE LIMITED-JAIPUR J3',
    'BLINK COMMERCE PRIVATE LIMITED-FARIDABAD', 'BLINK COMMERCE PRIVATE LIMITED-HYDERBAD H3']],
  ['instamart', 'quick_commerce', ['SCOOTSY LOGISTICS PRIVATE LIMITED-BLR DHL', 'SCOOTSY LOGISTICS PRIVATE LIMITED-MUM FC22',
    'SCOOTSY LOGISTICS PRIVATE LIMITED-BLR IM4', 'SCOOTSY LOGISTICS PRIVATE LIMITED-BLR Ecom2',
    'SCOOTSY LOGISTICS PRIVATE LIMITED-BLR IM1', 'SCOOTSY LOGISTICS PRIVATE LIMITED-MUM IM1', 'SCOOTSY LOGISTICS PRIVATE LIMITED-MUM IM3']],
  ['zepto', 'quick_commerce', ['ZEPTO LIMITED-GUR-SS-MH-FARUKHNAGAR (GUR044M)', 'ZEPTO LIMITED-MUM-SS-MH-SHAKTI (MUM175M)',
    'ZEPTO LIMITED-CHN-SS-MH-THIRUVALLUR (CHN063M)', 'ZEPTO LIMITED-BLR-SS-MH-SUMADHURA (BLR135M)',
    'ZEPTO LIMITED- BLR-DRY-MH-Sumadhura2 (BLR294M)']],
  ['nykaa', 'partner', ['FDA-Mumbai', 'TAURU', 'BANGLORE-1', 'KOL-2 WAREHOUSE', 'DELHI-2', 'DEL1']],
  ['netmeds', 'partner', ['RELIANCE RETAIL LIMITED [NOIDA2 FC]', 'RELIANCE RETAIL LIMITED [BHIWANDI FC]',
    'RELIANCE RETAIL LIMITED [BANGALORE FC]', 'RELIANCE RETAIL LIMITED [HOWRA FC]']],
  ['retailers', 'retailer', ['Trakdem Solutionts Pvt. Ltd.', 'NEW WELCOME AGENCIES PVT. LTD.',
    'AKAB HEALTHCARE PRIVATE LIMITED', 'GPSAR Healthcare Ltd', 'Sastasundar Healthbuddy Limited']],
];

// Public tracking pages as found, NOT verified with a real AWB. They are
// seeded unverified; an admin marks one verified after testing it.
const SEED_COURIERS = [
  ['Delhivery', 'https://www.delhivery.com/track/package/{awb}', 10],
  ['Blue Dart', 'https://www.bluedart.com/web/guest/trackdartresult?trackFor=0&trackNo={awb}', 20],
  ['DTDC', 'https://www.dtdc.in/tracking.asp?strCnno={awb}', 30],
  ['Xpressbees', 'https://www.xpressbees.com/shipment/tracking?awbNo={awb}', 40],
  ['Ekart', 'https://ekartlogistics.com/shipmenttrack/{awb}', 50],
  ['Amazon Shipping', 'https://track.amazon.in/tracking/{awb}', 60],
  ['India Post', null, 70],
  ['Porter', null, 80],
  ['Shree Tirupati Courier', null, 85],
  ['Other', null, 90],
];

const list = (values) => values.map((v) => `'${v}'`).join(',');

/** Replaces a CHECK constraint so the allowed values track the constants above. */
async function setCheck(client, table, name, expr) {
  await client.query(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${name}, ADD CONSTRAINT ${name} CHECK (${expr})`);
}

let ordersSchema = null;
export function ensureOrdersSchema() {
  if (!ordersSchema) {
    ordersSchema = (async () => {
      await ensureSchema();
      const sql = getPool();
      await sql.query(`
        CREATE TABLE IF NOT EXISTS sales_channels (
          key        TEXT PRIMARY KEY,
          label      TEXT NOT NULL,
          sort       INTEGER NOT NULL DEFAULT 100,
          active     BOOLEAN NOT NULL DEFAULT true,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )`);
      await sql.query(`ALTER TABLE sales_channels ADD COLUMN IF NOT EXISTS dispatch_types TEXT[] NOT NULL DEFAULT '{}'`);
      // New channels are added; existing ones keep their label and only gain
      // dispatch types if they have none yet (so an admin's edit is never undone).
      for (const [key, label, sort, types] of SEED_CHANNELS) {
        await sql.query(`INSERT INTO sales_channels (key, label, sort, dispatch_types) VALUES ($1, $2, $3, $4)
                         ON CONFLICT (key) DO UPDATE SET dispatch_types = EXCLUDED.dispatch_types
                         WHERE sales_channels.dispatch_types = '{}'`, [key, label, sort, types]);
      }
      await sql.query(`
        CREATE TABLE IF NOT EXISTS courier_partners (
          id                    SERIAL PRIMARY KEY,
          name                  TEXT NOT NULL UNIQUE,
          tracking_url_template TEXT,
          active                BOOLEAN NOT NULL DEFAULT true,
          sort                  INTEGER NOT NULL DEFAULT 100
        )`);
      // Set when someone has opened a generated link for a real AWB and it
      // worked. Cleared whenever the pattern changes.
      await sql.query(`ALTER TABLE courier_partners ADD COLUMN IF NOT EXISTS template_verified_at TIMESTAMPTZ`);
      await sql.query(`ALTER TABLE courier_partners ADD COLUMN IF NOT EXISTS template_verified_by TEXT`);
      for (const [name, template, sort] of SEED_COURIERS) {
        await sql.query(`INSERT INTO courier_partners (name, tracking_url_template, sort) VALUES ($1, $2, $3)
                         ON CONFLICT (name) DO NOTHING`, [name, template, sort]);
      }

      await sql.query(`
        CREATE TABLE IF NOT EXISTS orders (
          id                BIGSERIAL PRIMARY KEY,
          internal_order_id TEXT GENERATED ALWAYS AS ('ORD-' || lpad(id::text, 6, '0')) STORED UNIQUE,
          channel           TEXT NOT NULL REFERENCES sales_channels(key),
          source_order_id   TEXT NOT NULL,
          order_date        TIMESTAMPTZ,
          customer_name     TEXT,
          customer_phone    TEXT,
          customer_email    TEXT,
          order_value       NUMERIC(12,2) CHECK (order_value >= 0),
          currency          TEXT NOT NULL DEFAULT 'INR',
          payment_method    TEXT,
          payment_status    TEXT,
          order_status      TEXT NOT NULL DEFAULT 'new',
          fulfillment_type  TEXT,
          source            TEXT NOT NULL DEFAULT 'manual',
          source_payload    JSONB,
          version           INTEGER NOT NULL DEFAULT 1,
          created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
          created_by        TEXT,
          updated_by        TEXT,
          UNIQUE (channel, source_order_id)
        )`);
      await sql.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS fulfillment_type TEXT');
      // Only channel and order number are required: logistics often has no
      // date or value to hand, and must not be made to invent one.
      await sql.query('ALTER TABLE orders ALTER COLUMN order_date DROP NOT NULL, ALTER COLUMN order_value DROP NOT NULL');
      await sql.query('CREATE INDEX IF NOT EXISTS orders_date_idx ON orders (order_date DESC)');

      // Where stock goes: warehouses, hubs, partner FCs, retailers.
      await sql.query(`
        CREATE TABLE IF NOT EXISTS dispatch_destinations (
          id            SERIAL PRIMARY KEY,
          channel       TEXT NOT NULL REFERENCES sales_channels(key),
          dispatch_type TEXT NOT NULL,
          name          TEXT NOT NULL,
          active        BOOLEAN NOT NULL DEFAULT true,
          sort          INTEGER NOT NULL DEFAULT 100,
          created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
          UNIQUE (channel, dispatch_type, name)
        )`);
      await setCheck(sql, 'dispatch_destinations', 'dispatch_destinations_type_check', `dispatch_type IN (${list(DISPATCH_TYPES)})`);
      // Seeded once, from the sheet; after that the list is the admins' to edit.
      const { rows: anyDest } = await sql.query('SELECT 1 FROM dispatch_destinations LIMIT 1');
      if (!anyDest.length) {
        for (const [channel, type, names] of SEED_DESTINATIONS) {
          for (const [i, name] of names.entries()) {
            await sql.query(`INSERT INTO dispatch_destinations (channel, dispatch_type, name, sort) VALUES ($1, $2, $3, $4)
                             ON CONFLICT DO NOTHING`, [channel, type, name.trim(), (i + 1) * 10]);
          }
        }
      }
      await sql.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS dispatch_type TEXT');
      await sql.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS destination_id INTEGER REFERENCES dispatch_destinations(id)');
      await setCheck(sql, 'orders', 'orders_dispatch_type_check', `dispatch_type IN (${list(DISPATCH_TYPES)})`);
      // Customer POs: the workflow stage, the PO's own date and the tax invoice number (see PO_STAGES).
      await sql.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS po_stage TEXT,
        ADD COLUMN IF NOT EXISTS po_date DATE, ADD COLUMN IF NOT EXISTS invoice_number TEXT`);
      await setCheck(sql, 'orders', 'orders_po_stage_check', `po_stage IN (${list(PO_STAGES)})`);
      await sql.query('CREATE INDEX IF NOT EXISTS orders_po_stage_idx ON orders (po_stage, id DESC) WHERE po_stage IS NOT NULL');
      // Orders entered before dispatch types existed take their channel's only
      // type (e.g. Blinkit → Quick Commerce). Channels with two types stay unset.
      await sql.query(`UPDATE orders o SET dispatch_type = c.dispatch_types[1]
                       FROM sales_channels c
                       WHERE o.channel = c.key AND o.dispatch_type IS NULL AND cardinality(c.dispatch_types) = 1`);

      await sql.query(`
        CREATE TABLE IF NOT EXISTS order_shipments (
          id                     BIGSERIAL PRIMARY KEY,
          order_id               BIGINT NOT NULL REFERENCES orders(id),
          courier_partner_id     INTEGER REFERENCES courier_partners(id),
          tracking_id            TEXT,
          tracking_url           TEXT,
          shipment_status        TEXT NOT NULL DEFAULT 'not_ready',
          dispatch_date          TIMESTAMPTZ,
          expected_delivery_date DATE,
          delivered_at           TIMESTAMPTZ,
          version                INTEGER NOT NULL DEFAULT 1,
          created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
          created_by             TEXT,
          updated_by             TEXT
        )`);
      await sql.query('CREATE INDEX IF NOT EXISTS order_shipments_order_idx ON order_shipments (order_id, id)');
      await sql.query('CREATE INDEX IF NOT EXISTS order_shipments_status_idx ON order_shipments (shipment_status)');
      // Fulfilments mirrored from Shopify as shipments: who made the parcel and Shopify's own state for it, one row per
      // Shopify fulfilment GID. Buy with Amazon ('bwa', lib/external-shipments.js) ships Amazon's stock and is never in
      // the stock flow; Delta Velocity ('deltavelocity') and Shiprocket ('shiprocket'), both lib/delta-velocity.js, ship ours
      // and are, like any shipment.
      await sql.query(`ALTER TABLE order_shipments
        ADD COLUMN IF NOT EXISTS external_source TEXT, ADD COLUMN IF NOT EXISTS external_provider TEXT,
        ADD COLUMN IF NOT EXISTS external_fulfillment_id TEXT, ADD COLUMN IF NOT EXISTS external_carrier TEXT,
        ADD COLUMN IF NOT EXISTS external_status TEXT, ADD COLUMN IF NOT EXISTS external_display_status TEXT,
        ADD COLUMN IF NOT EXISTS external_updated_at TIMESTAMPTZ`);
      // What Shiprocket itself says about the parcel (lib/courier-tracking.js), for the AWB in track_awb.
      // Same statements as migrations/20270102_shiprocket_tracking.up.sql.
      await sql.query(`ALTER TABLE order_shipments
        ADD COLUMN IF NOT EXISTS track_awb TEXT, ADD COLUMN IF NOT EXISTS track_status_id INTEGER,
        ADD COLUMN IF NOT EXISTS track_status TEXT, ADD COLUMN IF NOT EXISTS track_status_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS ndr_attempts INTEGER, ADD COLUMN IF NOT EXISTS ndr_reason TEXT,
        ADD COLUMN IF NOT EXISTS ndr_remark TEXT, ADD COLUMN IF NOT EXISTS ndr_last_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS rto_received_at TIMESTAMPTZ`);
      await setCheck(sql, 'order_shipments', 'order_shipments_external_check',
        `(external_source IS NULL AND external_fulfillment_id IS NULL AND external_provider IS NULL)
         OR (external_source = 'shopify' AND external_fulfillment_id ~ '^gid://shopify/Fulfillment/[0-9]+$' AND external_provider IN ('bwa', 'deltavelocity', 'shiprocket'))`);
      await sql.query(`CREATE UNIQUE INDEX IF NOT EXISTS order_shipments_external_key ON order_shipments (external_source, external_fulfillment_id)
                       WHERE external_fulfillment_id IS NOT NULL`);
      // Shared shipments: extra orders that travel inside another order's
      // shipment (e.g. several Amazon orders under one AWB). The shipment's own
      // order_id stays its lead order; single-order shipments have no rows here.
      // Detaching keeps the row (detached_at) so the history stays readable.
      await sql.query(`
        CREATE TABLE IF NOT EXISTS shipment_orders (
          id          BIGSERIAL PRIMARY KEY,
          shipment_id BIGINT NOT NULL REFERENCES order_shipments(id),
          order_id    BIGINT NOT NULL REFERENCES orders(id),
          attached_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          attached_by TEXT,
          detached_at TIMESTAMPTZ,
          detached_by TEXT
        )`);
      // An order is in at most one shared shipment at a time.
      await sql.query(`CREATE UNIQUE INDEX IF NOT EXISTS shipment_orders_one_active
                       ON shipment_orders (order_id) WHERE detached_at IS NULL`);
      await sql.query(`CREATE INDEX IF NOT EXISTS shipment_orders_shipment_idx
                       ON shipment_orders (shipment_id) WHERE detached_at IS NULL`);

      // One-time move of milestone-1 shipment columns off `orders`. Copies
      // every row first, drops the columns only after, all in one transaction.
      const { rows: legacy } = await sql.query(
        `SELECT 1 FROM information_schema.columns WHERE table_name = 'orders' AND column_name = 'shipment_status'`);
      if (legacy.length) {
        const client = await sql.connect();
        try {
          await client.query('BEGIN');
          await client.query(`
            INSERT INTO order_shipments (order_id, courier_partner_id, tracking_id, tracking_url, shipment_status,
                                         dispatch_date, expected_delivery_date, delivered_at, created_at, updated_at,
                                         created_by, updated_by)
            SELECT id, courier_partner_id, tracking_id, tracking_url, shipment_status, dispatch_date,
                   expected_delivery_date, delivered_at, created_at, updated_at, created_by, updated_by
            FROM orders o WHERE NOT EXISTS (SELECT 1 FROM order_shipments s WHERE s.order_id = o.id)`);
          await client.query(`ALTER TABLE orders
            DROP COLUMN courier_partner_id, DROP COLUMN tracking_id, DROP COLUMN tracking_url,
            DROP COLUMN shipment_status, DROP COLUMN dispatch_date, DROP COLUMN expected_delivery_date,
            DROP COLUMN delivered_at`);
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          client.release();
        }
      }

      // Allowed values live in the constants above; constraints follow them.
      // Legacy free-text payment values (milestone 1 had none in real use)
      // are nulled rather than guessed at, before the stricter check applies.
      await sql.query(`UPDATE orders SET payment_method = NULL
                       WHERE payment_method IS NOT NULL AND payment_method NOT IN (${list(PAYMENT_METHODS)})`);
      await sql.query(`UPDATE orders SET payment_status = NULL
                       WHERE payment_status IS NOT NULL AND payment_status NOT IN (${list(PAYMENT_STATUSES)})`);
      await setCheck(sql, 'orders', 'orders_payment_method_check', `payment_method IN (${list(PAYMENT_METHODS)})`);
      await setCheck(sql, 'orders', 'orders_payment_status_check', `payment_status IN (${list(PAYMENT_STATUSES)})`);
      await setCheck(sql, 'orders', 'orders_order_status_check', `order_status IN (${list(ORDER_STATUSES)})`);
      await setCheck(sql, 'orders', 'orders_fulfillment_type_check', `fulfillment_type IN (${list(FULFILLMENT_TYPES)})`);
      await sql.query('ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_shipment_status_check');
      await setCheck(sql, 'order_shipments', 'order_shipments_status_check', `shipment_status IN (${list(SHIPMENT_STATUSES)})`);

      await sql.query(`
        CREATE TABLE IF NOT EXISTS order_documents (
          id                BIGSERIAL PRIMARY KEY,
          order_id          BIGINT NOT NULL REFERENCES orders(id),
          document_type     TEXT NOT NULL CHECK (document_type IN (${list(DOCUMENT_TYPES)})),
          original_filename TEXT NOT NULL,
          storage_path      TEXT NOT NULL UNIQUE,
          mime_type         TEXT NOT NULL,
          file_size         INTEGER NOT NULL,
          uploaded_by       TEXT,
          uploaded_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
          removed_at        TIMESTAMPTZ,
          removed_by        TEXT
        )`);
      await sql.query('CREATE INDEX IF NOT EXISTS order_documents_order_idx ON order_documents (order_id)');
      // What was ordered. Filled by imports (e.g. Amazon), one row per
      // marketplace line item; source_line_item_id keeps re-imports idempotent.
      await sql.query(`
        CREATE TABLE IF NOT EXISTS order_items (
          id                  BIGSERIAL PRIMARY KEY,
          order_id            BIGINT NOT NULL REFERENCES orders(id),
          source_line_item_id TEXT NOT NULL,
          sku                 TEXT,
          title               TEXT,
          quantity            INTEGER NOT NULL DEFAULT 1 CHECK (quantity >= 0),
          item_price          NUMERIC(12,2),
          item_tax            NUMERIC(12,2),
          price_excl_tax      NUMERIC(12,2),
          promotion_discount  NUMERIC(12,2),
          promotion_id        TEXT,
          shipping_price      NUMERIC(12,2),
          shipping_tax        NUMERIC(12,2),
          created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
          UNIQUE (order_id, source_line_item_id)
        )`);
      // One row per order-report import: who, when, which file, what happened.
      await sql.query(`
        CREATE TABLE IF NOT EXISTS order_imports (
          id               BIGSERIAL PRIMARY KEY,
          channel          TEXT NOT NULL REFERENCES sales_channels(key),
          imported_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
          imported_by      TEXT,
          filename         TEXT,
          file_sha256      TEXT,
          rows_processed   INTEGER NOT NULL,
          orders_in_file   INTEGER NOT NULL,
          orders_created   INTEGER NOT NULL,
          orders_updated   INTEGER NOT NULL,
          orders_unchanged INTEGER NOT NULL,
          items_created    INTEGER NOT NULL,
          items_updated    INTEGER NOT NULL,
          promotion_rows   INTEGER NOT NULL,
          duplicate_rows   INTEGER NOT NULL,
          error_rows       INTEGER NOT NULL,
          errors           JSONB NOT NULL DEFAULT '[]'
        )`);
      // A Shopify sync run is an import too: same table, kind 'shopify_sync', with
      // its status, timing, conflict count and run details (window, cursor, conflicts).
      await sql.query(`ALTER TABLE order_imports ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'file',
        ADD COLUMN IF NOT EXISTS status TEXT, ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS conflicts INTEGER NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS unmapped_lines INTEGER NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS details JSONB NOT NULL DEFAULT '{}'`);
      // Allowed types follow DOCUMENT_TYPES (dispatch_product_image was added later).
      await setCheck(sql, 'order_documents', 'order_documents_document_type_check',
        `document_type IN (${list(DOCUMENT_TYPES)})`);
      await sql.query(`
        CREATE TABLE IF NOT EXISTS order_events (
          id         BIGSERIAL PRIMARY KEY,
          order_id   BIGINT NOT NULL REFERENCES orders(id),
          event_type TEXT NOT NULL,
          actor      TEXT,
          at         TIMESTAMPTZ NOT NULL DEFAULT now(),
          metadata   JSONB NOT NULL DEFAULT '{}'
        )`);
      await sql.query('CREATE INDEX IF NOT EXISTS order_events_order_idx ON order_events (order_id, at)');
      // Append-only, enforced by the database. The only way past it is a
      // transaction that sets app.purge_orders, used solely by the test suite.
      await sql.query(`
        CREATE OR REPLACE FUNCTION order_events_append_only() RETURNS trigger AS $$
        BEGIN
          IF TG_OP = 'DELETE' AND current_setting('app.purge_orders', true) = 'on' THEN
            RETURN OLD;
          END IF;
          RAISE EXCEPTION 'order_events is append-only';
        END $$ LANGUAGE plpgsql`);
      await sql.query('DROP TRIGGER IF EXISTS order_events_append_only ON order_events');
      await sql.query(`CREATE TRIGGER order_events_append_only BEFORE UPDATE OR DELETE ON order_events
                       FOR EACH ROW EXECUTE FUNCTION order_events_append_only()`);
    })().catch((err) => { ordersSchema = null; throw err; });
  }
  return ordersSchema;
}

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------

function offsetMs(utcMs, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(utcMs)).map((x) => [x.type, x.value]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - utcMs;
}

/** "2026-09-24T11:30" in `tz` → UTC ISO string. */
export function zonedToUtc(naive, tz = teamTimezone()) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(naive);
  if (!m) return null;
  const guess = Date.UTC(m[1], m[2] - 1, m[3], m[4], m[5], m[6] || 0);
  let t = guess - offsetMs(guess, tz);
  t = guess - offsetMs(t, tz); // settles across a DST edge; a no-op for IST
  return new Date(t).toISOString();
}

// ---------------------------------------------------------------------------
// Reference data
// ---------------------------------------------------------------------------

export async function listChannels() {
  const { rows } = await getPool().query(
    'SELECT key, label, active, dispatch_types FROM sales_channels ORDER BY sort, key');
  return rows;
}

export async function listDestinations({ includeInactive = false } = {}) {
  const { rows } = await getPool().query(
    `SELECT d.id, d.channel, c.label AS channel_label, d.dispatch_type, d.name, d.active, d.sku_platform
     FROM dispatch_destinations d JOIN sales_channels c ON c.key = d.channel
     ${includeInactive ? '' : 'WHERE d.active'} ORDER BY c.sort, d.dispatch_type, d.sort, d.name`);
  return rows;
}

/** Admin: add, rename or switch off a destination. Destinations are never deleted. */
export async function saveDestination({ id, channel, dispatch_type: type, name, active, sku_platform: skuPlatform }) {
  const clean = name === undefined ? undefined : String(name).trim().slice(0, 160);
  if (clean === '') throw bad('A destination needs a name.');
  if (id) {
    // A retailer's product-code list (an SKU platform), e.g. Medkart → "medkart"; blank unlinks it.
    let platform;
    if (skuPlatform !== undefined) {
      platform = String(skuPlatform ?? '').trim() || null;
      const { rows: d } = await getPool().query('SELECT dispatch_type FROM dispatch_destinations WHERE id = $1', [id]);
      if (d[0] && platform && d[0].dispatch_type !== 'retailer') throw bad('Only a retailer destination takes a product-code list.');
      if (platform && !(await getPool().query('SELECT 1 FROM sku_platforms WHERE key = $1 AND active', [platform])).rows.length) throw bad('Unknown product-code list (SKU platform).');
      // A retailer's list is its own: never a sales channel's (Amazon, Website · Shopify, Blinkit…, whose mappings resolve
      // those channels' order lines), and never shared with another destination.
      if (platform && (await getPool().query('SELECT 1 FROM sales_channels WHERE key = $1', [platform])).rows.length) {
        throw bad('That list belongs to a sales channel. Give the retailer its own product-code list (Inventory → platforms).');
      }
      if (platform && (await getPool().query('SELECT name FROM dispatch_destinations WHERE sku_platform = $1 AND id <> $2', [platform, id])).rows.length) {
        throw bad('Another destination already uses that product-code list. Each retailer needs its own.', 409);
      }
    }
    const { rows } = await getPool().query(
      `UPDATE dispatch_destinations SET name = COALESCE($2, name), active = COALESCE($3, active),
         sku_platform = CASE WHEN $4 THEN $5 ELSE sku_platform END
       WHERE id = $1 RETURNING id, channel, dispatch_type, name, active, sku_platform`, [id, clean ?? null, active ?? null, platform !== undefined, platform ?? null]);
    return rows[0] || null;
  }
  if (!clean) throw bad('A destination needs a name.');
  if (!needsDestination(type)) throw bad('Choose Warehouse, Quick Commerce, Partner or Retailer.');
  const { rows: ch } = await getPool().query('SELECT dispatch_types FROM sales_channels WHERE key = $1', [channel]);
  if (!ch.length) throw bad('Unknown channel.');
  if (ch[0].dispatch_types.length && !ch[0].dispatch_types.includes(type)) {
    throw bad(`That channel is not used for ${DISPATCH_TYPE_LABELS[type]}.`);
  }
  const { rows } = await getPool().query(
    `INSERT INTO dispatch_destinations (channel, dispatch_type, name, sort)
     VALUES ($1, $2, $3, (SELECT coalesce(max(sort), 0) + 10 FROM dispatch_destinations WHERE channel = $1 AND dispatch_type = $2))
     RETURNING id, channel, dispatch_type, name, active`, [channel, type, clean]);
  return rows[0];
}

/**
 * Checks channel ↔ dispatch type ↔ destination. A channel with one type takes
 * it by default; Easy Ship has no destination, every other type needs one
 * that belongs to that channel and type.
 */
async function resolveRoute(client, channel, type, destinationId) {
  const { rows } = await client.query('SELECT dispatch_types, label FROM sales_channels WHERE key = $1', [channel]);
  if (!rows.length) throw bad('Unknown channel.');
  const types = rows[0].dispatch_types;
  let t = type || (types.length === 1 ? types[0] : null);
  if (!t) throw bad(`Choose the dispatch type for ${rows[0].label}.`);
  if (!DISPATCH_TYPES.includes(t)) throw bad('Unknown dispatch type.');
  if (types.length && !types.includes(t)) throw bad(`${rows[0].label} is not used for ${DISPATCH_TYPE_LABELS[t]}.`);
  if (!needsDestination(t)) return { dispatchType: t, destinationId: null };
  if (!destinationId) throw bad('Choose the destination.');
  const { rows: d } = await client.query(
    'SELECT id FROM dispatch_destinations WHERE id = $1 AND channel = $2 AND dispatch_type = $3 AND active',
    [Number(destinationId), channel, t]);
  if (!d.length) throw bad(`That destination is not a ${rows[0].label} ${DISPATCH_TYPE_LABELS[t]} destination.`);
  return { dispatchType: t, destinationId: Number(destinationId) };
}

const COURIER_COLUMNS = 'id, name, tracking_url_template, active, template_verified_at, template_verified_by';

export async function listCouriers({ includeInactive = false } = {}) {
  const { rows } = await getPool().query(
    `SELECT ${COURIER_COLUMNS} FROM courier_partners
     ${includeInactive ? '' : 'WHERE active'} ORDER BY sort, name`);
  return rows;
}

export async function saveCourier({ id, name, template, active, verified }, { actor } = {}) {
  const clean = {
    name: name === undefined ? null : String(name).trim().slice(0, 60) || null,
    template: template === undefined ? undefined : (String(template || '').trim() || null),
  };
  if (clean.template && !/^https:\/\/\S+\{awb\}/.test(clean.template)) {
    throw Object.assign(new Error('The pattern must be an https:// address containing {awb}.'), { status: 400 });
  }
  if (id) {
    // A changed pattern is unverified again, whatever was claimed before.
    const { rows } = await getPool().query(
      `UPDATE courier_partners SET
         name = COALESCE($2, name),
         tracking_url_template = CASE WHEN $3 THEN $4 ELSE tracking_url_template END,
         active = COALESCE($5, active),
         template_verified_at = CASE
           WHEN $3 AND $4 IS DISTINCT FROM tracking_url_template THEN NULL
           WHEN $6::boolean IS TRUE AND template_verified_at IS NULL THEN now()
           WHEN $6::boolean IS FALSE THEN NULL
           ELSE template_verified_at END,
         template_verified_by = CASE
           WHEN $3 AND $4 IS DISTINCT FROM tracking_url_template THEN NULL
           WHEN $6::boolean IS TRUE AND template_verified_at IS NULL THEN $7
           WHEN $6::boolean IS FALSE THEN NULL
           ELSE template_verified_by END
       WHERE id = $1 RETURNING ${COURIER_COLUMNS}`,
      [id, clean.name, clean.template !== undefined, clean.template ?? null, active ?? null,
        verified === undefined ? null : Boolean(verified), actor ?? null]);
    return rows[0] || null;
  }
  if (!clean.name) throw Object.assign(new Error('A courier needs a name.'), { status: 400 });
  const { rows } = await getPool().query(
    `INSERT INTO courier_partners (name, tracking_url_template) VALUES ($1, $2)
     RETURNING ${COURIER_COLUMNS}`, [clean.name, clean.template ?? null]);
  return rows[0];
}

/** Fills a courier's template with an AWB. Null when either is missing. */
export function trackingUrlFor(template, awb) {
  if (!template || !awb) return null;
  return template.replaceAll('{awb}', encodeURIComponent(String(awb).trim()));
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

// The first shipment is the one the list and the drawer show. Its columns
// keep their milestone-1 names in the list, so the screen reads unchanged.
const ORDER_COLUMNS = `
  o.*, c.label AS channel_label, dd.name AS destination_name,
  s.id AS shipment_id, s.version AS shipment_version, s.shipment_status, s.courier_partner_id,
  s.tracking_id, s.tracking_url, s.dispatch_date, s.expected_delivery_date::text AS expected_delivery_date,
  s.delivered_at, coalesce(cp.name, s.external_carrier) AS courier_name, s.external_provider, s.external_status, s.external_display_status,
  s.track_awb, s.track_status_id, s.track_status, s.ndr_attempts, s.ndr_reason, s.ndr_last_at, s.rto_received_at,
  (SELECT count(*)::int FROM order_shipments x WHERE x.order_id = o.id) AS shipment_count,
  sm.shipment_id IS NOT NULL AS in_shared_shipment,
  1 + (SELECT count(*)::int FROM shipment_orders m WHERE m.shipment_id = s.id AND m.detached_at IS NULL) AS orders_in_shipment,
  EXISTS (SELECT 1 FROM order_documents d WHERE d.order_id IN (o.id, s.order_id) AND d.removed_at IS NULL
          AND d.document_type = 'tax_invoice') AS has_invoice,
  (SELECT count(*)::int FROM order_documents d WHERE d.order_id = o.id AND d.removed_at IS NULL) AS document_count,
  (SELECT count(*)::int FROM order_documents d WHERE d.order_id = s.order_id AND d.removed_at IS NULL
          AND d.document_type = 'dispatch_product_image') AS dispatch_image_count`;

/**
 * The list's columns: as ORDER_COLUMNS, minus the raw channel payload (about
 * 1 KB of addresses per Amazon order, only shown in the drawer), plus each
 * order's line SKUs, aggregated in this same query, not one query per order.
 */
const ORDER_LIST_COLUMNS = ORDER_COLUMNS.replace('o.*,', `o.id, o.internal_order_id, o.channel, o.source_order_id, o.order_date, o.customer_name,
  o.customer_phone, o.customer_email, o.order_value, o.currency, o.payment_method, o.payment_status, o.order_status,
  o.fulfillment_type, o.source, o.version, o.created_at, o.updated_at, o.created_by, o.updated_by, o.dispatch_type,
  o.destination_id, o.source_payload->'shopify'->>'name' AS display_number,`) + `,
  (SELECT json_agg(json_build_object('code', oi.sku, 'sku_id', oi.sku_id, 'briyo_sku', s.sku, 'quantity', oi.quantity,
            -- For the list's Item column: the linked Briyo product, read live from the SKU master (so a mapping made
            -- later shows at once, with no re-import), and for a line not linked yet, what the channel called it.
            'product', s.product_name, 'variant', s.variant_name,
            -- Master units in one listing (a "pack of 3" listing is 3), exactly as stock reservation counts them.
            'units_per_listing', ${LINE_UNITS_SQL},
            'title', CASE WHEN oi.sku_id IS NULL THEN coalesce(oi.retailer_product_name, oi.title) END,
            -- 'manual:review:' is MANUAL_UNMATCHED below (defined later in this file, so spelled out here).
            'review', oi.source_line_item_id LIKE 'manual:review:%',
            -- Whether Inventory has a product-code list for this channel, i.e. whether its SKUs can be mapped there.
            'mappable', EXISTS (SELECT 1 FROM sku_platforms p WHERE p.key = o.channel AND p.active)) ORDER BY oi.id)
     -- Aliases oi / s are the ones LINE_UNITS_SQL reads (s shadows the shipment alias of ORDER_FROM inside this subquery).
     FROM order_items oi LEFT JOIN skus s ON s.id = oi.sku_id WHERE oi.order_id = o.id) AS line_skus`;

export const ORDER_FROM = `
  FROM orders o
  JOIN sales_channels c ON c.key = o.channel
  LEFT JOIN dispatch_destinations dd ON dd.id = o.destination_id
  LEFT JOIN shipment_orders sm ON sm.order_id = o.id AND sm.detached_at IS NULL
  LEFT JOIN LATERAL (SELECT * FROM order_shipments x
                     -- The shared shipment the order travels in, else the order's own first shipment. Written as two
                     -- index lookups: a CASE in the WHERE made Postgres walk order_shipments row by row for every order.
                     WHERE x.id = coalesce(sm.shipment_id, (SELECT min(y.id) FROM order_shipments y WHERE y.order_id = o.id))) s ON true
  LEFT JOIN courier_partners cp ON cp.id = s.courier_partner_id`;

const toOrder = (r) => r && ({
  ...r, id: Number(r.id), order_value: r.order_value === null ? null : Number(r.order_value),
  shipment_id: r.shipment_id === null ? null : Number(r.shipment_id),
});

/**
 * WHERE clause for a list. `channel` is left out when counting tabs, so every
 * tab shows what it would contain under the other filters. Date bounds are
 * whole days in the team's timezone, inclusive at both ends.
 */
function orderFilters(f, tz, { withChannel = true, withType = true } = {}) {
  const where = [];
  const params = [];
  const p = (v) => { params.push(v); return `$${params.length}`; };
  const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? String(v) : null);

  if (f.view && LOGISTICS_VIEWS[viewKey(f.view)]) where.push(LOGISTICS_VIEWS[viewKey(f.view)].where);
  if (withChannel && f.channel) where.push(`o.channel = ${p(f.channel)}`);
  if (withType && f.type === 'none') where.push('o.dispatch_type IS NULL');
  else if (withType && f.type) where.push(`o.dispatch_type = ${p(f.type)}`);
  if (f.destination) where.push(`o.destination_id = ${p(Number(f.destination))}`);
  if (f.q) {
    const like = p(`%${String(f.q).trim()}%`);
    where.push(`(o.internal_order_id ILIKE ${like} OR o.source_order_id ILIKE ${like}
                 OR o.customer_name ILIKE ${like} OR o.customer_phone ILIKE ${like} OR o.customer_email ILIKE ${like}
                 OR o.source_payload->'shopify'->>'name' ILIKE ${like}
                 OR EXISTS (SELECT 1 FROM order_items i WHERE i.order_id = o.id AND i.sku ILIKE ${like})
                 OR EXISTS (SELECT 1 FROM order_shipments x WHERE x.order_id = o.id AND x.tracking_id ILIKE ${like})
                 OR s.tracking_id ILIKE ${like})`);
  }
  if (f.status) where.push(`o.order_status = ${p(f.status)}`);
  if (f.shipment === 'none') where.push('s.id IS NULL');
  else if (f.shipment) where.push(`s.shipment_status = ${p(f.shipment)}`);
  if (f.courier === 'none') where.push('s.courier_partner_id IS NULL');
  else if (f.courier) where.push(`s.courier_partner_id = ${p(Number(f.courier))}`);
  const invoice = `EXISTS (SELECT 1 FROM order_documents d WHERE d.order_id = o.id
                   AND d.removed_at IS NULL AND d.document_type = 'tax_invoice')`;
  if (f.invoice === 'yes') where.push(invoice);
  if (f.invoice === 'no') where.push(`NOT ${invoice}`);
  if (f.tracking === 'yes') where.push(`coalesce(s.tracking_id, '') <> ''`);
  if (f.tracking === 'no') where.push(`coalesce(s.tracking_id, '') = ''`);
  // An order with no order date is placed by the day it was entered.
  if (day(f.from)) where.push(`coalesce(o.order_date, o.created_at) >= (${p(day(f.from))}::date::timestamp AT TIME ZONE ${p(tz)})`);
  if (day(f.to)) where.push(`coalesce(o.order_date, o.created_at) < ((${p(day(f.to))}::date + 1)::timestamp AT TIME ZONE ${p(tz)})`);

  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

export async function listOrders(filters, { tz = teamTimezone(), limit = 100, offset = 0 } = {}) {
  await ensureInventorySchema();   // the list shows each line's SKU from the SKU master
  const sql = getPool();
  const main = orderFilters(filters, tz);
  const lim = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const off = Math.max(Number(offset) || 0, 0);
  const tabs = orderFilters(filters, tz, { withType: false });
  const chans = orderFilters(filters, tz, { withChannel: false });

  const [rows, total, tabCounts, views, chanCounts] = await Promise.all([
    sql.query(`SELECT ${ORDER_LIST_COLUMNS} ${ORDER_FROM} ${main.sql}
               ORDER BY ${{ ndr: 's.ndr_last_at DESC NULLS LAST,', rto_back: 's.rto_received_at DESC NULLS LAST,' }[filters.view] || ''}
                 coalesce(o.order_date, o.created_at) DESC, o.id DESC LIMIT ${lim} OFFSET ${off}`, main.params),
    sql.query(`SELECT count(*)::int AS n, coalesce(sum(o.order_value), 0)::numeric AS value,
                      count(*) FILTER (WHERE o.order_value IS NULL)::int AS no_value
               ${ORDER_FROM} ${main.sql}`, main.params),
    sql.query(`SELECT coalesce(o.dispatch_type, 'none') AS t, count(*)::int AS n ${ORDER_FROM} ${tabs.sql} GROUP BY 1`, tabs.params),
    sql.query(`SELECT ${Object.entries(LOGISTICS_VIEWS)
      .map(([k, v]) => `count(*) FILTER (WHERE ${v.where})::int AS ${k}`).join(', ')} ${ORDER_FROM}`),
    sql.query(`SELECT o.channel, count(*)::int AS n ${ORDER_FROM} ${chans.sql} GROUP BY o.channel`, chans.params),
  ]);

  const byType = Object.fromEntries(tabCounts.rows.map((r) => [r.t, r.n]));
  const byChannel = Object.fromEntries(chanCounts.rows.map((r) => [r.channel, r.n]));
  return {
    orders: rows.rows.map(toOrder),
    total: total.rows[0].n,
    totalValue: Number(total.rows[0].value),
    withoutValue: total.rows[0].no_value,
    typeCounts: byType,
    channelCounts: byChannel,
    allCount: Object.values(byType).reduce((a, b) => a + b, 0),
    // pending_dispatch: the old name of awaiting_dispatch, for links and pages that still read it.
    viewCounts: { ...views.rows[0], pending_dispatch: views.rows[0].awaiting_dispatch },
  };
}

/** The most orders one download holds. */
export const EXPORT_LIMIT = 5000;

/**
 * Every order under the list's filters (not one page), product-wise: one row per product line, with the order's
 * details (number, customer, ship-to address from the Shopify or Amazon file, payment, AWB) repeated on each of its
 * rows, so the sheet can be filtered, summed or pivoted by product. A line at quantity 0 (removed or refunded in
 * Shopify) is left out; an order with no line left still gets one row, product blank, so no order goes missing.
 * Returns { header, rows, orders, truncated }: rows are plain values, ready for CSV or Excel; orders counts orders.
 */
export async function exportOrders(filters, { tz = teamTimezone() } = {}) {
  await ensureInventorySchema();
  const main = orderFilters(filters, tz);
  const { rows } = await getPool().query(
    `SELECT o.id, o.channel, c.label AS channel_label, o.source_order_id, o.source_payload->'shopify'->>'name' AS display_number,
            coalesce(o.order_date, o.created_at) AS placed_at, o.dispatch_type, dd.name AS destination_name,
            o.order_status, o.payment_method, o.payment_status, o.order_value, o.currency,
            o.customer_name, o.customer_phone, o.customer_email,
            -- A JSON null (Shopify withheld the address) is no address: the next source is tried.
            coalesce(nullif(o.source_payload->'shopify'->'ship_to', 'null'::jsonb), nullif(o.source_payload->'amazon'->'ship_to', 'null'::jsonb)) AS ship_to,
            -- Pack size: master units in one listing ("Pack of 3" is 3), exactly as stock deduction counts them. Aliases oi / s are
            -- the ones LINE_UNITS_SQL reads (s shadows the shipment alias of ORDER_FROM inside this subquery).
            (SELECT json_agg(json_build_object('sku', coalesce(s.sku, oi.sku), 'name', coalesce(s.product_name, oi.title),
                      'variant', s.variant_name, 'listing', coalesce(oi.title, oi.retailer_product_name), 'pack', ${LINE_UNITS_SQL},
                      'quantity', oi.quantity, 'price', oi.item_price, 'discount', oi.promotion_discount) ORDER BY oi.id)
               FROM order_items oi LEFT JOIN skus s ON s.id = oi.sku_id WHERE oi.order_id = o.id AND oi.quantity > 0) AS lines,
            s.shipment_status, coalesce(cp.name, s.external_carrier) AS courier_name, s.tracking_id, s.dispatch_date
     ${ORDER_FROM} ${main.sql}
     ORDER BY coalesce(o.order_date, o.created_at) DESC, o.id DESC LIMIT ${EXPORT_LIMIT + 1}`, main.params);
  const label = (map, k) => (k ? map[k] || k : '');
  const num = (v) => (v === null || v === undefined || v === '' ? '' : Number(v));
  // The line's own value: its total before discount, less the discount (stored negative). Blank when the channel gave no price.
  const lineValue = (l) => (l.price === null || l.price === undefined ? '' : Math.round((Number(l.price) + Number(l.discount || 0)) * 100) / 100);
  const header = ['Order number', 'Order date', 'Channel', 'Dispatch type', 'Destination', 'Order status', 'Payment method', 'Payment status',
    'Order value (whole order)', 'Currency', 'Customer name', 'Customer phone', 'Customer email',
    'Ship-to name', 'Address line 1', 'Address line 2', 'City', 'State', 'Pincode', 'Country', 'Ship-to phone',
    'Line', 'SKU', 'Product', 'Variant', 'Listing name (as sold)', 'Pack size', 'Quantity', 'Total units', 'Line value',
    'Shipment status', 'Courier', 'AWB', 'Dispatch date', 'Briyo order id'];
  const orders = rows.slice(0, EXPORT_LIMIT);
  const out = [];
  for (const r of orders) {
    const to = r.ship_to || {};
    const head = [
      r.display_number || r.source_order_id || '', formatDateTime(r.placed_at), r.channel_label,
      label(DISPATCH_TYPE_LABELS, r.dispatch_type), r.destination_name || '', r.order_status || '',
      r.payment_method || '', r.payment_status || '', num(r.order_value), r.currency || '',
      r.customer_name || '', r.customer_phone || '', r.customer_email || '',
      to.name || '', to.address_1 || '', [to.address_2, to.address_3].filter(Boolean).join(', '), to.city || '', to.state || '',
      to.postal_code || '', to.country || '', to.phone || '',
    ];
    const tail = [r.shipment_status || '', r.courier_name || '', r.tracking_id || '', r.dispatch_date ? formatDateTime(r.dispatch_date) : '', r.id];
    const lines = r.lines || [];
    if (!lines.length) out.push([...head, '', '', '', '', '', '', '', '', '', ...tail]);
    // Pack size: "Pack of 2" for a listing of 2 units, so the base product name never hides a pack; Total units = quantity × pack.
    lines.forEach((l, i) => {
      const pack = Number(l.pack) || 1;
      out.push([...head, i + 1, l.sku || '', l.name || '', l.variant || '', l.listing || '', pack > 1 ? `Pack of ${pack}` : 'Single',
        Number(l.quantity), Number(l.quantity) * pack, lineValue(l), ...tail]);
    });
  }
  return { header, rows: out, orders: orders.length, truncated: rows.length > EXPORT_LIMIT };
}

/** Where invoices are billed from (our warehouse), for the accounts' report. MTR_BILL_FROM_CITY / _STATE override. */
const billFrom = () => ({ city: process.env.MTR_BILL_FROM_CITY || 'Vadodara', state: (process.env.MTR_BILL_FROM_STATE || 'GUJARAT').toUpperCase() });
const HOME_STATES = () => new Set([billFrom().state.toLowerCase(), 'gj']);
/** Website prices include GST at this rate (%): WEBSITE_GST_RATE, default 5. */
const websiteGstRate = () => { const r = Number(process.env.WEBSITE_GST_RATE); return Number.isFinite(r) && r >= 0 && r <= 28 ? r : 5; };

/** The accounts' tax report columns, spelled exactly as their sheet (Amazon's B2C MTR, plus Pack Size, status and courier). */
export const MTR_HEADER = ['Invoice Number', 'Invoice Date', 'Customer Name ', 'Transaction Type', 'Order Id', 'Shipment Id', 'Order Date',
  'Quantity', 'Item Description', 'Pack Size ', 'Total Qty', 'Hsn/sac', 'Sku', 'Bill From City', 'Bill From State', 'Ship To City', 'Ship To State',
  'Invoice Amount', 'Tax Exclusive Gross', 'Total Tax Amount', 'Cgst Tax', 'Sgst Tax', 'Igst Tax', 'Shipping Amount',
  'Shipping Amount Excl GST', 'Shipping GST', 'Item Promo Discount Basis', 'Shipment  status ', 'Courier'];

/**
 * The accounts' tax report (their MTR-format sheet): one row per product line of every order under the list's filters,
 * cancelled orders left out. Invoice Number = the website order number (Tally uses it). Amounts per line: Invoice Amount =
 * the line after its discount, which includes GST (website prices are GST-inclusive); Total Tax = Invoice Amount × rate ÷
 * (100 + rate), at websiteGstRate (5%), Tax Exclusive Gross = the difference. Shopify's own line tax is not used: it
 * carries the GST on shipping on the product lines (none of 31 sampled lines matched 5%). GST is CGST + SGST (half each) for a customer in the home state
 * (Gujarat), else IGST. Total Qty = quantity × pack size (Pack of 3 × 2 = 6). A bundle becomes one row per product
 * inside, its amount shared by the products' website prices. Shipping only on the order's first line, so it is never added up twice: the total, then without
 * GST and its GST. Invoice Number and Order Id without Shopify's "#" (4304), as in Tally. HSN from the product's
 * master SKU (Inventory). Invoice Date = the dispatch date, else the order date.
 */
export async function exportOrdersMtr(filters, { tz = teamTimezone() } = {}) {
  await ensureInventorySchema();
  const { ensureOrderFinancialSnapshotSchema } = await import('./order-financial-snapshots.js');   // taxes-included and shipping
  await ensureOrderFinancialSnapshotSchema();
  const main = orderFilters(filters, tz);
  // Left out: orders cancelled in Briyo, and orders cancelled in Shopify that Briyo still shows as open (an order
  // that already had an AWB keeps its status when Shopify cancels it: no sale happened, the payment was voided).
  const cancelled = `o.order_status <> 'cancelled' AND nullif(o.source_payload->'shopify'->>'cancelled_at', '') IS NULL
    AND NOT EXISTS (SELECT 1 FROM order_financial_snapshots fc WHERE fc.order_id = o.id AND fc.cancelled_at IS NOT NULL
                     AND fc.sequence = (SELECT max(f2.sequence) FROM order_financial_snapshots f2 WHERE f2.order_id = o.id))`;
  const where = main.sql ? `${main.sql} AND ${cancelled}` : `WHERE ${cancelled}`;
  const { rows } = await getPool().query(
    `SELECT o.id, o.source_order_id, o.source_payload->'shopify'->>'name' AS display_number, o.customer_name,
            coalesce(o.order_date, o.created_at) AS placed_at, s.dispatch_date, s.tracking_id, s.shipment_status,
            coalesce(cp.name, s.external_carrier) AS courier_name,
            coalesce(nullif(o.source_payload->'shopify'->'ship_to', 'null'::jsonb), nullif(o.source_payload->'amazon'->'ship_to', 'null'::jsonb)) AS ship_to,
            coalesce((SELECT f.current_shipping FROM order_financial_snapshots f WHERE f.order_id = o.id ORDER BY f.sequence DESC LIMIT 1),
                     nullif(o.source_payload->'shopify'->>'total_shipping', '')::numeric) AS shipping,
            coalesce((SELECT f.current_total_discounts FROM order_financial_snapshots f WHERE f.order_id = o.id ORDER BY f.sequence DESC LIMIT 1),
                     nullif(o.source_payload->'shopify'->>'total_discounts', '')::numeric) AS order_discounts,
            (SELECT json_agg(json_build_object('code', oi.sku, 'sku_id', oi.sku_id, 'title', coalesce(oi.title, oi.retailer_product_name, s.product_name), 'hsn', s.hsn_code,
                      'pack', ${LINE_UNITS_SQL}, 'quantity', oi.quantity, 'price', oi.item_price, 'discount', oi.promotion_discount) ORDER BY oi.id)
               FROM order_items oi LEFT JOIN skus s ON s.id = oi.sku_id WHERE oi.order_id = o.id AND oi.quantity > 0) AS lines
     ${ORDER_FROM} ${where}
     ORDER BY coalesce(o.order_date, o.created_at), o.id LIMIT ${EXPORT_LIMIT + 1}`, main.params);
  const r2 = (n) => Math.round(n * 100) / 100;
  const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
  const home = HOME_STATES();
  const rate = websiteGstRate();
  // Shipping, on the order's first line only: the total charged (GST included, like the products), then that amount
  // without GST and its GST at the same rate. Other lines: 0, 0, 0.
  const shipCols = (total) => {
    if (total === null || !total) return [0, 0, 0];
    const gst = r2(total * rate / (100 + rate));
    return [r2(total), r2(total - gst), gst];
  };
  const from = billFrom();
  const out = [];
  const orders = rows.slice(0, EXPORT_LIMIT);
  // Bundles: each product inside gets its own row (accounts book them item by item), with the bundle's amount shared in
  // proportion to the products' own website prices (Inventory → Website price; equally if any is missing).
  const bundleIds = [...new Set(orders.flatMap((r) => (r.lines || []).map((l) => Number(l.sku_id)).filter(Boolean)))];
  const contents = new Map();
  if (bundleIds.length) {
    const { rows: comps } = await getPool().query(
      `SELECT c.bundle_sku_id, c.quantity, s.sku, s.product_name, s.hsn_code, s.list_price, b.sku AS bundle_sku
         FROM sku_bundle_components c JOIN skus s ON s.id = c.component_sku_id JOIN skus b ON b.id = c.bundle_sku_id
        WHERE c.bundle_sku_id = ANY($1) ORDER BY c.bundle_sku_id, lower(s.sku)`, [bundleIds]);
    for (const c of comps) contents.set(Number(c.bundle_sku_id), [...(contents.get(Number(c.bundle_sku_id)) || []), c]);
  }
  /** Splits amount over weights, rounded to paise, the last part taking the rounding so the parts add up exactly. */
  const splitBy = (amount, weights) => {
    const total = weights.reduce((a, w) => a + w, 0);
    let left = r2(amount);
    return weights.map((w, k) => {
      if (k === weights.length - 1) return left;
      const v = r2(total > 0 ? amount * w / total : amount / weights.length);
      left = r2(left - v);
      return v;
    });
  };
  for (const r of orders) {
    const to = r.ship_to || {};
    // Tally keeps the website order number without Shopify's "#": 4304, not #4304.
    const number = String(r.display_number || r.source_order_id || '').replace(/^#/, '');
    const intra = home.has(String(to.state || '').trim().toLowerCase());
    // A discount on the whole order (e.g. the prepaid offer) is not on any line in Shopify's data: whatever the lines do
    // not already carry is spread over them by their value, the last line taking the rounding, so each line is what the
    // customer paid and the order adds up to Shopify's total.
    const lines = r.lines || [];
    const priced = lines.filter((l) => num(l.price) !== null);
    const base = priced.reduce((a, l) => a + num(l.price) + (num(l.discount) ?? 0), 0);
    const onLines = priced.reduce((a, l) => a - (num(l.discount) ?? 0), 0);
    const spread = r2(Math.max((num(r.order_discounts) ?? 0) - onLines, 0));
    const share = new Map();
    let given = 0;
    priced.forEach((l, k) => {
      const v = k === priced.length - 1 ? r2(spread - given) : r2(base > 0 ? spread * (num(l.price) + (num(l.discount) ?? 0)) / base : 0);
      given = r2(given + v);
      share.set(l, v);
    });
    let first = true;
    const row = ({ quantity, title, packLabel, totalQty, hsn, code, price, discount }) => {
      let invoice = null; let gross = null; let tax = 0;
      if (price !== null) {
        invoice = r2(price + discount);
        tax = r2(invoice * rate / (100 + rate));
        gross = r2(invoice - tax);
      }
      const cgst = intra ? r2(tax / 2) : 0;
      const sgst = intra ? r2(tax - cgst) : 0;
      out.push([number, formatDate(r.dispatch_date || r.placed_at), r.customer_name || '', 'Shipment', number, r.tracking_id || '',
        formatDate(r.placed_at), quantity, title || '', packLabel, totalQty, hsn || '', code || '',
        from.city, from.state, to.city || '', String(to.state || '').toUpperCase(),
        invoice ?? '', gross ?? '', price === null ? '' : r2(tax), price === null ? '' : cgst, price === null ? '' : sgst, price === null ? '' : (intra ? 0 : r2(tax)),
        ...shipCols(first ? num(r.shipping) : null), r2(discount), r.shipment_status || '', r.courier_name || '']);
      first = false;
    };
    lines.forEach((l) => {
      const price = num(l.price);
      const discount = r2((num(l.discount) ?? 0) - (share.get(l) || 0));
      const qty = Number(l.quantity);
      const pack = Number(l.pack) || 1;
      const inside = contents.get(Number(l.sku_id));
      if (!inside) {
        row({ quantity: qty, title: l.title, packLabel: pack > 1 ? `Pack of ${pack}` : 'Single', totalQty: qty * pack, hsn: l.hsn, code: l.code, price, discount });
        return;
      }
      // Weight = the product's website price × how many of it are in the bundle.
      const priced = inside.every((c) => num(c.list_price) > 0);
      const weights = inside.map((c) => (priced ? num(c.list_price) : 1) * Number(c.quantity));
      const prices = price === null ? inside.map(() => null) : splitBy(price, weights);
      const discounts = splitBy(discount, weights);
      inside.forEach((c, k) => {
        const n = qty * pack * Number(c.quantity);
        row({ quantity: n, title: `${c.product_name} (${l.title || c.bundle_sku})`, packLabel: 'Bundle', totalQty: n, hsn: c.hsn_code, code: c.sku, price: prices[k], discount: discounts[k] });
      });
    });
  }
  return { header: MTR_HEADER, rows: out, orders: orders.length, truncated: rows.length > EXPORT_LIMIT };
}

export async function getOrder(id) {
  const { rows } = await getPool().query(`SELECT ${ORDER_COLUMNS} ${ORDER_FROM} WHERE o.id = $1`, [id]);
  return toOrder(rows[0]) || null;
}

export async function orderShipments(orderId) {
  const { rows } = await getPool().query(
    `SELECT s.*, s.expected_delivery_date::text AS expected_delivery_date, coalesce(cp.name, s.external_carrier) AS courier_name,
            cp.tracking_url_template, cp.template_verified_at
     FROM order_shipments s LEFT JOIN courier_partners cp ON cp.id = s.courier_partner_id
     WHERE s.order_id = $1 ORDER BY s.id`, [orderId]);
  const { rows: [order] } = rows.length ? await getPool().query(
    `SELECT channel, order_status, source_payload->'shopify'->>'cancelled_at' AS shopify_cancelled_at FROM orders WHERE id = $1`, [orderId]) : { rows: [] };
  return rows.map((r) => ({ ...r, id: Number(r.id), order_id: Number(r.order_id), courier_check: courierCheckReason(r, order) }));
}

/** Every order travelling in a shipment: its lead order first, then the attached ones. */
export async function shipmentMembers(shipmentId, client = getPool()) {
  const { rows } = await client.query(
    `SELECT o.id, o.source_order_id, o.order_date, o.order_value, o.currency, o.order_status,
            CASE WHEN o.id = s.order_id THEN 'lead' ELSE 'member' END AS role, m.attached_at, m.attached_by
     FROM order_shipments s
     JOIN orders o ON o.id = s.order_id
        OR o.id IN (SELECT order_id FROM shipment_orders WHERE shipment_id = s.id AND detached_at IS NULL)
     LEFT JOIN shipment_orders m ON m.shipment_id = s.id AND m.order_id = o.id AND m.detached_at IS NULL
     WHERE s.id = $1
     ORDER BY (o.id = s.order_id) DESC, m.attached_at, o.id`, [shipmentId]);
  return rows.map((r) => ({ ...r, id: Number(r.id), order_value: r.order_value === null ? null : Number(r.order_value) }));
}

/** The shared shipment this order travels in, if it was attached to one. */
export async function sharedShipmentOf(orderId) {
  const { rows } = await getPool().query(
    `SELECT s.*, s.expected_delivery_date::text AS expected_delivery_date, coalesce(cp.name, s.external_carrier) AS courier_name,
            cp.tracking_url_template, cp.template_verified_at
     FROM shipment_orders m JOIN order_shipments s ON s.id = m.shipment_id
     LEFT JOIN courier_partners cp ON cp.id = s.courier_partner_id
     WHERE m.order_id = $1 AND m.detached_at IS NULL`, [orderId]);
  return rows[0] ? { ...rows[0], id: Number(rows[0].id), order_id: Number(rows[0].order_id) } : null;
}

/**
 * Orders that could join a shipment: same channel, dispatch type and
 * destination as its lead order, not in another shared shipment, and not
 * already being shipped on their own (their own shipment is still blank).
 */
export async function attachableOrders(shipmentId, { q = '' } = {}) {
  const { rows } = await getPool().query(
    `SELECT o.id, o.source_order_id, o.order_date, o.order_value, o.currency, o.order_status
     FROM order_shipments s JOIN orders lead ON lead.id = s.order_id
     JOIN orders o ON o.channel = lead.channel AND o.dispatch_type IS NOT DISTINCT FROM lead.dispatch_type
                  AND o.destination_id IS NOT DISTINCT FROM lead.destination_id AND o.id <> lead.id
     WHERE s.id = $1 AND o.order_status NOT IN ('cancelled')
       AND NOT EXISTS (SELECT 1 FROM shipment_orders m WHERE m.order_id = o.id AND m.detached_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM order_shipments x WHERE x.order_id = o.id
                       AND (x.courier_partner_id IS NOT NULL OR coalesce(x.tracking_id, '') <> '' OR x.shipment_status <> 'not_ready'))
       AND ($2 = '' OR o.source_order_id ILIKE '%' || $2 || '%')
     ORDER BY coalesce(o.order_date, o.created_at) DESC LIMIT 50`, [shipmentId, String(q || '').trim()]);
  return rows.map((r) => ({ ...r, id: Number(r.id), order_value: r.order_value === null ? null : Number(r.order_value) }));
}

export async function orderItems(orderId) {
  const { rows } = await getPool().query(
    `SELECT oi.id, oi.source_line_item_id, oi.sku, oi.title, oi.quantity, oi.item_price, oi.item_tax, oi.price_excl_tax,
            oi.promotion_discount, oi.promotion_id, oi.shipping_price, oi.shipping_tax,
            oi.sku_id, oi.asin, oi.amazon_listing_id, oi.amazon_product_id, oi.retailer_product_name, oi.retailer_product_code,
            s.sku AS canonical_sku, s.product_name AS canonical_product,
            ${LINE_UNITS_SQL} AS units_per_listing,
            oi.matched_units_per_listing, oi.matched_by, oi.matched_at, oi.match_reason,
            -- A website line imported with no product code: the only kind a person can match by hand (matchImportedLine).
            (o.channel = 'website' AND o.source <> 'manual' AND coalesce(oi.sku, '') = '') AS codeless_import
     FROM order_items oi JOIN orders o ON o.id = oi.order_id LEFT JOIN skus s ON s.id = oi.sku_id
     WHERE oi.order_id = $1 ORDER BY oi.id`, [orderId]);
  const num = (v) => (v === null ? null : Number(v));
  return rows.map((r) => ({ ...r, id: Number(r.id), item_price: num(r.item_price), item_tax: num(r.item_tax),
    price_excl_tax: num(r.price_excl_tax), promotion_discount: num(r.promotion_discount),
    shipping_price: num(r.shipping_price), shipping_tax: num(r.shipping_tax),
    // A hand-entered line not yet matched to a Briyo product: it holds back stock reservation and dispatch until matched.
    needs_review: r.source_line_item_id.startsWith(MANUAL_UNMATCHED) && r.sku_id === null }));
}

// ---------------------------------------------------------------- manual order lines
/**
 * Products on a hand-entered order: a master SKU and a quantity in master units
 * (the line's code is the master's own code, so no platform multiplier applies).
 * Only orders typed in by hand (source 'manual') take them — imported orders get
 * their lines from the import — and not Amazon ones: the Amazon report adds the
 * real lines to a hand-entered Amazon order of the same number, which would count
 * the stock twice. Lines are fixed once the order's stock is reserved or its
 * parcel has left (a dispatched order is history).
 */
const MANUAL_LINE = 'manual:';
/**
 * A retailer line not yet matched to a Briyo product (the retailer's name/code is all that is known). It has no
 * sku_id, so the shipment stock check treats it as unmapped: nothing is reserved or dispatched until a person
 * matches it to a product here. Never matched automatically, and no SKU is ever created for it.
 */
const MANUAL_UNMATCHED = 'manual:review:';
// The line's total for all its units (price × quantity), as order_items.item_price is everywhere (Amazon item-price,
// Shopify line total). It never changes the order's value, which is the order's own field, as on every manual order.
const lineAmount = (v) => {
  const s = String(v ?? '').trim().replace(/[₹,\s]/g, '');
  if (!s) return null;
  if (!/^\d+(\.\d{1,2})?$/.test(s) || s.split('.')[0].length > 10) throw bad('Line total must be an amount like 1200 or 1199.50 (the whole line, not a unit price).');
  return Number(s);
};
/**
 * Saved retailer matches live in the platform-SKU mappings (lib/inventory.js), under the platform the order's retailer
 * destination names (e.g. Medkart → "medkart"). The key is the retailer's code; only when the code is blank, the
 * retailer's product name (key "name:" + the name, lower-case, spaces collapsed). Exact keys only — a similar name is
 * never a match — and a key mapped to more than one product is ambiguous and never used.
 */
const nameKey = (name) => `name:${String(name).trim().toLowerCase().replace(/\s+/g, ' ')}`;
const retailerKey = (code, name) => (code ? String(code).trim() : name ? nameKey(name) : null);
async function retailerPlatform(client, orderId) {
  const { rows } = await client.query(
    `SELECT d.sku_platform FROM orders o JOIN dispatch_destinations d ON d.id = o.destination_id AND d.dispatch_type = 'retailer'
     JOIN sku_platforms p ON p.key = d.sku_platform AND p.active
     WHERE o.id = $1 AND NOT EXISTS (SELECT 1 FROM sales_channels c WHERE c.key = d.sku_platform)
       AND NOT EXISTS (SELECT 1 FROM dispatch_destinations d2 WHERE d2.sku_platform = d.sku_platform AND d2.id <> d.id)`, [orderId]);
  return rows[0]?.sku_platform || null;
}
async function savedRetailerMatch(client, platform, code, name) {
  const key = retailerKey(code, name);
  if (!platform || !key) return null;
  const { rows } = await client.query(
    `SELECT m.sku_id, min(m.platform_sku) AS saved_key, s.sku, s.active FROM sku_platform_mappings m JOIN skus s ON s.id = m.sku_id
     WHERE m.platform = $1 AND lower(m.platform_sku) = lower($2) GROUP BY m.sku_id, s.sku, s.active`, [platform, key]);
  if (rows.length > 1) return { ambiguous: true, key };
  if (!rows.length || !rows[0].active) return null;
  return { skuId: rows[0].sku_id, sku: rows[0].sku, key: rows[0].saved_key };   // the saved match it used, as saved
}

/** The retailer's fields of a line, validated (both optional; the code may be blank). */
const retailerFields = (input) => {
  const f = retailerFieldsRaw(input);
  if (f.retailer_product_code && /^name:/i.test(f.retailer_product_code)) throw bad('A retailer code cannot start with "name:".');
  return f;
};
const retailerFieldsRaw = (input) => ({
  retailer_product_name: input?.retailer_product_name === undefined ? undefined : (String(input.retailer_product_name ?? '').trim().slice(0, 300) || null),
  retailer_product_code: input?.retailer_product_code === undefined ? undefined : (String(input.retailer_product_code ?? '').trim().slice(0, 120) || null),
});
const lineQuantity = (v) => {
  const s = String(v ?? '').trim();
  if (!/^\d+$/.test(s) || Number(s) < 1) throw bad('Quantity must be a whole number of at least 1.');
  if (Number(s) > 100000) throw bad('Quantity is too large.');
  return Number(s);
};

/** Amazon's own order number: 3-7-7 digits. */
export const isAmazonOrderId = (v) => /^\d{3}-\d{7}-\d{7}$/.test(String(v || '').trim());
/**
 * An order straight from Amazon (Amazon channel, a real Amazon order number) can be shipped and dispatched without an
 * AWB: Amazon tracks its own parcels. Every other order — an FBA transfer included — still needs one.
 */
export const awbOptional = (channel, number) => channel === 'amazon' && isAmazonOrderId(number);
/** The same rule for a whole shipment: every order travelling in it must be one. */
export async function shipmentAwbOptional(client, shipmentId) {
  const { rows } = await client.query(
    `SELECT o.channel, o.source_order_id FROM order_shipments s JOIN orders o ON o.id = s.order_id WHERE s.id = $1
     UNION ALL
     SELECT o.channel, o.source_order_id FROM shipment_orders m JOIN orders o ON o.id = m.order_id WHERE m.shipment_id = $1 AND m.detached_at IS NULL`, [shipmentId]);
  return rows.length > 0 && rows.every((r) => awbOptional(r.channel, r.source_order_id));
}

async function manualLinesOrder(client, orderId) {
  const { rows } = await client.query('SELECT id, channel, source, source_order_id, order_status, po_stage FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
  const o = rows[0];
  if (!o) throw bad('No such order.', 404);
  // A customer PO's products are recorded by the warehouse while it packs; after that they are checked and locked.
  if (o.po_stage && o.po_stage !== 'packing') throw bad(poStageMessage(o.po_stage, 'its products can no longer change'), 409, { poStage: o.po_stage });
  if (o.source !== 'manual') throw bad('Products on imported orders come from the import. Only orders entered by hand take products here.', 409);
  // A real Amazon order (403-6620554-6141152) gets its products from the Amazon sync/report, which would add them a
  // second time. Anything else on the Amazon channel (an FBA stock transfer such as FBA15MSVQLSF) never comes from
  // Amazon's order feed, so its products are entered here.
  if (o.channel === 'amazon' && isAmazonOrderId(o.source_order_id)) throw bad('Amazon order products come from the Amazon order sync or report import, which would add them a second time.', 409);
  if (o.order_status === 'cancelled') throw bad('This order is cancelled.', 409);
  const { rows: locked } = await client.query(
    `SELECT 1 FROM order_shipments x LEFT JOIN shipment_orders so ON so.shipment_id = x.id AND so.detached_at IS NULL
     WHERE (x.order_id = $1 OR so.order_id = $1)
       AND (x.shipment_status = ANY($2)
            OR EXISTS (SELECT 1 FROM inventory_reservations r WHERE r.shipment_id = x.id AND r.status = 'active')
            OR EXISTS (SELECT 1 FROM inventory_movements m WHERE m.shipment_id = x.id))
     LIMIT 1`, [orderId, [...SHIPPED]]);
  if (locked.length) throw bad('Stock is already reserved for this order or its parcel has left, so its products cannot change. Release the reservation first.', 409, { needsStock: true });
  return o;
}

/** Active master SKUs, for picking products on a hand-entered order. */
export async function manualLineSkuOptions() {
  await ensureInventorySchema();
  const { rows } = await getPool().query(
    'SELECT id, sku, product_name, variant_name FROM skus WHERE active ORDER BY sku');
  return rows;
}

export async function addManualOrderLine(orderId, input, { actor } = {}) {
  await ensureInventorySchema();
  const skuId = /^\d+$/.test(String(input?.sku_id ?? '')) ? Number(input.sku_id) : null;
  const quantity = lineQuantity(input?.quantity);
  const amount = lineAmount(input?.item_price);
  const rf = retailerFields(input);
  if (!skuId) {
    // Not matched yet: kept with the retailer's description, flagged for review, and it takes no stock.
    if (input?.unmatched !== true) throw bad('Choose the product (master SKU), or add it as "not matched yet" with the retailer\'s product name.');
    if (!rf.retailer_product_name) throw bad('Enter the retailer\'s product name for a line that is not matched yet.');
    return inTransaction(async (client) => {
      await manualLinesOrder(client, orderId);
      // A match someone confirmed earlier for this retailer's code (or, with no code, its exact name) is used now;
      // anything else — no match, or an ambiguous one — stays "not matched yet" and takes no stock.
      const saved = await savedRetailerMatch(client, await retailerPlatform(client, orderId), rf.retailer_product_code, rf.retailer_product_name);
      let use = saved && !saved.ambiguous ? saved : null;
      if (use) {
        const { rows: dup } = await client.query('SELECT 1 FROM order_items WHERE order_id = $1 AND sku_id = $2 LIMIT 1', [orderId, use.skuId]);
        if (dup.length) throw bad(`This retailer product is saved as ${use.sku}, which is already on this order. Change that line's quantity instead.`, 409, { conflict: true });
      }
      const { rows } = await client.query(
        `INSERT INTO order_items (order_id, source_line_item_id, sku, title, quantity, item_price, sku_id, retailer_product_name, retailer_product_code)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $4, $8) RETURNING id`,
        [orderId, `${MANUAL_UNMATCHED}${crypto.randomUUID()}`, use?.sku ?? null, rf.retailer_product_name, quantity, amount, use?.skuId ?? null, rf.retailer_product_code]);
      await logEvent(client, orderId, 'item_added', actor, { retailer_product: rf.retailer_product_name, retailer_code: rf.retailer_product_code, quantity,
        ...(use ? { sku: use.sku, saved_match: use.key } : { needs_review: true, ambiguous_match: saved?.ambiguous || undefined }) });
      return { itemId: Number(rows[0].id), needsReview: !use, savedMatch: use ? use.sku : null, ambiguous: Boolean(saved?.ambiguous) };
    });
  }
  return inTransaction(async (client) => {
    await manualLinesOrder(client, orderId);
    return addSkuLineTx(client, orderId, { skuId, quantity, amount, rf }, actor);
  });
}

/**
 * One product line (a master SKU and a quantity in its units) on a hand-entered order, inside the caller's
 * transaction, after manualLinesOrder has locked and checked the order. Shared by the drawer's Add product and by
 * New Shipment's product rows, so both obey one rulebook.
 */
async function addSkuLineTx(client, orderId, { skuId, quantity, amount = null, rf = {} }, actor) {
  const { rows: sk } = await client.query('SELECT id, sku, product_name, variant_name, active FROM skus WHERE id = $1', [skuId]);
  if (!sk.length) throw bad('No such master SKU.', 404);
  if (!sk[0].active) throw bad(`${sk[0].sku} is inactive. Choose an active product.`);
  const title = [sk[0].product_name, sk[0].variant_name].filter(Boolean).join(' — ').slice(0, 500);
  // One line per product: adding a product already on the order is refused, never silently merged.
  const { rows: dup } = await client.query('SELECT 1 FROM order_items WHERE order_id = $1 AND sku_id = $2 LIMIT 1', [orderId, skuId]);
  if (dup.length) throw bad(`${sk[0].sku} is already on this order. Change its quantity instead.`, 409, { conflict: true });
  const { rows } = await client.query(
    `INSERT INTO order_items (order_id, source_line_item_id, sku, title, quantity, sku_id, item_price, retailer_product_name, retailer_product_code)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (order_id, source_line_item_id) DO NOTHING RETURNING id`,
    [orderId, `${MANUAL_LINE}${skuId}`, sk[0].sku, title, quantity, skuId, amount, rf.retailer_product_name ?? null, rf.retailer_product_code ?? null]);
  if (!rows.length) throw bad(`${sk[0].sku} is already on this order. Change its quantity instead.`, 409, { conflict: true });
  await logEvent(client, orderId, 'item_added', actor, { sku: sk[0].sku, quantity, retailer_product: rf.retailer_product_name || undefined, retailer_code: rf.retailer_product_code || undefined });
  return { itemId: Number(rows[0].id) };
}

/**
 * New Shipment's product rows, validated before anything is written: a master SKU and a whole quantity each, at
 * most 50, and each product at most once per order (two rows of one product on one order are refused, never
 * merged). `order` is an order number of this parcel; blank means its main order.
 */
const MAX_SHIPMENT_LINES = 50;
function shipmentLinesInput(raw, numbers) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw bad('Products must be a list.');
  if (raw.length > MAX_SHIPMENT_LINES) throw bad(`Up to ${MAX_SHIPMENT_LINES} product lines can go in one shipment.`);
  const known = new Map(numbers.filter(Boolean).map((n) => [n.toLowerCase(), n]));
  const seen = new Set();
  return raw.map((l, i) => {
    const skuId = /^\d+$/.test(String(l?.sku_id ?? '')) ? Number(l.sku_id) : null;
    if (!skuId) throw bad(`Product line ${i + 1}: choose the product.`, 400, { line: i });
    let quantity;
    try { quantity = lineQuantity(l?.quantity); } catch (err) { throw bad(`Product line ${i + 1}: ${err.message}`, 400, { line: i }); }
    const num = text(l?.order, 100);
    const order = num ? known.get(num.toLowerCase()) : numbers[0];
    if (!order) throw bad(`Product line ${i + 1}: order ${num} is not one of this shipment's orders.`, 400, { line: i });
    const k = `${order.toLowerCase()}|${skuId}`;
    if (seen.has(k)) throw bad(`Product line ${i + 1}: this product is already listed for order ${order}. Put the whole quantity on one line.`, 400, { line: i });
    seen.add(k);
    return { skuId, quantity, order };
  });
}

async function manualLine(client, orderId, itemId) {
  const { rows } = await client.query(
    `SELECT id, sku, sku_id, quantity, item_price, retailer_product_name, retailer_product_code, source_line_item_id
     FROM order_items WHERE id = $1 AND order_id = $2 FOR UPDATE`, [itemId, orderId]);
  if (!rows[0]) throw bad('No such product line.', 404);
  if (!rows[0].source_line_item_id.startsWith(MANUAL_LINE)) throw bad('This line came from an import and cannot be changed here.', 409);
  return rows[0];
}

export async function updateManualOrderLine(orderId, itemId, input, { actor } = {}) {
  await ensureInventorySchema();
  // Each field changes only when sent: quantity, line amount, the retailer's name and code.
  const f = {};
  if (input?.quantity !== undefined) f.quantity = lineQuantity(input.quantity);
  if (input?.item_price !== undefined) f.item_price = lineAmount(input.item_price);
  for (const [k, v] of Object.entries(retailerFields(input))) if (v !== undefined) f[k] = v;
  if (input?.sku_id !== undefined) throw bad('Use "Match product" to link a line to a Briyo product.');
  return inTransaction(async (client) => {
    await manualLinesOrder(client, orderId);
    const line = await manualLine(client, orderId, itemId);
    if (line.source_line_item_id.startsWith(MANUAL_UNMATCHED) && f.retailer_product_name === null) throw bad('A line that is not matched yet needs the retailer\'s product name.');
    const changes = {};
    for (const [k, v] of Object.entries(f)) {
      const was = line[k] === null || line[k] === undefined ? null : (k === 'item_price' ? Number(line[k]) : line[k]);
      if (was !== v) changes[k] = { from: was, to: v };
    }
    if (!Object.keys(changes).length) return { changed: false };
    const keys = Object.keys(changes);
    await client.query(`UPDATE order_items SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`, [itemId, ...keys.map((k) => f[k])]);
    if (changes.quantity && keys.length === 1) await logEvent(client, orderId, 'item_quantity_changed', actor, { sku: line.sku, from: line.quantity, to: f.quantity });
    else await logEvent(client, orderId, 'item_updated', actor, { sku: line.sku || undefined, retailer_product: line.retailer_product_name || undefined, changes });
    return { changed: true };
  });
}

/**
 * Matches a "not matched yet" retailer line to a Briyo product, chosen by a person. Only then can its stock be
 * reserved and dispatched (through the shipment, as every order). One line per product on an order.
 */
export async function matchManualOrderLine(orderId, itemId, input, { actor } = {}) {
  await ensureInventorySchema();
  const skuId = /^\d+$/.test(String(input?.sku_id ?? '')) ? Number(input.sku_id) : null;
  if (!skuId) throw bad('Choose the Briyo product this line is.');
  return inTransaction(async (client) => {
    await manualLinesOrder(client, orderId);
    const line = await manualLine(client, orderId, itemId);
    if (!line.source_line_item_id.startsWith(MANUAL_UNMATCHED)) throw bad('Only a line that is not matched yet can be matched here.', 409);
    if (line.sku_id === skuId && input?.remember !== true) return { changed: false };
    const { rows: sk } = await client.query('SELECT id, sku, product_name, variant_name, active FROM skus WHERE id = $1', [skuId]);
    if (!sk.length) throw bad('No such master SKU.', 404);
    if (!sk[0].active) throw bad(`${sk[0].sku} is inactive. Choose an active product.`);
    const { rows: dup } = await client.query('SELECT 1 FROM order_items WHERE order_id = $1 AND sku_id = $2 AND id <> $3 LIMIT 1', [orderId, skuId, itemId]);
    if (dup.length) throw bad(`${sk[0].sku} is already on this order. Add this quantity to that line and remove this one instead.`, 409, { conflict: true });
    await client.query('UPDATE order_items SET sku_id = $2, sku = $3, updated_at = now() WHERE id = $1', [itemId, skuId, sk[0].sku]);
    // Remembered only when the person asks: saved under the retailer's code, or (no code) its exact name, in the
    // retailer's product-code list. A key already saved to another product is refused (never made ambiguous silently).
    let remembered = null;
    if (input?.remember === true) {
      const platform = await retailerPlatform(client, orderId);
      if (!platform) throw bad('This order\'s destination has no product-code list, so the match cannot be saved for later orders. An admin links one under Logistics → Destinations.', 400);
      const key = retailerKey(line.retailer_product_code, line.retailer_product_name);
      if (!key) throw bad('The line has no retailer code or name to remember.');
      if (key.length > 80) throw bad('The retailer\'s product name is too long to remember (80 characters). Ask for their product code instead.');
      const r = await addMappingsTx(client, skuId, platform, [key], { actor, source: 'retailer_order', fromOrder: true });
      remembered = { platform, key, added: r.added.length > 0 };
    }
    await logEvent(client, orderId, 'item_matched', actor, { retailer_product: line.retailer_product_name, retailer_code: line.retailer_product_code,
      from_sku: line.sku || undefined, sku: sk[0].sku, quantity: line.quantity, remembered: remembered || undefined });
    return { changed: true, remembered };
  });
}

// ---------------------------------------------------------------- code-less website lines, matched by hand
/**
 * A Shopify (website) order line can arrive with no product code at all — a free sample, a variant Shopify has no
 * SKU for. Mapping cannot reach it (mappings are by code), so it would block its parcel for ever. An Inventory
 * manager may match such a line, and only such a line, to an active, stock-tracked master SKU, saying how many
 * master units one listing is and why. Rules:
 *   - website orders that came from an import, not cancelled; the line has no code and no product link;
 *   - never once stock is reserved for, or has left with, a parcel carrying the order (own or shared) — the same
 *     guard as hand-entered products; unmatching too;
 *   - one transaction: the order, then the line, then every shipment carrying the order, are locked — the order a
 *     Shopify sync page uses (lines, then external shipments), and order-before-shipment like dispatch; neither
 *     dispatch nor reservation locks lines, so a reservation or dispatch either sees the match or waits for it;
 *   - the units are read through LINE_UNITS_SQL like every other line (list, drawer, needs, reservation, dispatch);
 *   - a Shopify re-sync keeps the match while the line stays code-less; when Shopify sends a code, normal code
 *     resolution takes over and the sync records that (shopify-orders.js applyPage);
 *   - every match and unmatch is an order event and an inventory audit row with the old and new values.
 */
const MATCH_REASON_MIN = 3;
const MATCH_REASON_MAX = 300;
const MATCHED_FIELDS = ['sku_id', 'matched_units_per_listing', 'matched_by', 'matched_at', 'match_reason'];

function matchInput(input) {
  const skuId = /^\d+$/.test(String(input?.sku_id ?? '')) ? Number(input.sku_id) : null;
  if (!skuId) throw bad('Choose the Briyo product this line is.', 400, { field: 'sku_id' });
  const u = String(input?.units_per_listing ?? '').trim();
  if (!/^\d+$/.test(u) || Number(u) < 1 || Number(u) > 1000) throw bad('Units per listing must be a whole number from 1 to 1000.', 400, { field: 'units_per_listing' });
  const reason = String(input?.reason ?? '').replace(/\s+/g, ' ').trim();
  if (reason.length < MATCH_REASON_MIN) throw bad('Say why this line is this product (at least 3 characters).', 400, { field: 'reason' });
  if (reason.length > MATCH_REASON_MAX) throw bad(`The reason is too long (${MATCH_REASON_MAX} characters at most).`, 400, { field: 'reason' });
  return { skuId, units: Number(u), reason };
}

/**
 * Locks the order, the line and every shipment carrying the order, in that order, and checks the line can be
 * changed by hand. Returns the order and the line. Refuses once stock is reserved or has left.
 * The line comes before the shipments because a Shopify sync page locks lines and then the order's external
 * (Buy with Amazon) shipments: the other way round, a match and a sync on the same order could deadlock.
 * The order is locked FOR NO KEY UPDATE, not lockOrders' FOR UPDATE: it still waits for, and holds off, every path
 * that locks or updates the order row, but lets a foreign-key check (FOR KEY SHARE) through. A sync page that holds
 * this line and then writes a row referencing the order (event, snapshot, external shipment), or a shared parcel's
 * dispatch that writes a stock movement for this member order while holding the parcel, would otherwise wait on this
 * lock while this waits on them.
 */
async function lockCodelessLine(client, itemId) {
  const id = /^\d+$/.test(String(itemId ?? '')) ? Number(itemId) : null;
  const { rows: [ref] } = id ? await client.query('SELECT order_id FROM order_items WHERE id = $1', [id]) : { rows: [] };
  if (!ref) throw bad('No such order line.', 404);
  const orderId = Number(ref.order_id);
  const { rows: [o] } = await client.query(
    'SELECT id, channel, source, source_order_id, order_status FROM orders WHERE id = $1 FOR NO KEY UPDATE', [orderId]);
  if (!o) throw bad('No such order.', 404);
  if (o.channel !== 'website' || o.source === 'manual') throw bad('Only lines of imported website orders can be matched here.', 409);
  if (o.order_status === 'cancelled') throw bad('This order is cancelled.', 409);
  const { rows: [line] } = await client.query(
    `SELECT id, order_id, sku, sku_id, title, quantity, ${MATCHED_FIELDS.slice(1).join(', ')} FROM order_items WHERE id = $1 AND order_id = $2 FOR UPDATE`, [id, orderId]);
  if (!line) throw bad('No such order line.', 404);
  const { rows: ships } = await client.query(
    `SELECT x.id, x.shipment_status FROM order_shipments x
     WHERE x.order_id = $1 OR EXISTS (SELECT 1 FROM shipment_orders so WHERE so.shipment_id = x.id AND so.order_id = $1 AND so.detached_at IS NULL)
     ORDER BY x.id FOR UPDATE OF x`, [orderId]);
  const shipIds = ships.map((x) => Number(x.id));
  const { rows: held } = await client.query(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM inventory_reservations r WHERE r.shipment_id = ANY($1) AND r.status = 'active')
       OR EXISTS (SELECT 1 FROM inventory_movements m WHERE m.shipment_id = ANY($1) OR (m.order_id = $2 AND m.movement_type = 'shipment_dispatched'))`,
    [shipIds, orderId]);
  if (held.length || ships.some((x) => SHIPPED.has(x.shipment_status))) {
    throw bad('Stock is already reserved for this order or its parcel has left, so its products cannot change. Release the reservation first.', 409, { needsStock: true });
  }
  if (String(line.sku ?? '').trim() !== '') throw bad(`This line has the product code ${line.sku}. Map that code in Inventory → Unmapped SKUs instead.`, 409);
  return { o, line };
}

export async function matchImportedLine(itemId, input, { actor } = {}) {
  const f = matchInput(input);
  await ensureInventorySchema();
  return inTransaction(async (client) => {
    const { o, line } = await lockCodelessLine(client, itemId);
    if (line.sku_id !== null) throw bad('This line is already matched to a product. Unmatch it first to choose another.', 409, { conflict: true });
    const { rows: [sk] } = await client.query('SELECT id, sku, product_name, variant_name, active, track_inventory FROM skus WHERE id = $1', [f.skuId]);
    if (!sk) throw bad('No such master SKU.', 404);
    if (!sk.active) throw bad(`${sk.sku} is inactive. Choose an active product.`, 400, { field: 'sku_id' });
    if (sk.track_inventory === false) throw bad(`${sk.sku} is not stock-tracked, so matching would not move any stock. Choose a stock-tracked product.`, 400, { field: 'sku_id' });
    await client.query(
      `UPDATE order_items SET sku_id = $2, matched_units_per_listing = $3, matched_by = $4, matched_at = now(), match_reason = $5, updated_at = now()
       WHERE id = $1`, [line.id, sk.id, f.units, actor, f.reason]);
    const change = { line_id: Number(line.id), title: line.title, quantity: line.quantity, sku: sk.sku, units_per_listing: f.units, reason: f.reason,
      from: { sku_id: null, units_per_listing: null }, to: { sku_id: sk.id, units_per_listing: f.units } };
    await logEvent(client, o.id, 'item_matched_manually', actor, change);
    await audit(client, 'order_line_matched', { actor, skuId: sk.id, metadata: { order_id: Number(o.id), order: o.source_order_id, ...change } });
    await client.query('UPDATE orders SET updated_at = now(), updated_by = $2 WHERE id = $1', [o.id, actor]);
    return { changed: true, sku: sk.sku, units_per_listing: f.units };
  });
}

export async function unmatchImportedLine(itemId, input, { actor } = {}) {
  const reason = String(input?.reason ?? '').replace(/\s+/g, ' ').trim();
  if (reason.length < MATCH_REASON_MIN) throw bad('Say why this match is being removed (at least 3 characters).', 400, { field: 'reason' });
  if (reason.length > MATCH_REASON_MAX) throw bad(`The reason is too long (${MATCH_REASON_MAX} characters at most).`, 400, { field: 'reason' });
  await ensureInventorySchema();
  return inTransaction(async (client) => {
    const { o, line } = await lockCodelessLine(client, itemId);
    if (line.matched_units_per_listing === null) throw bad('This line was not matched by hand, so there is nothing to unmatch.', 409);
    const { rows: [sk] } = await client.query('SELECT sku FROM skus WHERE id = $1', [line.sku_id]);
    await client.query(
      `UPDATE order_items SET sku_id = NULL, matched_units_per_listing = NULL, matched_by = NULL, matched_at = NULL, match_reason = NULL, updated_at = now()
       WHERE id = $1`, [line.id]);
    const change = { line_id: Number(line.id), title: line.title, quantity: line.quantity, sku: sk?.sku, reason,
      from: { sku_id: line.sku_id, units_per_listing: line.matched_units_per_listing, matched_by: line.matched_by, match_reason: line.match_reason },
      to: { sku_id: null, units_per_listing: null } };
    await logEvent(client, o.id, 'item_unmatched_manually', actor, change);
    await audit(client, 'order_line_unmatched', { actor, skuId: line.sku_id, metadata: { order_id: Number(o.id), order: o.source_order_id, ...change } });
    await client.query('UPDATE orders SET updated_at = now(), updated_by = $2 WHERE id = $1', [o.id, actor]);
    return { changed: true };
  });
}

export async function removeManualOrderLine(orderId, itemId, { actor } = {}) {
  await ensureInventorySchema();
  return inTransaction(async (client) => {
    await manualLinesOrder(client, orderId);
    const line = await manualLine(client, orderId, itemId);
    await client.query('DELETE FROM order_items WHERE id = $1', [itemId]);
    await logEvent(client, orderId, 'item_removed', actor, { sku: line.sku, quantity: line.quantity, retailer_product: line.retailer_product_name || undefined });
    return { removed: true };
  });
}

export async function orderDocuments(orderId) {
  const { rows } = await getPool().query(
    `SELECT id, order_id, document_type, original_filename, mime_type, file_size,
            uploaded_by, uploaded_at, removed_at, removed_by
     FROM order_documents WHERE order_id = $1 ORDER BY uploaded_at DESC, id DESC`, [orderId]);
  return rows.map((r) => ({ ...r, id: Number(r.id), order_id: Number(r.order_id) }));
}

export async function getDocument(orderId, docId) {
  const { rows } = await getPool().query(
    // A removed document stays in the record (who, when) but is no longer served.
    'SELECT * FROM order_documents WHERE order_id = $1 AND id = $2 AND removed_at IS NULL', [orderId, docId]);
  return rows[0] || null;
}

export async function orderEvents(orderId) {
  const { rows } = await getPool().query(
    `SELECT id, event_type, actor, at, metadata FROM order_events
     WHERE order_id = $1 ORDER BY at DESC, id DESC`, [orderId]);
  return rows.map((r) => ({ ...r, id: Number(r.id) }));
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export const bad = (message, status = 400, extra = {}) => Object.assign(new Error(message), { status, ...extra });

const text = (v, max = 200) => {
  if (v === undefined) return undefined;
  const s = String(v ?? '').trim();
  return s ? s.slice(0, max) : null;
};

/** Optional money: blank means unknown (null), anything else must be a number ≥ 0. */
function parseMoney(v) {
  if (v === undefined) return undefined;
  if (v === null || String(v).trim() === '') return null;
  const n = Number(String(v).replace(/[₹,\s]/g, ''));
  if (!Number.isFinite(n) || n < 0) throw bad('Order value must be a number, 0 or more.');
  return Math.round(n * 100) / 100;
}

/**
 * A moment in time. Accepts an ISO string with Z or an offset, or a wall-clock
 * "YYYY-MM-DDTHH:mm" which is read in the team's timezone — so the browser's
 * own clock setting never shifts an order date.
 */
function parseTime(v, label) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const s = String(v).trim();
  const zoned = zonedToUtc(s);
  if (zoned) return zoned;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    throw bad(`${label} must be a date and time.`);
  }
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) throw bad(`${label} is not a valid date.`);
  return d.toISOString();
}

/**
 * An order date, strictly. Accepts the form's IST wall clock "YYYY-MM-DDTHH:mm[:ss]" (read in the team's
 * timezone, as parseTime does) or an absolute ISO time with Z or an offset. Unlike parseTime it never rolls an
 * impossible value over (31-02, month 13, hour 24/25, minute 60 are refused, not turned into another date).
 * Blank or whitespace-only means "no date" (null); undefined means "not sent".
 */
const ORDER_DATE_SHAPE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2})?$/i;
const daysIn = (y, m) => [31, (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
const missingOrderDate = (orderNo) => bad(`Enter the order date for order ${orderNo}.`, 400, { field: 'order_date' });
function parseOrderDate(v, orderNo) {
  if (v === undefined) return undefined;
  const s = v === null ? '' : String(v).trim();
  if (!s) return null;
  const invalid = () => bad(`The order date${orderNo ? ` for order ${orderNo}` : ''} is not a valid date and time${s.length <= 40 ? ` ("${s}")` : ''}.`, 400, { field: 'order_date' });
  const m = ORDER_DATE_SHAPE.exec(s);
  if (!m) throw invalid();
  const [y, mo, d, h, mi, sec] = [m[1], m[2], m[3], m[4], m[5], m[6] || '0'].map(Number);
  if (y < 1900 || mo < 1 || mo > 12 || d < 1 || d > daysIn(y, mo) || h > 23 || mi > 59 || sec > 59) throw invalid();
  const time = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] || '00'}`;
  if (!m[8]) {
    if (m[7]) throw invalid();   // fractions only with an explicit offset, as before
    return zonedToUtc(time);
  }
  const off = /^([+-])(\d{2}):?(\d{2})$/.exec(m[8]);
  if (off && (Number(off[2]) > 14 || Number(off[3]) > 59)) throw invalid();
  return new Date(`${time}${m[7] || ''}${off ? `${off[1]}${off[2]}:${off[3]}` : 'Z'}`).toISOString();
}

function parseDay(v, label) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v))) throw bad(`${label} must be a date (YYYY-MM-DD).`);
  return String(v);
}

function oneOf(v, allowed, label, { nullable = false } = {}) {
  if (v === undefined) return undefined;
  if ((v === null || v === '') && nullable) return null;
  if (!allowed.includes(v)) throw bad(`${label} must be one of: ${allowed.join(', ')}.`);
  return v;
}

async function channelExists(client, key) {
  const { rows } = await client.query('SELECT 1 FROM sales_channels WHERE key = $1 AND active', [key]);
  return rows.length > 0;
}

export async function logEvent(client, orderId, eventType, actor, metadata = {}) {
  await client.query(
    'INSERT INTO order_events (order_id, event_type, actor, metadata) VALUES ($1, $2, $3, $4)',
    [orderId, eventType, actor, JSON.stringify(metadata)]);
}

export async function inTransaction(fn) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

const same = (a, b) => {
  if (a instanceof Date) a = a.toISOString();
  if (b instanceof Date) b = b.toISOString();
  if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
  if (typeof a === 'number' || typeof b === 'number') return Number(a) === Number(b);
  if (/^\d{4}-\d{2}-\d{2}T/.test(String(a)) || /^\d{4}-\d{2}-\d{2}T/.test(String(b))) {
    return new Date(a).getTime() === new Date(b).getTime();
  }
  return String(a) === String(b);
};

/** Field-by-field diff of the keys the caller supplied. */
function diff(cur, next, merged) {
  const changes = {};
  for (const k of Object.keys(next)) {
    if (next[k] === undefined) continue;
    if (!same(cur[k], merged[k])) changes[k] = { from: cur[k] ?? null, to: merged[k] ?? null };
  }
  return changes;
}

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

/**
 * Manual create. Only channel and order number (source_order_id) are required;
 * everything else is filled in when known. The order starts with one empty
 * shipment for logistics. A second order with the same channel + order number
 * is refused and points at the existing one; the same number on another
 * channel is a different order.
 */
/** Validated order fields from a form. Only channel and order number are required. */
export function orderInput(input) {
  const channel = String(input.channel || '').trim();
  const sourceOrderId = text(input.source_order_id, 100);
  if (!channel) throw bad('Choose a channel.');
  if (!sourceOrderId) throw bad('Enter the order number.');
  return {
    channel, sourceOrderId,
    orderDate: parseOrderDate(input.order_date, sourceOrderId) ?? null,
    orderValue: parseMoney(input.order_value) ?? null,
    currency: text(input.currency, 3)?.toUpperCase() || 'INR',
    customerName: text(input.customer_name, 120) ?? null,
    customerPhone: text(input.customer_phone, 20) ?? null,
    customerEmail: text(input.customer_email, 160) ?? null,
    paymentMethod: oneOf(input.payment_method, PAYMENT_METHODS, 'Payment method', { nullable: true }) ?? null,
    paymentStatus: oneOf(input.payment_status, PAYMENT_STATUSES, 'Payment status', { nullable: true }) ?? null,
    fulfillmentType: oneOf(input.fulfillment_type, FULFILLMENT_TYPES, 'Fulfillment type', { nullable: true }) ?? null,
    dispatchType: text(input.dispatch_type, 40) ?? null,
    destinationId: input.destination_id === undefined || input.destination_id === '' ? null : input.destination_id,
    note: String(input.note ?? '').trim().slice(0, 2000),
  };
}

/**
 * Inserts the order row and its first (empty) shipment, logging the creation.
 * Returns null when channel + order number already exist — the caller decides
 * what that means. Never creates a duplicate.
 *
 * `requireOrderDate` (set by the app's routes): an order typed in by a person must
 * carry its order date. Only a NEW row is refused — an existing number is the
 * existing order, whatever its date — and the refusal rolls back the caller's
 * transaction, so nothing is half-created. Imports always bring the channel's date.
 */
export async function insertOrder(client, f, { actor, source, requireOrderDate = false }) {
  if (!(await channelExists(client, f.channel))) throw bad('Unknown channel.');
  const route = await resolveRoute(client, f.channel, f.dispatchType, f.destinationId);
  // Refused before the INSERT: an INSERT that is rolled back still uses up the next id (and so an ORD- number).
  if (requireOrderDate && !f.orderDate) {
    const had = await client.query('SELECT 1 FROM orders WHERE channel = $1 AND source_order_id = $2', [f.channel, f.sourceOrderId]);
    if (!had.rows.length) throw missingOrderDate(f.sourceOrderId);
  }
  const { rows } = await client.query(
    `INSERT INTO orders (channel, source_order_id, order_date, order_value, currency,
                        customer_name, customer_phone, customer_email,
                        payment_method, payment_status, fulfillment_type, dispatch_type, destination_id,
                        source, created_by, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15)
     ON CONFLICT (channel, source_order_id) DO NOTHING
     RETURNING id`,
    [f.channel, f.sourceOrderId, f.orderDate, f.orderValue, f.currency, f.customerName, f.customerPhone,
      f.customerEmail, f.paymentMethod, f.paymentStatus, f.fulfillmentType, route.dispatchType, route.destinationId,
      source, actor]);
  if (!rows.length) return null;
  if (requireOrderDate && !f.orderDate) throw missingOrderDate(f.sourceOrderId);   // created by someone else just now
  const id = Number(rows[0].id);
  const { rows: ship } = await client.query(
    `INSERT INTO order_shipments (order_id, created_by, updated_by) VALUES ($1, $2, $2)
     RETURNING *, expected_delivery_date::text AS expected_delivery_date`, [id, actor]);
  await logEvent(client, id, 'order_created', actor, {
    source, channel: f.channel, source_order_id: f.sourceOrderId, order_value: f.orderValue,
    dispatch_type: route.dispatchType, destination_id: route.destinationId, shipment_id: Number(ship[0].id),
  });
  return { id, shipment: ship[0] };
}

async function existingOrder(client, channel, sourceOrderId) {
  const { rows } = await client.query(
    `SELECT o.id, c.label FROM orders o JOIN sales_channels c ON c.key = o.channel
     WHERE o.channel = $1 AND o.source_order_id = $2 FOR UPDATE OF o`, [channel, sourceOrderId]);
  return rows[0] ? { id: Number(rows[0].id), label: rows[0].label } : null;
}

export async function createOrder(input, { actor, source = 'manual', requireOrderDate = false } = {}) {
  const f = orderInput(input);
  return inTransaction(async (client) => {
    const made = await insertOrder(client, f, { actor, source, requireOrderDate });
    if (!made) {
      const e = await existingOrder(client, f.channel, f.sourceOrderId);
      throw bad(`${e.label} order ${f.sourceOrderId} already exists.`, 409, { existingId: e.id });
    }
    if (f.note) await logEvent(client, made.id, 'note_added', actor, { note: f.note });
    return made.id;
  });
}

const ORDER_EVENT = { order_status: 'order_status_changed' };
const SHIPMENT_FIELDS = ['shipment_status', 'courier_partner_id', 'tracking_id', 'tracking_url',
  'dispatch_date', 'expected_delivery_date', 'delivered_at'];

/**
 * Edits the commercial record. Shipment fields are refused here — they belong
 * to updateShipment — so an order edit, cancellation included, can never move
 * a parcel's state. `version` must match, so two people cannot silently
 * overwrite each other.
 */
export async function updateOrder(id, input, { actor, version } = {}) {
  const stray = SHIPMENT_FIELDS.filter((k) => input[k] !== undefined);
  if (stray.length) throw bad(`Shipment fields (${stray.join(', ')}) are edited on the shipment, not the order.`);
  const next = orderEditInput(input);
  const result = await inTransaction((client) => orderUpdateTx(client, id, next, { actor, version })).catch(orderUpdateError);
  // An order cancelled here takes back its affiliate commission (unless paid). After the commit, and never failing the
  // edit: the hourly run (lib/affiliate-commissions.js) catches anything this misses.
  if (next.order_status === 'cancelled' && result?.changed !== false) {
    try {
      const { reverseCommissionsOnCancelledOrders } = await import('./affiliate-commissions.js');
      await reverseCommissionsOnCancelledOrders({ orderIds: [id] });
    } catch (err) { console.error('Affiliate reversal after cancelling an order failed:', String(err.message).slice(0, 200)); }
  }
  return result;
}

/** An order edit's fields, parsed; undefined = not sent (left as it is). */
function orderEditInput(input) {
  const next = {
    channel: input.channel === undefined ? undefined : String(input.channel).trim(),
    source_order_id: input.source_order_id === undefined ? undefined : text(input.source_order_id, 100),
    order_date: parseOrderDate(input.order_date),
    order_value: parseMoney(input.order_value),
    currency: input.currency === undefined ? undefined : (text(input.currency, 3)?.toUpperCase() || 'INR'),
    customer_name: text(input.customer_name, 120),
    customer_phone: text(input.customer_phone, 20),
    customer_email: text(input.customer_email, 160),
    payment_method: oneOf(input.payment_method, PAYMENT_METHODS, 'Payment method', { nullable: true }),
    payment_status: oneOf(input.payment_status, PAYMENT_STATUSES, 'Payment status', { nullable: true }),
    fulfillment_type: oneOf(input.fulfillment_type, FULFILLMENT_TYPES, 'Fulfillment type', { nullable: true }),
    order_status: oneOf(input.order_status, ORDER_STATUSES, 'Order status'),
    dispatch_type: input.dispatch_type === undefined ? undefined : (text(input.dispatch_type, 40) ?? null),
    destination_id: input.destination_id === undefined ? undefined
      : (input.destination_id === null || input.destination_id === '' ? null : Number(input.destination_id)),
  };
  if (next.channel === '' || next.source_order_id === null) throw bad('Channel and order number cannot be blank.');
  // A date sent to the minute (what the Edit form's date box shows) — orderUpdateTx treats it as unchanged when it is the
  // stored date's minute, so saving other fields never cuts the stored seconds off. Not enumerable: never a column.
  const shape = typeof input.order_date === 'string' ? ORDER_DATE_SHAPE.exec(input.order_date.trim()) : null;
  Object.defineProperty(next, 'orderDateToMinute', { value: Boolean(shape && shape[6] === undefined) });
  return next;
}

/** Applies a parsed order edit inside the caller's transaction (updateOrder, editShipment). */
async function orderUpdateTx(client, id, next, { actor, version }) {
    const { rows } = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id]);
    const cur = rows[0];
    if (!cur) throw bad('No such order.', 404);
    if (Number(version) !== cur.version) {
      throw bad(`${cur.updated_by || 'Someone'} changed this order while you had it open. Reload to see their change.`,
        409, { conflict: true });
    }
    // An imported order keeps the channel and number its import finds it by (ON CONFLICT (channel, source_order_id)):
    // renaming or moving it would make the next import or sync add the same order again. Only orders entered by hand
    // (source 'manual') can be renumbered. Checked here, under the row lock, for every caller (Edit order details,
    // Edit shipment); other fields of an imported order stay editable.
    const renumbered = (next.source_order_id !== undefined && next.source_order_id !== cur.source_order_id)
      || (next.channel !== undefined && next.channel !== cur.channel);
    if (renumbered && cur.source !== 'manual') {
      throw bad('This order was imported, and its import finds it by its channel and order number, so those cannot be changed.',
        409, { field: next.source_order_id !== undefined && next.source_order_id !== cur.source_order_id ? 'source_order_id' : 'channel', importedOrder: true });
    }
    // Order date, under the same row lock: an existing date is never removed, and an imported order's date
    // belongs to its import. Refused here, before any write, so a refusal leaves the order and its history as they were.
    if (next.order_date !== undefined) {
      const curMs = cur.order_date ? new Date(cur.order_date).getTime() : null;
      const nextMs = next.order_date === null ? null : Date.parse(next.order_date);
      if (curMs !== null && nextMs !== null && next.orderDateToMinute && Math.floor(curMs / 60000) === Math.floor(nextMs / 60000)) {
        next.order_date = undefined;   // the stored date, as shown to the minute: unchanged (keeps its seconds)
      } else if (curMs !== null && nextMs === null) {
        throw bad('An order date cannot be removed once it is set. Enter the correct date instead.', 400, { field: 'order_date' });
      } else if (curMs !== null && nextMs !== curMs && cur.source !== 'manual') {
        throw bad('This order was imported, and its order date comes from the channel, so it cannot be changed here.',
          409, { field: 'order_date', importedOrder: true });
      }
    }
    if (next.channel !== undefined && next.channel !== cur.channel && !(await channelExists(client, next.channel))) {
      throw bad('Unknown channel.');
    }
    // Manual products belong to this channel + number. Moving the order (e.g. onto an Amazon
    // order ID) would let an import add the real lines beside them and count the stock twice.
    // The row lock above serialises this with addManualOrderLine, which locks the same row.
    if ((next.channel !== undefined && next.channel !== cur.channel)
        || (next.source_order_id !== undefined && next.source_order_id !== cur.source_order_id)) {
      const { rows: own } = await client.query(
        `SELECT 1 FROM order_items WHERE order_id = $1 AND source_line_item_id LIKE '${MANUAL_LINE}%' LIMIT 1`, [id]);
      if (own.length) throw bad('Cannot change channel or order number while this order has manual products. Remove the products first.', 409, { conflict: true });
    }
    const merged = { ...cur };
    for (const [k, v] of Object.entries(next)) if (v !== undefined) merged[k] = v;
    // Channel, type and destination are checked together whenever one changes.
    if (['channel', 'dispatch_type', 'destination_id'].some((f) => next[f] !== undefined)) {
      const route = await resolveRoute(client, merged.channel, merged.dispatch_type, merged.destination_id);
      merged.dispatch_type = route.dispatchType;
      merged.destination_id = route.destinationId;
      next.dispatch_type = merged.dispatch_type;
      next.destination_id = merged.destination_id;
    }
    const changes = diff(cur, next, merged);
    if (!Object.keys(changes).length) return { id, changed: false };

    const keys = Object.keys(changes);
    await client.query(
      `UPDATE orders SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')},
         version = version + 1, updated_at = now(), updated_by = $${keys.length + 2} WHERE id = $1`,
      [id, ...keys.map((k) => merged[k]), actor]);

    const groups = {};
    for (const [k, v] of Object.entries(changes)) (groups[ORDER_EVENT[k] || 'order_edited'] ||= {})[k] = v;
    for (const [type, fields] of Object.entries(groups)) await logEvent(client, id, type, actor, { changes: fields });

    // A cancelled order needs no stock. Whatever its parcels still have set
    // aside (and has not left) is released now, in this transaction, so it is
    // never stranded behind a shipment that no longer needs it. Stock that
    // already left with a dispatched parcel is not touched: that is a return.
    if (changes.order_status && merged.order_status === 'cancelled') {
      await client.query(`UPDATE orders SET po_stage = 'cancelled' WHERE id = $1 AND po_stage IS NOT NULL AND po_stage <> 'dispatched'`, [id]);
      const { rows: ships } = await client.query(
        `SELECT s.id FROM order_shipments s
         WHERE s.id IN (SELECT id FROM order_shipments WHERE order_id = $1
                        UNION SELECT shipment_id FROM shipment_orders WHERE order_id = $1 AND detached_at IS NULL)
         ORDER BY s.id FOR UPDATE OF s`, [id]);
      for (const sh of ships) {
        if (await shipmentHasDispatchedStock(client, sh.id)) continue;
        const r = await releaseShipmentStock(sh.id, { actor, reason: 'order cancelled' }, client);
        if (r.released) await logEvent(client, id, 'stock_released', actor, { shipment_id: Number(sh.id), reason: 'order cancelled', reservations: r.released });
      }
    }
    return { id, changed: true };
}
function orderUpdateError(err) {
  if (err.code === '23505') throw bad('Another order already has that channel and order number.', 409);
  if (err.hint === 'inventory_cutover') throw bad(err.message, 409, { conflict: true, inventoryCutover: true });
  throw err;
}

// ---------------------------------------------------------------------------
// Shipments
// ---------------------------------------------------------------------------

const SHIPMENT_EVENT = {
  shipment_status: 'shipment_status_changed',
  courier_partner_id: 'courier_changed',
  tracking_id: 'tracking_changed',
  tracking_url: 'tracking_changed',
  dispatch_date: 'shipment_dates_changed',
  expected_delivery_date: 'shipment_dates_changed',
  delivered_at: 'shipment_dates_changed',
};

export function shipmentInput(input) {
  const next = {
    shipment_status: oneOf(input.shipment_status, SHIPMENT_STATUSES, 'Shipment status'),
    courier_partner_id: input.courier_partner_id === undefined ? undefined
      : (input.courier_partner_id === null || input.courier_partner_id === '' ? null : Number(input.courier_partner_id)),
    tracking_id: text(input.tracking_id, 80),
    tracking_url: text(input.tracking_url, 500),
    dispatch_date: parseTime(input.dispatch_date, 'Dispatch date'),
    expected_delivery_date: parseDay(input.expected_delivery_date, 'Expected delivery'),
    delivered_at: parseTime(input.delivered_at, 'Delivered at'),
  };
  if (next.tracking_url && !/^https?:\/\//i.test(next.tracking_url)) throw bad('Tracking link must start with https://');
  return next;
}

/**
 * Applies shipment edits to a locked row: tracking link, dispatch/delivered
 * stamps, the courier+AWB rule, the version bump and one audit event per kind
 * of change. Shared by editing and by New Shipment, so both obey one rulebook.
 */
export async function applyShipmentUpdate(client, orderId, cur, next, input, actor) {
  const merged = { ...cur };
  for (const [k, v] of Object.entries(next)) if (v !== undefined) merged[k] = v;

  // The tracking link follows the courier and AWB unless someone typed one.
  // A generated link belongs to its courier: switching courier drops it
  // rather than point staff at the wrong company's page.
  if (next.tracking_url === undefined
      && (next.courier_partner_id !== undefined || next.tracking_id !== undefined)) {
    let template = null;
    if (merged.courier_partner_id) {
      const c = await client.query('SELECT tracking_url_template FROM courier_partners WHERE id = $1',
        [merged.courier_partner_id]);
      if (!c.rows.length) throw bad('Unknown courier.');
      template = c.rows[0].tracking_url_template;
    }
    const courierChanged = merged.courier_partner_id !== cur.courier_partner_id;
    merged.tracking_url = template ? trackingUrlFor(template, merged.tracking_id)
      : (merged.tracking_id && !courierChanged ? cur.tracking_url : null);
    next.tracking_url = merged.tracking_url;
  }

  if (SHIPPED.has(merged.shipment_status) && !SHIPPED.has(cur.shipment_status)) await assertPoReadyToShip(client, cur.id);
  if (SHIPPED.has(merged.shipment_status) && merged.shipment_status !== cur.shipment_status) {
    if (!merged.courier_partner_id) throw bad('Choose a courier before marking it dispatched or later.');
    if (!merged.tracking_id && !(await shipmentAwbOptional(client, cur.id))) throw bad('Choose a courier and enter the AWB before marking it dispatched or later.');
  }
  // Dispatch photos are optional: a parcel can leave with or without one.
  let stock = null;
  if (SHIPPED.has(merged.shipment_status) && !SHIPPED.has(cur.shipment_status)) {
    // Stock leaves with the parcel: the reserved batches are deducted here, in
    // this transaction, or the status change does not happen at all.
    stock = await dispatchShipmentStock(client, cur.id, { actor });
  }
  // Once stock has left it cannot be "un-dispatched"; a return brings it back.
  if (!SHIPPED.has(merged.shipment_status) && SHIPPED.has(cur.shipment_status)
      && await shipmentHasDispatchedStock(client, cur.id)) {
    throw bad('Stock was already deducted when this shipment was dispatched, so it cannot go back to an earlier status. Mark it RTO and record the return in Inventory.', 409, { stockDispatched: true });
  }
  if (merged.shipment_status === 'cancelled' && cur.shipment_status !== 'cancelled') {
    await releaseShipmentStock(cur.id, { actor, reason: 'shipment cancelled' }, client);
  }
  if (merged.shipment_status !== cur.shipment_status) {
    if (SHIPPED.has(merged.shipment_status) && !merged.dispatch_date) {
      merged.dispatch_date = new Date().toISOString();
      next.dispatch_date = merged.dispatch_date;
    }
    if (merged.shipment_status === 'delivered' && input.delivered_at === undefined && !cur.delivered_at) {
      merged.delivered_at = new Date().toISOString();
      next.delivered_at = merged.delivered_at;
    }
    // Moving off Delivered (a correction) clears the stamp; the log keeps it.
    if (cur.shipment_status === 'delivered' && input.delivered_at === undefined) {
      merged.delivered_at = null;
      next.delivered_at = null;
    }
  }

  const changes = diff(cur, next, merged);
  if (!Object.keys(changes).length) return { changed: false, stock };

  const keys = Object.keys(changes);
  await client.query(
    `UPDATE order_shipments SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')},
       version = version + 1, updated_at = now(), updated_by = $${keys.length + 2} WHERE id = $1`,
    [cur.id, ...keys.map((k) => merged[k]), actor]);
  await client.query('UPDATE orders SET updated_at = now(), updated_by = $2 WHERE id = $1', [orderId, actor]);

  const groups = {};
  for (const [k, v] of Object.entries(changes)) (groups[SHIPMENT_EVENT[k]] ||= {})[k] = v;
  for (const [type, fields] of Object.entries(groups)) {
    await logEvent(client, orderId, type, actor, { shipment_id: Number(cur.id), changes: fields });
  }
  // The order follows its parcels: Completed once every shipment is delivered, back again if one no longer is
  // (syncOrderCompletion). This order is already held by the caller; orders sharing the parcel follow on the next run.
  if (changes.shipment_status) await syncOrderCompletion({ client, orderIds: [orderId] });
  return { changed: true, stock };
}

/** Who an automatic order-status change is recorded as. */
export const AUTO_STATUS_ACTOR = 'Briyo OS (automatic)';

/**
 * Keeps an order's status in step with its parcels:
 *
 *   completed  — an order that is new or confirmed, not cancelled, and whose every live shipment (its own and any
 *                shared parcel it travels in; cancelled shipments left out) is delivered. At least one shipment.
 *                Event 'order_completed_automatically', from → completed.
 *   reopened   — an order completed automatically whose parcels are no longer all delivered (marked RTO, delivery
 *                failed, or a correction) goes back to the status it had before. Only when the automatic completion
 *                is still the latest status change: a status a person set is never undone.
 *                Event 'order_reopened_automatically'.
 *
 * A cancelled order, or one a person completed, is never touched. Both changes bump the order's version, by
 * AUTO_STATUS_ACTOR. Set-based and idempotent; `orderIds` limits it to those orders; `client` runs it inside the
 * caller's transaction (applyShipmentUpdate passes the order it already holds). Returns { completed, reopened }.
 */
export async function syncOrderCompletion({ orderIds = null, client = null, actor = AUTO_STATUS_ACTOR } = {}) {
  const db = client || getPool();
  const ids = orderIds === null ? null : [...new Set(orderIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (ids && !ids.length) return { completed: 0, reopened: 0 };
  const scope = ids ? 'AND o.id = ANY($2::bigint[])' : '';
  const params = ids ? [actor, ids] : [actor];
  // Each order's live parcels: its own shipments and the shared ones it is attached to, cancelled ones left out.
  const parcels = `(SELECT x.oid, s.shipment_status FROM (
       SELECT id AS sid, order_id AS oid FROM order_shipments
       UNION SELECT shipment_id, order_id FROM shipment_orders WHERE detached_at IS NULL) x
     JOIN order_shipments s ON s.id = x.sid WHERE s.shipment_status <> 'cancelled'
     ${ids ? 'AND x.oid = ANY($2::bigint[])' : ''})`;
  const done = await db.query(
    `WITH state AS (SELECT oid, bool_and(shipment_status = 'delivered') AS all_delivered FROM ${parcels} p GROUP BY oid),
     cand AS (SELECT o.id, o.order_status AS was FROM orders o JOIN state ON state.oid = o.id
              WHERE state.all_delivered AND o.order_status IN ('new', 'confirmed') ${scope} ORDER BY o.id FOR UPDATE OF o),
     upd AS (UPDATE orders o SET order_status = 'completed', version = o.version + 1, updated_at = now(), updated_by = $1
             FROM cand WHERE o.id = cand.id RETURNING o.id, cand.was)
     INSERT INTO order_events (order_id, event_type, actor, metadata)
     SELECT id, 'order_completed_automatically', $1, jsonb_build_object('changes', jsonb_build_object('order_status',
            jsonb_build_object('from', was, 'to', 'completed')), 'reason', 'every shipment delivered') FROM upd RETURNING order_id`, params);
  // The latest event that set this order's status: a person's change (order_status_changed) or an automatic one.
  const lastStatusEvent = `(SELECT e.event_type FROM order_events e WHERE e.order_id = o.id
       AND e.event_type IN ('order_status_changed', 'order_completed_automatically', 'order_reopened_automatically')
       ORDER BY e.id DESC LIMIT 1)`;
  const back = await db.query(
    `WITH state AS (SELECT oid, bool_and(shipment_status = 'delivered') AS all_delivered FROM ${parcels} p GROUP BY oid),
     cand AS (SELECT o.id, coalesce((SELECT e.metadata->'changes'->'order_status'->>'from' FROM order_events e
                                     WHERE e.order_id = o.id AND e.event_type = 'order_completed_automatically' ORDER BY e.id DESC LIMIT 1), 'new') AS was
              FROM orders o JOIN state ON state.oid = o.id
              WHERE NOT state.all_delivered AND o.order_status = 'completed' AND ${lastStatusEvent} = 'order_completed_automatically' ${scope}
              ORDER BY o.id FOR UPDATE OF o),
     upd AS (UPDATE orders o SET order_status = cand.was, version = o.version + 1, updated_at = now(), updated_by = $1
             FROM cand WHERE o.id = cand.id RETURNING o.id, cand.was)
     INSERT INTO order_events (order_id, event_type, actor, metadata)
     SELECT id, 'order_reopened_automatically', $1, jsonb_build_object('changes', jsonb_build_object('order_status',
            jsonb_build_object('from', 'completed', 'to', was)), 'reason', 'a shipment is no longer delivered') FROM upd RETURNING order_id`, params);
  return { completed: done.rowCount, reopened: back.rowCount };
}

/**
 * Hourly safety net for syncOrderCompletion over every order (parcels updated by a path that does not call it, such
 * as a courier or Amazon status sync). The first run, two minutes after start, also completes orders delivered before
 * this existed. ORDER_AUTO_COMPLETE_ENABLED=false turns it off.
 */
export function startOrderAutoComplete() {
  if (process.env.ORDER_AUTO_COMPLETE_ENABLED === 'false') { console.log('Orders: automatic Completed status off (ORDER_AUTO_COMPLETE_ENABLED=false)'); return null; }
  const tick = async () => {
    try {
      await ensureOrdersSchema();
      const r = await syncOrderCompletion();
      if (r.completed || r.reopened) console.log(`Orders: ${r.completed} completed (every shipment delivered), ${r.reopened} reopened`);
    } catch (err) { console.error('Order auto-complete failed:', String(err.message).slice(0, 200)); }
  };
  const timer = setInterval(tick, 60 * 60000);
  timer.unref?.();
  setTimeout(tick, 2 * 60000).unref?.();
  console.log('Orders: Completed once every shipment is delivered (hourly check)');
  return timer;
}

const PO_STAGE_LABEL = { packing: 'waiting for packing', review: 'waiting for operations review', invoice: 'waiting for the tax invoice', awb: 'waiting for the AWB', dispatched: 'dispatched', cancelled: 'cancelled' };
export function poStageMessage(stage, what) {
  return `This is a customer PO ${PO_STAGE_LABEL[stage] || stage}, so ${what}. Use Customer POs.`;
}

/**
 * A customer PO leaves only from its last step (courier + AWB, after review and the tax invoice), so the Orders
 * drawer, bulk dispatch or a courier sync can never dispatch one early. Ordinary orders (po_stage NULL) pass.
 */
export async function assertPoReadyToShip(client, shipmentId) {
  const { rows } = await client.query(
    `SELECT o.po_stage FROM orders o
     WHERE o.po_stage IS NOT NULL AND o.po_stage <> 'awb'
       AND (o.id = (SELECT order_id FROM order_shipments WHERE id = $1)
            OR o.id IN (SELECT order_id FROM shipment_orders WHERE shipment_id = $1 AND detached_at IS NULL))
     LIMIT 1`, [shipmentId]);
  if (rows.length) throw bad(poStageMessage(rows[0].po_stage, 'it cannot be dispatched yet'), 409, { poStage: rows[0].po_stage });
}

/** Edits one shipment of an order, guarded by the shipment's own version. */
/**
 * Lock order for orders and shipments: orders first (ascending id), then their shipment rows (ascending id), then
 * stock rows, then the AWB advisory lock. Order cancellation locks an order and then its shipments; every path that
 * locks a shipment and also writes its order(s) takes the order row(s) first, so no two of them can wait on each other
 * in a circle (a deadlock). Re-locking a row already held in the same transaction does not wait.
 */
export async function lockOrders(client, ids) {
  const list = [...new Set(ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
  if (list.length) await client.query('SELECT id FROM orders WHERE id = ANY($1) ORDER BY id FOR UPDATE', [list]);
}

export async function updateShipment(orderId, shipmentId, input, { actor, version } = {}) {
  const next = shipmentInput(input);
  await ensureInventorySchema();
  return inTransaction(async (client) => {
    await lockOrders(client, [orderId]);   // order before shipment (see lockOrders)
    const { rows } = await client.query(
      `SELECT *, expected_delivery_date::text AS expected_delivery_date FROM order_shipments
       WHERE id = $1 AND order_id = $2 FOR UPDATE`, [shipmentId, orderId]);
    const cur = rows[0];
    if (!cur) throw bad('No such shipment.', 404);
    if (Number(version) !== cur.version) {
      throw bad(`${cur.updated_by || 'Someone'} changed this shipment while you had it open. Reload to see their change.`,
        409, { conflict: true });
    }
    return applyShipmentUpdate(client, orderId, cur, next, input, actor);
  });
}

/** What Edit shipment may correct: identification fields only. Status, dates that record events, stock and money stay put. */
export const SHIPMENT_EDIT_FIELDS = ['source_order_id', 'courier_partner_id', 'tracking_id', 'tracking_url', 'expected_delivery_date'];
const EDIT_LIMITS = { source_order_id: ['Order number', 100], tracking_id: ['AWB', 80], tracking_url: ['Tracking link', 500] };

/**
 * Edit shipment: corrects a shipment's order number, courier, AWB, tracking link and expected delivery together, in
 * one transaction, through the same rules as creating and editing — the order part via orderUpdateTx, the shipment
 * part via applyShipmentUpdate — so the audit events are the usual ones and nothing else happens: no new shipment,
 * no status change, no stock movement, no courier, Shopify or notification call. Only the fields sent are changed
 * (the page sends only what was edited); each part is checked against its own version.
 * Refused: other fields; values longer than allowed (never cut short); an AWB another live shipment of the same
 * courier already has; a new order number on an imported order (imports find their orders by it); a shipment
 * mirrored from an external fulfiller (Shopify owns its details).
 */
export async function editShipment(orderId, shipmentId, input, { actor, orderVersion, shipmentVersion } = {}) {
  const stray = Object.keys(input || {}).filter((k) => !SHIPMENT_EDIT_FIELDS.includes(k));
  if (stray.length) throw bad(`Edit shipment cannot change ${stray.join(', ')}.`);
  for (const [k, [label, max]] of Object.entries(EDIT_LIMITS)) {
    if (input[k] !== undefined && input[k] !== null && String(input[k]).trim().length > max) throw bad(`${label} is too long (at most ${max} characters).`, 400, { field: k });
  }
  const orderNext = input.source_order_id === undefined ? null : orderEditInput({ source_order_id: input.source_order_id });
  const shipIn = Object.fromEntries(SHIPMENT_EDIT_FIELDS.filter((k) => k !== 'source_order_id' && input[k] !== undefined).map((k) => [k, input[k]]));
  const shipNext = Object.keys(shipIn).length ? shipmentInput(shipIn) : null;
  if (!orderNext && !shipNext) return { changed: false };
  await ensureInventorySchema();
  return inTransaction(async (client) => {
    await lockOrders(client, [orderId]);   // order before shipment (see lockOrders)
    const { rows: [cur] } = await client.query(
      `SELECT *, expected_delivery_date::text AS expected_delivery_date FROM order_shipments WHERE id = $1 AND order_id = $2 FOR UPDATE`, [shipmentId, orderId]);
    if (!cur) throw bad('No such shipment.', 404);
    if (cur.external_source) throw bad('This shipment is mirrored from Shopify (Buy with Amazon or Delta Velocity); its courier, AWB and link come from Shopify and cannot be edited here.', 409);
    let orderChanged = false;
    if (orderNext) {
      // An imported order's number is refused inside orderUpdateTx, under its row lock.
      orderChanged = (await orderUpdateTx(client, orderId, orderNext, { actor, version: orderVersion })).changed;
    }
    let shipmentChanged = false;
    if (shipNext) {
      if (Number(shipmentVersion) !== cur.version) {
        throw bad(`${cur.updated_by || 'Someone'} changed this shipment while you had it open. Reload to see their change.`, 409, { conflict: true });
      }
      const courier = shipNext.courier_partner_id !== undefined ? shipNext.courier_partner_id : cur.courier_partner_id;
      const awb = shipNext.tracking_id !== undefined ? shipNext.tracking_id : cur.tracking_id;
      // A parcel that has left keeps its courier and AWB: they can be corrected, not removed (an Amazon order's AWB
      // is optional, so it may stay blank).
      if (SHIPPED.has(cur.shipment_status) && (!courier || (!awb && !(await shipmentAwbOptional(client, cur.id))))) throw bad('This shipment has been dispatched: it keeps a courier and an AWB. Correct them instead of clearing them.', 400, { field: courier ? 'tracking_id' : 'courier_partner_id' });
      // One AWB is one parcel at its courier: refuse one another live shipment of the same courier already has.
      if (courier && awb && (courier !== cur.courier_partner_id || awb !== cur.tracking_id)) {
        // Two edits giving different shipments the same courier + AWB at once would both pass the check below: the
        // check runs under a transaction-scoped advisory lock on that courier + lower(AWB) (the same lower() as the
        // check), taken last — after the row locks — so it adds no new wait cycle. Released at commit or rollback;
        // shared by every app instance on the database. A hash collision only makes two unrelated edits wait in turn.
        await client.query(`SELECT pg_advisory_xact_lock(hashtext('order_shipments:awb'), hashtext($1::text || ':' || lower($2)))`, [String(courier), awb]);
        const { rows: [dup] } = await client.query(
          `SELECT o.source_order_id FROM order_shipments s JOIN orders o ON o.id = s.order_id
           WHERE s.id <> $1 AND s.courier_partner_id = $2 AND lower(s.tracking_id) = lower($3) AND s.shipment_status <> 'cancelled' LIMIT 1`,
          [cur.id, courier, awb]);
        if (dup) throw bad(`AWB ${awb} is already used by order ${dup.source_order_id}'s shipment with this courier.`, 409, { field: 'tracking_id', duplicateAwb: true });
      }
      shipmentChanged = (await applyShipmentUpdate(client, orderId, cur, shipNext, shipIn, actor)).changed;
    }
    return { changed: orderChanged || shipmentChanged, orderChanged, shipmentChanged };
  }).catch(orderUpdateError);
}

/**
 * Puts an existing order inside a shipment led by another order. Refuses
 * anything that would make one parcel two or one order two parcels: a
 * different channel, dispatch type or destination; an order already in a
 * shared shipment; an order already shipping on its own. Logged on both
 * orders. Runs inside the caller's transaction.
 */
async function attachOrderTx(client, shipmentId, orderId, actor) {
  const { rows: sh } = await client.query(
    `SELECT s.id, s.order_id, s.tracking_id, s.shipment_status, l.channel, l.dispatch_type, l.destination_id, l.source_order_id
     FROM order_shipments s JOIN orders l ON l.id = s.order_id WHERE s.id = $1 FOR UPDATE OF s`, [shipmentId]);
  const ship = sh[0];
  if (!ship) throw bad('No such shipment.', 404);
  // Stock for a parcel is deducted when it leaves; an order with items cannot join afterwards.
  if (SHIPPED.has(ship.shipment_status) && await orderHasItems(client, orderId)) {
    throw bad('This shipment has already been dispatched, so an order with items cannot be added to it. Create a new shipment.', 409, { alreadyShipped: true });
  }
  const { rows: ext } = await client.query('SELECT 1 FROM order_shipments WHERE id = $1 AND external_fulfillment_id IS NOT NULL', [shipmentId]);
  if (ext.length) throw bad('This shipment is mirrored from Shopify (Buy with Amazon or Delta Velocity), one parcel per Shopify order; no other order can be added to it.', 409, { alreadyShipped: true });
  // After the stock cutover, an order with no products cannot ride along in a parcel that has left either.
  if (SHIPPED.has(ship.shipment_status)) await assertOrdersHaveInventoryLines(client, [orderId]);
  const { rows } = await client.query(
    'SELECT id, channel, dispatch_type, destination_id, source_order_id FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
  const o = rows[0];
  if (!o) throw bad('No such order.', 404);
  if (Number(o.id) === Number(ship.order_id)) throw bad(`Order ${o.source_order_id} is already this shipment's main order.`);
  // A split order's parcel cannot also be shared: stock for a split is counted
  // per order across its own shipments, which a shared parcel would blur.
  const { rows: leadSplit } = await client.query(
    `SELECT 1 FROM order_shipments WHERE order_id = $1 AND id <> $2 AND shipment_status <> 'cancelled' LIMIT 1`, [ship.order_id, shipmentId]);
  if (leadSplit.length && (await orderHasItems(client, ship.order_id) || await orderHasItems(client, orderId))) {
    throw bad(`Order ${ship.source_order_id} is split across several shipments, so other orders with items cannot join this one. Create a separate shipment.`, 409, { splitShipment: true });
  }
  if (o.channel !== ship.channel) throw bad(`Order ${o.source_order_id} is from another channel; only orders from the same channel can share a shipment.`);
  if (o.dispatch_type !== ship.dispatch_type || (o.destination_id ?? null) !== (ship.destination_id ?? null)) {
    throw bad(`Order ${o.source_order_id} has a different dispatch type or destination from this shipment.`);
  }
  const { rows: other } = await client.query(
    `SELECT s.tracking_id FROM shipment_orders m JOIN order_shipments s ON s.id = m.shipment_id
     WHERE m.order_id = $1 AND m.detached_at IS NULL`, [orderId]);
  if (other.length) {
    throw bad(`Order ${o.source_order_id} is already in shipment ${other[0].tracking_id || 'without an AWB'}.`, 409, { alreadyShipped: true });
  }
  const { rows: own } = await client.query(
    `SELECT tracking_id, shipment_status FROM order_shipments WHERE order_id = $1
     AND (courier_partner_id IS NOT NULL OR coalesce(tracking_id, '') <> '' OR shipment_status <> 'not_ready') LIMIT 1`, [orderId]);
  if (own.length) {
    throw bad(`Order ${o.source_order_id} already has its own shipment${own[0].tracking_id ? ` (AWB ${own[0].tracking_id})` : ''}.`, 409, { alreadyShipped: true });
  }
  try {
    await client.query('INSERT INTO shipment_orders (shipment_id, order_id, attached_by) VALUES ($1, $2, $3)', [shipmentId, orderId, actor]);
  } catch (err) {
    if (err.code === '23505') throw bad(`Order ${o.source_order_id} was just added to another shipment.`, 409, { alreadyShipped: true });
    throw err;
  }
  await logEvent(client, ship.order_id, 'shipment_order_attached', actor,
    { shipment_id: Number(shipmentId), order_id: Number(orderId), source_order_id: o.source_order_id });
  await logEvent(client, orderId, 'attached_to_shipment', actor,
    { shipment_id: Number(shipmentId), lead_order_id: Number(ship.order_id), lead_source_order_id: ship.source_order_id, tracking_id: ship.tracking_id });
  await client.query('UPDATE orders SET updated_at = now(), updated_by = $2 WHERE id = ANY($1)', [[ship.order_id, orderId], actor]);
}

/**
 * Adds orders to a shipment: existing ones by id, and/or new ones created here
 * (same channel, type and destination as the lead order, no shipment of their
 * own needed). All or nothing.
 */
export async function attachToShipment(shipmentId, { orderIds = [], newOrders = [] } = {}, { actor, requireOrderDate = false } = {}) {
  return inTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT s.order_id, l.channel, l.dispatch_type, l.destination_id FROM order_shipments s JOIN orders l ON l.id = s.order_id WHERE s.id = $1`, [shipmentId]);
    if (!rows[0]) throw bad('No such shipment.', 404);
    // The lead order, the orders being added and any newOrders whose numbers already exist (an existing number means
    // that order), together and in ascending id, before attachOrderTx locks the shipment (see lockOrders). newOrders use
    // the lead's channel. Only numbers that do not exist yet are inserted below as new rows.
    const fresh = newOrders.map((n) => orderInput({ ...n, channel: rows[0].channel, dispatch_type: rows[0].dispatch_type, destination_id: rows[0].destination_id }));
    const newNumbers = fresh.map((f) => f.sourceOrderId);
    const { rows: existingNew } = newNumbers.length
      ? await client.query('SELECT id, source_order_id FROM orders WHERE channel = $1 AND source_order_id = ANY($2)', [rows[0].channel, newNumbers])
      : { rows: [] };
    await lockOrders(client, [rows[0].order_id, ...orderIds, ...existingNew.map((r) => r.id)]);
    // Every order this request would create must have its date — checked here, before anything is inserted.
    if (requireOrderDate) {
      const have = new Set(existingNew.map((r) => r.source_order_id));
      const undated = fresh.find((f) => !f.orderDate && !have.has(f.sourceOrderId));
      if (undated) throw missingOrderDate(undated.sourceOrderId);
    }
    const attached = [];
    for (const f of fresh) {
      const made = await insertOrder(client, f, { actor, source: 'manual', requireOrderDate });
      const id = made ? made.id : (await existingOrder(client, f.channel, f.sourceOrderId)).id;
      await attachOrderTx(client, shipmentId, id, actor);
      attached.push(id);
    }
    for (const id of [...new Set(orderIds.map(Number))]) {
      await attachOrderTx(client, shipmentId, id, actor);
      attached.push(id);
    }
    return { attached };
  });
}

/** Takes an order back out of a shared shipment. The link is kept as history. */
export async function detachFromShipment(shipmentId, orderId, { actor } = {}) {
  return inTransaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE shipment_orders m SET detached_at = now(), detached_by = $3
       WHERE m.shipment_id = $1 AND m.order_id = $2 AND m.detached_at IS NULL
       RETURNING (SELECT order_id FROM order_shipments WHERE id = m.shipment_id) AS lead_id,
                 (SELECT source_order_id FROM orders WHERE id = m.order_id) AS source_order_id`, [shipmentId, orderId, actor]);
    if (!rows.length) throw bad('That order is not in this shipment.', 404);
    await logEvent(client, rows[0].lead_id, 'shipment_order_detached', actor,
      { shipment_id: Number(shipmentId), order_id: Number(orderId), source_order_id: rows[0].source_order_id });
    await logEvent(client, orderId, 'detached_from_shipment', actor, { shipment_id: Number(shipmentId) });
  });
}

/**
 * New Shipment — the logistics team's one action. Channel, order number,
 * courier and AWB are required.
 *
 * - No order with that channel + number: creates the order and its shipment.
 * - Order exists and `addToExisting` is not set: refuses with the existing
 *   order's shipments, so the screen can offer to add to it instead.
 * - Order exists and `addToExisting` is set: refuses an AWB the order already
 *   has; otherwise fills the order's untouched first shipment if there is one,
 *   or adds a new shipment.
 *
 * Status defaults to Packed: an AWB means the parcel is ready, not that it has
 * left. Dispatch is always an explicit choice. Everything happens in one
 * transaction, with the order row locked, so two people entering the same
 * order at once cannot both create it or both add the same AWB.
 */
export async function createShipment(input, { actor, source = 'manual', addToExisting = false, requireOrderDate = false } = {}) {
  await ensureInventorySchema();
  const f = orderInput(input);
  // Extra orders' numbers and dates are parsed up front, so a bad one is refused before anything is written.
  const extras = (Array.isArray(input.extra_orders) ? input.extra_orders : []).map((n) => {
    const num = text(n?.source_order_id, 100);
    return { num, date: parseOrderDate(n?.order_date, num) ?? null };
  });
  const next = shipmentInput(input);
  if (!next.courier_partner_id) throw bad('Choose the courier partner.');
  if (!next.tracking_id && !(awbOptional(f.channel, f.sourceOrderId) && extras.every((x) => awbOptional(f.channel, x.num)))) {
    throw bad('Enter the tracking ID / AWB.');
  }
  if (next.shipment_status === undefined) next.shipment_status = 'packed';
  // Products in the parcel, each on one of its orders (blank = the main order). Stock is only set aside when staff
  // confirm the batches actually packed, so a shipment created with products cannot leave in the same step.
  const lines = shipmentLinesInput(input.lines, [f.sourceOrderId, ...extras.map((x) => x.num)]);
  if (lines.length && SHIPPED.has(next.shipment_status)) {
    throw bad('Save the shipment as Packed with its products, confirm the stock batches packed, then mark it dispatched.', 400, { needsStock: true });
  }

  return inTransaction(async (client) => {
    const courier = await client.query('SELECT 1 FROM courier_partners WHERE id = $1', [next.courier_partner_id]);
    if (!courier.rows.length) throw bad('Unknown courier.');

    // Lock order (see lockOrders): every order this request involves that ALREADY exists — the lead, extra orders
    // whose numbers already exist (an existing number means that order, not a new one), and attach_order_ids — is
    // locked now, together and in ascending id, before any shipment row. The steps below then re-lock rows this
    // transaction already holds, which never waits. Extra orders use the lead's channel, which is f.channel whether
    // the lead exists (it is found by channel + number) or is created here. Only numbers that do not exist yet are
    // inserted below as new rows; if another transaction creates the same number in between, that INSERT waits for
    // it as any concurrent insert of one key does.
    const extraNumbers = extras.map((x) => x.num).filter(Boolean);
    const { rows: existing } = await client.query(
      'SELECT id, source_order_id FROM orders WHERE channel = $1 AND source_order_id = ANY($2)', [f.channel, [f.sourceOrderId, ...extraNumbers]]);
    await lockOrders(client, [...existing.map((r) => r.id), ...(Array.isArray(input.attach_order_ids) ? input.attach_order_ids : [])]);
    // Every order this request would create (the lead and extra orders whose numbers do not exist yet) must have
    // its date — checked here, before the first INSERT, so a refusal writes nothing and uses no ORD- number.
    // Existing orders need none, dated or not.
    if (requireOrderDate) {
      const have = new Set(existing.map((r) => r.source_order_id));
      const undated = [{ num: f.sourceOrderId, date: f.orderDate }, ...extras].find((x) => x.num && !x.date && !have.has(x.num));
      if (undated) throw missingOrderDate(undated.num);
    }

    let orderId;
    let shipment = null;
    const made = await insertOrder(client, f, { actor, source, requireOrderDate });
    if (made) {
      orderId = made.id;
      shipment = made.shipment;
    } else {
      const e = await existingOrder(client, f.channel, f.sourceOrderId);
      orderId = e.id;
      const { rows: ships } = await client.query(
        `SELECT s.*, s.expected_delivery_date::text AS expected_delivery_date, cp.name AS courier_name
         FROM order_shipments s LEFT JOIN courier_partners cp ON cp.id = s.courier_partner_id
         WHERE s.order_id = $1 ORDER BY s.id FOR UPDATE OF s`, [orderId]);
      const awb = (next.tracking_id || '').trim().toLowerCase();
      if (awb && ships.some((x) => (x.tracking_id || '').trim().toLowerCase() === awb)) {
        throw bad(`${e.label} order ${f.sourceOrderId} already has a shipment with AWB ${next.tracking_id}.`, 409,
          { existingId: orderId, duplicateAwb: true });
      }
      const blank = ships.find((x) => !x.courier_partner_id && !(x.tracking_id || '').trim()
        && x.shipment_status === 'not_ready');
      if (!addToExisting) {
        throw bad(`${e.label} order ${f.sourceOrderId} already exists.`, 409, {
          existingId: orderId,
          orderExists: true,
          canFillShipment: Boolean(blank),
          shipments: ships.filter((x) => x !== blank).map((x) => ({
            courier: x.courier_name, awb: x.tracking_id, status: x.shipment_status,
          })),
        });
      }
      if (blank) {
        shipment = blank;
      } else {
        if (await orderHasItems(client, orderId)) {
          const { rows: shared } = await client.query(
            `SELECT 1 FROM shipment_orders m JOIN order_shipments x ON x.id = m.shipment_id
             WHERE m.detached_at IS NULL AND (m.order_id = $1 OR x.order_id = $1) LIMIT 1`, [orderId]);
          if (shared.length) {
            throw bad(`${e.label} order ${f.sourceOrderId} travels in a shared parcel, so it cannot also be split into another shipment.`, 409, { splitShipment: true });
          }
        }
        const { rows } = await client.query(
          `INSERT INTO order_shipments (order_id, created_by, updated_by) VALUES ($1, $2, $2)
           RETURNING *, expected_delivery_date::text AS expected_delivery_date`, [orderId, actor]);
        shipment = rows[0];
        await logEvent(client, orderId, 'shipment_added', actor, { shipment_id: Number(shipment.id) });
      }
    }

    await applyShipmentUpdate(client, orderId, shipment, next, input, actor);
    if (f.note) await logEvent(client, orderId, 'note_added', actor, { note: f.note });
    // More orders in the same parcel (e.g. several Amazon orders under one AWB):
    // new ones are created with the lead's channel, type and destination.
    const lead = await client.query('SELECT channel, dispatch_type, destination_id FROM orders WHERE id = $1', [orderId]);
    const idOfNumber = new Map([[f.sourceOrderId.toLowerCase(), orderId]]);
    for (const n of Array.isArray(input.extra_orders) ? input.extra_orders : []) {
      const ef = orderInput({ ...n, channel: lead.rows[0].channel, dispatch_type: lead.rows[0].dispatch_type, destination_id: lead.rows[0].destination_id });
      // A number that already exists means that order (already locked above): it is attached, not duplicated.
      const extra = await insertOrder(client, ef, { actor, source, requireOrderDate });
      const extraId = extra ? extra.id : (await existingOrder(client, ef.channel, ef.sourceOrderId)).id;
      await attachOrderTx(client, shipment.id, extraId, actor);
      idOfNumber.set(ef.sourceOrderId.toLowerCase(), extraId);
    }
    for (const id of [...new Set((Array.isArray(input.attach_order_ids) ? input.attach_order_ids : []).map(Number))]) {
      await attachOrderTx(client, shipment.id, id, actor);
    }
    // The products, once every order of the parcel exists: on hand-entered orders only (an imported order's lines
    // come from its import), through the drawer's own checks. Any refusal undoes the whole shipment.
    const checked = new Set();
    for (const l of lines) {
      const id = idOfNumber.get(l.order.toLowerCase());
      if (!checked.has(id)) {
        try { await manualLinesOrder(client, id); } catch (err) { throw Object.assign(err, { message: `Order ${l.order}: ${err.message}` }); }
        checked.add(id);
      }
      await addSkuLineTx(client, id, { skuId: l.skuId, quantity: l.quantity }, actor);
    }
    return { orderId, shipmentId: Number(shipment.id), createdOrder: Boolean(made), lines: lines.length };
  });
}

/**
 * One new shipment for orders that have none yet — typically several Amazon
 * orders packed into one parcel. The first order is the shipment's main order;
 * the rest are attached to it. Same channel, dispatch type and destination
 * throughout, and all or nothing.
 */
export async function createShipmentForOrders(orderIds, input, { actor } = {}) {
  const ids = [...new Set((Array.isArray(orderIds) ? orderIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) throw bad('Choose at least one order.');
  if (ids.length > 50) throw bad('Up to 50 orders can go in one shipment.');
  const next = shipmentInput(input);
  if (!next.courier_partner_id) throw bad('Choose the courier partner.');
  if (next.shipment_status === undefined) next.shipment_status = 'packed';
  await ensureInventorySchema();

  return inTransaction(async (client) => {
    const courier = await client.query('SELECT 1 FROM courier_partners WHERE id = $1', [next.courier_partner_id]);
    if (!courier.rows.length) throw bad('Unknown courier.');
    if (!next.tracking_id) {
      // No AWB only when every order in the parcel comes straight from Amazon.
      const { rows: os } = await client.query('SELECT channel, source_order_id FROM orders WHERE id = ANY($1)', [ids]);
      if (os.length !== ids.length || !os.every((o) => awbOptional(o.channel, o.source_order_id))) throw bad('Enter the tracking ID / AWB.');
    }
    // Stock is confirmed against the whole parcel, so it is dispatched after it is created.
    if (SHIPPED.has(next.shipment_status)) {
      for (const id of ids) {
        if (await orderHasItems(client, id)) throw bad('Create the shipment first, confirm its stock batches, then mark it dispatched.', 400, { needsStock: true });
      }
    }
    const [leadId, ...rest] = ids;
    await lockOrders(client, ids);   // every order of the parcel, before any shipment row (see lockOrders)
    const { rows: lr } = await client.query('SELECT id, source_order_id, order_status FROM orders WHERE id = $1 FOR UPDATE', [leadId]);
    const lead = lr[0];
    if (!lead) throw bad('No such order.', 404);
    if (lead.order_status === 'cancelled') throw bad(`Order ${lead.source_order_id} is cancelled.`);
    const { rows: shared } = await client.query(
      'SELECT 1 FROM shipment_orders WHERE order_id = $1 AND detached_at IS NULL', [leadId]);
    const { rows: own } = await client.query(
      `SELECT *, expected_delivery_date::text AS expected_delivery_date FROM order_shipments
       WHERE order_id = $1 ORDER BY id FOR UPDATE`, [leadId]);
    const blank = own.find((x) => !x.courier_partner_id && !(x.tracking_id || '').trim() && x.shipment_status === 'not_ready');
    if (shared.length || own.some((x) => x !== blank)) {
      throw bad(`Order ${lead.source_order_id} already has a shipment.`, 409, { alreadyShipped: true });
    }
    let shipment = blank;
    if (!shipment) {
      const { rows } = await client.query(
        `INSERT INTO order_shipments (order_id, created_by, updated_by) VALUES ($1, $2, $2)
         RETURNING *, expected_delivery_date::text AS expected_delivery_date`, [leadId, actor]);
      shipment = rows[0];
      await logEvent(client, leadId, 'shipment_created', actor, { shipment_id: Number(shipment.id), orders: ids.length });
    }
    await applyShipmentUpdate(client, leadId, shipment, next, input, actor);
    for (const id of rest) {
      const { rows } = await client.query('SELECT source_order_id, order_status FROM orders WHERE id = $1', [id]);
      if (rows[0]?.order_status === 'cancelled') throw bad(`Order ${rows[0].source_order_id} is cancelled.`);
      await attachOrderTx(client, shipment.id, id, actor);
    }
    return { orderId: leadId, shipmentId: Number(shipment.id) };
  });
}

// ---------------------------------------------------------------------------
// Notes and documents
// ---------------------------------------------------------------------------

export async function addOrderNote(orderId, note, { actor }) {
  const body = String(note ?? '').trim().slice(0, 2000);
  if (!body) throw bad('Write a note first.');
  return inTransaction(async (client) => {
    const { rows } = await client.query('SELECT 1 FROM orders WHERE id = $1', [orderId]);
    if (!rows.length) throw bad('No such order.', 404);
    await logEvent(client, orderId, 'note_added', actor, { note: body });
  });
}

/** Records the metadata for a file already written to storage. */
export async function addDocument(orderId, doc, { actor }) {
  if (!DOCUMENT_TYPES.includes(doc.document_type)) throw bad('Choose what kind of document this is.');
  return inTransaction(async (client) => {
    const { rows: o } = await client.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (!o.length) throw bad('No such order.', 404);
    const { rows } = await client.query(
      `INSERT INTO order_documents (order_id, document_type, original_filename, storage_path, mime_type, file_size, uploaded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [orderId, doc.document_type, doc.original_filename.slice(0, 200), doc.storage_path, doc.mime_type, doc.file_size, actor]);
    const docId = Number(rows[0].id);
    await client.query('UPDATE orders SET updated_at = now(), updated_by = $2 WHERE id = $1', [orderId, actor]);
    await logEvent(client, orderId, 'document_uploaded', actor, {
      document_id: docId, document_type: doc.document_type,
      filename: doc.original_filename, file_size: doc.file_size,
    });
    return docId;
  });
}

/** Removal hides a document; the row and the stored object are kept for the record. */
export async function removeDocument(orderId, docId, { actor }) {
  return inTransaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE order_documents SET removed_at = now(), removed_by = $3
       WHERE order_id = $1 AND id = $2 AND removed_at IS NULL
       RETURNING document_type, original_filename`, [orderId, docId, actor]);
    if (!rows.length) throw bad('No such document, or it was already removed.', 404);
    await logEvent(client, orderId, 'document_removed', actor, {
      document_id: Number(docId), document_type: rows[0].document_type, filename: rows[0].original_filename,
    });
  });
}

/**
 * Test-only: removes orders whose source order ID starts with `prefix`, with
 * their shipments, documents and history. The append-only trigger is lifted
 * for this one transaction and nothing else. Sequences are not touched.
 */
export async function purgeTestOrders(prefix) {
  if (!prefix || prefix.length < 8) throw new Error('Refusing to purge without a specific test prefix.');
  return inTransaction(async (client) => {
    // Checked inside this transaction, before the audit-log lock is lifted.
    await assertMarkerIn(client, ['test', 'development'], 'Test order purge');
    await client.query(`SET LOCAL app.purge_orders = 'on'`);
    const { rows } = await client.query('SELECT id FROM orders WHERE source_order_id LIKE $1', [`${prefix}%`]);
    const ids = rows.map((r) => r.id);
    if (!ids.length) return { orders: 0, paths: [] };
    // Affiliate attributions of these test orders (append-only; RESTRICT would block the order delete).
    if ((await client.query(`SELECT to_regclass('affiliate_payout_items') AS t`)).rows[0].t) {
      // Payout lines of these orders' commissions, then any payout and batch left with nothing in it.
      const { rows: hit } = await client.query(
        'DELETE FROM affiliate_payout_items WHERE commission_id IN (SELECT id FROM affiliate_commissions WHERE order_id = ANY($1)) RETURNING payout_id', [ids]);
      const payoutIds = [...new Set(hit.map((r) => r.payout_id))];
      if (payoutIds.length) {
        const { rows: gone } = await client.query(
          'DELETE FROM affiliate_payouts p WHERE p.id = ANY($1) AND NOT EXISTS (SELECT 1 FROM affiliate_payout_items i WHERE i.payout_id = p.id) RETURNING batch_id', [payoutIds]);
        await client.query('DELETE FROM affiliate_payout_batches b WHERE b.id = ANY($1) AND NOT EXISTS (SELECT 1 FROM affiliate_payouts p WHERE p.batch_id = b.id)', [gone.map((r) => r.batch_id)]);
      }
    }
    if ((await client.query(`SELECT to_regclass('affiliate_commissions') AS t`)).rows[0].t) {
      await client.query('DELETE FROM affiliate_commission_events WHERE commission_id IN (SELECT id FROM affiliate_commissions WHERE order_id = ANY($1))', [ids]);
      await client.query('DELETE FROM affiliate_commissions WHERE order_id = ANY($1)', [ids]);
    }
    if ((await client.query(`SELECT to_regclass('affiliate_order_attributions') AS t`)).rows[0].t) {
      await client.query('DELETE FROM affiliate_order_attributions WHERE order_id = ANY($1)', [ids]);
    }
    // Financial snapshots of these test orders (append-only; RESTRICT would block the order delete).
    if ((await client.query(`SELECT to_regclass('order_financial_snapshots') AS t`)).rows[0].t) {
      await client.query(`SET LOCAL app.purge_order_financials = 'on'`);
      const snaps = `SELECT id FROM order_financial_snapshots WHERE order_id = ANY($1)`;
      const refunds = `SELECT id FROM order_financial_snapshot_refunds WHERE snapshot_id IN (${snaps})`;
      await client.query(`DELETE FROM order_financial_snapshot_refund_lines WHERE refund_id IN (${refunds})`, [ids]);
      await client.query(`DELETE FROM order_financial_snapshot_refund_shipping WHERE refund_id IN (${refunds})`, [ids]);
      await client.query(`DELETE FROM order_financial_snapshot_refunds WHERE snapshot_id IN (${snaps})`, [ids]);
      await client.query(`DELETE FROM order_financial_snapshot_lines WHERE snapshot_id IN (${snaps})`, [ids]);
      await client.query('DELETE FROM order_financial_snapshots WHERE order_id = ANY($1)', [ids]);
    }
    const docs = await client.query('DELETE FROM order_documents WHERE order_id = ANY($1) RETURNING storage_path', [ids]);
    await client.query('DELETE FROM order_events WHERE order_id = ANY($1)', [ids]);
    await client.query('DELETE FROM order_items WHERE order_id = ANY($1)', [ids]);
    // Import records written by the test suite (imported_by is its actor name).
    await client.query(`DELETE FROM order_imports WHERE imported_by LIKE $1`, [`${prefix}%`]);
    // Inventory written against these test orders and their shipments.
    if ((await client.query(`SELECT to_regclass('inventory_movements') AS t`)).rows[0].t) {
      await client.query(`SET LOCAL app.purge_inventory = 'on'`);
      const ships = `SELECT id FROM order_shipments WHERE order_id = ANY($1)`;
      await client.query(`DELETE FROM inventory_audit WHERE shipment_id IN (${ships})`, [ids]);
      await client.query(`DELETE FROM inventory_reservations WHERE shipment_id IN (${ships})`, [ids]);
      // Receive return rows point at the shipment and at their movement.
      await client.query(`DELETE FROM stock_returns WHERE shipment_id IN (${ships})`, [ids]);
      await client.query(`DELETE FROM inventory_movements WHERE order_id = ANY($1) OR shipment_id IN (${ships})`, [ids]);
    }
    await client.query(`DELETE FROM shipment_orders WHERE order_id = ANY($1)
                        OR shipment_id IN (SELECT id FROM order_shipments WHERE order_id = ANY($1))`, [ids]);
    await client.query('DELETE FROM order_shipments WHERE order_id = ANY($1)', [ids]);
    await client.query('DELETE FROM orders WHERE id = ANY($1)', [ids]);
    return { orders: ids.length, paths: docs.rows.map((r) => r.storage_path) };
  });
}
