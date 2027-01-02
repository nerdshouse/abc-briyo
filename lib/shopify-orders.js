import { istDayStart, istDayEnd } from './timezone.js';
import { getPool, getSystemState, recordSystemEvent } from './db.js';
import { inTransaction, logEvent, syncOrderCompletion } from './orders.js';
import { ensureInventorySchema, resolveSkuIds, releaseShipmentStock } from './inventory.js';
import { graphql, shopifyConfigured, authMode } from './shopify.js';
import { withRetry } from './http-retry.js';
import { createSyncRunner, incrementalWindow, checkpointAfter, resumableRun, openRun, recordPageProgress, failRun, completeRun, heartbeat, requestCancel, isStaleRun } from './order-sync-runner.js';
import { LIMITS, shopifyOrderQuery } from './shopify-order-queries.js';
import { ensureOrderFinancialSnapshotSchema, financialSnapshotFrom, recordFinancialSnapshot, latestSnapshotHashes, snapshotHash } from './order-financial-snapshots.js';
import { mirrorExternalFulfillments, eligibleFulfillments } from './external-shipments.js';
import { mirrorDeltaVelocity, dvFulfillments } from './delta-velocity.js';
import { ensureAffiliateReferralSchema, referralAttributes, referralEvidence, resolveOrderAttribution, attributeOrder } from './affiliate-referrals.js';
import { reverseCommissionsOnCancelledOrders } from './affiliate-commissions.js';

/**
 * Shopify ORDERS → Briyo OS orders (channel `website`).
 *
 * Not to be confused with lib/shopify-poll.js, which pulls *abandoned
 * checkouts* into Support's cart board. A completed Shopify order is a sales
 * order: it lands in Orders & Logistics with its line items, and nothing else.
 *
 * What a sync does, and does not do:
 *   - creates or updates the commercial order (customer, value, payment) and its
 *     line items, keyed on Shopify's stable GIDs, so re-running is a no-op;
 *   - resolves each line to a master SKU exactly as the Amazon import does (master
 *     code, then the `website` platform mapping) and leaves unknown codes unmapped;
 *   - NEVER creates a shipment, reserves or deducts stock, or writes a stock
 *     movement. Shopify's own fulfilment data is kept in source_payload for
 *     reference only: Briyo Logistics stays the source of truth for parcels.
 *
 * Identity: source_order_id is the order GID ("gid://shopify/Order/…"), not the
 * "#1001" name, which is shop-configurable and can collide with manually typed
 * website order numbers. The name is kept in source_payload.shopify.name.
 *
 * Re-sync safety mirrors the Amazon import (lib/amazon-import.js):
 *   - an empty Shopify value never wipes a recorded one;
 *   - payment method/status follow Shopify only while the team has not changed
 *     them since the last sync (a COD marked paid by the team stays paid);
 *   - an order whose stock has left, or is reserved for a parcel, is LOCKED:
 *     its lines are history and are not changed — a difference is recorded as a
 *     sync conflict instead;
 *   - a Shopify cancellation is followed while nothing has left the warehouse:
 *     an order with no shipment is cancelled; one whose parcels are all still
 *     Not ready / Packed is cancelled with them and their reserved stock is
 *     released (followShopifyCancellations, recorded "cancelled in Shopify").
 *     Once a parcel is dispatched (stock has left), or when it shares a parcel
 *     with other live orders, the order is left as it is and flagged for a
 *     person ("Courier updates to check" / a sync conflict);
 *   - apart from following a cancellation, Briyo's order status, shipments,
 *     documents, notes and routing are never touched by a sync.
 */

export const CHANNEL = 'website';
export const SOURCE = 'shopify_sync';
const SHIPPED_STATUSES = ['dispatched', 'in_transit', 'out_for_delivery', 'delivered', 'delivery_failed', 'rto'];
const CHECKPOINT_KEY = 'shopify_orders_checkpoint';
const RUN_KIND = 'shopify_sync';                       // order_imports.kind of every Shopify order run
const OVERLAP_MS = 5 * 60000;                          // incremental overlap (Shopify's updated_at index lag)
const MAX_ORDERS_PER_RUN = 2500;
/** A Shopify run with no heartbeat for this long is interrupted (see the runner below). */
export const SYNC_STALE_MS = 10 * 60000;
// Paging and per-order limits live with the queries (lib/shopify-order-queries.js),
// sized so every request stays well under Shopify's 1,000-point query cost limit.
const MAX_REPORTED = 200;
// Shopify only returns orders from the last 60 days unless the app holds read_all_orders.
export const maxWindowDays = () => (process.env.SHOPIFY_READ_ALL_ORDERS === 'true' ? 365 : 60);

/**
 * The scopes Shopify has actually granted this installation, read live (currentAppInstallation.accessScopes,
 * allowed with any scope) and cached for SCOPE_CACHE_MS. The scope string stored at OAuth time goes stale when
 * scopes are granted later, so it is never used for this decision.
 */
const SCOPE_CACHE_MS = 10 * 60000;
let scopeCache = null;
export async function grantedAccessScopes({ gql = graphql, fresh = false } = {}) {
  if (!fresh && scopeCache && Date.now() - scopeCache.at < SCOPE_CACHE_MS) return scopeCache.scopes;
  const data = await gql('query BriyoAccessScopes { currentAppInstallation { accessScopes { handle } } }', {});
  const scopes = (data?.currentAppInstallation?.accessScopes || []).map((x) => String(x.handle));
  scopeCache = { at: Date.now(), scopes };
  return scopes;
}
export const _resetScopeCache = () => { scopeCache = null; };
/** Full order history needs read_all_orders granted by Shopify (or the explicit SHOPIFY_READ_ALL_ORDERS override). */
export async function hasReadAllOrders({ gql = graphql } = {}) {
  if (process.env.SHOPIFY_READ_ALL_ORDERS === 'true') return true;
  return (await grantedAccessScopes({ gql })).includes('read_all_orders');
}
const NO_READ_ALL = 'Full order history needs the read_all_orders scope, which Shopify has not granted to this app. Without it Shopify returns only the last 60 days.';

const bad = (message, status = 400, extra = {}) => Object.assign(new Error(message), { status, ...extra });

/* ------------------------------------------------------------------ mapping */

/**
 * displayFinancialStatus → payment_status. Only what Shopify actually states:
 * AUTHORIZED is money held, not captured, so it is still pending; EXPIRED (an
 * authorization that lapsed) has no honest equivalent and stays unknown.
 */
const FINANCIAL = {
  PENDING: 'pending', AUTHORIZED: 'pending', PAID: 'paid', PARTIALLY_PAID: 'partially_paid',
  REFUNDED: 'refunded', PARTIALLY_REFUNDED: 'partially_refunded', VOIDED: 'voided',
};
export const shopifyPaymentStatus = (s) => FINANCIAL[String(s || '').toUpperCase()] ?? null;

/**
 * paymentGatewayNames → payment_method.
 *   any gateway that is cash on delivery          → cod
 *   only recognised online/prepaid gateways       → prepaid
 *   anything else (manual, gift card, unknown, mixed with an unknown) → other
 *   no gateway at all                              → null (not known)
 * GoKwik runs both prepaid and COD checkouts, so "gokwik" alone is not enough to say prepaid.
 */
const COD_GATEWAY = /cash[\s_-]*on[\s_-]*delivery|\bcod\b/i;
const PREPAID_GATEWAYS = /^(shopify[\s_-]*payments|razorpay.*|payu.*|cashfree.*|phonepe.*|paytm.*|stripe|paypal.*|ccavenue.*|easebuzz.*|juspay.*|upi|bogus)$/i;
export function shopifyPaymentMethod(gateways) {
  const g = (Array.isArray(gateways) ? gateways : []).map((x) => String(x || '').trim()).filter(Boolean);
  if (!g.length) return null;
  if (g.some((x) => COD_GATEWAY.test(x))) return 'cod';
  if (g.every((x) => PREPAID_GATEWAYS.test(x))) return 'prepaid';
  return 'other';
}

const amount = (set) => {
  const v = set?.shopMoney?.amount;
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
};
const text = (v, max = 300) => { const s = String(v ?? '').trim(); return s ? s.slice(0, max) : null; };
const gidTail = (gid) => String(gid || '').split('/').pop();

