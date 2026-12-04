/**
 * Operations → Customer POs (lib/customer-pos.js). A B2B buyer's PO goes through five hands:
 *   Operations upload it → the Warehouse packs (products, quantities, batches) → Operations check it against the PO
 *   (ready, or send back) → Accounts upload the tax invoice → the Warehouse enters the courier + AWB (dispatched).
 * Each member sees every PO, opens on their own team's queue, and gets only their own step's action in the drawer.
 */
import { $, $$, esc, count, icon, renderIcons, initShell, pageFetch } from './ui/components.js';
import { istDateTime, formatDayKey } from './ui/ist.js';

const fetch = pageFetch();
const state = { me: null, meta: null, list: [], counts: null, tab: null, view: 'list', open: null, busy: false };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (m) => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
const VIEWABLE = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/webp']);
const day = (d) => (d ? formatDayKey(d) : '—');
const opt = (v, label, sel = false) => `<option value="${esc(v)}"${sel ? ' selected' : ''}>${esc(label)}</option>`;
const TEAM = { warehouse: 'Warehouse', operations: 'Operations', accounts: 'Accounts' };
const STEPS = [['packing', 'Packing'], ['review', 'Ops review'], ['invoice', 'Tax invoice'], ['awb', 'AWB'], ['dispatched', 'Dispatched']];
const TONE = { packing: 'info', review: 'warn', invoice: 'warn', awb: 'info', dispatched: 'ok', cancelled: 'neutral' };
const TABS = ['packing', 'review', 'invoice', 'awb', 'dispatched', 'cancelled', 'all'];
const stageTag = (s) => `<span class="tag ${TONE[s] || ''}">${esc(state.meta.stageLabels[s] || s)}</span>`;
const can = (k) => Boolean(state.meta?.can?.[k]);
const skuLabel = (k) => `${k.sku} — ${[k.product_name, k.variant_name].filter(Boolean).join(' ')}`;

const api = async (url, opts = {}) => {
  const res = await fetch(url, { ...opts, headers: opts.headers || (opts.body ? { 'Content-Type': 'application/json' } : undefined) });
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || data.ok === false) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status, data });
  return data;
};
const note = (msg, ok = false) => {
  $('#alerts').innerHTML = msg ? `<div class="alert${ok ? ' ok' : ''}">${icon(ok ? 'circle-check' : 'circle-alert')}<span>${esc(msg)}</span></div>` : '';
  renderIcons();
};
const saved = (msg, failed = false) => { $('#dSaved').className = `saved${failed ? ' failed' : ''}`; $('#dSaved').textContent = msg || ''; };
const upload = (url, file) => api(url, { method: 'POST', body: file, headers: { 'Content-Type': file.type || 'application/octet-stream', 'x-filename': encodeURIComponent(file.name) } });

/* ------------------------------------------------------------------ list */

/** Each member opens on their own team's queue; admins and everyone else on the open POs' first stage. */
function defaultTab() {
  const c = state.meta.counts;
  const mine = [['pack', 'packing'], ['review', 'review'], ['invoice', 'invoice'], ['dispatch', 'awb']]
    .filter(([k]) => can(k)).map(([, s]) => s);
  if (state.me?.isAdmin || mine.length > 2) return 'all';
  return mine.find((s) => c[s] > 0) || mine[0] || 'all';
}

function renderTabs() {
  const c = state.counts || state.meta.counts;
  $('#tabs').innerHTML = TABS.map((t) => `<button type="button" role="tab" data-tab="${t}" class="${state.tab === t ? 'active' : ''}" aria-selected="${state.tab === t}">${esc(t === 'all' ? 'All' : state.meta.stageLabels[t])}${c[t] ? ` · ${count(c[t])}` : ''}</button>`).join('');
}

/** The month, buyer, location and search filters, as query parameters. */
function filterParams() {
  const u = new URLSearchParams();
  for (const [k, id] of [['month', 'fMonth'], ['channel', 'fChannel'], ['destination', 'fDest']]) if ($(`#${id}`).value) u.set(k, $(`#${id}`).value);
  if ($('#fQ').value.trim()) u.set('q', $('#fQ').value.trim());
  return u;
}
const filtered = () => ['fMonth', 'fChannel', 'fDest', 'fQ'].some((id) => $(`#${id}`).value.trim());

