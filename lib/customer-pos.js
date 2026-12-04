/**
 * Customer POs: a B2B buyer's purchase order (e.g. Tata 1mg emails one), tracked from upload to AWB.
 *
 *   packing   Operations uploaded the PO. The warehouse packs it: records the products, quantities and batches.
 *   review    The warehouse marked packing complete. Operations check the lines against the PO: ready, or send back.
 *   invoice   Operations marked it ready for dispatch. Accounts upload the tax invoice.
 *   awb       The warehouse enters the courier and AWB: the parcel is dispatched and the held stock is deducted.
 *   dispatched / cancelled
 *
 * A customer PO is an ordinary order (channel + destination = the buyer, order number = the PO number) with a
 * workflow stage on top, so it shows in Orders and Overview like any order, and reuses the order machinery: product
 * lines, batch reservation, documents, the event log, the AWB rule and stock deduction at dispatch. Every step locks the
 * order, checks the version the person had open and the stage it expects, and logs who did it, in one transaction.
 * The Orders drawer and bulk dispatch cannot dispatch a PO before its last step (assertPoReadyToShip).
 */
import {
  ensureOrdersSchema, inTransaction, logEvent, lockOrders, applyShipmentUpdate, shipmentInput, insertOrder, orderInput,
  orderItems, orderDocuments, orderEvents, listDestinations, listCouriers, getDocument, bad, PO_STAGES, DISPATCH_TYPE_LABELS, DOCUMENT_FORMATS,
} from './orders.js';
import { ensureInventorySchema, shipmentStock, reserveShipmentStock, releaseShipmentStock } from './inventory.js';
import { getPool } from './db.js';
import { storage, validateDocument, newPrefixedKey, DEFAULT_FORMATS } from './storage.js';

export { PO_STAGES };
export const PO_STAGE_LABELS = {
  packing: 'Waiting for packing', review: 'Operations review', invoice: 'Waiting for invoice',
  awb: 'Waiting for AWB', dispatched: 'Dispatched', cancelled: 'Cancelled',
};
/** Which team acts at each stage (and so whose queue it sits in). */
export const PO_STAGE_TEAM = { packing: 'warehouse', review: 'operations', invoice: 'accounts', awb: 'warehouse' };