/** One Shopify order node → the order shape, or { error }. Pure. */
export function mapShopifyOrder(node) {
  const id = text(node?.id, 200);
  if (!id || !/^gid:\/\/shopify\/Order\/\d+$/.test(id)) return { error: 'Missing or malformed order id' };
  const problems = [];
  const created = node.createdAt ? new Date(node.createdAt) : null;
  if (!created || Number.isNaN(created.getTime())) problems.push('createdAt is missing or not a date');
  const value = amount(node.currentTotalPriceSet);
  if (Number.isNaN(value) || (value !== null && value < 0)) problems.push('currentTotalPrice is not a valid amount');
  const currency = String(node.currentTotalPriceSet?.shopMoney?.currencyCode || node.currencyCode || '').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) problems.push('currency is not valid');
  const lines = node.lineItems?.nodes || [];
  if (node.lineItems?.pageInfo?.hasNextPage) problems.push(`more than ${LIMITS.linesPerOrder} line items; held back so it is never half-imported`);
  // Anything else that could not be fetched completely (see fetchOrderDetail): never half-recorded.
  for (const why of node.incomplete || []) problems.push(why);

  const items = [];
  for (const li of lines) {
    const lid = text(li?.id, 200);
    if (!lid) { problems.push('a line item has no id'); continue; }
    const qty = Number.isInteger(li.currentQuantity) ? li.currentQuantity : Number.isInteger(li.quantity) ? li.quantity : NaN;
    const total = amount(li.originalTotalSet);
    const discount = amount(li.totalDiscountSet);
    const tax = (li.taxLines || []).reduce((s, t) => { const a = amount(t.priceSet); return Number.isNaN(a) || s === null ? NaN : s + (a || 0); }, 0);
    if (!Number.isInteger(qty) || qty < 0) problems.push(`line ${gidTail(lid)} quantity is not a whole number`);
    if ([total, discount, tax].some((x) => Number.isNaN(x))) problems.push(`line ${gidTail(lid)} has an invalid amount`);
    items.push({
      source_line_item_id: lid,
      // Shopify's own SKU only. A variant without one stays NULL — a title is never a SKU.
      sku: text(li.sku, 120),
      title: text([li.title || li.name, li.variantTitle].filter(Boolean).join(' — '), 500),
      quantity: qty,
      // Line total before discounts (Shopify prices are tax-inclusive or not per shop setting; tax is separate).
      item_price: total,
      item_tax: (li.taxLines || []).length ? Math.round(tax * 100) / 100 : null,
      price_excl_tax: null,
      // Negative, the same convention as the Amazon import.
      promotion_discount: discount ? -Math.abs(discount) : null,
      promotion_id: null,
      // Shopify charges shipping per order, not per line: kept on the order, never spread over lines.
      shipping_price: null,
      shipping_tax: null,
    });
  }
  // Shopify's financial record of the order, kept apart from the logistics view (lib/order-financial-snapshots.js).
  let financial = null;
  if (!problems.length) {
    try { financial = financialSnapshotFrom(node); } catch (err) { if (!err.financial) throw err; problems.push(err.message); }
  }
  if (problems.length) return { error: problems.join('; '), id, name: text(node.name, 40) };

  // `customer` is no longer requested (it needs read_customers), but stays tolerated if present.
  const first = node.customer?.firstName ?? ''; const last = node.customer?.lastName ?? '';
  const ship = node.shippingAddress || null;
  const bill = node.billingAddress || null;
  const address = (a) => (a ? {
    name: text(a.name, 120), address_1: text(a.address1), address_2: text(a.address2), city: text(a.city, 120),
    state: text(a.province, 120), postal_code: text(a.zip, 20), country: text(a.countryCodeV2, 4), phone: text(a.phone, 20),
  } : null);
  const shopify = {
    id, name: text(node.name, 40), legacy_id: gidTail(id),
    created_at: node.createdAt || null, updated_at: node.updatedAt || null, processed_at: node.processedAt || null,
    cancelled_at: node.cancelledAt || null, cancel_reason: text(node.cancelReason, 60), closed_at: node.closedAt || null,
    financial_status: text(node.displayFinancialStatus, 40), fulfillment_status: text(node.displayFulfillmentStatus, 40),
    gateways: (node.paymentGatewayNames || []).map((g) => text(g, 80)).filter(Boolean),
    tags: (node.tags || []).map((t) => text(t, 80)).filter(Boolean),
    note: text(node.note, 1000),
    // Shopify's latest total, kept even when Briyo keeps its own value on a locked order.
    current_total: value, total_price_original: amount(node.totalPriceSet), total_tax: amount(node.currentTotalTaxSet),
    total_discounts: amount(node.currentTotalDiscountsSet), total_shipping: amount(node.totalShippingPriceSet),
    shipping_lines: (node.shippingLines?.nodes || []).map((s) => ({ title: text(s.title, 120), code: text(s.code, 120), price: amount(s.originalPriceSet) })),
    // Shopify's record of its fulfilments — reference only, except an eligible external one (Buy with Amazon),
    // which lib/external-shipments.js mirrors into a Briyo shipment.
    fulfillments: (node.fulfillments || []).map((f) => ({
      ...(f.id ? { id: text(f.id, 80), name: text(f.name, 40) } : {}),
      status: text(f.status, 40), created_at: f.createdAt || null,
      ...(f.displayStatus !== undefined ? { display_status: text(f.displayStatus, 40), updated_at: f.updatedAt || null,
        in_transit_at: f.inTransitAt || null, delivered_at: f.deliveredAt || null, estimated_delivery_at: f.estimatedDeliveryAt || null } : {}),
      tracking: (f.trackingInfo || []).map((t) => ({ company: text(t.company, 80), number: text(t.number, 80), url: text(t.url, 500) })),
    })),
    ship_to: address(ship),
    // The billing address, in the same shape (as the Amazon import keeps bill_to).
    ...(bill ? { bill_to: address(bill) } : {}),
  };
  // Affiliate referral values from the cart (Phase 1E), kept only when present so other orders' payloads never change.
  const referral = referralAttributes(node.customAttributes);
  if (referral.ref || referral.click) shopify.referral = referral;
  else {
    // GoKwik orders: the /r/ path in full_url, kept as evidence for review only — it never attributes
    // (see resolveOrderAttribution). A disagreeing utm_campaign is flagged as a conflict.
    const ev = referralEvidence(node.customAttributes);
    // Explicit for the admin: what GoKwik said, and why nobody was credited (no trusted click id ⇒ no
    // attribution and no commission, by rule — see resolveOrderAttribution).
    if (ev) {
      shopify.referral = { ref: null, click: null, source: 'gokwik_full_url', ...ev, trusted_click_id: null, attributed: false, commission: false,
        reason: ev.conflict ? 'conflict: GoKwik landing path and utm_campaign name different affiliates; no trusted click id'
          : 'no trusted click id (GoKwik landing path is evidence only)' };
    }
  }
  const payment_method = shopifyPaymentMethod(node.paymentGatewayNames);
  const payment_status = shopifyPaymentStatus(node.displayFinancialStatus);
  // What this sync set, so the next one can tell a team edit from Shopify's last word.
  shopify.synced = { payment_method, payment_status };
  return {
    source_order_id: id,
    order_date: created.toISOString(),
    customer_name: text(`${first} ${last}`.trim() || ship?.name || bill?.name, 120),
    customer_email: text(node.customer?.email || node.email, 160),
    customer_phone: text(node.customer?.phone || node.phone || ship?.phone || bill?.phone, 20),
    order_value: value,
    currency,
    payment_method,
    payment_status,
    cancelled: Boolean(node.cancelledAt),
    test: Boolean(node.test),
    shopify,
    items,
    financial,
  };
}

/* ------------------------------------------------------------------ fetching */

// Shopify gates customer name/email/phone/address behind "protected customer data"
// approval; without it these fields error. The sync then carries on without them.
const PII_DENIED = /protected customer data|access denied for (customer|email|phone|shippingAddress|billingAddress)|not approved to access/i;

/** Shopify search syntax for the run. Pure. */
export function searchQuery({ mode, from, to, since, until, orderId }) {
  // Incremental: a bounded window — from the checkpoint (less a small overlap) up to the run's fixed start.
  if (mode === 'incremental') return `updated_at:>='${since}'${until ? ` AND updated_at:<='${until}'` : ''}`;
  if (mode === 'order') return `id:${gidTail(orderId)}`;
  if (mode === 'all') return '';                      // every order, oldest change first (sortKey UPDATED_AT)
  return `created_at:>='${from}' AND created_at:<='${to}'`;
}

// One request, retried with the shared policy (lib/http-retry.js): Shopify throttling (HTTP 429 / THROTTLED) up to
// 4 retries with backoff, a transient transport failure (gateway 502/503/504, a connection reset before Shopify
// answered) at most 3 attempts in all, waiting backoffMs × 1 then × 2. Nothing else is retried: other HTTP errors,
// authentication failures and GraphQL errors in a successful response fail at once. `gql` is injectable for
// tests; the default is the shared Admin GraphQL client (token server-side, never in a URL or a log).
const TRANSIENT_ATTEMPTS = 3;

/** Thrown inside a page when an admin stops the sync during a wait: the page is not applied. */
const stoppedError = () => Object.assign(new Error('Shopify sync stopped by an admin.'), { shopifyStopped: true });
/** A backoff wait that ends early (throwing) once `stop.requested` is set; checked every 250 ms. */
async function stoppableWait(ms, stop) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (stop.requested) throw stoppedError();
    await new Promise((ok) => setTimeout(ok, Math.min(250, end - Date.now())));
  }
  if (stop.requested) throw stoppedError();
}

/**
 * The run's heartbeat (lib/order-sync-runner.js heartbeat): at most every HEARTBEAT_EVERY_MS unless `force`, and only
 * for a committing run. Picks up a stop asked for through the run's row (any process). A run whose row was closed
 * meanwhile (marked interrupted) stops at once and records nothing.
 */
const HEARTBEAT_EVERY_MS = 5000;
const lostRunError = () => Object.assign(new Error('This Shopify sync run was marked interrupted while it was still working; it stopped without recording a result.'), { lostRun: true });
async function beat(ctx, phase, extra = {}, { force = false } = {}) {
  if (!ctx.runId) return;
  const now = Date.now();
  if (!force && phase === ctx.lastPhase && now - (ctx.lastBeat || 0) < HEARTBEAT_EVERY_MS) return;
  ctx.lastBeat = now; ctx.lastPhase = phase;
  const r = await heartbeat(ctx.db, ctx.runId, { phase, retries: (ctx.transientRetries || 0) + (ctx.throttleWaits || 0), ...extra });
  if (r.lost) throw lostRunError();
  if (r.cancel && !ctx.stop.requested) Object.assign(ctx.stop, { requested: true, by: r.cancel.by || null, at: r.cancel.at || null });
}

async function request(ctx, name, variables, { pii = true } = {}) {
  return withRetry(async () => {
    await beat(ctx, name === 'ordersPage' ? 'fetching' : 'fetching_detail');
    ctx.requests += 1;
    return ctx.gql(shopifyOrderQuery(name, { pii }), variables, {
      onCost: (c) => { const n = Number(c?.requestedQueryCost); if (Number.isFinite(n)) ctx.maxCost = Math.max(ctx.maxCost ?? 0, n); },
    });
  }, {
    backoffMs: ctx.backoffMs, throttleAttempts: 4, transientAttempts: TRANSIENT_ATTEMPTS,
    // A backoff wait is shown as waiting (until when), and a run asked to stop leaves it at once (the page is abandoned, not applied).
    wait: async (ms) => {
      ctx.throttleWaits = (ctx.throttleWaits || 0) + 1;
      await beat(ctx, 'waiting', { waiting_until: new Date(Date.now() + ms).toISOString() }, { force: true });
      await stoppableWait(ms, ctx.stop);
    },
    onTransientRetry: (n, max, err) => {
      ctx.transientRetries = (ctx.transientRetries || 0) + 1;
      console.warn(`Shopify ${name}: transient failure, retry ${n} of ${max} (${String(err.message).slice(0, 120)})`);
    },
  });
}