function fillFilters() {
  const f = state.meta.filters;
  const keep = (id) => $(`#${id}`).value;
  const m = keep('fMonth'); const ch = keep('fChannel'); const d = keep('fDest');
  $('#fMonth').innerHTML = opt('', 'All months') + f.months.map((x) => opt(x, monthLabel(x), x === m)).join('');
  $('#fChannel').innerHTML = opt('', 'All buyers') + f.channels.map((x) => opt(x.key, x.label, x.key === ch)).join('');
  fillLocations(d);
}
function fillLocations(selected = '') {
  const ch = $('#fChannel').value;
  const list = state.meta.filters.locations.filter((l) => !ch || l.channel === ch);
  $('#fDest').innerHTML = opt('', 'All locations') + list.map((l) => opt(l.id, l.name, String(l.id) === String(selected))).join('');
}

async function refresh() {
  return state.view === 'flow' ? loadFlow() : load();
}

/** Monthly flow across locations: each location's POs by stage for the chosen month and buyer. */
async function loadFlow() {
  const u = filterParams();
  const rows = (await api(`/api/customer-pos/flow?${u}`)).rows;
  const month = $('#fMonth').value;
  $('#flowSub').textContent = `${month ? monthLabel(month) : 'All months'} (by PO date)${$('#fChannel').value ? ` · ${$('#fChannel').selectedOptions[0].text}` : ''}. Click a location to see its POs.`;
  const cell = (n) => `<td class="r num">${n ? count(n) : '—'}</td>`;
  const total = rows.reduce((t, r) => { for (const k of ['total', 'packing', 'review', 'invoice', 'awb', 'dispatched', 'cancelled', 'units']) t[k] = (t[k] || 0) + r[k]; return t; }, {});
  $('#flowRows').innerHTML = rows.length ? rows.map((r) => `<tr data-loc="${r.destination_id ?? ''}" data-ch="${esc(r.channel)}" tabindex="0" style="cursor:pointer">
      <td>${esc(r.destination_name)}<div class="soft" style="font-size:12px">${esc(r.channel_label)}</div></td>
      <td class="r num"><b>${count(r.total)}</b></td>${cell(r.packing)}${cell(r.review)}${cell(r.invoice)}${cell(r.awb)}${cell(r.dispatched)}${cell(r.cancelled)}${cell(r.units)}</tr>`).join('')
      + `<tr><td><b>Total</b></td><td class="r num"><b>${count(total.total)}</b></td>${cell(total.packing)}${cell(total.review)}${cell(total.invoice)}${cell(total.awb)}${cell(total.dispatched)}${cell(total.cancelled)}${cell(total.units)}</tr>`
    : '<tr><td colspan="9"><div class="empty-note"><b>No POs for these filters.</b></div></td></tr>';
}

function setView(view) {
  state.view = view;
  for (const b of $$('#viewSeg [data-view]')) b.classList.toggle('active', b.dataset.view === view);
  $('#listView').hidden = view !== 'list';
  $('#flowView').hidden = view !== 'flow';
  refresh().catch((err) => note(err.message));
}