const OPEN = ['packing', 'review', 'invoice', 'awb'];
const text = (v, max) => { const s = String(v ?? '').trim(); return s ? s.slice(0, max) : null; };
const day = (v, label) => {
  const s = String(v ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`))) throw bad(`Enter the ${label}.`, 400, { field: 'po_date' });
  return s;
};

export async function ensureCustomerPoSchema() {
  await ensureOrdersSchema();
  await ensureInventorySchema();
}

const PO_COLUMNS = `
  o.id, o.channel, c.label AS channel_label, o.dispatch_type, o.destination_id, dd.name AS destination_name,
  o.source_order_id AS po_number, o.po_date::text AS po_date, o.po_stage, o.invoice_number, o.order_status, o.version,
  o.created_at, o.created_by, o.updated_at, o.updated_by,
  s.id AS shipment_id, s.version AS shipment_version, s.shipment_status, s.tracking_id, s.tracking_url, s.dispatch_date,
  cp.name AS courier_name,
  (SELECT count(*)::int FROM order_items i WHERE i.order_id = o.id) AS line_count,
  (SELECT coalesce(sum(i.quantity), 0)::int FROM order_items i WHERE i.order_id = o.id) AS total_quantity,
  (SELECT max(e.at) FROM order_events e WHERE e.order_id = o.id AND e.event_type LIKE 'po_%') AS stage_at,
  (SELECT e.metadata->>'reason' FROM order_events e WHERE e.order_id = o.id AND e.event_type = 'po_cancelled' ORDER BY e.id DESC LIMIT 1) AS cancel_reason,
  (SELECT e.actor FROM order_events e WHERE e.order_id = o.id AND e.event_type = 'po_cancelled' ORDER BY e.id DESC LIMIT 1) AS cancelled_by`;
const PO_FROM = `
  FROM orders o
  JOIN sales_channels c ON c.key = o.channel
  LEFT JOIN dispatch_destinations dd ON dd.id = o.destination_id
  LEFT JOIN LATERAL (SELECT * FROM order_shipments x WHERE x.order_id = o.id ORDER BY x.id LIMIT 1) s ON true
  LEFT JOIN courier_partners cp ON cp.id = s.courier_partner_id`;
const toPo = (r) => r && ({ ...r, id: Number(r.id), shipment_id: r.shipment_id === null ? null : Number(r.shipment_id) });

/**
 * The list's filters: month (YYYY-MM, by PO date), buyer (channel) and location (destination), plus a search.
 * The stage tabs count under the same filters, so a month and a location show their own flow.
 */
function poFilters({ month, channel, destination, q } = {}) {
  const where = ['o.po_stage IS NOT NULL'];
  const params = [];
  const p = (v) => { params.push(v); return `$${params.length}`; };
  if (/^\d{4}-\d{2}$/.test(String(month || ''))) where.push(`to_char(o.po_date, 'YYYY-MM') = ${p(String(month))}`);
  if (channel) where.push(`o.channel = ${p(String(channel))}`);
  if (/^\d+$/.test(String(destination || ''))) where.push(`o.destination_id = ${p(Number(destination))}`);
  if (q && String(q).trim()) {
    const like = p(`%${String(q).trim().toLowerCase()}%`);
    where.push(`(lower(o.source_order_id) LIKE ${like} OR lower(coalesce(dd.name, '')) LIKE ${like} OR lower(c.label) LIKE ${like}
      OR EXISTS (SELECT 1 FROM order_shipments x WHERE x.order_id = o.id AND lower(coalesce(x.tracking_id, '')) LIKE ${like}))`);
  }
  return { where, params, p };
}

export async function poCounts(filters = {}) {
  const { where, params } = poFilters(filters);
  const { rows } = await getPool().query(
    `SELECT o.po_stage, count(*)::int AS n FROM orders o JOIN sales_channels c ON c.key = o.channel
     LEFT JOIN dispatch_destinations dd ON dd.id = o.destination_id WHERE ${where.join(' AND ')} GROUP BY o.po_stage`, params);
  const counts = Object.fromEntries(PO_STAGES.map((s) => [s, 0]));
  for (const r of rows) counts[r.po_stage] = r.n;
  counts.all = rows.reduce((a, r) => a + r.n, 0);
  return counts;
}

/** What the filters can choose from: the months, buyers and locations that have POs. */
export async function poFilterOptions() {
  const [months, places] = await Promise.all([
    getPool().query(`SELECT DISTINCT to_char(po_date, 'YYYY-MM') AS m FROM orders WHERE po_stage IS NOT NULL AND po_date IS NOT NULL ORDER BY 1 DESC`),
    getPool().query(`SELECT DISTINCT o.channel, c.label AS channel_label, o.destination_id, dd.name AS destination_name
                     FROM orders o JOIN sales_channels c ON c.key = o.channel LEFT JOIN dispatch_destinations dd ON dd.id = o.destination_id
                     WHERE o.po_stage IS NOT NULL ORDER BY c.label, dd.name`),
  ]);
  const channels = [...new Map(places.rows.map((r) => [r.channel, { key: r.channel, label: r.channel_label }])).values()];
  const locations = places.rows.filter((r) => r.destination_id).map((r) => ({ id: r.destination_id, channel: r.channel, name: r.destination_name }));
  return { months: months.rows.map((r) => r.m), channels, locations };
}

/** Each location's POs (in the chosen month, or all time) by stage, with the units packed: the flow across locations. */
export async function poFlowByLocation(filters = {}) {
  const { where, params } = poFilters({ ...filters, destination: undefined });
  const { rows } = await getPool().query(
    `SELECT o.channel, c.label AS channel_label, o.destination_id, coalesce(dd.name, '—') AS destination_name, o.po_stage, count(*)::int AS n,
            coalesce(sum((SELECT sum(i.quantity) FROM order_items i WHERE i.order_id = o.id)), 0)::int AS units
     FROM orders o JOIN sales_channels c ON c.key = o.channel LEFT JOIN dispatch_destinations dd ON dd.id = o.destination_id
     WHERE ${where.join(' AND ')} GROUP BY 1, 2, 3, 4, 5 ORDER BY 2, 4`, params);
  const out = new Map();
  for (const r of rows) {
    const k = `${r.channel}|${r.destination_id ?? ''}`;
    const row = out.get(k) || { channel: r.channel, channel_label: r.channel_label, destination_id: r.destination_id, destination_name: r.destination_name,
      total: 0, units: 0, ...Object.fromEntries(PO_STAGES.map((st) => [st, 0])) };
    row[r.po_stage] += r.n;
    row.total += r.n;
    if (r.po_stage !== 'cancelled') row.units += r.units;
    out.set(k, row);
  }
  return [...out.values()];
}

export async function listCustomerPos({ stage, ...filters } = {}) {
  const { where, params, p } = poFilters(filters);
  if (stage && stage !== 'all') {
    if (stage === 'open') where.push(`o.po_stage = ANY('{${OPEN.join(',')}}')`);
    else if (PO_STAGES.includes(stage)) where.push(`o.po_stage = ${p(stage)}`);
  }
  const { rows } = await getPool().query(
    `SELECT ${PO_COLUMNS} ${PO_FROM} WHERE ${where.join(' AND ')} ORDER BY o.po_date DESC NULLS LAST, o.id DESC LIMIT 1000`, params);
  return rows.map(toPo);
}

export async function getCustomerPo(id) {
  const { rows } = await getPool().query(`SELECT ${PO_COLUMNS} ${PO_FROM} WHERE o.id = $1 AND o.po_stage IS NOT NULL`, [id]);
  const po = toPo(rows[0]);
  if (!po) return null;
  const [items, documents, events, stock] = await Promise.all([
    orderItems(id), orderDocuments(id), orderEvents(id),
    po.shipment_id ? shipmentStock(po.shipment_id) : null,
  ]);
  return { po, items, documents: documents.filter((d) => !d.removed_at), events, stock };
}

/** Buyers a PO can come from: every active destination (a buyer's warehouse, a retailer…), grouped by channel. */
export async function poBuyers() {
  return (await listDestinations()).map((d) => ({
    id: d.id, channel: d.channel, channel_label: d.channel_label, dispatch_type: d.dispatch_type,
    dispatch_type_label: DISPATCH_TYPE_LABELS[d.dispatch_type] || d.dispatch_type, name: d.name,
  }));
}

export async function poCouriers() {
  return (await listCouriers()).map((c) => ({ id: c.id, name: c.name }));
}

/** Locks the PO's order row and checks the version the person had open and the stage the step expects. */
async function lockPo(client, id, { version, stages }) {
  await lockOrders(client, [id]);
  const { rows } = await client.query(
    'SELECT id, source_order_id, po_stage, version, updated_by, order_status FROM orders WHERE id = $1', [id]);
  const o = rows[0];
  if (!o || !o.po_stage) throw bad('No such customer PO.', 404);
  if (version !== undefined && Number(version) !== o.version) {
    throw bad(`${o.updated_by || 'Someone'} changed this PO while you had it open. Reload to see their change.`, 409, { conflict: true });
  }
  if (stages && !stages.includes(o.po_stage)) {
    throw bad(`This PO is at "${PO_STAGE_LABELS[o.po_stage]}", so that step does not apply. Reload to see where it is.`, 409, { conflict: true, poStage: o.po_stage });
  }
  return o;
}

async function setStage(client, id, from, to, actor, metadata = {}) {
  await client.query('UPDATE orders SET po_stage = $2, version = version + 1, updated_at = now(), updated_by = $3 WHERE id = $1', [id, to, actor]);
  await logEvent(client, id, `po_${to === 'packing' && from === 'review' ? 'sent_back' : to}`, actor, { from, to, ...metadata });
}

async function lockShipment(client, orderId) {
  const { rows } = await client.query(
    `SELECT *, expected_delivery_date::text AS expected_delivery_date FROM order_shipments
     WHERE order_id = $1 ORDER BY id LIMIT 1 FOR UPDATE`, [orderId]);
  if (!rows[0]) throw bad('This PO has no shipment.', 409);
  return rows[0];
}

/** Validates an uploaded file and writes it to storage; returns what addDocumentTx records. Removed again on failure. */
async function storeFile({ filename, buffer }, store, formats = DEFAULT_FORMATS) {
  const name = String(filename || '').replace(/[\\/]/g, '_').trim();
  const check = validateDocument(name, buffer, formats);
  if (!check.ok) throw bad(check.error, 400, { field: 'file' });
  const key = newPrefixedKey('orders/customer-po', check.ext);
  await store.put(key, buffer, check.mime);
  return { original_filename: name.slice(0, 200), storage_path: key, mime_type: check.mime, file_size: buffer.length };
}

async function addDocumentTx(client, orderId, type, file, actor) {
  const { rows } = await client.query(
    `INSERT INTO order_documents (order_id, document_type, original_filename, storage_path, mime_type, file_size, uploaded_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [orderId, type, file.original_filename, file.storage_path, file.mime_type, file.file_size, actor]);
  const docId = Number(rows[0].id);
  await logEvent(client, orderId, 'document_uploaded', actor, { document_id: docId, document_type: type, filename: file.original_filename });
  return docId;
}

/** Runs fn with the stored file; if the database part fails, the stored object is removed so nothing is orphaned. */
async function withStoredFile(upload, store, fn, formats) {
  const file = await storeFile(upload, store, formats);
  try {
    return await fn(file);
  } catch (err) {
    await store.remove(file.storage_path).catch((e) => console.error(`Orphaned document object ${file.storage_path}:`, e.message));
    throw err;
  }
}

/**
 * Operations: a new PO from a buyer. The buyer is a destination (channel + dispatch type follow from it); the PO
 * number becomes the order number, so the same PO cannot be entered twice for that buyer's channel.
 */
export async function createCustomerPo(input, upload, { actor, store = storage() } = {}) {
  await ensureCustomerPoSchema();
  const destinationId = /^\d+$/.test(String(input?.destination_id ?? '')) ? Number(input.destination_id) : null;
  if (!destinationId) throw bad('Choose whom the PO is from.', 400, { field: 'destination_id' });
  const poNumber = text(input?.po_number, 100);
  if (!poNumber) throw bad('Enter the PO number.', 400, { field: 'po_number' });
  const poDate = day(input?.po_date, 'PO date');
  const { rows: d } = await getPool().query('SELECT channel, dispatch_type FROM dispatch_destinations WHERE id = $1 AND active', [destinationId]);
  if (!d.length) throw bad('Choose whom the PO is from.', 400, { field: 'destination_id' });
  const f = orderInput({ channel: d[0].channel, source_order_id: poNumber, dispatch_type: d[0].dispatch_type, destination_id: destinationId,
    order_date: `${poDate}T00:00` });
  if (!upload?.buffer?.length) throw bad('Attach the PO file.', 400, { field: 'file' });
  return withStoredFile(upload, store, (file) => inTransaction(async (client) => {
    const made = await insertOrder(client, f, { actor, source: 'manual' });
    if (!made) {
      const { rows } = await client.query('SELECT id, po_stage FROM orders WHERE channel = $1 AND source_order_id = $2', [f.channel, f.sourceOrderId]);
      throw bad(`PO ${poNumber} from this buyer is already in Briyo OS.`, 409, { existingId: rows[0] ? Number(rows[0].id) : undefined, field: 'po_number' });
    }
    await client.query(`UPDATE orders SET po_stage = 'packing', po_date = $2, order_status = 'confirmed' WHERE id = $1`, [made.id, poDate]);
    await addDocumentTx(client, made.id, 'purchase_order', file, actor);
    await logEvent(client, made.id, 'po_created', actor, { to: 'packing', po_number: poNumber, po_date: poDate });
    if (input?.note && String(input.note).trim()) await logEvent(client, made.id, 'note_added', actor, { note: String(input.note).trim().slice(0, 2000) });
    return made.id;
  }), DOCUMENT_FORMATS.purchase_order);
}

/** Warehouse: the batches held for the PO's lines (replaces what was held). Lines must be complete and matched. */
export async function reservePoStock(id, allocations, { actor, version }) {
  await ensureCustomerPoSchema();
  const shipmentId = await inTransaction(async (client) => {
    await lockPo(client, id, { version, stages: ['packing'] });
    return Number((await lockShipment(client, id)).id);
  });
  // reserveShipmentStock re-checks the PO is still packing (assertPoPacking) inside its own transaction.
  const r = await reserveShipmentStock(shipmentId, allocations, { actor });
  await inTransaction(async (client) => {
    await client.query('UPDATE orders SET version = version + 1, updated_at = now(), updated_by = $2 WHERE id = $1', [id, actor]);
  });
  return r;
}

export async function releasePoStock(id, { actor, version }) {
  await ensureCustomerPoSchema();
  return inTransaction(async (client) => {
    await lockPo(client, id, { version, stages: ['packing'] });
    const sh = await lockShipment(client, id);
    const r = await releaseShipmentStock(sh.id, { actor, reason: 'released while packing the customer PO', guardPo: true }, client);
    await client.query('UPDATE orders SET version = version + 1, updated_at = now(), updated_by = $2 WHERE id = $1', [id, actor]);
    return r;
  });
}

/** Warehouse: packing complete. Every line is a Briyo product and every unit has a batch held. */
export async function markPoPacked(id, { actor, version, note }) {
  await ensureCustomerPoSchema();
  const { rows: [first] } = await getPool().query('SELECT id FROM order_shipments WHERE order_id = $1 ORDER BY id LIMIT 1', [id]);
  if (!first) throw bad('No such customer PO.', 404);
  // Read before the transaction (shipmentStock runs its queries side by side, which one transaction client cannot);
  // inside it, the held total is checked again under the locks, so a release in between is caught.
  const stock = await shipmentStock(first.id);
  const heldTotal = (s) => s.lines.reduce((t, l) => t + l.reserved_quantity, 0);
  return inTransaction(async (client) => {
    const o = await lockPo(client, id, { version, stages: ['packing'] });
    const sh = await lockShipment(client, id);
    const { rows: [now] } = await client.query(`SELECT coalesce(sum(quantity), 0)::int AS n FROM inventory_reservations WHERE shipment_id = $1 AND status = 'active'`, [sh.id]);
    if (now.n !== heldTotal(stock)) throw bad('The batches changed while you were marking it. Reload and try again.', 409, { conflict: true });
    if (!stock.lines.length && !stock.unmapped.length) throw bad('Add the products packed for this PO first.', 409);
    if (stock.unmapped.length) throw bad('Every line must be a Briyo product before packing is complete.', 409);
    if (stock.state !== 'reserved') throw bad('Choose the batches for every product (the full quantity) before marking packing complete.', 409, { needsStock: true });
    if (sh.shipment_status === 'not_ready') {
      await applyShipmentUpdate(client, id, sh, shipmentInput({ shipment_status: 'packed' }), { shipment_status: 'packed' }, actor);
    }
    await setStage(client, id, o.po_stage, 'review', actor, note ? { note: String(note).trim().slice(0, 1000) } : {});
    return { stage: 'review' };
  });
}

/** Operations: the packed lines do not match the PO. Back to the warehouse with the reason; held batches stay. */
export async function sendPoBack(id, { actor, version, reason }) {
  const why = text(reason, 1000);
  if (!why) throw bad('Say what needs fixing, so the warehouse knows.', 400, { field: 'reason' });
  await ensureCustomerPoSchema();
  return inTransaction(async (client) => {
    const o = await lockPo(client, id, { version, stages: ['review'] });
    const sh = await lockShipment(client, id);
    if (sh.shipment_status === 'packed') {
      await applyShipmentUpdate(client, id, sh, shipmentInput({ shipment_status: 'not_ready' }), { shipment_status: 'not_ready' }, actor);
    }
    await setStage(client, id, o.po_stage, 'packing', actor, { reason: why });
    return { stage: 'packing' };
  });
}

/** Operations: checked against the PO; ready for dispatch. Lines and batches are locked from here. */
export async function markPoReady(id, { actor, version }) {
  await ensureCustomerPoSchema();
  return inTransaction(async (client) => {
    const o = await lockPo(client, id, { version, stages: ['review'] });
    await setStage(client, id, o.po_stage, 'invoice', actor);
    return { stage: 'invoice' };
  });
}

/** Accounts: the tax invoice (file + number). */
export async function addPoInvoice(id, input, upload, { actor, version, store = storage() }) {
  const number = text(input?.invoice_number, 60);
  if (!number) throw bad('Enter the invoice number.', 400, { field: 'invoice_number' });
  if (!upload?.buffer?.length) throw bad('Attach the tax invoice.', 400, { field: 'file' });
  await ensureCustomerPoSchema();
  return withStoredFile(upload, store, (file) => inTransaction(async (client) => {
    const o = await lockPo(client, id, { version, stages: ['invoice'] });
    await addDocumentTx(client, id, 'tax_invoice', file, actor);
    await client.query('UPDATE orders SET invoice_number = $2 WHERE id = $1', [id, number]);
    await setStage(client, id, o.po_stage, 'awb', actor, { invoice_number: number });
    return { stage: 'awb' };
  }));
}

/** Warehouse: courier + AWB. The parcel is dispatched and the held batches are deducted, all or nothing. */
export async function dispatchPo(id, input, { actor, version }) {
  const courier = /^\d+$/.test(String(input?.courier_partner_id ?? '')) ? Number(input.courier_partner_id) : null;
  if (!courier) throw bad('Choose the courier.', 400, { field: 'courier_partner_id' });
  const awb = text(input?.tracking_id, 80);
  if (!awb) throw bad('Enter the AWB number.', 400, { field: 'tracking_id' });
  await ensureCustomerPoSchema();
  return inTransaction(async (client) => {
    const o = await lockPo(client, id, { version, stages: ['awb'] });
    const sh = await lockShipment(client, id);
    // One AWB is one parcel at its courier (the same advisory lock and check as Edit shipment and bulk dispatch).
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('order_shipments:awb'), hashtext($1::text || ':' || lower($2)))`, [String(courier), awb]);
    const { rows: [dup] } = await client.query(
      `SELECT o.source_order_id FROM order_shipments s JOIN orders o ON o.id = s.order_id
       WHERE s.id <> $1 AND s.courier_partner_id = $2 AND lower(s.tracking_id) = lower($3) AND s.shipment_status <> 'cancelled' LIMIT 1`,
      [sh.id, courier, awb]);
    if (dup) throw bad(`AWB ${awb} is already used by order ${dup.source_order_id}'s shipment with this courier.`, 409, { field: 'tracking_id', duplicateAwb: true });
    const raw = { shipment_status: 'dispatched', courier_partner_id: courier, tracking_id: awb };
    if (input?.tracking_url) raw.tracking_url = input.tracking_url;
    const { stock } = await applyShipmentUpdate(client, id, sh, shipmentInput(raw), raw, actor);
    await client.query(`UPDATE orders SET order_status = 'completed' WHERE id = $1 AND order_status <> 'cancelled'`, [id]);
    await setStage(client, id, o.po_stage, 'dispatched', actor, { awb });
    return { stage: 'dispatched', stock };
  });
}