/** One page of order headers. Falls back to no customer data when Shopify denies it. */
async function fetchPage(ctx, { query, after }) {
  try {
    const data = await request(ctx, 'ordersPage', { after: after || null, query }, { pii: ctx.pii });
    return data?.orders;
  } catch (err) {
    if (ctx.pii && PII_DENIED.test(String(err.message))) { ctx.pii = false; return fetchPage(ctx, { query, after }); }
    throw err;
  }
}

/**
 * Completes one order node in place: shipping, fulfilments, discount
 * applications, refunds with their lines, and every line item — over as many
 * requests as it takes, each well under the cost limit. Nothing is truncated:
 * anything that does not fit is recorded in `node.incomplete`, which holds the
 * whole order back (mapShopifyOrder).
 */
async function fetchOrderDetail(ctx, node) {
  const data = await request(ctx, 'orderDetail', { id: node.id });
  const d = data?.order;
  if (!d) { node.incomplete = ['Shopify returned no order detail']; return node; }
  const incomplete = [];
  node.shippingLines = d.shippingLines;
  node.fulfillments = d.fulfillments || [];
  node.discountApplications = d.discountApplications;
  if (d.discountApplications?.pageInfo?.hasNextPage) incomplete.push(`more than ${LIMITS.discountApplications} discount applications`);
  const lines = [...(d.lineItems?.nodes || [])];
  let page = d.lineItems?.pageInfo;
  while (page?.hasNextPage && lines.length < LIMITS.linesPerOrder) {
    const more = (await request(ctx, 'orderLines', { id: node.id, after: page.endCursor }))?.order?.lineItems;
    if (!more) { incomplete.push('Shopify returned no further line items'); break; }
    lines.push(...(more.nodes || []));
    page = more.pageInfo;
  }
  node.lineItems = { nodes: lines, pageInfo: { hasNextPage: Boolean(page?.hasNextPage) || lines.length > LIMITS.linesPerOrder } };
  if (lines.some((li) => (li.taxLines || []).length >= LIMITS.taxLinesPerLine)) incomplete.push(`a line has ${LIMITS.taxLinesPerLine} or more tax lines`);
  // refunds is a plain list: a full list may have been cut off, so it holds the order back.
  const refunds = d.refunds || [];
  if (refunds.length >= LIMITS.refundsPerOrder) incomplete.push(`${LIMITS.refundsPerOrder} or more refunds`);
  else {
    for (const r of refunds) {
      const rd = (await request(ctx, 'refundDetail', { id: r.id }))?.node;
      if (!rd) { incomplete.push(`refund ${r.id} detail is missing`); continue; }
      r.refundLineItems = rd.refundLineItems; r.refundShippingLines = rd.refundShippingLines;
      if (rd.refundLineItems?.pageInfo?.hasNextPage) incomplete.push(`a refund has more than ${LIMITS.refundLines} lines`);
      if (rd.refundShippingLines?.pageInfo?.hasNextPage) incomplete.push(`a refund has more than ${LIMITS.refundShippingLines} shipping lines`);
    }
  }
  node.refunds = refunds;
  if (incomplete.length) node.incomplete = incomplete.map((x) => `${x}; held back so it is never half-recorded`);
  return node;
}

/* ------------------------------------------------------------------ compare */