async function load() {
  const u = filterParams();
  u.set('stage', state.tab);
  const r = await api(`/api/customer-pos?${u}`);
  state.list = r.pos;
  state.counts = r.counts;
  renderTabs();
  $('#rows').innerHTML = state.list.length ? state.list.map((p) => {
    const team = state.meta.stageTeam[p.po_stage];
    return `<tr data-id="${p.id}" tabindex="0" style="cursor:pointer">
      <td class="mono"><b>${esc(p.po_number)}</b></td><td>${esc(day(p.po_date))}</td>
      <td>${esc(p.channel_label)}${p.destination_name ? `<div class="soft" style="font-size:12px">${esc(p.destination_name)}</div>` : ''}</td>
      <td class="r num">${p.line_count ? count(p.line_count) : '—'}</td><td class="r num">${p.total_quantity ? count(p.total_quantity) : '—'}</td>
      <td>${stageTag(p.po_stage)}${p.po_stage === 'cancelled' && p.cancel_reason ? `<div class="soft" style="font-size:12px;white-space:normal;max-width:220px">${esc(p.cancel_reason)}</div>` : ''}</td><td>${team ? esc(TEAM[team]) : '—'}</td>
      <td class="mono">${esc(p.invoice_number || '—')}</td>
      <td class="mono">${p.tracking_id ? `${esc(p.tracking_id)}<div class="soft" style="font-size:12px">${esc(p.courier_name || '')}</div>` : '—'}</td>
      <td class="soft" style="font-size:12px">${esc(istDateTime(p.stage_at || p.created_at))}</td></tr>`;
  }).join('')
    : `<tr><td colspan="10"><div class="empty-note"><b>No customer POs${filtered() ? ' match the filters' : state.tab === 'all' ? ' yet' : ' here'}.</b>${can('create') && state.tab === 'all' ? 'Upload one with Upload PO.' : ''}</div></td></tr>`;
  renderIcons();
}

async function refreshMeta() {
  state.meta = await api('/api/customer-pos/meta');
  renderTabs();
  const queue = [['pack', 'packing'], ['review', 'review'], ['invoice', 'invoice'], ['dispatch', 'awb']].filter(([k]) => can(k)).reduce((a, [, s]) => a + state.meta.counts[s], 0);
  const badge = document.getElementById('countCustomerPos');
  if (badge) { badge.hidden = !queue; badge.textContent = count(queue); }
}

/* ------------------------------------------------------------------ drawer */

function openDrawer() { $('#drawer').hidden = false; $('#drawerScrim').hidden = false; }
function closeDrawer() { $('#drawer').hidden = true; $('#drawerScrim').hidden = true; state.open = null; saved(''); }

function uploadForm() {
  state.open = null;
  const m = state.meta;
  const groups = {};
  for (const b of m.buyers) (groups[`${b.channel_label} · ${b.dispatch_type_label}`] ||= []).push(b);
  $('#dTitle').textContent = 'Upload a customer PO';
  $('#dSub').textContent = 'It goes to the warehouse to pack.';
  $('#dBody').innerHTML = `<form id="newForm" novalidate><section class="dsec"><div class="form-grid">
      <label class="fld wide"><span>PO from</span><select class="select" name="destination_id">${opt('', 'Choose the buyer', true)}${Object.entries(groups).map(([g, list]) => `<optgroup label="${esc(g)}">${list.map((b) => opt(b.id, b.name)).join('')}</optgroup>`).join('')}</select>
        <span class="help">A buyer missing here is added in Logistics → Destinations.</span></label>
      <label class="fld"><span>PO number</span><input class="input mono" name="po_number" maxlength="100" /></label>
      <label class="fld"><span>PO date</span><input class="input" type="date" name="po_date" value="${esc(new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }))}" /></label>
      <label class="fld wide"><span>PO file</span><input class="input" type="file" name="file" accept=".pdf,.png,.jpg,.jpeg,.xlsx,.xls,.csv" />
        <span class="help">PDF, Excel (XLSX / XLS), CSV, PNG or JPG, up to 10 MB — the file the buyer emailed.</span></label>
      <label class="fld wide"><span>Note for the warehouse (optional)</span><textarea class="input" name="note" rows="2" maxlength="2000"></textarea></label>
    </div></section></form>`;
  $('#dActions').innerHTML = '<button class="btn" type="button" data-act="close">Cancel</button><button class="btn primary" type="button" data-act="create">Upload PO</button>';
  saved('');
  openDrawer();
  renderIcons();
}

function stepper(stage) {
  if (stage === 'cancelled') return '<div class="alert">' + icon('circle-x') + '<span>This PO was cancelled.</span></div>';
  const at = STEPS.findIndex(([s]) => s === stage);
  return `<ol style="display:flex;gap:6px;list-style:none;padding:0;margin:0;flex-wrap:wrap">${STEPS.map(([s, label], i) => {
    const tone = i < at || stage === 'dispatched' ? 'ok' : i === at ? 'info' : 'neutral';
    return `<li class="tag ${tone}">${i < at || stage === 'dispatched' ? icon('check') : ''}${esc(label)}</li>`;
  }).join('')}</ol>`;
}