/** Operations: cancel before dispatch. Held batches go back; the order is cancelled too. */
export async function cancelPo(id, { actor, version, reason }) {
  const why = text(reason, 1000);
  if (!why) throw bad('Say why the PO is cancelled.', 400, { field: 'reason' });
  await ensureCustomerPoSchema();
  return inTransaction(async (client) => {
    const o = await lockPo(client, id, { version, stages: OPEN });
    const sh = await lockShipment(client, id);
    const r = await releaseShipmentStock(sh.id, { actor, reason: 'customer PO cancelled' }, client);
    if (sh.shipment_status !== 'cancelled') {
      await applyShipmentUpdate(client, id, sh, shipmentInput({ shipment_status: 'cancelled' }), { shipment_status: 'cancelled' }, actor);
    }
    await client.query(`UPDATE orders SET order_status = 'cancelled' WHERE id = $1`, [id]);
    await logEvent(client, id, 'order_status_changed', actor, { changes: { order_status: { from: o.order_status, to: 'cancelled' } } });
    await setStage(client, id, o.po_stage, 'cancelled', actor, { reason: why, released: r.released });
    return { stage: 'cancelled' };
  });
}

/** A document of a customer PO (the PO file, the invoice…), for the team that works it. */
export async function poDocument(id, docId) {
  const { rows } = await getPool().query('SELECT 1 FROM orders WHERE id = $1 AND po_stage IS NOT NULL', [id]);
  if (!rows.length) return null;
  return getDocument(id, docId);
}