const ORDER_FIELDS = ['order_date', 'currency', 'order_value', 'customer_name', 'customer_email', 'customer_phone', 'payment_method', 'payment_status'];
const ITEM_FIELDS = ['sku', 'title', 'quantity', 'item_price', 'item_tax', 'promotion_discount'];
const stable = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`
  : Array.isArray(v) ? `[${v.map(stable).join(',')}]` : JSON.stringify(v ?? null));
const sameValue = (a, b) => {
  if (a instanceof Date) a = a.toISOString();
  if (b instanceof Date) b = b.toISOString();
  if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
  if (/^\d{4}-\d{2}-\d{2}T/.test(String(a)) || /^\d{4}-\d{2}-\d{2}T/.test(String(b))) return new Date(a).getTime() === new Date(b).getTime();
  if (typeof a === 'number' || typeof b === 'number' || /^-?\d+(\.\d+)?$/.test(String(a))) return Number(a) === Number(b);
  return String(a) === String(b);
};
// The payload minus the bookkeeping that changes on every touch.
const payloadKey = (s) => stable({ ...(s || {}), updated_at: null });

/** What applying these orders would do, against what is stored now. Reads only. */
async function diff(client, orders) {
  const ids = orders.map((o) => o.source_order_id);
  const names = orders.map((o) => o.shopify.name).filter(Boolean);
  const { rows: existing } = ids.length ? await client.query(
    `SELECT id, source_order_id, order_status, ${ORDER_FIELDS.join(', ')}, source_payload FROM orders
     WHERE channel = $1 AND source_order_id = ANY($2)`, [CHANNEL, ids]) : { rows: [] };
  const byId = new Map(existing.map((r) => [r.source_order_id, r]));
  // A website order typed in by hand under the Shopify number ("#1001" or "1001"):
  // importing would ship it twice, so it is held back for a person to reconcile.
  const plain = names.flatMap((n) => [n, n.replace(/^#/, '')]);
  const { rows: manual } = plain.length ? await client.query(
    `SELECT id, source_order_id FROM orders WHERE channel = $1 AND source <> $2 AND source_order_id = ANY($3)`,
    [CHANNEL, SOURCE, plain]) : { rows: [] };
  const manualByNumber = new Map(manual.map((r) => [r.source_order_id.replace(/^#/, ''), r]));
  const { rows: items } = existing.length ? await client.query(
    `SELECT order_id, source_line_item_id, ${ITEM_FIELDS.join(', ')} FROM order_items WHERE order_id = ANY($1)`,
    [existing.map((r) => r.id)]) : { rows: [] };
  const itemsByKey = new Map(items.map((r) => [`${r.order_id}|${r.source_line_item_id}`, r]));
  // Locked: stock has left (dispatch movement, or a parcel past dispatch) or is
  // reserved for a parcel. Its lines must keep matching what Inventory recorded.
  // Active: any shipment that is not cancelled. Shipped: stock has left (dispatch movement, or a parcel past dispatch).
  // A Shopify cancellation of an active order that has not shipped is followed after the page is written
  // (followShopifyCancellations); of a shipped one, it is a conflict for a person.
  const eids = existing.map((r) => Number(r.id));
  const { rows: ops } = eids.length ? await client.query(
    `SELECT o.id,
       (EXISTS (SELECT 1 FROM inventory_movements m WHERE m.order_id = o.id AND m.movement_type = 'shipment_dispatched')
        OR EXISTS (SELECT 1 FROM order_shipments s WHERE s.order_id = o.id AND s.shipment_status = ANY($2))
        OR EXISTS (SELECT 1 FROM shipment_orders so JOIN order_shipments s ON s.id = so.shipment_id
                   WHERE so.order_id = o.id AND so.detached_at IS NULL AND s.shipment_status = ANY($2))
        OR EXISTS (SELECT 1 FROM inventory_reservations r JOIN order_shipments s ON s.id = r.shipment_id
                   WHERE r.status = 'active' AND (s.order_id = o.id OR EXISTS (
                     SELECT 1 FROM shipment_orders so WHERE so.shipment_id = s.id AND so.order_id = o.id AND so.detached_at IS NULL)))) AS locked,
       (EXISTS (SELECT 1 FROM inventory_movements m WHERE m.order_id = o.id AND m.movement_type = 'shipment_dispatched')
        OR EXISTS (SELECT 1 FROM order_shipments s WHERE s.order_id = o.id AND s.shipment_status = ANY($2))
        OR EXISTS (SELECT 1 FROM shipment_orders so JOIN order_shipments s ON s.id = so.shipment_id
                   WHERE so.order_id = o.id AND so.detached_at IS NULL AND s.shipment_status = ANY($2))) AS shipped,
       (EXISTS (SELECT 1 FROM order_shipments s WHERE s.order_id = o.id AND s.shipment_status <> 'cancelled')
        OR EXISTS (SELECT 1 FROM shipment_orders so JOIN order_shipments s ON s.id = so.shipment_id
                   WHERE so.order_id = o.id AND so.detached_at IS NULL AND s.shipment_status <> 'cancelled')) AS active
     FROM orders o WHERE o.id = ANY($1)`, [eids, SHIPPED_STATUSES]) : { rows: [] };
  const opsById = new Map(ops.map((r) => [Number(r.id), r]));

  const out = { create: [], update: [], unchanged: [], conflicts: [], duplicates: [], newItems: 0, changedItems: 0, followCancels: 0 };
  for (const o of orders) {
    const cur = byId.get(o.source_order_id);
    if (!cur) {
      const dup = o.shopify.name && manualByNumber.get(o.shopify.name.replace(/^#/, ''));
      if (dup) { out.duplicates.push({ name: o.shopify.name, shopifyId: o.source_order_id, existingId: Number(dup.id), existingNumber: dup.source_order_id }); continue; }
      out.create.push(o); out.newItems += o.items.length; continue;
    }
    const id = Number(cur.id);
    const op = opsById.get(id) || {};
    const prevSynced = cur.source_payload?.shopify?.synced || {};
    const changes = {};
    const conflicts = [];
    for (const f of ORDER_FIELDS) {
      if (o[f] === null && cur[f] !== null) continue;                       // never wipe
      if ((f === 'payment_status' || f === 'payment_method') && cur[f] !== null && !sameValue(cur[f], prevSynced[f])) continue; // the team's value stands
      if (!sameValue(cur[f], o[f])) changes[f] = { from: cur[f] instanceof Date ? cur[f].toISOString() : cur[f], to: o[f] };
    }
    // Once stock is reserved or has left, the order's value is what Logistics and the stock
    // ledger were working to: a later Shopify total is a conflict, not an overwrite.
    if (op.locked && changes.order_value) {
      const fmt = (v) => (v === null || v === undefined ? '—' : `₹${Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`);
      conflicts.push({ kind: 'value_locked', from: changes.order_value.from, to: changes.order_value.to,
        detail: `Shopify total changed from ${fmt(changes.order_value.from)} to ${fmt(changes.order_value.to)} after stock was reserved or dispatched. Briyo keeps ${fmt(changes.order_value.from)}.` });
      delete changes.order_value;
    }
    let followCancel = false;
    if (o.cancelled && cur.order_status !== 'cancelled') {
      if (op.shipped) conflicts.push({ kind: CANCELLED_AFTER_DISPATCH.kind, detail: CANCELLED_AFTER_DISPATCH.detail });
      else if (op.active || op.locked) followCancel = ['new', 'confirmed'].includes(cur.order_status);
      else changes.order_status = { from: cur.order_status, to: 'cancelled' };
    }
    let added = 0; let changedItems = 0;
    for (const it of o.items) {
      const ex = itemsByKey.get(`${id}|${it.source_line_item_id}`);
      if (!ex) added += 1;
      else if (ITEM_FIELDS.some((f) => !sameValue(ex[f], it[f]))) changedItems += 1;
    }
    if (op.locked && (added || changedItems)) {
      conflicts.push({ kind: 'lines_locked', detail: `${added + changedItems} line${added + changedItems > 1 ? 's' : ''} changed in Shopify after stock was reserved or dispatched. Not applied.`, lines: added + changedItems });
      added = 0; changedItems = 0;
    }
    const payloadChanged = payloadKey(cur.source_payload?.shopify) !== payloadKey(o.shopify);
    const entry = { o, id, changes, payloadChanged, added, changedItems, locked: Boolean(op.locked), conflicts, followCancel };
    out.newItems += added; out.changedItems += changedItems;
    if (followCancel) out.followCancels += 1;
    if (conflicts.length) out.conflicts.push({ id, name: o.shopify.name, shopifyId: o.source_order_id, conflicts });
    if (Object.keys(changes).length || payloadChanged || added || changedItems) out.update.push(entry);
    else out.unchanged.push(entry);
  }
  return out;
}

/** Adds one page's unmatched order lines to the run's running summary (code → lines, units). */
async function accumulateUnmapped(db, orders, acc) {
  const items = orders.flatMap((o) => o.items);
  if (!items.length) return;
  const known = await resolveSkuIds(db, CHANNEL, items.map((it) => it.sku));
  for (const it of items) {
    const code = String(it.sku || '').trim();
    if (code && known.has(code.toLowerCase())) continue;
    const k = code.toLowerCase();
    const u = acc.get(k) || { code: code || null, title: it.title, lines: 0, units: 0 };
    u.lines += 1; u.units += it.quantity;
    acc.set(k, u);
  }
}

/* ------------------------------------------------------------------ Shopify cancellations */

export const CANCELLED_IN_SHOPIFY = 'cancelled in Shopify';
const CANCELLED_AFTER_DISPATCH = { kind: 'cancelled_after_dispatch',
  detail: 'Cancelled in Shopify after its parcel was dispatched, so stock has already left. Not cancelled automatically: check whether the parcel left, record the return in Inventory if it comes back, then cancel the order here.' };
const CANCELLED_SHARED = { kind: 'cancelled_with_shared_shipment',
  detail: 'Cancelled in Shopify, but its parcel also carries other open orders. Not cancelled automatically: take it out of the shared shipment, then cancel it here.' };

/**
 * Makes website orders follow a Shopify cancellation (source_payload.shopify.cancelled_at) when nothing has left the
 * warehouse. For each such order still New / Confirmed in Briyo (`orderIds` limits it to those; null = all of them):
 *   - every live parcel Not ready / Packed, none shared with another open order → each parcel is cancelled, its reserved
 *     stock released, and the order cancelled; every change recorded with reason "cancelled in Shopify";
 *   - a parcel dispatched or later (or a dispatch movement) → left as it is; one 'cancelled_after_dispatch' conflict, and
 *     the parcel shows under "Courier updates to check" (lib/courier-check.js) until a person completes or cancels it;
 *   - a parcel shared with another open order → left as it is; one 'cancelled_with_shared_shipment' conflict.
 * Each conflict is recorded on the order once. Runs in the caller's transaction (the sync's page, or a one-off run),
 * locking each order, then its parcels, as an order edit does. `dryRun` reads only and writes nothing.
 * Returns { cancelled: [{ id, name, shipments, released }], flagged: [{ id, name, shopifyId, kind, detail }] }.
 */
export async function followShopifyCancellations(client, { orderIds = null, actor, runId = null, dryRun = false } = {}) {
  const out = { cancelled: [], flagged: [] };
  if (Array.isArray(orderIds) && !orderIds.length) return out;
  const { rows: orders } = await client.query(
    `SELECT o.id, o.source_order_id, o.order_status, o.source_payload->'shopify'->>'name' AS name,
            o.source_payload->'shopify'->>'cancelled_at' AS cancelled_at,
            EXISTS (SELECT 1 FROM inventory_movements m WHERE m.order_id = o.id AND m.movement_type = 'shipment_dispatched') AS stock_left
     FROM orders o
     WHERE o.channel = $1 AND o.order_status IN ('new','confirmed')
       AND coalesce(o.source_payload->'shopify'->>'cancelled_at', '') <> ''
       AND ($2::bigint[] IS NULL OR o.id = ANY($2))
     ORDER BY o.id ${dryRun ? '' : 'FOR UPDATE OF o'}`, [CHANNEL, orderIds ? orderIds.map(Number) : null]);
  for (const o of orders) {
    const id = Number(o.id);
    const { rows: ships } = await client.query(
      `SELECT s.id, s.shipment_status, s.tracking_id,
              EXISTS (SELECT 1 FROM inventory_movements m WHERE m.shipment_id = s.id AND m.movement_type = 'shipment_dispatched') AS stock_left,
              (EXISTS (SELECT 1 FROM orders x WHERE x.id = s.order_id AND x.id <> $1 AND x.order_status <> 'cancelled')
               OR EXISTS (SELECT 1 FROM shipment_orders so JOIN orders x ON x.id = so.order_id
                          WHERE so.shipment_id = s.id AND so.detached_at IS NULL AND so.order_id <> $1 AND x.order_status <> 'cancelled')) AS shared
       FROM order_shipments s
       WHERE s.id IN (SELECT id FROM order_shipments WHERE order_id = $1
                      UNION SELECT shipment_id FROM shipment_orders WHERE order_id = $1 AND detached_at IS NULL)
         AND s.shipment_status <> 'cancelled'
       ORDER BY s.id ${dryRun ? '' : 'FOR UPDATE OF s'}`, [id]);
    const held = o.stock_left || ships.some((sh) => SHIPPED_STATUSES.includes(sh.shipment_status) || sh.stock_left) ? CANCELLED_AFTER_DISPATCH
      : ships.some((sh) => sh.shared) ? CANCELLED_SHARED : null;
    const name = o.name || o.source_order_id;
    if (held) {
      out.flagged.push({ id, name, shopifyId: o.source_order_id, kind: held.kind, detail: held.detail });
      if (dryRun) continue;
      const { rows: seen } = await client.query(
        `SELECT 1 FROM order_events WHERE order_id = $1 AND event_type = 'shopify_sync_conflict' AND metadata->>'kind' = $2 LIMIT 1`, [id, held.kind]);
      if (!seen.length) await logEvent(client, id, 'shopify_sync_conflict', actor, { run: runId || undefined, kind: held.kind, detail: held.detail });
      continue;
    }
    const entry = { id, name, shipments: ships.map((sh) => ({ id: Number(sh.id), from: sh.shipment_status, tracking_id: sh.tracking_id || null })), released: 0 };
    out.cancelled.push(entry);
    if (dryRun) continue;
    const why = { reason: CANCELLED_IN_SHOPIFY, shopify_cancelled_at: o.cancelled_at, run: runId || undefined };
    for (const sh of ships) {
      await client.query(
        `UPDATE order_shipments SET shipment_status = 'cancelled', version = version + 1, updated_at = now(), updated_by = $2 WHERE id = $1`,
        [sh.id, actor]);
      await logEvent(client, id, 'shipment_status_changed', actor, { shipment_id: Number(sh.id), changes: { shipment_status: { from: sh.shipment_status, to: 'cancelled' } }, ...why });
      const r = await releaseShipmentStock(sh.id, { actor, reason: CANCELLED_IN_SHOPIFY }, client);
      if (r.released) {
        entry.released += r.released;
        await logEvent(client, id, 'stock_released', actor, { shipment_id: Number(sh.id), reason: CANCELLED_IN_SHOPIFY, reservations: r.released });
      }
    }
    await client.query(
      `UPDATE orders SET order_status = 'cancelled', version = version + 1, updated_at = now(), updated_by = $2 WHERE id = $1`, [id, actor]);
    await logEvent(client, id, 'order_status_changed', actor, { changes: { order_status: { from: o.order_status, to: 'cancelled' } }, ...why });
  }
  return out;
}

/* ------------------------------------------------------------------ apply */

// Attribution needs a referral value or a discount code on the order; anything else is skipped cheaply.
const hasReferralInput = (o) => Boolean(o.financial && (o.shopify.referral || o.financial.discount_codes.length));
const attributionInput = (o) => ({ orderedAt: o.order_date, discountCodes: o.financial.discount_codes, customAttributes: o.financial.custom_attributes });

/** Writes one page of planned orders, in the caller's transaction. Returns counts. */
async function applyPage(client, orders, { actor, runId }) {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('orders:shopify-sync'))`);
  const d = await diff(client, orders);
  const ids = new Map([...d.update, ...d.unchanged].map((u) => [u.o.source_order_id, u.id]));

  if (d.create.length) {
    const c = d.create;
    const { rows } = await client.query(
      `INSERT INTO orders (channel, dispatch_type, fulfillment_type, source, order_status, source_order_id, order_date, currency, order_value,
                           customer_name, customer_email, customer_phone, payment_method, payment_status, source_payload, created_by, updated_by)
       SELECT $1, 'easy_ship', 'merchant', $2, x.status, x.sid, x.dt, x.cur, x.val, x.cn, x.ce, x.cp, x.pm, x.ps, x.pl, $3, $3 FROM unnest(
         $4::text[], $5::timestamptz[], $6::text[], $7::numeric[], $8::text[], $9::text[], $10::text[], $11::text[], $12::text[], $13::jsonb[], $14::text[])
         AS x(sid, dt, cur, val, cn, ce, cp, pm, ps, pl, status)
       ON CONFLICT (channel, source_order_id) DO NOTHING
       RETURNING id, source_order_id`,
      [CHANNEL, SOURCE, actor, c.map((o) => o.source_order_id), c.map((o) => o.order_date), c.map((o) => o.currency),
        c.map((o) => o.order_value), c.map((o) => o.customer_name), c.map((o) => o.customer_email), c.map((o) => o.customer_phone),
        c.map((o) => o.payment_method), c.map((o) => o.payment_status), c.map((o) => JSON.stringify({ shopify: o.shopify })),
        // A new order is "new"; cancelled in Shopify before Briyo ever saw it → cancelled. Never "completed".
        c.map((o) => (o.cancelled ? 'cancelled' : 'new'))]);
    if (rows.length !== c.length) throw bad('Another sync added some of these orders at the same moment. Run the sync again.', 409);
    for (const r of rows) ids.set(r.source_order_id, Number(r.id));
    const byId = new Map(c.map((o) => [o.source_order_id, o]));
    await client.query(
      `INSERT INTO order_events (order_id, event_type, actor, metadata) SELECT unnest($1::bigint[]), 'order_created', $3, unnest($2::jsonb[])`,
      [rows.map((r) => Number(r.id)), rows.map((r) => {
        const o = byId.get(r.source_order_id);
        return JSON.stringify({ source: SOURCE, channel: CHANNEL, shopify_name: o.shopify.name, source_order_id: o.source_order_id,
          order_value: o.order_value, items: o.items.length, run: runId || undefined, cancelled: o.cancelled || undefined });
      }), actor]);
  }

  for (const u of d.update) {
    const keys = Object.keys(u.changes);
    if (keys.length || u.payloadChanged) {
      const sets = keys.map((k, i) => `${k} = $${i + 3}`);
      await client.query(
        `UPDATE orders SET ${[...sets, `source_payload = coalesce(source_payload, '{}'::jsonb) || $${keys.length + 3}::jsonb`].join(', ')},
           version = version + 1, updated_at = now(), updated_by = $2 WHERE id = $1`,
        [u.id, actor, ...keys.map((k) => u.changes[k].to), JSON.stringify({ shopify: u.o.shopify })]);
    }
    if (keys.length || u.added || u.changedItems) {
      await logEvent(client, u.id, 'shopify_sync_updated', actor, {
        run: runId || undefined, changes: u.changes, items_added: u.added || undefined, items_updated: u.changedItems || undefined,
      });
    }
  }
  // A conflict is recorded on the order once, and again only when Shopify has changed the order since —
  // never on every poll.
  const withConflicts = [...d.update, ...d.unchanged].filter((u) => u.conflicts.length);
  if (withConflicts.length) {
    const { rows: seen } = await client.query(
      `SELECT DISTINCT order_id, metadata->>'kind' AS kind FROM order_events WHERE event_type = 'shopify_sync_conflict' AND order_id = ANY($1)`,
      [withConflicts.map((u) => u.id)]);
    const logged = new Set(seen.map((r) => `${r.order_id}|${r.kind}`));
    for (const u of withConflicts) {
      for (const c of u.conflicts) {
        if (!u.payloadChanged && logged.has(`${u.id}|${c.kind}`)) continue;
        await logEvent(client, u.id, 'shopify_sync_conflict', actor, { run: runId || undefined, kind: c.kind, detail: c.detail, lines: c.lines, from: c.from, to: c.to });
      }
    }
  }

  const lockedIds = new Set([...d.update, ...d.unchanged].filter((u) => u.locked).map((u) => u.id));
  const all = d.create.concat(d.update.map((u) => u.o), d.unchanged.map((u) => u.o))
    .flatMap((o) => o.items.map((it) => ({ ...it, order_id: ids.get(o.source_order_id) })))
    .filter((x) => x.order_id && !lockedIds.has(x.order_id));
  // Shopify SKU → master SKU: exact master code first, then the `website` platform mapping. Never guessed.
  const skuIds = await resolveSkuIds(client, CHANNEL, all.map((x) => x.sku));
  const skuIdOf = (x) => (x.sku ? skuIds.get(String(x.sku).trim().toLowerCase()) ?? null : null);
  let added = 0; let updated = 0;
  if (all.length) {
    // Lines a person matched by hand (they had no code): kept while Shopify still sends no code; when Shopify now
    // sends one, code resolution takes over below and the change is recorded on the order.
    const { rows: handMatched } = await client.query(
      `SELECT oi.id, oi.order_id, oi.source_line_item_id, oi.sku_id, oi.matched_units_per_listing, oi.matched_by, oi.match_reason, s.sku AS matched_sku
       FROM order_items oi JOIN unnest($1::bigint[], $2::text[]) AS x(order_id, line) ON x.order_id = oi.order_id AND x.line = oi.source_line_item_id
       LEFT JOIN skus s ON s.id = oi.sku_id
       WHERE oi.matched_units_per_listing IS NOT NULL`,
      [all.map((x) => x.order_id), all.map((x) => x.source_line_item_id)]);
    const { rows } = await client.query(
      `INSERT INTO order_items (order_id, source_line_item_id, sku, title, quantity, item_price, item_tax, price_excl_tax,
                                promotion_discount, promotion_id, shipping_price, shipping_tax, sku_id)
       SELECT * FROM unnest($1::bigint[], $2::text[], $3::text[], $4::text[], $5::int[], $6::numeric[], $7::numeric[],
                            $8::numeric[], $9::numeric[], $10::text[], $11::numeric[], $12::numeric[], $13::int[])
       ON CONFLICT (order_id, source_line_item_id) DO UPDATE SET
         sku = EXCLUDED.sku, title = EXCLUDED.title, quantity = EXCLUDED.quantity, item_price = EXCLUDED.item_price,
         item_tax = EXCLUDED.item_tax, promotion_discount = EXCLUDED.promotion_discount,
         sku_id = CASE WHEN lower(order_items.sku) IS NOT DISTINCT FROM lower(EXCLUDED.sku)
                       THEN coalesce(EXCLUDED.sku_id, order_items.sku_id) ELSE EXCLUDED.sku_id END,
         -- A hand match belongs to the code-less line it was made on: a new code from Shopify ends it.
         matched_units_per_listing = CASE WHEN lower(order_items.sku) IS NOT DISTINCT FROM lower(EXCLUDED.sku) THEN order_items.matched_units_per_listing END,
         matched_by = CASE WHEN lower(order_items.sku) IS NOT DISTINCT FROM lower(EXCLUDED.sku) THEN order_items.matched_by END,
         matched_at = CASE WHEN lower(order_items.sku) IS NOT DISTINCT FROM lower(EXCLUDED.sku) THEN order_items.matched_at END,
         match_reason = CASE WHEN lower(order_items.sku) IS NOT DISTINCT FROM lower(EXCLUDED.sku) THEN order_items.match_reason END,
         updated_at = now()
       WHERE (order_items.sku, order_items.title, order_items.quantity, order_items.item_price, order_items.item_tax, order_items.promotion_discount)
         IS DISTINCT FROM (EXCLUDED.sku, EXCLUDED.title, EXCLUDED.quantity, EXCLUDED.item_price, EXCLUDED.item_tax, EXCLUDED.promotion_discount)
       RETURNING (xmax = 0) AS inserted`,
      [all.map((x) => x.order_id), all.map((x) => x.source_line_item_id), all.map((x) => x.sku), all.map((x) => x.title),
        all.map((x) => x.quantity), all.map((x) => x.item_price), all.map((x) => x.item_tax), all.map((x) => x.price_excl_tax),
        all.map((x) => x.promotion_discount), all.map((x) => x.promotion_id), all.map((x) => x.shipping_price),
        all.map((x) => x.shipping_tax), all.map(skuIdOf)]);
    added = rows.filter((r) => r.inserted).length;
    updated = rows.length - added;
    // Hand matches that Shopify's new code replaced: one event each, with what the line was and what it is now.
    if (handMatched.length) {
      const { rows: now } = await client.query(
        `SELECT oi.id, oi.sku, oi.sku_id, s.sku AS resolved_sku FROM order_items oi LEFT JOIN skus s ON s.id = oi.sku_id
         WHERE oi.id = ANY($1) AND oi.matched_units_per_listing IS NULL`, [handMatched.map((h) => h.id)]);
      for (const n of now) {
        const h = handMatched.find((x) => Number(x.id) === Number(n.id));
        await logEvent(client, Number(h.order_id), 'item_match_superseded', actor, {
          run: runId || undefined, line_id: Number(h.id), code: n.sku,
          from: { sku: h.matched_sku, sku_id: h.sku_id, units_per_listing: h.matched_units_per_listing, matched_by: h.matched_by, match_reason: h.match_reason },
          to: { sku: n.resolved_sku || null, sku_id: n.sku_id, resolved: n.sku_id !== null },
        });
      }
    }
    // Unchanged lines whose SKU has since been mapped (a master code, or a website platform SKU).
    await client.query(
      `UPDATE order_items oi SET sku_id = r.sku_id, updated_at = now() FROM (
         SELECT oi2.id, coalesce(
           (SELECT s.id FROM skus s WHERE lower(s.sku) = lower(oi2.sku)),
           (SELECT m.sku_id FROM sku_platform_mappings m WHERE m.platform = $2 AND lower(m.platform_sku) = lower(oi2.sku)
            ORDER BY m.duplicate_override, m.created_at, m.id LIMIT 1)) AS sku_id
         FROM order_items oi2 WHERE oi2.order_id = ANY($1) AND oi2.sku_id IS NULL AND oi2.sku IS NOT NULL) r
       WHERE oi.id = r.id AND r.sku_id IS NOT NULL`, [[...new Set(all.map((x) => x.order_id))], CHANNEL]);
  }
  // Financial snapshots, in this same transaction: for every order on the page that
  // Briyo holds — locked ones included, since this never touches order_value,
  // order_items or stock — and only when Shopify's financial record has changed.
  let snapshots = 0;
  for (const o of d.create.concat(d.update.map((u) => u.o), d.unchanged.map((u) => u.o))) {
    const orderId = ids.get(o.source_order_id);
    if (!orderId || !o.financial) continue;
    if ((await recordFinancialSnapshot(client, orderId, o.financial, { runId })).recorded) snapshots += 1;
  }
  // Affiliate attribution (Phase 1E), same transaction. Decided once, when Briyo first imports the order, and
  // never re-evaluated by a later sync: a reactivated affiliate or a changed window cannot reach back to old
  // orders, and orders imported before this existed are never attributed retroactively.
  let attributions = 0;
  for (const o of d.create) {
    const orderId = ids.get(o.source_order_id);
    if (!orderId || !hasReferralInput(o)) continue;
    const r = await attributeOrder(client, orderId, attributionInput(o), { actor });
    if (r?.recorded) attributions += 1;
  }
  // External fulfilments (Buy with Amazon) → Briyo shipments, same transaction; never the stock flow.
  const external = { created: 0, updated: 0, cancelled: 0, skipped: [] };
  for (const o of d.create.concat(d.update.map((u) => u.o), d.unchanged.map((u) => u.o))) {
    const orderId = ids.get(o.source_order_id);
    if (!orderId) continue;
    const r = await mirrorExternalFulfillments(client, orderId, o.shopify, { actor, logEvent });
    external.created += r.created; external.updated += r.updated; external.cancelled += r.cancelled;
    external.skipped.push(...r.skipped.map((x) => ({ ...x, order: o.shopify.name })));
  }
  // Shopify cancellations of orders whose parcels have not left: cancelled here with them, reserved stock released.
  const follow = await followShopifyCancellations(client, {
    orderIds: [...d.update, ...d.unchanged].filter((u) => u.followCancel).map((u) => u.id), actor, runId });
  const conflicts = d.conflicts.concat(follow.flagged.map((f) => ({ id: f.id, name: f.name, shopifyId: f.shopifyId, conflicts: [{ kind: f.kind, detail: f.detail }] })));
  // Delta Velocity parcels are mirrored after this page commits (lib/delta-velocity.js), each order in its own
  // transaction locked order-first: here, the page still holds its order lines.
  const deltaVelocity = d.create.concat(d.update.map((u) => u.o), d.unchanged.map((u) => u.o))
    .filter((o) => ids.get(o.source_order_id) && dvFulfillments(o.shopify).length)
    .map((o) => ({ orderId: ids.get(o.source_order_id), shopify: o.shopify }));
  return {
    created: d.create.length, updated: d.update.length, unchanged: d.unchanged.length,
    itemsCreated: added, itemsUpdated: updated, conflicts, duplicates: d.duplicates, snapshots, attributions, external, deltaVelocity,
    cancellationsFollowed: follow.cancelled.length,
  };
}