const EVENT = {
  po_created: 'PO uploaded', po_review: 'Packing complete', po_sent_back: 'Sent back to the warehouse', po_invoice: 'Ready for dispatch',
  po_awb: 'Tax invoice uploaded', po_dispatched: 'Dispatched', po_cancelled: 'Cancelled', item_added: 'Product added', item_removed: 'Product removed',
  item_quantity_changed: 'Quantity changed', stock_reserved: 'Batches held', stock_released: 'Batches released', document_uploaded: 'File uploaded', note_added: 'Note',
};
function eventText(e) {
  const m = e.metadata || {};
  const bits = [];
  if (m.reason) bits.push(`“${m.reason}”`);
  if (m.note) bits.push(`“${m.note}”`);
  if (m.sku) bits.push(m.sku);
  if (e.event_type === 'item_quantity_changed') bits.push(`${m.from} → ${m.to}`);
  else if (m.quantity) bits.push(`× ${m.quantity}`);
  if (m.invoice_number) bits.push(`Invoice ${m.invoice_number}`);
  if (m.awb) bits.push(`AWB ${m.awb}`);
  if (m.filename) bits.push(m.filename);
  return bits.join(' · ');
}

function batchesHtml(d) {
  const lines = d.stock?.lines || [];
  const editing = d.po.po_stage === 'packing' && can('pack');
  if (!lines.length && !(d.stock?.left || []).length) return '<p class="soft">Batches are chosen once the products are added.</p>';
  if (d.stock?.left?.length) {
    return `<table class="table"><thead><tr><th>Product</th><th>Batch</th><th class="r">Units sent</th></tr></thead><tbody>${d.stock.left.map((l) => `<tr><td class="mono">${esc(l.sku)}</td><td class="mono">${esc(l.batch_number)}</td><td class="r num">${count(l.quantity)}</td></tr>`).join('')}</tbody></table>`;
  }
  const held = d.stock.state === 'reserved';
  return lines.map((l) => {
    if (held || !editing) {
      return `<div style="margin-bottom:10px"><b class="mono">${esc(l.sku)}</b> <span class="soft">${esc(l.product_name || '')}</span> — needs ${count(l.required)}
        ${l.reserved.length ? `<ul style="margin:4px 0 0 18px;padding:0">${l.reserved.map((r) => `<li><span class="mono">${esc(r.batch_number)}</span> · exp ${esc(day(r.expiry_date))} · ${count(r.quantity)}</li>`).join('')}</ul>` : '<div class="soft">No batch held yet.</div>'}</div>`;
    }
    const pick = new Map(l.suggestion.picks.map((p) => [p.batch_id, p.quantity]));
    return `<div class="po-batch" data-sku="${l.sku_id}" style="margin-bottom:12px">
      <div><b class="mono">${esc(l.sku)}</b> <span class="soft">${esc(l.product_name || '')}</span> — needs <b>${count(l.required)}</b>, ${count(l.available)} available${l.enough ? '' : ' <span class="tag bad">Not enough stock</span>'}</div>
      ${l.batches.length ? `<table class="table" style="margin-top:4px"><thead><tr><th>Batch</th><th>Expiry</th><th>Warehouse</th><th class="r">Available</th><th class="r">Take</th></tr></thead><tbody>${l.batches.map((b) => `<tr>
        <td class="mono">${esc(b.batch_number)}</td><td>${esc(day(b.expiry_date))}</td><td>${esc(b.warehouse_name || '')}</td><td class="r num">${count(b.available)}</td>
        <td class="r"><input class="input num" style="width:80px;text-align:right" inputmode="numeric" data-batch="${b.id}" value="${pick.get(b.id) || ''}" /></td></tr>`).join('')}</tbody></table>` : '<div class="soft">No sellable batch in stock.</div>'}
    </div>`;
  }).join('') + (editing && !held ? `<button class="btn" type="button" data-act="reserve">${icon('package-check')}Hold these batches</button> <span class="help">Suggested oldest-expiry first; change the numbers if you packed other batches.</span>` : '');
}

