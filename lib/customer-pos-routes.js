import express from 'express';
import {
  ensureCustomerPoSchema, listCustomerPos, getCustomerPo, poCounts, poBuyers, poCouriers, createCustomerPo, poFilterOptions, poFlowByLocation,
  reservePoStock, releasePoStock, markPoPacked, sendPoBack, markPoReady, addPoInvoice, dispatchPo, cancelPo, poDocument,
  PO_STAGES, PO_STAGE_LABELS, PO_STAGE_TEAM,
} from './customer-pos.js';
import { manualLineSkuOptions, addManualOrderLine, updateManualOrderLine, removeManualOrderLine } from './orders.js';
import { storage, MAX_DOCUMENT_BYTES, StorageNotConfigured } from './storage.js';
import { isMockMode } from './db.js';
import { currentUserName } from './auth-routes.js';
import { can } from './permissions.js';

/**
 * /api/customer-pos — mounted behind requireAuth + custpo.view. Each step needs its team's capability:
 * custpo.create (Operations: upload, cancel), custpo.review (Operations: send back, ready), custpo.pack (Warehouse:
 * lines, batches, packing complete), custpo.invoice (Accounts), custpo.dispatch (Warehouse: AWB).
 */
export const router = express.Router();

router.use(async (req, res, next) => {
  if (isMockMode()) return res.status(503).json({ ok: false, error: 'Customer POs need a database (DATABASE_URL).' });
  try { await ensureCustomerPoSchema(); return next(); } catch (err) { return next(err); }
});

const send = (res, err) => {
  if (err instanceof StorageNotConfigured) return res.status(503).json({ ok: false, error: err.message });
  if (err.status && err.status < 500) {
    return res.status(err.status).json({
      ok: false, error: err.message, conflict: err.conflict, field: err.field, existingId: err.existingId,
      poStage: err.poStage, needsStock: err.needsStock, insufficientStock: err.insufficientStock, unsellable: err.unsellable,
      unmappedSkus: err.unmappedSkus, duplicateAwb: err.duplicateAwb,
    });
  }
  console.error(err);
  return res.status(500).json({ ok: false, error: 'Something went wrong. Nothing was saved.' });
};
const idOf = (v) => (/^\d+$/.test(String(v)) ? Number(v) : null);
const need = (cap, message) => (req, res, next) => (can(req.session?.caps || [], cap) ? next()
  : res.status(403).json({ ok: false, error: message }));
const create = need('custpo.create', 'Only Operations (a Logistics operator or manager) or an admin can upload or cancel a customer PO.');
const review = need('custpo.review', 'Only Operations (a Logistics operator or manager) or an admin can review a packed PO.');
const pack = need('custpo.pack', 'Only the Warehouse team or an admin can record what was packed.');
const invoice = need('custpo.invoice', 'Only Accounts or an admin can upload the tax invoice.');
const dispatch = need('custpo.dispatch', 'Only the Warehouse team or an admin can enter the AWB and dispatch.');
const raw = express.raw({ type: () => true, limit: MAX_DOCUMENT_BYTES + 1024 });
const upload = (req) => ({
  filename: decodeURIComponent(String(req.get('x-filename') || '')),
  buffer: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
});
const actorOf = (req) => currentUserName(req);

/** What this member can do, so the page shows only their team's actions. */
function abilities(req) {
  const caps = req.session?.caps || [];
  return Object.fromEntries(['create', 'review', 'pack', 'invoice', 'dispatch'].map((k) => [k, can(caps, `custpo.${k}`)]));
}

router.get('/meta', async (req, res) => {
  try {
    const me = abilities(req);
    const [counts, buyers, couriers, skus, filters] = await Promise.all([
      poCounts(), me.create ? poBuyers() : [], me.dispatch ? poCouriers() : [], me.pack ? manualLineSkuOptions() : [], poFilterOptions(),
    ]);
    res.json({ ok: true, can: me, counts, buyers, couriers, skus, filters, stages: PO_STAGES, stageLabels: PO_STAGE_LABELS, stageTeam: PO_STAGE_TEAM });
  } catch (err) { send(res, err); }
});

/** Sidebar badge: POs waiting on the viewer's team(s). */
router.get('/queue', async (req, res) => {
  try {
    const me = abilities(req);
    const c = await poCounts();
    const mine = (me.pack ? c.packing : 0) + (me.review ? c.review : 0) + (me.invoice ? c.invoice : 0) + (me.dispatch ? c.awb : 0);
    res.json({ ok: true, waiting: mine });
  } catch (err) { send(res, err); }
});

router.get('/', async (req, res) => {
  try {
    const f = { month: req.query.month, channel: req.query.channel, destination: req.query.destination, q: req.query.q };
    const [pos, counts] = await Promise.all([listCustomerPos({ ...f, stage: req.query.stage }), poCounts(f)]);
    res.json({ ok: true, pos, counts });
  } catch (err) { send(res, err); }
});

/** Monthly flow across locations: each location's POs by stage (filters: month, buyer). */
router.get('/flow', async (req, res) => {
  try { res.json({ ok: true, rows: await poFlowByLocation({ month: req.query.month, channel: req.query.channel }) }); } catch (err) { send(res, err); }
});