/* ------------------------------------------------------------------ runs */

/** Validates the requested window. Shopify returns at most the last 60 days without read_all_orders. */
export function resolveWindow({ mode = 'window', days, from, to, orderId } = {}, now = new Date(), { maxDays } = {}) {
  if (mode === 'incremental') return { mode };
  // Full order history: only after runShopifySync has confirmed read_all_orders with Shopify.
  if (mode === 'all') return { mode, chain_started_at: now.toISOString() };
  // One order by its GID (the orders/create webhook): the same import path, nothing else.
  if (mode === 'order') {
    if (!/^gid:\/\/shopify\/Order\/\d{1,20}$/.test(String(orderId || ''))) throw bad('Not a Shopify order id.');
    return { mode, orderId };
  }
  const max = maxDays || maxWindowDays();
  // A date picked as a day ("2026-10-08") is the whole IST business day: from its 00:00 IST to the next
  // day's 00:00 IST (never later than now). A full ISO instant is taken as given.
  const DAY = /^\d{4}-\d{2}-\d{2}$/;
  const end = to ? (DAY.test(to) ? new Date(Math.min(istDayEnd(to)?.getTime() ?? NaN, now.getTime())) : new Date(to)) : now;
  let start;
  if (days !== undefined && days !== null && days !== '') {
    const n = Number(days);
    if (!Number.isInteger(n) || n < 1) throw bad('Choose how many days to import.');
    start = new Date(end.getTime() - n * 86400000);
  } else start = from ? (DAY.test(from) ? istDayStart(from) : new Date(from)) : null;
  if (!start || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw bad('Choose a valid date window.');
  if (start > end) throw bad('The window starts after it ends.');
  if (end > new Date(now.getTime() + 60000)) throw bad('The window cannot end in the future.');
  if ((now - start) / 86400000 > max + 0.01) {
    throw bad(max === 60
      ? 'Shopify only returns orders from the last 60 days with the current access (read_orders). Older orders need the read_all_orders scope.'
      : `The window can go back at most ${max} days.`);
  }
  return { mode: 'window', from: start.toISOString(), to: end.toISOString() };
}

async function checkpoint() {
  const row = await getSystemState(CHECKPOINT_KEY).catch(() => null);
  return row?.value || null;
}

/**
 * Fetches the run's orders page by page and either previews (no writes at all)
 * or applies each page in its own transaction. Bounded: at most
 * MAX_ORDERS_PER_RUN per run; a longer window ends "partial" with a cursor so
 * the next run continues from it. Idempotent, so a repeated or resumed run only
 * finds the remaining work.
 */
export async function runShopifySync({ window: w = {}, dryRun = true, actor = null, gql = graphql, resumeRunId = null, maxOrders = MAX_ORDERS_PER_RUN, now = new Date(), backoffMs = 1000, stop = null } = {}) {
  await ensureInventorySchema();
  await ensureOrderFinancialSnapshotSchema();
  await ensureAffiliateReferralSchema();
  const db = getPool();
  let win;
  let after = null;
  let resumed = null;
  if (resumeRunId) {
    const prev = await resumableRun(db, RUN_KIND, resumeRunId);
    win = prev.window; after = prev.cursor; resumed = prev.id;
  } else {
    // Older than 60 days only with read_all_orders, as Shopify actually reports it (never the stale stored scope).
    const reachesBack = w.mode === 'all' || (w.days !== undefined && Number(w.days) > 60)
      || (w.from && (now - new Date(String(w.from).length === 10 ? `${w.from}T00:00:00+05:30` : w.from)) / 86400000 > 60);
    const readAll = reachesBack ? await hasReadAllOrders({ gql }) : false;
    if (w.mode === 'all' && !readAll) throw bad(NO_READ_ALL, 409, { readAllOrders: false });
    win = resolveWindow(w, now, { maxDays: readAll ? 3650 : undefined });
    if (win.mode === 'incremental') {
      const since = await checkpoint();
      if (!since) throw bad('Run an initial import first; incremental sync continues from the last completed one.');
      // Five minutes of overlap (Shopify's updated_at index can lag a write slightly; re-reading is idempotent) up to
      // the fixed upper watermark taken now, kept by resumed runs of the same chain (lib/order-sync-runner.js).
      win = incrementalWindow(since, now, OVERLAP_MS);
    }
  }
  const query = searchQuery(win);
  const startedAt = new Date();

  let runId = null;
  if (!dryRun) {
    runId = await openRun(db, { channel: CHANNEL, kind: RUN_KIND, actor, window: win, resumedFrom: resumed, cursor: after,
      filename: `Shopify ${win.mode === 'incremental' ? 'incremental sync' : win.mode === 'order' ? 'webhook order' : win.mode === 'all' ? 'full history' : 'import'}` });
  }

  const t = { fetched: 0, created: 0, updated: 0, unchanged: 0, itemsCreated: 0, itemsUpdated: 0, skippedTest: 0, newItems: 0, changedItems: 0, snapshots: 0, attributions: 0, cancellationsFollowed: 0, extCreated: 0, extUpdated: 0, extCancelled: 0, extEligible: 0, dvEligible: 0, dv: { created: 0, linked: 0, updated: 0, flagged: 0 } };
  const extSkipped = [];
  const dvSkipped = [];
  const conflicts = []; const duplicates = []; const errors = [];
  const unmappedAcc = new Map();   // running summary: the run never holds every order in memory
  // `stop` is the button chain's in-process stop request; any committing run can also be asked to stop through its row.
  const ctx = { gql, pii: true, requests: 0, maxCost: null, backoffMs, stop: stop || { requested: false, by: null, at: null }, db, runId };
  const seenCursors = new Set(after ? [after] : []);
  let pages = 0;
  let hasMore = false; let maxUpdated = null;
  // Stopped by an admin (button chains only): checked before each page; a page already being applied finishes first.
  let stopped = false;
  let mark = null;
  let caught = null;
  try {
    for (;;) {
      await beat(ctx, 'fetching', {}, { force: true });
      if (ctx.stop.requested) { stopped = true; break; }
      mark = { fetched: t.fetched, skippedTest: t.skippedTest, errors: errors.length };
      const conn = await fetchPage(ctx, { query, after });
      if (!conn) throw bad('Shopify returned no orders connection.', 502);
      const mapped = [];
      for (const node of conn.nodes || []) {
        t.fetched += 1;
        if (node.updatedAt && (!maxUpdated || node.updatedAt > maxUpdated)) maxUpdated = node.updatedAt;
        if (node.test) { t.skippedTest += 1; continue; }     // Shopify test orders never reach Logistics
        if (/^gid:\/\/shopify\/Order\/\d+$/.test(String(node.id || ''))) await fetchOrderDetail(ctx, node);
        const m = mapShopifyOrder(node);
        if (m.error) { errors.push({ shopifyId: m.id || node?.id || null, name: m.name || node?.name || null, reason: m.error }); continue; }
        mapped.push(m);
      }
      if (dryRun) {
        const d = await diff(db, mapped);
        t.created += d.create.length; t.updated += d.update.length; t.unchanged += d.unchanged.length;
        t.newItems += d.newItems; t.changedItems += d.changedItems; t.cancellationsFollowed += d.followCancels;
        conflicts.push(...d.conflicts); duplicates.push(...d.duplicates);
        // Snapshots a commit would record: new orders, and held orders whose financial record changed.
        const held = [...d.update, ...d.unchanged];
        const latest = await latestSnapshotHashes(db, held.map((u) => u.id));
        t.snapshots += d.create.filter((o) => o.financial).length
          + held.filter((u) => u.o.financial && latest.get(u.id) !== snapshotHash(u.o.financial)).length;
        // External fulfilments a commit would newly mirror (read-only).
        const gids = mapped.flatMap((o) => eligibleFulfillments(o.shopify).map((f) => f.id));
        if (gids.length) {
          const { rows: seen } = await db.query(`SELECT external_fulfillment_id FROM order_shipments WHERE external_fulfillment_id = ANY($1)`, [gids]);
          t.extEligible += gids.length - seen.length;
        }
        const dvGids = mapped.flatMap((o) => dvFulfillments(o.shopify).map((f) => f.id));
        if (dvGids.length) {
          const { rows: seen } = await db.query(`SELECT external_fulfillment_id FROM order_shipments WHERE external_fulfillment_id = ANY($1)`, [dvGids]);
          t.dvEligible += dvGids.length - seen.length;
        }
        // Attributions a commit would record (read-only): new orders only, as the commit does.
        for (const o of d.create) {
          if (hasReferralInput(o) && await resolveOrderAttribution(db, attributionInput(o))) t.attributions += 1;
        }
      } else if (mapped.length) {
        await beat(ctx, 'applying', {}, { force: true });
        const r = await inTransaction((client) => applyPage(client, mapped, { actor, runId }));
        for (const k of ['created', 'updated', 'unchanged', 'itemsCreated', 'itemsUpdated', 'snapshots', 'attributions', 'cancellationsFollowed']) t[k] += r[k];
        t.extCreated += r.external.created; t.extUpdated += r.external.updated; t.extCancelled += r.external.cancelled; extSkipped.push(...r.external.skipped);
        const dv = await mirrorDeltaVelocity(r.deltaVelocity, { actor });
        for (const k of ['created', 'linked', 'updated', 'flagged']) t.dv[k] += dv[k];
        dvSkipped.push(...dv.skipped);
        conflicts.push(...r.conflicts); duplicates.push(...r.duplicates);
      }
      await accumulateUnmapped(db, mapped, unmappedAcc);
      pages += 1;
      // Pagination must move forward: "more pages" with no cursor, or a cursor already read in this run, would end the
      // run as if complete or loop for ever. Either fails the run; the page just applied is kept, the cursor stays at it.
      const next = conn.pageInfo?.endCursor || null;
      if (conn.pageInfo?.hasNextPage && !next) throw bad('Shopify said there were more orders but gave no page cursor. The sync stopped; nothing past this page was marked synced.', 502);
      if (conn.pageInfo?.hasNextPage && seenCursors.has(next)) throw bad('Shopify returned a page cursor it had already given in this run. The sync stopped so it cannot loop; nothing past this page was marked synced.', 502);
      if (next) seenCursors.add(next);
      after = next;
      hasMore = Boolean(conn.pageInfo?.hasNextPage && after);
      if (runId) await recordPageProgress(db, runId, { cursor: hasMore ? after : null, fetched: t.fetched, created: t.created, updated: t.updated, unchanged: t.unchanged, pages });
      if (!hasMore || t.fetched >= maxOrders) break;
    }
  } catch (err) {
    // Stopped during a wait inside a page: that page was not applied, so it is not counted; the run ends stopped below.
    if (err.shopifyStopped) {
      stopped = true;
      t.fetched = mark.fetched; t.skippedTest = mark.skippedTest; errors.length = mark.errors;
    } else caught = err;
  }
  if (caught) {
    const err = caught;
    if (runId) {
      await failRun(db, runId, { fetched: t.fetched, created: t.created, updated: t.updated, unchanged: t.unchanged,
        itemsCreated: t.itemsCreated, itemsUpdated: t.itemsUpdated, errorRows: errors.length + 1,
        reportedErrors: [...errors, { reason: String(err.message).slice(0, 300) }].slice(0, MAX_REPORTED),
        details: { failure: String(err.message).slice(0, 300), shopify_transient_retries: ctx.transientRetries || 0, shopify_throttle_waits: ctx.throttleWaits || 0, pages } });
    }
    throw err;
  }

  const unmapped = [...unmappedAcc.values()].sort((a, b) => b.lines - a.lines);
  // A stopped run always has work left (the stop is only checked before a page), so it is partial: the checkpoint stays.
  const partial = hasMore || stopped;
  const summary = {
    mode: win.mode, window: win, found: t.fetched, skippedTest: t.skippedTest, errors: errors.length,
    newOrders: dryRun ? t.created : undefined, ordersCreated: dryRun ? undefined : t.created,
    changed: t.updated, unchanged: t.unchanged,
    newLineItems: dryRun ? t.newItems : t.itemsCreated, changedLineItems: dryRun ? t.changedItems : t.itemsUpdated,
    unmappedSkus: unmapped.length, unmappedLines: unmapped.reduce((n, u) => n + u.lines, 0),
    conflicts: conflicts.length, possibleDuplicates: duplicates.length, partial, stopped, customerDataAvailable: ctx.pii,
    [dryRun ? 'shopifyCancellationsToFollow' : 'shopifyCancellationsFollowed']: t.cancellationsFollowed,
    [dryRun ? 'newFinancialSnapshots' : 'financialSnapshotsRecorded']: t.snapshots,
    [dryRun ? 'newAffiliateAttributions' : 'affiliateAttributionsRecorded']: t.attributions,
    shopifyRequests: ctx.requests, maxRequestedQueryCost: ctx.maxCost, shopifyTransientRetries: ctx.transientRetries || 0,
    ...(dryRun ? { newDeltaVelocityShipments: t.dvEligible }
      : { deltaVelocityShipmentsCreated: t.dv.created, deltaVelocityShipmentsLinked: t.dv.linked, deltaVelocityShipmentsUpdated: t.dv.updated,
        deltaVelocityToCheck: t.dv.flagged, deltaVelocitySkipped: dvSkipped.length }),
    ...(dryRun ? { newExternalShipments: t.extEligible }
      : { externalShipmentsCreated: t.extCreated, externalShipmentsUpdated: t.extUpdated, externalShipmentsCancelled: t.extCancelled, externalShipmentsSkipped: extSkipped.length }),
  };
  let closed = true;
  if (runId) {
    closed = await completeRun(db, runId, {
      partial, fetched: t.fetched, created: t.created, updated: t.updated, unchanged: t.unchanged, itemsCreated: t.itemsCreated, itemsUpdated: t.itemsUpdated,
      errors: errors.length, reportedErrors: errors.slice(0, MAX_REPORTED), conflicts: conflicts.length, unmappedLines: summary.unmappedLines,
      details: { conflicts: conflicts.slice(0, MAX_REPORTED), duplicates: duplicates.slice(0, MAX_REPORTED), skipped_test: t.skippedTest,
        unmapped: unmapped.slice(0, 50), customer_data: ctx.pii, max_updated_at: maxUpdated,
        financial_snapshots: t.snapshots, affiliate_attributions: t.attributions, shopify_cancellations_followed: t.cancellationsFollowed, shopify_requests: ctx.requests, max_requested_query_cost: ctx.maxCost,
        shopify_transient_retries: ctx.transientRetries || 0, shopify_throttle_waits: ctx.throttleWaits || 0, pages,
        external_shipments: { created: t.extCreated, updated: t.extUpdated, cancelled: t.extCancelled, skipped: extSkipped.slice(0, MAX_REPORTED) },
        delta_velocity: { ...t.dv, skipped: dvSkipped.slice(0, MAX_REPORTED) },
        ...(stopped ? { stopped_by: ctx.stop.by || null, stopped_at: ctx.stop.at || null } : {}) },
    });
    // The checkpoint moves only when the run has seen everything it asked for (lib/order-sync-runner.js checkpointAfter):
    // an incremental chain to its watermark, a full-history chain to its first start; never a partial or webhook run.
    // Only a run this process closed itself: a row marked interrupted meanwhile never moves the checkpoint.
    const next = closed ? checkpointAfter(win, { partial, startedAt }) : null;
    if (next) await recordSystemEvent(CHECKPOINT_KEY, next);
  }
  // An order Shopify reports cancelled / voided takes back its affiliate commission (unless paid): every run that
  // writes, the webhook's single-order runs included. Never fails the sync; the hourly run catches anything missed.
  if (!dryRun) {
    try { await reverseCommissionsOnCancelledOrders(); } catch (err) { console.error('Affiliate reversal after the Shopify sync failed:', String(err.message).slice(0, 200)); }
    // Parcels the sync updated (Buy with Amazon, Delta Velocity) move their orders to Completed once all are delivered.
    try { await syncOrderCompletion(); } catch (err) { console.error('Order auto-complete after the Shopify sync failed:', String(err.message).slice(0, 200)); }
  }
  return {
    runId, dryRun, summary, unmapped: unmapped.slice(0, 50), conflicts: conflicts.slice(0, MAX_REPORTED),
    duplicates: duplicates.slice(0, MAX_REPORTED), errors: errors.slice(0, MAX_REPORTED),
  };
}

/* ------------------------------------------------------------------ button sync / full-history recovery */

// The shared run/chain machinery (lib/order-sync-runner.js), for Shopify's runs: one chain at a time here (the
// automatic poll counts as busy), a recent 'running' row elsewhere blocks too — except single-order webhook runs —
// and the button's status leaves out the poll's and the webhook's runs.
const runner = createSyncRunner({
  kind: RUN_KIND, label: 'Shopify', isBusy: () => polling,
  runningIgnoredActors: ['shopify-webhook'], chainIgnoredActors: ['shopify-poll', 'shopify-webhook'],
  busyMessage: 'A Shopify sync is already running. It will finish on its own; check back in a minute.',
  // A live run beats before every request (each bounded at 60 s, lib/shopify.js) and every backoff wait (≤ 8 s), and
  // after every page: ten minutes with no heartbeat is many times the longest gap a working run can leave.
  staleMs: SYNC_STALE_MS,
});
let chainStop = null;                  // the button chain running in this process, if any: its stop request

/**
 * Stops the latest button sync (cooperative): the page being applied finishes, no further page is fetched, a
 * backoff wait ends at once, and the run ends "partial" with stopped_by — so the checkpoint does not move and the
 * next click continues. Works from any process: the request is recorded on the run's row and the process running
 * it picks it up at its next heartbeat (within seconds); this process's own chain is also told directly.
 * A run that shows no sign of life (a restart cut it off) cannot be stopped — it is marked interrupted instead, with
 * who noticed. `runId` (from the page's status) must be the latest run: a stop meant for a run that already ended is
 * refused, never applied to a newer one. Repeating a stop is harmless. 409 when nothing is running.
 */
export async function cancelShopifySync({ actor = null, runId = null } = {}) {
  const db = getPool();
  const rows = await runner.chain(db, ['incremental', 'all']);
  const last = rows[rows.length - 1];
  if (runId !== null && runId !== undefined && runId !== '' && (!last || Number(last.id) !== Number(runId))) {
    throw bad('That Shopify sync has already ended.', 409, { syncRunning: false, staleRunId: true });
  }
  if (chainStop) {
    if (!chainStop.requested) Object.assign(chainStop, { requested: true, by: actor, at: new Date().toISOString() });
    if (last?.status === 'running') await requestCancel(db, Number(last.id), { actor });
    return { stopping: true, runId: last ? Number(last.id) : null };
  }
  if (!last || last.status !== 'running') throw bad('No Shopify sync is running to stop.', 409, { syncRunning: false });
  if (isStaleRun(last, runner.staleMs)) {
    const ids = await runner.markInterrupted(db, { actor, ids: [Number(last.id)] });
    return { stopping: false, interrupted: ids.length > 0, runId: Number(last.id) };
  }
  await requestCancel(db, Number(last.id), { actor });
  return { stopping: true, runId: Number(last.id) };
}

/** True while a manual chain or the automatic poll is running in this process. */
export const syncBusy = () => runner.busy();
/** Refuses (409) when another sync is running here or, by its recent "running" row, in another process. */
export const assertNoSyncRunning = (db = getPool()) => runner.assertNoRunning(db);

/**
 * Starts a chain of runShopifySync runs in the background (each stops at MAX_ORDERS_PER_RUN as "partial" and the
 * next continues from its cursor). Shopify's own preconditions are checked here; one at a time is the runner's.
 * Returns at once with { started, mode, resumedFrom }; `done` settles when the chain ends (tests await it).
 */
async function startChain(mode, { actor = null, gql = graphql, maxOrders = MAX_ORDERS_PER_RUN, backoffMs } = {}) {
  await ensureInventorySchema();
  const db = getPool();
  if (gql === graphql && !shopifyConfigured()) throw bad('Shopify is not connected. Connect it from Import carts first.', 400);
  await runner.assertNoRunning(db);
  // Runs a restart cut off (no heartbeat for SYNC_STALE_MS) are closed as interrupted first, with who started this
  // one — so they stop showing as running, and a full-history chain left that way is resumed from its last saved page.
  await runner.markInterrupted(db, { actor });
  let resumable = null;
  if (mode === 'all') {
    if (!(await hasReadAllOrders({ gql }))) throw bad(NO_READ_ALL, 409, { readAllOrders: false });
    // A full-history chain left partial or failed (or cut off by a restart) is resumed, not started over.
    resumable = runner.resumableTail(await runner.chain(db, ['all']));
  } else if (!(await checkpoint())) {
    // An incremental run that failed simply runs again: the checkpoint did not move, so it re-covers its window.
    throw bad('Shopify has not been synced yet, so there is no last sync to continue from.', 409);
  }
  // This chain's stop request (POST /shopify/sync/cancel). A stopped run ends partial; returning no runId ends the chain.
  const stop = { requested: false, by: null, at: null };
  const opts = { dryRun: false, actor, gql, maxOrders, stop, ...(backoffMs === undefined ? {} : { backoffMs }) };
  const done = runner.launch({
    resumeRunId: resumable,
    failLabel: mode === 'all' ? 'full-history sync' : 'incremental sync',
    runOnce: async ({ resumeRunId }) => {
      const r = resumeRunId ? await runShopifySync({ ...opts, resumeRunId }) : await runShopifySync({ ...opts, window: { mode } });
      return stop.requested ? { ...r, runId: null } : r;
    },
  });
  chainStop = stop;
  done.catch(() => {}).finally(() => { if (chainStop === stop) chainStop = null; });
  return { started: true, mode, resumedFrom: resumable, done };
}

/**
 * The Orders page Shopify button: the orders Shopify changed since the last completed sync, up to this run's start
 * (lib: runShopifySync incremental — checkpoint less 5 min overlap, fixed upper watermark). The checkpoint moves
 * to that watermark only when the whole window has been processed; a failed run leaves it, so the next click
 * re-covers the same window. Never the full history.
 */
export const startIncrementalSync = (opts = {}) => startChain('incremental', opts);
/**
 * Admin/recovery only (POST /api/orders/shopify/sync-all; not on any button): the whole order history.
 * Needs read_all_orders as Shopify reports it. Resumes a chain left partial or failed.
 */
export const startFullHistorySync = (opts = {}) => startChain('all', opts);

/** What the Shopify button shows: the latest manual sync (incremental, or a recovery full history), across its chain. */
export const shopifySyncStatus = async () => withStop(await (async () => { await ensureInventorySchema(); return runner.status(['incremental', 'all']); })(), ['incremental', 'all']);
/** Adds whether a stop is pending, and whether the latest run was stopped by an admin (and by whom). */
async function withStop(st, modes) {
  const rows = await runner.chain(getPool(), modes);
  const last = rows[rows.length - 1];
  const stoppedBy = st.state !== 'running' && last?.status === 'partial' && last.details?.stopped_at ? last.details : null;
  return { ...st, stopping: Boolean(st.state === 'running' && (chainStop?.requested || st.cancelRequested)), stopped: Boolean(stoppedBy), stoppedBy: stoppedBy?.stopped_by || null };
}
/** The latest full-history chain only. */
export const fullHistoryStatus = async () => { await ensureInventorySchema(); return withStop(await runner.status(['all']), ['all']); };

/** Connection state for the admin card. Never includes a token or secret. */
export async function shopifyOrdersStatus() {
  await ensureInventorySchema();
  const db = getPool();
  const [{ rows: [last] }, { rows: [count] }, since] = await Promise.all([
    db.query(`SELECT id, status, started_at, completed_at, imported_by, orders_in_file, orders_created, orders_updated, conflicts, unmapped_lines, error_rows
              FROM order_imports WHERE kind = 'shopify_sync' ORDER BY id DESC LIMIT 1`),
    db.query(`SELECT count(*)::int AS n FROM orders WHERE channel = $1 AND source = $2`, [CHANNEL, SOURCE]),
    checkpoint(),
  ]);
  return {
    configured: shopifyConfigured(),
    store: process.env.SHOPIFY_STORE_DOMAIN || null,
    auth: shopifyConfigured() ? authMode() : null,
    pollEnabled: process.env.SHOPIFY_ORDERS_POLL_ENABLED === 'true',
    pollMinutes: ordersPollMinutes(),
    maxWindowDays: maxWindowDays(),
    ordersSynced: count.n,
    checkpoint: since,
    lastRun: last ? { ...last, id: Number(last.id) } : null,
  };
}

export async function shopifySyncHistory(limit = 10) {
  const { rows } = await getPool().query(
    `SELECT id, status, started_at, completed_at, imported_by, filename, orders_in_file, orders_created, orders_updated,
            orders_unchanged, items_created, items_updated, conflicts, unmapped_lines, error_rows,
            (details->>'cursor') IS NOT NULL AS resumable
     FROM order_imports WHERE kind = 'shopify_sync' ORDER BY id DESC LIMIT $1`, [limit]);
  return rows.map((r) => ({ ...r, id: Number(r.id) }));
}

/* ------------------------------------------------------------------ polling */

let polling = false;
/** Minutes between automatic order syncs: SHOPIFY_ORDERS_POLL_MINUTES, default 15, never under 5. */
export const ordersPollMinutes = () => Math.max(5, Number(process.env.SHOPIFY_ORDERS_POLL_MINUTES) || 15);

/**
 * One automatic run: the same incremental sync as "Sync now", recorded in the
 * same history (imported by "shopify-poll"). Skipped while a poll is already
 * running in this process, and before an initial import has set a checkpoint —
 * never a surprise backfill. Runs from other processes or a manual sync are
 * serialised page by page by the sync's own advisory lock. `gql` is for tests.
 */
export async function pollShopifyOrdersOnce({ gql = graphql, backoffMs } = {}) {
  if (polling || runner.busy()) return { skipped: 'already running' };
  polling = true;
  try {
    if (!(await checkpoint())) return { skipped: 'no checkpoint' };
    const r = await runShopifySync({ window: { mode: 'incremental' }, dryRun: false, actor: 'shopify-poll', gql, ...(backoffMs === undefined ? {} : { backoffMs }) });
    if (r.summary.ordersCreated || r.summary.changed || r.summary.conflicts) {
      console.log(`Shopify orders poll: ${r.summary.ordersCreated} new, ${r.summary.changed} changed, ${r.summary.conflicts} conflict(s)`);
    }
    return r;
  } finally { polling = false; }
}

/**
 * Incremental sync on a timer — opt-in only (SHOPIFY_ORDERS_POLL_ENABLED=true),
 * and only after an initial import has set a checkpoint. Separate from the
 * abandoned-checkout poll, which has its own flag and does not touch orders.
 */
export function startShopifyOrdersPoll() {
  if (process.env.SHOPIFY_ORDERS_POLL_ENABLED !== 'true') return null;
  if (!shopifyConfigured()) { console.log('Shopify orders poll: off (Shopify is not configured)'); return null; }
  const minutes = ordersPollMinutes();
  const tick = async () => {
    try { await pollShopifyOrdersOnce(); } catch (err) {
      console.error('Shopify orders poll failed:', String(err.message).slice(0, 200));
    }
  };
  const timer = setInterval(tick, minutes * 60000);
  timer.unref?.();
  console.log(`Shopify orders poll: every ${minutes} min (incremental)`);
  return timer;
}