function linesHtml(d) {
  const packing = d.po.po_stage === 'packing' && can('pack');
  const held = (d.stock?.lines || []).some((l) => l.reserved.length);
  const editable = packing && !held;
  const rows = d.items.map((i) => `<tr><td class="mono"><b>${esc(i.canonical_sku || i.sku || '—')}</b></td><td>${esc(i.canonical_product || i.title || '')}</td>
      <td class="r">${editable ? `<input class="input num" style="width:80px;text-align:right" inputmode="numeric" data-qty="${i.id}" value="${i.quantity}" />` : `<span class="num">${count(i.quantity)}</span>`}</td>
      <td class="r">${editable ? `<button class="icon-btn bare" type="button" data-remove="${i.id}" title="Remove" aria-label="Remove">${icon('x')}</button>` : ''}</td></tr>`).join('');
  const table = `<table class="table"><thead><tr><th>SKU</th><th>Product</th><th class="r">Quantity</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="4"><div class="empty-note">No products recorded yet.</div></td></tr>'}</tbody></table>`;
  const add = editable ? `<form id="addLine" style="display:flex;gap:6px;margin-top:8px;flex-wrap:wrap" novalidate>
      <select class="select" name="sku_id" style="flex:1;min-width:220px">${opt('', 'Add a product', true)}${state.meta.skus.map((k) => opt(k.id, skuLabel(k))).join('')}</select>
      <input class="input num" name="quantity" inputmode="numeric" placeholder="Qty" style="width:90px" />
      <button class="btn" type="submit">${icon('plus')}Add</button></form>` : '';
  const unlock = packing && held ? `<p class="help" style="margin-top:8px">Batches are held for these products. To change a product or quantity, <a href="#" data-act="release">release the batches</a> first.</p>` : '';
  return table + add + unlock;
}

function actionHtml(d) {
  const s = d.po.po_stage;
  const team = state.meta.stageTeam[s];
  if (s === 'packing' && can('pack')) {
    const ready = d.stock?.state === 'reserved';
    return `<p>${ready ? 'Every product has its batches held. Mark packing complete to send it to Operations for checking.' : 'Add every product packed, then hold its batches. Then mark packing complete.'}</p>
      <label class="fld"><span>Note for Operations (optional)</span><textarea class="input" id="packNote" rows="2" maxlength="1000"></textarea></label>
      <button class="btn primary" type="button" data-act="packed"${ready ? '' : ' disabled'}>${icon('package-check')}Packing complete</button>`;
  }
  if (s === 'review' && can('review')) {
    return `<p>Check the products, quantities and batches against the PO file. If everything matches, mark it ready for dispatch; Accounts then upload the tax invoice.</p>
      <button class="btn primary" type="button" data-act="ready">${icon('check')}Ready for dispatch</button>
      <label class="fld" style="margin-top:12px"><span>Or send it back — what needs fixing?</span><textarea class="input" id="backReason" rows="2" maxlength="1000"></textarea></label>
      <button class="btn" type="button" data-act="send-back">${icon('undo-2')}Send back to the warehouse</button>`;
  }
  if (s === 'invoice' && can('invoice')) {
    return `<form id="invForm" novalidate><div class="form-grid">
      <label class="fld"><span>Invoice number</span><input class="input mono" name="invoice_number" maxlength="60" /></label>
      <label class="fld wide"><span>Tax invoice file</span><input class="input" type="file" name="file" accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg" /></label>
    </div></form>
    <button class="btn primary" type="button" data-act="invoice">${icon('upload')}Upload tax invoice</button>`;
  }
  if (s === 'awb' && can('dispatch')) {
    return `<form id="awbForm" novalidate><div class="form-grid">
      <label class="fld"><span>Courier</span><select class="select" name="courier_partner_id">${opt('', 'Choose courier', true)}${state.meta.couriers.map((c) => opt(c.id, c.name)).join('')}</select></label>
      <label class="fld"><span>AWB number</span><input class="input mono" name="tracking_id" maxlength="80" /></label>
    </div></form>
    <p class="help">Dispatching deducts the held batches from stock.</p>
    <button class="btn primary" type="button" data-act="dispatch">${icon('truck')}Dispatch</button>`;
  }
  const WAIT = { packing: 'The warehouse is packing it.', review: 'Waiting for Operations to check it against the PO.', invoice: 'Waiting for Accounts to upload the tax invoice.', awb: 'Waiting for the warehouse to enter the AWB.' };
  if (team) return `<p class="soft">${esc(WAIT[s])}</p>`;
  if (s === 'dispatched') return `<p>Dispatched${d.po.courier_name ? ` with ${esc(d.po.courier_name)}` : ''}, AWB <b class="mono">${esc(d.po.tracking_id || '—')}</b>${d.po.tracking_url ? ` · <a href="${esc(d.po.tracking_url)}" target="_blank" rel="noopener">Track</a>` : ''}.</p>`;
  return '<p class="soft">Nothing more to do.</p>';
}