// Upload: the raw file is the body; the buyer, PO number and date travel in the query.
router.post('/', create, raw, async (req, res) => {
  try {
    const id = await createCustomerPo(req.query, upload(req), { actor: await actorOf(req) });
    res.status(201).json({ ok: true, id });
  } catch (err) { send(res, err); }
});

router.get('/:id', async (req, res) => {
  try {
    const po = await getCustomerPo(idOf(req.params.id));
    if (!po) return res.status(404).json({ ok: false, error: 'No such customer PO.' });
    res.json({ ok: true, ...po });
  } catch (err) { send(res, err); }
});

router.get('/:id/documents/:docId', async (req, res) => {
  try {
    const doc = await poDocument(idOf(req.params.id), idOf(req.params.docId));
    if (!doc) return res.status(404).json({ ok: false, error: 'No such document.' });
    let bytes;
    try { bytes = await storage().get(doc.storage_path); } catch (err) {
      if (err instanceof StorageNotConfigured) throw err;
      console.error(`Document ${doc.id} unreadable:`, err.message);
      return res.status(err.status === 404 || err.code === 'ENOENT' ? 410 : 502).json({ ok: false, error: 'The file could not be read from storage.' });
    }
    res.set('Content-Type', doc.mime_type);
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(doc.original_filename)}`);
    res.send(bytes);
  } catch (err) { send(res, err); }
});

// ---- Warehouse: products and batches, while packing (the order rules refuse it at any other stage)
const isPo = async (id) => Boolean(id && (await getCustomerPo(id)));
router.post('/:id/lines', pack, async (req, res) => {
  try {
    const id = idOf(req.params.id);
    if (!(await isPo(id))) return res.status(404).json({ ok: false, error: 'No such customer PO.' });
    const r = await addManualOrderLine(id, { sku_id: req.body?.sku_id, quantity: req.body?.quantity }, { actor: await actorOf(req) });
    res.status(201).json({ ok: true, ...r });
  } catch (err) { send(res, err); }
});
router.patch('/:id/lines/:itemId', pack, async (req, res) => {
  try {
    const id = idOf(req.params.id);
    if (!(await isPo(id))) return res.status(404).json({ ok: false, error: 'No such customer PO.' });
    res.json({ ok: true, ...(await updateManualOrderLine(id, idOf(req.params.itemId), { quantity: req.body?.quantity }, { actor: await actorOf(req) })) });
  } catch (err) { send(res, err); }
});
router.delete('/:id/lines/:itemId', pack, async (req, res) => {
  try {
    const id = idOf(req.params.id);
    if (!(await isPo(id))) return res.status(404).json({ ok: false, error: 'No such customer PO.' });
    res.json({ ok: true, ...(await removeManualOrderLine(id, idOf(req.params.itemId), { actor: await actorOf(req) })) });
  } catch (err) { send(res, err); }
});
router.post('/:id/reserve', pack, async (req, res) => {
  try { res.json({ ok: true, ...(await reservePoStock(idOf(req.params.id), req.body?.allocations, { actor: await actorOf(req), version: req.body?.version })) }); } catch (err) { send(res, err); }
});
router.post('/:id/release', pack, async (req, res) => {
  try { res.json({ ok: true, ...(await releasePoStock(idOf(req.params.id), { actor: await actorOf(req), version: req.body?.version })) }); } catch (err) { send(res, err); }
});
router.post('/:id/packed', pack, async (req, res) => {
  try { res.json({ ok: true, ...(await markPoPacked(idOf(req.params.id), { actor: await actorOf(req), version: req.body?.version, note: req.body?.note })) }); } catch (err) { send(res, err); }
});

// ---- Operations: review
router.post('/:id/send-back', review, async (req, res) => {
  try { res.json({ ok: true, ...(await sendPoBack(idOf(req.params.id), { actor: await actorOf(req), version: req.body?.version, reason: req.body?.reason })) }); } catch (err) { send(res, err); }
});
router.post('/:id/ready', review, async (req, res) => {
  try { res.json({ ok: true, ...(await markPoReady(idOf(req.params.id), { actor: await actorOf(req), version: req.body?.version })) }); } catch (err) { send(res, err); }
});

// ---- Accounts: tax invoice (raw file body; number and version in the query)
router.post('/:id/invoice', invoice, raw, async (req, res) => {
  try {
    res.json({ ok: true, ...(await addPoInvoice(idOf(req.params.id), req.query, upload(req), { actor: await actorOf(req), version: req.query.version })) });
  } catch (err) { send(res, err); }
});

// ---- Warehouse: courier + AWB → dispatched
router.post('/:id/dispatch', dispatch, async (req, res) => {
  try { res.json({ ok: true, ...(await dispatchPo(idOf(req.params.id), req.body ?? {}, { actor: await actorOf(req), version: req.body?.version })) }); } catch (err) { send(res, err); }
});

router.post('/:id/cancel', create, async (req, res) => {
  try { res.json({ ok: true, ...(await cancelPo(idOf(req.params.id), { actor: await actorOf(req), version: req.body?.version, reason: req.body?.reason })) }); } catch (err) { send(res, err); }
});

router.use((err, _req, res, next) => {
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ ok: false, error: `Files must be ${MAX_DOCUMENT_BYTES / 1024 / 1024} MB or smaller.` });
  }
  return next(err);
});