function showPo(d) {
  state.open = d;
  const p = d.po;
  $('#dTitle').textContent = `PO ${p.po_number}`;
  $('#dSub').textContent = `${p.channel_label}${p.destination_name ? ` · ${p.destination_name}` : ''} · ${day(p.po_date)}`;
  const docs = d.documents.map((x) => `<li><a href="/api/customer-pos/${p.id}/documents/${x.id}${VIEWABLE.has(x.mime_type) ? '' : '?download=1'}" target="_blank" rel="noopener">${icon(x.document_type === 'tax_invoice' ? 'receipt' : 'file-text')}${esc(x.document_type === 'purchase_order' ? 'PO' : x.document_type === 'tax_invoice' ? 'Tax invoice' : x.document_type)} — ${esc(x.original_filename)}</a> <span class="soft">${esc(x.uploaded_by || '')}, ${esc(istDateTime(x.uploaded_at))}</span></li>`).join('');
  const events = d.events.filter((e) => EVENT[e.event_type]);
  $('#dBody').innerHTML = `
    <section class="dsec">${stepper(p.po_stage)}</section>
    <section class="dsec"><h3 class="dsec-title">Next step</h3>${actionHtml(d)}</section>
    <section class="dsec"><h3 class="dsec-title">Details</h3><dl class="kv">
      <dt>Buyer</dt><dd>${esc(p.channel_label)}${p.destination_name ? ` · ${esc(p.destination_name)}` : ''}</dd>
      <dt>PO number</dt><dd class="mono">${esc(p.po_number)}</dd><dt>PO date</dt><dd>${esc(day(p.po_date))}</dd>
      <dt>Stage</dt><dd>${stageTag(p.po_stage)}</dd>
      ${p.po_stage === 'cancelled' ? `<dt>Cancelled</dt><dd>${esc(p.cancel_reason || '—')}${p.cancelled_by ? ` <span class="soft">— ${esc(p.cancelled_by)}</span>` : ''}</dd>` : ''}
      ${p.invoice_number ? `<dt>Invoice</dt><dd class="mono">${esc(p.invoice_number)}</dd>` : ''}
      ${p.tracking_id ? `<dt>AWB</dt><dd class="mono">${esc(p.tracking_id)} · ${esc(p.courier_name || '')}</dd>` : ''}
      <dt>Uploaded</dt><dd>${esc(p.created_by || '')}, ${esc(istDateTime(p.created_at))}</dd></dl></section>
    <section class="dsec"><h3 class="dsec-title">Files</h3>${docs ? `<ul style="margin:0;padding-left:18px">${docs}</ul>` : '<p class="soft">No files.</p>'}</section>
    <section class="dsec"><h3 class="dsec-title">Products packed</h3>${linesHtml(d)}</section>
    <section class="dsec"><h3 class="dsec-title">Batches</h3>${batchesHtml(d)}</section>
    ${can('create') && ['packing', 'review', 'invoice', 'awb'].includes(p.po_stage) ? `<section class="dsec"><h3 class="dsec-title">Cancel this PO</h3>
      <label class="fld"><span>Remarks — why it is cancelled (required)</span><textarea class="input" id="cancelReason" rows="2" maxlength="1000" placeholder="e.g. Buyer cancelled the PO by email on 4 Dec"></textarea></label>
      <p class="help">Any batches held for it go back to stock. The remarks stay on the PO and show in the list.</p>
      <button class="btn" type="button" data-act="cancel">${icon('circle-x')}Cancel PO</button></section>` : ''}
    <section class="dsec"><h3 class="dsec-title">History</h3>${events.length ? `<ul style="margin:0;padding-left:18px">${events.map((e) => `<li><b>${esc(EVENT[e.event_type])}</b>${eventText(e) ? ` — ${esc(eventText(e))}` : ''} <span class="soft">${esc(e.actor || '')}, ${esc(istDateTime(e.at))}</span></li>`).join('')}</ul>` : '<p class="soft">Nothing yet.</p>'}</section>`;
  $('#dActions').innerHTML = '<button class="btn" type="button" data-act="close">Close</button>';
  openDrawer();
  renderIcons();
}

async function openPo(id) {
  const d = await api(`/api/customer-pos/${id}`);
  showPo(d);
}

/** After a step: reload the PO, the counts and the list; a stale PO (someone else moved it) reloads with the message. */
async function after(msg) {
  const id = state.open?.po?.id;
  await refreshMeta();
  fillFilters();
  await refresh();
  if (id) await openPo(id);
  saved(msg);
}

async function act(name) {
  if (name === 'close') return closeDrawer();
  if (state.busy) return;
  const d = state.open;
  const id = d?.po?.id;
  const version = d?.po?.version;
  const post = (path, body = {}) => api(`/api/customer-pos/${id}/${path}`, { method: 'POST', body: JSON.stringify({ version, ...body }) });
  state.busy = true;
  saved('Saving…');
  try {
    if (name === 'create') {
      const f = $('#newForm');
      const file = f.file.files[0];
      if (!file) throw new Error('Attach the PO file.');
      const q = new URLSearchParams({ destination_id: f.destination_id.value, po_number: f.po_number.value.trim(), po_date: f.po_date.value, note: f.note.value.trim() });
      const r = await upload(`/api/customer-pos?${q}`, file);
      state.open = { po: { id: r.id } };
      await after('PO uploaded. It is now with the warehouse.');
    } else if (name === 'reserve') {
      const allocations = $$('.po-batch [data-batch]').filter((i) => Number(i.value) > 0).map((i) => ({ batch_id: Number(i.dataset.batch), quantity: Number(i.value) }));
      await post('reserve', { allocations });
      await after('Batches held.');
    } else if (name === 'release') {
      await post('release');
      await after('Batches released. You can change the products now.');
    } else if (name === 'packed') {
      await post('packed', { note: $('#packNote')?.value || '' });
      await after('Packing complete. Sent to Operations to check.');
    } else if (name === 'ready') {
      await post('ready');
      await after('Ready for dispatch. Accounts can upload the tax invoice.');
    } else if (name === 'send-back') {
      await post('send-back', { reason: $('#backReason').value });
      await after('Sent back to the warehouse.');
    } else if (name === 'invoice') {
      const f = $('#invForm');
      const file = f.file.files[0];
      if (!f.invoice_number.value.trim()) throw new Error('Enter the invoice number.');
      if (!file) throw new Error('Attach the tax invoice.');
      await upload(`/api/customer-pos/${id}/invoice?${new URLSearchParams({ invoice_number: f.invoice_number.value.trim(), version })}`, file);
      await after('Tax invoice uploaded. The warehouse can enter the AWB.');
    } else if (name === 'dispatch') {
      const f = $('#awbForm');
      await post('dispatch', { courier_partner_id: f.courier_partner_id.value, tracking_id: f.tracking_id.value.trim() });
      await after('Dispatched. Stock deducted.');
    } else if (name === 'cancel') {
      const reason = $('#cancelReason').value.trim();
      if (!reason) { $('#cancelReason').focus(); throw new Error('Write the remarks: why is this PO cancelled?'); }
      if (!window.confirm(`Cancel PO ${d.po.po_number}? Held batches go back to stock.`)) { saved(''); return; }
      await post('cancel', { reason });
      await after('PO cancelled.');
    }
  } catch (err) {
    saved(err.message, true);
    if (err.data?.conflict && id) { try { await openPo(id); saved(err.message, true); } catch { /* keep the message */ } }
  } finally { state.busy = false; }
}

async function lineChange(fn, msg) {
  if (state.busy) return;
  state.busy = true; saved('Saving…');
  try { await fn(); await after(msg); } catch (err) { saved(err.message, true); } finally { state.busy = false; }
}

(async () => {
  try {
    state.me = await api('/auth/me');
    initShell(state.me);
    await refreshMeta();
    state.tab = new URLSearchParams(location.search).get('stage') || defaultTab();
    renderTabs();
    fillFilters();
    $('#fChannel').addEventListener('change', () => { fillLocations(); refresh().catch((err) => note(err.message)); });
    for (const id of ['fMonth', 'fDest']) $(`#${id}`).addEventListener('change', () => refresh().catch((err) => note(err.message)));
    for (const b of $$('#viewSeg [data-view]')) b.addEventListener('click', () => setView(b.dataset.view));
    const openLoc = (e) => {
      const tr = e.target.closest('tr[data-ch]'); if (!tr) return;
      $('#fChannel').value = tr.dataset.ch; fillLocations(tr.dataset.loc); state.tab = 'all'; setView('list');
    };
    $('#flowRows').addEventListener('click', openLoc);
    $('#flowRows').addEventListener('keydown', (e) => { if (e.key === 'Enter') openLoc(e); });
    $('#newPo').hidden = !can('create');
    $('#newPo').addEventListener('click', uploadForm);
    $('#tabs').addEventListener('click', (e) => {
      const b = e.target.closest('[data-tab]'); if (!b) return;
      state.tab = b.dataset.tab; renderTabs(); load().catch((err) => note(err.message));
    });
    let t; $('#fQ').addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => refresh().catch((err) => note(err.message)), 250); });
    const openRow = (e) => { const tr = e.target.closest('tr[data-id]'); if (tr) openPo(Number(tr.dataset.id)).catch((err) => note(err.message)); };
    $('#rows').addEventListener('click', openRow);
    $('#rows').addEventListener('keydown', (e) => { if (e.key === 'Enter') openRow(e); });
    $('#dActions').addEventListener('click', (e) => { const b = e.target.closest('[data-act]'); if (b) act(b.dataset.act); });
    $('#dBody').addEventListener('click', (e) => {
      const b = e.target.closest('[data-act]');
      if (b) { e.preventDefault(); act(b.dataset.act); return; }
      const rm = e.target.closest('[data-remove]');
      if (rm) lineChange(() => api(`/api/customer-pos/${state.open.po.id}/lines/${rm.dataset.remove}`, { method: 'DELETE' }), 'Product removed.');
    });
    $('#dBody').addEventListener('change', (e) => {
      const q = e.target.closest('[data-qty]');
      if (q) lineChange(() => api(`/api/customer-pos/${state.open.po.id}/lines/${q.dataset.qty}`, { method: 'PATCH', body: JSON.stringify({ quantity: q.value }) }), 'Quantity saved.');
    });
    $('#dBody').addEventListener('submit', (e) => {
      if (!e.target.matches('#addLine')) return;
      e.preventDefault();
      const f = e.target;
      lineChange(() => api(`/api/customer-pos/${state.open.po.id}/lines`, { method: 'POST', body: JSON.stringify({ sku_id: f.sku_id.value, quantity: f.quantity.value }) }), 'Product added.');
    });
    $('#dClose').addEventListener('click', closeDrawer);
    $('#drawerScrim').addEventListener('click', closeDrawer);
    await load();
    const open = new URLSearchParams(location.search).get('id');
    if (open) await openPo(Number(open));
  } catch (err) { note(err.message); }
})();
