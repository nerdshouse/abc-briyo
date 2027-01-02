import { formatDayKey } from './ui/ist.js';
import { unitSummaryText, unmappedUnitsNote } from './ui/units.js';
/**
 * Orders & Logistics — All orders, channel tabs, the logistics queues, the
 * order drawer and manual create/edit. Everything reads /api/orders; channels,
 * couriers and statuses come from /api/orders/meta, never from this file.
 */
import {
  $, $$, esc, money, count, icon, renderIcons, setTimezone, dateShort, dateTime, initShell, pageFetch,
  navigate, pageSignal, onLeave, onQueryChange, ordersMeta, stateBlock, confirmDialog, toast,
} from './ui/components.js';

// Requests belong to this page: cancelled, and never rendered, once it is left.
const fetch = pageFetch();

const LABEL_OVERRIDES = {
  rto: 'RTO', not_ready: 'Not ready', cod: 'COD', third_party: 'Third party',
  dispatch_product_image: 'Dispatch Product Image',
  tax_invoice: 'Tax Invoice', courier_receipt: 'Courier Receipt', marketplace_invoice: 'Marketplace Invoice',
  credit_note: 'Credit Note', other: 'Other',
};
const label = (v) => (v ? LABEL_OVERRIDES[v] || (v[0].toUpperCase() + v.slice(1)).replaceAll('_', ' ') : '—');

// Dot colours reuse the board's status palette: grey waiting, amber in hand,
// blue moving, green done, red stopped.
const DOT = {
  new: 'new', confirmed: 'callback', completed: 'recovered', cancelled: 'lost',
  not_ready: 'new', packed: 'noresp', dispatched: 'callback', in_transit: 'callback',
  out_for_delivery: 'callback', delivered: 'recovered', delivery_failed: 'lost', rto: 'lost',
};
const indicator = (v) => `<span class="status ${DOT[v] || ''}"><span class="dot"></span>${esc(label(v))}</span>`;
const NO_SHIPMENT = '<span class="status none" title="Not in any shipment yet"><span class="dot"></span>No shipment yet</span>';
const shipIndicator = (o) => (o.shipment_id ? indicator(o.shipment_status) : NO_SHIPMENT);
// Only an order with no shipment, not cancelled, can be ticked for a new one.
const pickable = (o) => !o.shipment_id && o.order_status !== 'cancelled';
// A Logistics viewer sees every order and shipment detail but no controls that
// change them (the server refuses those anyway). Operators and managers: unchanged.
const canEdit = () => Boolean(state.me?.caps?.includes('logistics.edit'));
/** Receive return puts stock back, so it needs the Return stock permission (inventory.move), as the API does. */
const canMoveStock = () => Boolean(state.me?.caps?.includes('inventory.move'));
const pickBox = (o) => (canEdit() && pickable(o) ? `<label class="pick" title="Choose for a shipment"><input type="checkbox" data-pick="${o.id}"${state.sel.has(o.id) ? ' checked' : ''} aria-label="Choose order ${esc(o.source_order_id)}" /></label>` : '');

// The usual next move from each shipment state. Anything else is in the select.
const NEXT_STEPS = {
  not_ready: ['packed'],
  packed: ['dispatched'],
  dispatched: ['in_transit'],
  in_transit: ['out_for_delivery', 'delivered'],
  out_for_delivery: ['delivered', 'delivery_failed'],
  delivery_failed: ['out_for_delivery', 'rto'],
};
const STEP_TEXT = {
  packed: 'Mark packed', dispatched: 'Mark dispatched', in_transit: 'In transit',
  out_for_delivery: 'Out for delivery', delivered: 'Mark delivered', delivery_failed: 'Delivery failed', rto: 'Mark RTO',
};

const PAGE = 100;
const FILTER_KEYS = ['q', 'channel', 'destination', 'status', 'shipment', 'courier', 'invoice', 'tracking', 'from', 'to'];

const state = {
  meta: null,
  lineSkus: null,    // active master SKUs, for products on hand-entered orders (loaded on first use)
  type: '',          // dispatch type tab: '' = all
  view: '',
  f: Object.fromEntries(FILTER_KEYS.map((k) => [k, ''])),
  orders: [],
  total: 0,
  offset: 0,
  openId: null,
  detail: null,
  editing: null,
  retry: null,       // uploads that failed, kept (with their files) for Retry
  sel: new Map(),    // orders ticked for one new shipment: id → order
};

const api = async (url, opts = {}) => {
  const res = await fetch(url, {
    ...opts,
    headers: opts.body && typeof opts.body === 'string' ? { 'Content-Type': 'application/json', ...opts.headers } : opts.headers,
  });
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || data.ok === false) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status, data });
  return data;
};

// Value and date are optional on an order: unknown shows as a dash, never ₹0.
const amount = (v) => (v === null || v === undefined ? '—' : money(v));
/**
 * Payment as recorded on the order: method and status are separate facts ("Prepaid · Paid", "COD · Pending"). A method
 * never implies a status: with no status recorded only the method is shown, and payTitle says the status is not known.
 * Nothing when neither is known.
 */
const payText = (o) => [o.payment_method && label(o.payment_method), o.payment_status && label(o.payment_status)].filter(Boolean).join(' · ');
const payTitle = (o) => `Payment: ${payText(o)}${o.payment_method && !o.payment_status ? ' (payment status not recorded)' : ''}`;
const day = (iso) => (iso ? dateShort(iso) : '—');

const channelLabel = (key) => state.meta.channels.find((c) => c.key === key)?.label || key;
// Shopify orders are Website orders keyed on Shopify's GID; people know them by "#1001".
const isShopify = (o) => o?.source === 'shopify_sync';
const orderNo = (o) => o?.display_number || o?.source_payload?.shopify?.name || o?.source_order_id;
const channelOf = (o) => `${o.channel_label || channelLabel(o.channel)}${isShopify(o) ? ' · Shopify' : ''}`;
const typeLabel = (key) => state.meta.dispatchTypes.find((t) => t.key === key)?.label || (key ? label(key) : 'No type');
const destinationName = (id) => state.meta.destinations.find((d) => d.id === Number(id))?.name || (id ? `#${id}` : '—');
/** Channels used for a dispatch type (all channels when none is chosen). */
const channelsFor = (type) => state.meta.channels.filter((c) => c.active
  && (!type || !c.dispatch_types?.length || c.dispatch_types.includes(type)));
const destinationsFor = (channel, type) => state.meta.destinations
  .filter((d) => d.active && (!channel || d.channel === channel) && (!type || d.dispatch_type === type));
const courierById = (id) => state.meta.couriers.find((c) => c.id === Number(id));

/* ------------------------------------------------------------------ URL state */

function readUrl() {
  const u = new URLSearchParams(window.location.search);
  state.type = u.get('type') || '';
  // pending_dispatch is the old name of awaiting_dispatch (lib/orders.js VIEW_ALIASES).
  state.view = u.get('view') === 'pending_dispatch' ? 'awaiting_dispatch' : (u.get('view') || '');
  for (const k of FILTER_KEYS) state.f[k] = u.get(k) || '';
  const open = u.get('open');
  state.openId = open && /^\d+$/.test(open) ? Number(open) : null;
}

function writeUrl() {
  const u = new URLSearchParams();
  if (state.type) u.set('type', state.type);
  if (state.view) u.set('view', state.view);
  for (const k of FILTER_KEYS) if (state.f[k]) u.set(k, state.f[k]);
  if (state.openId) u.set('open', state.openId);
  const qs = u.toString();
  // Filters and the open order refine the current entry; history.state carries
  // the scroll position for Back, so it is kept.
  history.replaceState(history.state, '', qs ? `/orders?${qs}` : '/orders');
}

/**
 * The URL for this list under another dispatch-type tab. A channel or
 * destination that does not belong to the new type is dropped with it.
 */
function typeUrl(type) {
  const u = new URL(window.location.href);
  if (type) u.searchParams.set('type', type); else u.searchParams.delete('type');
  const ch = u.searchParams.get('channel');
  if (type && ch && !channelsFor(type).some((c) => c.key === ch)) u.searchParams.delete('channel');
  const dest = state.meta.destinations.find((d) => d.id === Number(u.searchParams.get('destination')));
  if (type && dest && dest.dispatch_type !== type) u.searchParams.delete('destination');
  u.searchParams.delete('open');
  return u.pathname + u.search;
}

/* ------------------------------------------------------------------ list */

/**
 * Downloads every order under the current filters (tab, channel, dates, search...) as Excel or CSV, e.g. Website,
 * Easy Ship for a courier booking. The server caps a file at 5,000 orders and says when it did.
 */
async function downloadOrders(format) {
  $('#exportMenu').open = false;
  const u = new URLSearchParams(listKey());
  u.set('format', format);
  try {
    const res = await window.fetch(`/api/orders/export?${u}`, { credentials: 'same-origin' });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `Download failed (${res.status}).`);
    }
    const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '')?.[1] || `orders.${format}`;
    const rows = Number(res.headers.get('X-Export-Rows') || 0);
    const link = document.createElement('a');
    link.href = URL.createObjectURL(await res.blob());
    link.download = name;
    document.body.append(link);
    link.click();
    link.parentNode.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
    if (res.headers.get('X-Export-Truncated') === '1') toast(`Downloaded the latest ${count(rows)} orders: narrow the dates for the rest.`, { tone: 'bad', ms: 6000 });
    else toast(`Downloaded ${count(rows)} ${rows === 1 ? 'order' : 'orders'}.`);
  } catch (err) { toast(err.message, { tone: 'bad' }); }
}

/** The list's filters, without paging: the same key means the same result set. */
const listKey = () => {
  const u = new URLSearchParams();
  if (state.type) u.set('type', state.type);
  if (state.view) u.set('view', state.view);
  for (const k of FILTER_KEYS) if (state.f[k]) u.set(k, state.f[k]);
  return u.toString();
};
const ordersUrl = (append, { limit = PAGE, offset = append ? state.offset : 0 } = {}) => {
  const u = new URLSearchParams(listKey());
  u.set('limit', limit);
  u.set('offset', offset);
  return `/api/orders?${u}`;
};
// The API returns at most this many rows a request.
const MAX_PAGE = 500;
/**
 * A refresh with the same filters (after a save, or the refresh button) keeps every row "Show more" brought in, so
 * the team stays where they were in the list instead of being sent back to the first page. Fetched in chunks of
 * MAX_PAGE; the total comes from the first answer.
 */
async function fetchShown(count) {
  const first = await api(ordersUrl(false, { limit: Math.min(count, MAX_PAGE) }));
  const orders = [...first.orders];
  while (orders.length < count && orders.length < first.total) {
    const next = await api(ordersUrl(false, { limit: Math.min(count - orders.length, MAX_PAGE), offset: orders.length }));
    if (!next.orders.length) break;
    orders.push(...next.orders);
  }
  return { ...first, orders };
}

/** `pending` is an orders request already in flight (the first load starts it early). */
// Filters can change faster than answers arrive: only the newest reload's answer is shown. "Show more" never
// starts a new generation: it belongs to the rows on screen, so a reload that starts after it discards it, and it
// is not started while a reload is still out (its offset would mix two result sets) or while another is out.
let loadSeq = 0;
let reloadPending = false;
let appendPending = false;
async function load({ append = false, pending = null } = {}) {
  if (append && (appendPending || reloadPending)) return;
  const seq = append ? loadSeq : ++loadSeq;
  if (append) {
    appendPending = true;
    $('#moreBtn').disabled = true;
    $('#moreBtn').textContent = 'Loading…';
  } else reloadPending = true;
  if (!append && !state.orders.length) {
    $('#rows').innerHTML = `<tr><td colspan="8">${stateBlock('loading', 'Loading orders…', '', { compact: true })}</td></tr>`;
    $('#clist').innerHTML = `<li class="oitem">${stateBlock('loading', 'Loading orders…', '', { compact: true })}</li>`;
  }
  // Same filters as the rows on screen, with more than a page of them: refresh them all, not just the first page.
  const key = listKey();
  const keep = !append && !pending && key === state.listKey && state.orders.length > PAGE ? state.orders.length : 0;
  try {
    const data = await (pending || (keep ? fetchShown(keep) : api(ordersUrl(append))));
    if (seq !== loadSeq) return;
    if (key !== state.listKey) state.navIndex = null;   // another list: the old place means nothing in it
    state.listKey = key;
    state.orders = append ? [...state.orders, ...data.orders] : data.orders;
    state.offset = state.orders.length;
    state.total = data.total;
    renderHead(data);
    renderTabs(data);
    renderRows();
    $('#alerts').innerHTML = '';
  } catch (err) {
    if (seq !== loadSeq) return;
    $('#alerts').innerHTML = `<div class="alert">${icon('circle-alert')}<span>${esc(err.message)}</span></div>`;
    // A failed load is never shown as "no orders", and rows from the previous filters are not left looking current:
    // the table says it could not load. ("Show more" failing keeps the rows already shown; they are still right.)
    if (!append) {
      state.orders = [];
      $('#rows').innerHTML = `<tr><td colspan="8">${stateBlock('error', 'Could not load orders.', err.message, { compact: true })}</td></tr>`;
      $('#clist').innerHTML = `<li class="oitem">${stateBlock('error', 'Could not load orders.', err.message, { compact: true })}</li>`;
      $('#pageSub').textContent = '';
    }
    renderIcons();
  } finally {
    if (append) {
      appendPending = false;
      $('#moreBtn').disabled = false;
      $('#moreBtn').textContent = 'Show more';
    } else if (seq === loadSeq) reloadPending = false;
  }
}

function renderHead(data) {
  const view = state.view && state.meta.views[state.view];
  const here = view || [state.type && typeLabel(state.type), state.f.channel && channelLabel(state.f.channel)].filter(Boolean).join(' · ');
  const title = view || (here ? `${here} orders` : 'All orders');
  $('#pageTitle').textContent = title;
  $('#crumbGroup').textContent = view ? 'Logistics' : 'Orders';
  $('#crumbHere').textContent = here || 'All orders';
  $('#topTitle').textContent = title;
  document.title = `${title} — Briyo OS`;
  // Only entered values are summed; say how many have none rather than imply ₹0.
  const valued = data.total - data.withoutValue;
  $('#pageSub').textContent = `${count(data.total)} ${data.total === 1 ? 'order' : 'orders'}`
    + (valued ? ` · ${money(data.totalValue)} order value` : '')
    + (data.withoutValue && data.total ? ` · ${count(data.withoutValue)} without a value` : '');
  $('#resultNote').textContent = anyFilter()
    ? `Showing ${count(state.orders.length)} of ${count(data.total)} matching the filters`
    : `Showing ${count(state.orders.length)} of ${count(data.total)}, ${{ ndr: 'latest failed attempt first', rto_back: 'latest back first' }[state.view] || 'newest order date first'}`;
  if (['ndr', 'rto_back'].includes(state.view)) showShiprocketCheck();
  $('#fclear').hidden = !anyFilter();
  syncMoreFilters();
  $('#more').hidden = state.orders.length >= data.total;
}

/** On the NDR and RTO lists: when Shiprocket was last checked, and a clear warning when it is not connected or has stopped. */
async function showShiprocketCheck() {
  const view = state.view;
  const s = await api('/api/orders/shiprocket/status').catch(() => null);
  if (!s || state.view !== view) return;
  const at = s.last_sync && dateTime(s.last_sync.at);
  const text = !s.connected ? 'Shiprocket is not connected: reasons, repeat attempts and RTO are missing, and this list may be out of date.'
    : s.late || s.last_error ? `Shiprocket check is failing${at ? `, last worked ${at}` : ''}: this list may be out of date.`
      : at ? `Checked with Shiprocket ${at}.` : 'The first Shiprocket check has not finished yet.';
  const note = $('#resultNote');
  note.querySelector('.sr-check')?.remove();
  note.insertAdjacentHTML('beforeend', ` <span class="sr-check${s.connected && !s.late && !s.last_error ? '' : ' mini-tag warn'}">${esc(text)}</span>`);
}

const anyFilter = () => FILTER_KEYS.some((k) => state.f[k]);
/** The folded filters: they open by themselves when one is set (from a link or a reload), can be folded again, and the toggle always shows how many are on. */
const MORE_FILTERS = ['destination', 'status', 'courier', 'invoice', 'tracking'];
function syncMoreFilters({ toggle = false } = {}) {
  const on = MORE_FILTERS.filter((k) => state.f[k]).length;
  const panel = $('#moreFilters');
  const open = toggle ? panel.hidden : (on > 0 || !panel.hidden);
  panel.hidden = !open;
  $('#filtersMore').setAttribute('aria-expanded', String(open));
  $('#filtersMore').classList.toggle('on', on > 0);
  $('#filtersCount').hidden = !on;
  $('#filtersCount').textContent = on ? String(on) : '';
}

function renderTabs(data) {
  const tabs = [{ key: '', label: 'All', n: data.allCount },
    ...state.meta.dispatchTypes.map((t) => ({ key: t.key, label: t.label, n: data.typeCounts[t.key] || 0 }))];
  // Orders from before dispatch types (on a two-type channel) get their own tab until sorted.
  if (data.typeCounts.none) tabs.push({ key: 'none', label: 'No type', n: data.typeCounts.none });
  $('#channelTabs').innerHTML = tabs.map((t) => `<button type="button" role="tab" class="tab${t.key === state.type ? ' active' : ''}"
      data-type="${esc(t.key)}" aria-selected="${t.key === state.type}">${esc(t.label)}<span class="tab-count">${count(t.n)}</span></button>`).join('');
  // The channel and destination pickers follow the tab.
  const chans = state.type === 'none' ? state.meta.channels : channelsFor(state.type);
  $('#fchannel').innerHTML = opt('', 'All channels') + chans.map((c) => opt(c.key, `${c.label}${data.channelCounts[c.key] ? ` (${data.channelCounts[c.key]})` : ''}`, c.key === state.f.channel)).join('');
  const dests = destinationsFor(state.f.channel, state.type === 'none' ? '' : state.type);
  $('#fdest').innerHTML = opt('', 'All destinations') + dests.map((d) => opt(d.id, state.f.channel ? d.name : `${d.channel_label} · ${d.name}`, String(d.id) === state.f.destination)).join('');
  $('#fdest').hidden = !dests.length;
  $('#fchannel').classList.toggle('on', Boolean(state.f.channel));
  $('#fdest').classList.toggle('on', Boolean(state.f.destination));
}

function trackingCell(o) {
  if (!o.tracking_id) return '<span class="muted-cell">—</span>';
  const more = (o.orders_in_shipment > 1 ? ` <span class="mini-tag" title="${o.orders_in_shipment} orders travel in this shipment">${o.orders_in_shipment} orders</span>` : '')
    + (!o.in_shared_shipment && o.shipment_count > 1 ? ` <span class="mini-tag" title="${o.shipment_count} shipments on this order">+${o.shipment_count - 1}</span>` : '');
  return (o.tracking_url
    ? `<a class="track-link mono" href="${esc(o.tracking_url)}" target="_blank" rel="noopener noreferrer" title="Open the courier's tracking page">${esc(o.tracking_id)}</a>`
    : `<span class="mono">${esc(o.tracking_id)}</span>`) + more;
}

/* What Shiprocket says about the parcel (lib/courier-tracking.js): failed attempts with the reason, and RTO. */
const NDR_IDS = new Set([21, 77]);
const tracked = (s) => Boolean(s.track_status_id && s.track_awb === s.tracking_id);
const attemptsText = (s) => (s.ndr_attempts ? `${s.ndr_attempts} failed ${s.ndr_attempts === 1 ? 'attempt' : 'attempts'}` : 'Delivery failed');
const isNdr = (s) => tracked(s) && NDR_IDS.has(s.track_status_id) && !['delivered', 'delivery_failed', 'rto', 'cancelled'].includes(s.shipment_status);
/** One line under the shipment status: why delivery failed, or where an RTO is. Empty when there is nothing to say. */
function courierLine(o) {
  let t = '';
  if (isNdr(o)) t = [attemptsText(o), o.ndr_reason, o.ndr_last_at && day(o.ndr_last_at)].filter(Boolean).join(' · ');
  else if (tracked(o) && o.shipment_status === 'rto') t = o.rto_received_at ? `Back with us · ${day(o.rto_received_at)}` : o.track_status;
  else if (state.view === 'ndr') t = 'Delivery failed · reason not available';
  return t ? `<span class="cell-sub" title="${esc(t)}">${esc(t)}</span>` : '';
}

/** Compact proof summary: dispatch photo count and whether the tax invoice is in. */
function proofCell(o) {
  const photos = o.dispatch_image_count
    ? `<span class="proof-n" title="${o.dispatch_image_count} dispatch photo${o.dispatch_image_count === 1 ? '' : 's'}">${icon('camera')}${o.dispatch_image_count}</span>` : '';
  const inv = o.has_invoice ? `<span class="yes" title="Tax invoice uploaded">Inv${icon('check')}</span>` : '';
  return photos || inv ? `<span class="proof">${photos}${inv}</span>` : '<span class="muted-cell">—</span>';
}

// A cancelled order is flagged next to its number rather than in a column of its own.
const cancelledTag = (o) => (o.order_status === 'cancelled' ? '<span class="mini-tag warn">Cancelled</span>' : '');

function renderRows() {
  const empty = state.total === 0
    ? (anyFilter() || state.type || state.view
      ? '<b>Nothing matches.</b>Try clearing a filter.'
      : '<b>No orders yet.</b>Add a shipment with New Shipment, or Import orders.')
    : '';
  if (empty) {
    $('#rows').innerHTML = `<tr><td colspan="9"><div class="empty-note">${empty}</div></td></tr>`;
    $('#clist').innerHTML = `<li class="oitem"><div class="empty-note">${empty}</div></li>`;
    return;
  }
  $('#rows').innerHTML = state.orders.map((o) => `
    <tr class="orow${o.id === state.openId ? ' open' : ''}" data-id="${o.id}" tabindex="0">
      <td><span class="cell-main mono ord-no" title="${esc(orderNo(o))}">${pickBox(o)}<span class="ord-num">${esc(orderNo(o))}</span>${cancelledTag(o)}</span>${lineSkus(o)}${isMarketplace(o.channel) ? `<span class="cell-sub item-inline">${itemLines(o)}</span>` : ''}
        ${o.customer_name ? `<span class="cell-sub cust-inline" title="${esc(o.customer_name)}">${esc(o.customer_name)}</span>` : ''}</td>
      <td class="col-item">${itemCell(o)}</td>
      <td class="col-cust">${o.customer_name ? `<span class="cell-main cust" title="${esc(o.customer_name)}">${esc(o.customer_name)}</span>` : '<span class="muted-cell">—</span>'}</td>
      <td><span class="cell-main chan">${esc(channelOf(o))}</span>${o.destination_name
        ? `<span class="cell-sub muted" title="${esc(o.destination_name)}">${esc(o.destination_name)}</span>`
        : o.dispatch_type ? `<span class="cell-sub muted">${esc(typeLabel(o.dispatch_type))}</span>` : ''}</td>
      <td>${shipIndicator(o)}${o.shipment_id ? `<span class="cell-sub ship-sub">${o.courier_name ? esc(o.courier_name) : 'No courier'}${o.tracking_id ? ` · ${trackingCell(o)}` : ' · no AWB yet'}</span>${courierLine(o)}` : ''}</td>
      <td>${proofCell(o)}</td>
      <td class="num"${o.order_date ? '' : ' title="No order date — shown by when it was entered"'}>${esc(day(o.order_date))}</td>
      <td class="r num col-amt">${o.order_value === null || o.order_value === undefined ? '<span class="muted-cell" title="No value entered">—</span>' : esc(amount(o.order_value))}${payText(o) ? `<span class="cell-sub pay-sub" title="${esc(payTitle(o))}">${esc(payText(o))}</span>` : ''}</td>
      <td class="r">${canEdit() && o.shipment_id ? `<button class="icon-btn bare" type="button" data-edit-ship="${o.id}" title="Edit shipment" aria-label="Edit shipment for order ${esc(orderNo(o))}">${icon('pencil')}</button>` : ''}<button class="icon-btn bare" type="button" data-open="${o.id}" title="Open" aria-label="Open order ${esc(orderNo(o))}">${icon('chevron-right')}</button></td>
    </tr>`).join('');
  $('#clist').innerHTML = state.orders.map((o) => `
    <li class="oitem" data-id="${o.id}" tabindex="0">
      <div class="oi-top">${pickBox(o)}<span class="oi-id mono">${esc(orderNo(o))}</span><span class="chan">${esc(channelOf(o))}</span>${cancelledTag(o)}
        <span class="oi-val">${shipIndicator(o)}</span></div>
      ${o.line_skus?.length ? `<div class="oi-sub">${lineSkus(o)}</div>` : ''}
      ${isMarketplace(o.channel) ? `<div class="oi-sub oi-items">${itemLines(o, { max: 3 })}</div>` : ''}
      ${o.destination_name ? `<div class="oi-sub">${icon('map-pin')} ${esc(o.destination_name)}</div>` : ''}
      <div class="oi-sub">${o.tracking_id ? `${esc(o.courier_name || '')} · <span class="mono">${esc(o.tracking_id)}</span>` : o.shipment_id ? 'No courier / AWB yet' : 'Not in a shipment yet'}</div>
      ${o.shipment_id && courierLine(o) ? `<div class="oi-sub">${courierLine(o)}</div>` : ''}
      <div class="oi-stat"><span class="soft" style="font-size:12.5px">${esc(day(o.order_date))}</span>
        ${proofCell(o)}
        ${o.order_value !== null ? `<span class="soft" style="font-size:12.5px">${esc(amount(o.order_value))}${payText(o) ? ` · ${esc(payText(o))}` : ''}</span>` : ''}</div>
    </li>`).join('');
  renderSelection();
  if (state.openId) syncOrderNav();
  renderIcons();
}

/* ------------------------------------------------------------------ drawer */

/**
 * Previous / next order: the neighbours of the open order in the list behind the drawer, with its filters. Its place
 * is remembered, so when a save takes the order out of the list (e.g. dispatched, under Awaiting dispatch), Next
 * opens the order that moved up into that place. At the end of the loaded rows, Next brings in more (Show more).
 */
function orderPlace() {
  const i = state.orders.findIndex((o) => o.id === state.openId);
  if (i >= 0) state.navIndex = i;
  return { i, base: state.navIndex ?? -1 };
}
function syncOrderNav() {
  if (!$('#dNext')) return;
  const { i, base } = orderPlace();
  const more = state.orders.length < state.total;
  $('#dPrev').disabled = (i >= 0 ? i : base) <= 0;
  // An order opened from a link that is not in the list has no neighbours.
  $('#dNext').disabled = (i < 0 && base < 0) || !((i >= 0 ? i + 1 : base) < state.orders.length || more);
  $('#dPos').textContent = i >= 0 ? `${count(i + 1)} of ${count(state.total)}` : '';
}
async function stepOrder(dir) {
  const { i, base } = orderPlace();
  // Out of the list now (a save moved it out): the order in its old place is the next one; the previous is above it.
  let target = i >= 0 ? i + dir : (dir > 0 ? base : base - 1);
  if (target < 0) return;
  if (target >= state.orders.length && state.orders.length < state.total) await load({ append: true });
  if (target >= state.orders.length) { $('#dSaved').className = 'saved'; $('#dSaved').textContent = 'That was the last order in this list.'; return; }
  const next = state.orders[target];
  state.navIndex = target;
  await openOrder(next.id);
  document.querySelector(`#rows [data-id="${next.id}"], #clist [data-id="${next.id}"]`)?.scrollIntoView({ block: 'nearest' });
}

/** Opens an order; `shipmentId` picks which of its shipments to show. */
async function openOrder(id, { shipmentId = null } = {}) {
  if (state.openId !== id) state.shipId = null;
  if (shipmentId) state.shipId = shipmentId;
  state.openId = id;
  syncOrderNav();
  writeUrl();
  $$('.orow').forEach((r) => r.classList.toggle('open', Number(r.dataset.id) === id));
  $('#drawer').hidden = false;
  $('#drawerScrim').hidden = false;
  $('#dSaved').textContent = '';
  if (!state.detail || state.detail.order.id !== id) {
    $('#dTitle').textContent = 'Loading…';
    $('#dSub').textContent = '';
    $('#dBody').innerHTML = '';
  }
  try {
    state.detail = await api(`/api/orders/${id}`);
    const codeless = canMapSkus() && (state.detail.items || []).some((it) => it.codeless_import && (it.sku_id === null || it.matched_units_per_listing !== null));
    if (!state.lineSkus && (manualLinesOpen(state.detail.order) || codeless)) {
      state.lineSkus = (await api('/api/orders/line-skus').catch(() => ({ skus: [] }))).skus || [];
    }
    renderDrawer();
  } catch (err) {
    $('#dBody').innerHTML = `<div class="empty-note"><b>Could not open this order.</b>${esc(err.message)}</div>`;
  }
}

function closeDrawer() {
  state.openId = null;
  state.detail = null;
  state.dispatchOpen = null;
  state.returnOpen = null;
  state.navIndex = null;
  state.shipId = null;
  writeUrl();
  $('#drawer').hidden = true;
  $('#drawerScrim').hidden = true;
  $$('.orow.open').forEach((r) => r.classList.remove('open'));
}

const opt = (value, text, selected) => `<option value="${esc(value)}"${selected ? ' selected' : ''}>${esc(text)}</option>`;
/** An instant as "YYYY-MM-DDTHH:mm" on the team's clock (not the browser's). */
const toTeamInput = (iso) => {
  if (!iso) return '';
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: state.meta.timezone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
};
const bytes = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/* ------------------------------------------------------------------ documents */

const formatsFor = (type) => state.meta.documentFormats?.[type] || ['pdf', 'png', 'jpg', 'jpeg'];
const MIME = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };
const acceptFor = (type) => [...formatsFor(type).map((e) => `.${e}`), ...new Set(formatsFor(type).map((e) => MIME[e]))].join(',');
const formatNames = (type) => [...new Set(formatsFor(type).map((e) => (e === 'jpeg' ? 'JPG' : e.toUpperCase())))].join(', ');

/** Quick check before sending; the server checks again, including the bytes. */
function fileProblem(file, type) {
  const ext = file.name.toLowerCase().split('.').pop();
  if (!formatsFor(type).includes(ext)) return `${file.name}: only ${formatNames(type)} can be uploaded as ${label(type)}.`;
  if (file.size > state.meta.maxDocumentBytes) return `${file.name}: files must be ${bytes(state.meta.maxDocumentBytes)} or smaller.`;
  return null;
}

async function uploadFile(orderId, file, type) {
  return api(`/api/orders/${orderId}/documents?type=${encodeURIComponent(type)}`, {
    method: 'POST', body: file,
    headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-Filename': encodeURIComponent(file.name) },
  });
}

/**
 * Uploads one by one, reporting progress. Files that fail are kept (with the
 * reason) for Retry — a failed upload never undoes the shipment and never
 * loses what was chosen.
 */
async function uploadAll(orderId, items, progressEl) {
  const failed = [];
  for (const [i, item] of items.entries()) {
    if (progressEl) progressEl.textContent = `Uploading ${i + 1} of ${items.length}: ${item.file.name}…`;
    try { await uploadFile(orderId, item.file, item.type); } catch (err) { failed.push({ ...item, error: err.message }); }
  }
  state.retry = failed.length ? { orderId, items: failed } : null;
  return failed;
}

function retryBanner(orderId) {
  const r = state.retry;
  if (!r || r.orderId !== orderId || !r.items.length) return '';
  return `<div class="retry" role="alert">
    <b>${r.items.length} upload${r.items.length === 1 ? '' : 's'} did not go through.</b> The shipment is saved.
    <ul>${r.items.map((x) => `<li>${esc(label(x.type))} · ${esc(x.file.name)} — ${esc(x.error)}</li>`).join('')}</ul>
    <div class="form-actions"><button class="btn primary" type="button" id="dRetry">${icon('rotate-cw')}Retry upload</button>
      <button class="btn" type="button" id="dRetryDrop">Discard</button></div>
  </div>`;
}

const docUrl = (o, d) => `/api/orders/${d.order_id || o.id}/documents/${d.id}`;
/** Where the drawer's photos and papers go: the shared shipment's lead order, or this order. */
const proofOrderId = () => state.detail.sharedWith || state.detail.order.id;

function docRows(o, list) {
  return `<ul class="docs">${list.map((d) => `
    <li class="doc${d.removed_at ? ' removed' : ''}">
      ${icon(d.mime_type === 'application/pdf' ? 'file-text' : 'image')}
      <div class="doc-name">
        ${d.removed_at ? `<span>${esc(d.original_filename)}</span>` : `<a href="${docUrl(o, d)}" target="_blank" rel="noopener">${esc(d.original_filename)}</a>`}
        <div class="doc-meta">${list.some((x) => x.document_type !== d.document_type) ? `${esc(label(d.document_type))} · ` : ''}${esc(bytes(d.file_size))} · ${esc(d.uploaded_by || 'Someone')}, ${esc(dateTime(d.uploaded_at))}
          ${d.removed_at ? ` · removed by ${esc(d.removed_by || 'someone')}` : ''}</div>
      </div>
      ${d.removed_at || !canEdit() ? '' : `<button class="icon-btn bare" type="button" data-remove-doc="${d.id}" data-doc-order="${d.order_id}" title="Remove" aria-label="Remove ${esc(d.original_filename)}">${icon('trash-2')}</button>`}
    </li>`).join('')}</ul>`;
}

/** Dispatch photos as thumbnails first, then the paper trail by type. */
function proofSection(o, documents) {
  const m = state.meta;
  const live = documents.filter((d) => !d.removed_at);
  const photos = live.filter((d) => d.document_type === 'dispatch_product_image');
  const removedPhotos = documents.filter((d) => d.removed_at && d.document_type === 'dispatch_product_image');
  const ofType = (t) => documents.filter((d) => d.document_type === t);
  const others = documents.filter((d) => !['dispatch_product_image', 'tax_invoice', 'courier_receipt'].includes(d.document_type));
  const canUpload = !m.storage.error && canEdit();
  const group = (title, list) => `<div class="proof-group"><div class="proof-h">${esc(title)}</div>
    ${list.length ? docRows(o, list) : '<p class="muted proof-none">Not uploaded</p>'}</div>`;
  return `
    <div class="proof-group">
      <div class="proof-h">Dispatch Product Images <span class="soft">${photos.length ? `${photos.length} photo${photos.length === 1 ? '' : 's'}` : ''}</span></div>
      ${photos.length ? `<div class="thumbs">${photos.map((d) => `
        <figure class="thumb">
          <a href="${docUrl(o, d)}" target="_blank" rel="noopener" title="${esc(d.original_filename)} · ${esc(d.uploaded_by || 'Someone')}, ${esc(dateTime(d.uploaded_at))}">
            <img src="${docUrl(o, d)}" alt="Dispatch photo ${esc(d.original_filename)}" loading="lazy" /></a>
          ${canEdit() ? `<button class="thumb-x" type="button" data-remove-doc="${d.id}" data-doc-order="${d.order_id}" title="Remove photo" aria-label="Remove ${esc(d.original_filename)}">${icon('x')}</button>` : ''}
        </figure>`).join('')}</div>` : '<p class="muted proof-none">No dispatch photos yet.</p>'}
      ${canUpload ? `<label class="btn add-photos">${icon('camera')}Add photos
        <input type="file" id="dPhotos" multiple accept="${esc(acceptFor('dispatch_product_image'))}" hidden /></label>
        <span class="doc-meta">${esc(formatNames('dispatch_product_image'))}, up to ${esc(bytes(m.maxDocumentBytes))} each.</span>` : ''}
      ${removedPhotos.length ? `<div class="doc-meta" style="margin-top:6px">${removedPhotos.length} removed: ${removedPhotos.map((d) => `${esc(d.original_filename)} (by ${esc(d.removed_by || 'someone')})`).join(', ')}</div>` : ''}
    </div>
    ${group('Tax Invoice', ofType('tax_invoice'))}
    ${group('Courier Receipt', ofType('courier_receipt'))}
    ${others.length ? group('Other documents', others) : ''}
    ${!canEdit() ? '' : m.storage.error ? `<div class="storage-note">${esc(m.storage.error)}</div>` : `<form class="upload" id="uploadForm">
      <select class="select" name="type" aria-label="Document type">${m.documentTypes.filter((t) => t !== 'dispatch_product_image')
        .map((t) => opt(t, label(t), t === (ofType('tax_invoice').some((d) => !d.removed_at) ? 'courier_receipt' : 'tax_invoice'))).join('')}</select>
      <input type="file" name="file" accept="${esc(acceptFor('tax_invoice'))}" aria-label="File" />
      <button class="btn" type="submit" id="uploadBtn">${icon('upload')}Upload</button>
    </form>
    <div class="doc-meta" style="margin-top:6px">Invoices and receipts: ${esc(formatNames('tax_invoice'))}, up to ${esc(bytes(m.maxDocumentBytes))}.</div>`}
    ${m.storage.driver === 'local' ? '<div class="storage-note">Development storage (this machine\'s disk). Production uses R2.</div>' : ''}`;
}

/* ------------------------------------------------------------------ shared shipments */

/**
 * The orders travelling in this shipment (several Amazon orders under one AWB),
 * with their total, and — for Amazon — a way to add more.
 */
function sharedBlock(o, ship) {
  const members = state.detail.members?.[ship.id] || [];
  const canAdd = o.channel === 'amazon' && canEdit();
  if (members.length < 2 && !canAdd) return '';
  const total = members.reduce((sum, x) => sum + (x.order_value || 0), 0);
  const unknown = members.filter((x) => x.order_value === null).length;
  return `<div class="shared">
    ${members.length > 1 ? `
      <div class="shared-h"><b>${members.length} orders in this shipment</b>
        <span class="soft">Total ${esc(money(total))}${unknown ? ` · ${unknown} without a value` : ''}</span></div>
      <ul class="shared-list">${members.map((x) => `
        <li class="${x.id === o.id ? 'here' : ''}">
          <button type="button" class="linkish mono" data-open-order="${x.id}" ${x.id === o.id ? 'disabled' : ''}>${esc(x.source_order_id)}</button>
          ${x.role === 'lead' ? '<span class="mini-tag">Main</span>' : ''}
          <span class="soft">${esc(day(x.order_date))}</span>
          <span class="num">${esc(amount(x.order_value))}</span>
          ${x.order_status === 'cancelled' ? '<span class="mini-tag warn">Cancelled</span>' : ''}
          ${x.role === 'member' && canEdit() ? `<button type="button" class="icon-btn bare" data-detach="${x.id}" title="Take out of this shipment" aria-label="Take order ${esc(x.source_order_id)} out of this shipment">${icon('x')}</button>` : ''}
        </li>`).join('')}</ul>
      ${state.detail.sharedWith ? '<p class="soft shared-note">Shared shipment: courier, AWB, status and photos apply to every order in it.</p>' : ''}` : ''}
    ${canAdd ? `<button type="button" class="btn" id="dAttachOpen">${icon('plus')}Add orders to this shipment</button>
      <div class="attach" id="dAttach" hidden>
        <input class="input plain" id="dAttachQ" placeholder="Find an order number" aria-label="Find an order number to attach" autocomplete="off" />
        <ul class="attach-list" id="dAttachList"><li class="soft">Loading…</li></ul>
        <div class="attach-new"><span class="soft">Or a new ${esc(o.channel_label)} order — number and order date <em>*</em> (IST) required:</span>
          <input class="input plain mono" id="dNewNum" placeholder="Order number" aria-label="New order number" autocomplete="off" />
          <input class="input plain" id="dNewDate" type="datetime-local" required aria-required="true" aria-label="Order date (IST), required" title="Order date (IST) — required" />
          <input class="input plain" id="dNewValue" inputmode="decimal" placeholder="Value (₹)" aria-label="New order value in rupees" autocomplete="off" /></div>
        <div class="form-actions"><button type="button" class="btn primary" id="dAttachSave">Add to shipment</button>
          <button type="button" class="btn" id="dAttachCancel">Cancel</button></div>
      </div>` : ''}
  </div>`;
}

async function loadAttachable() {
  const ship = currentShip();
  const q = $('#dAttachQ')?.value.trim() || '';
  const host = $('#dAttachList');
  try {
    const { orders } = await api(`/api/orders/shipments/${ship.id}/attachable?q=${encodeURIComponent(q)}`);
    host.innerHTML = orders.length ? orders.map((x) => `<li><label><input type="checkbox" value="${x.id}" />
      <span class="mono">${esc(x.source_order_id)}</span><span class="soft">${esc(day(x.order_date))}</span><span class="num">${esc(amount(x.order_value))}</span></label></li>`).join('')
      : '<li class="soft">No orders waiting that fit this shipment (same channel, type and destination, not shipped yet).</li>';
  } catch (err) { host.innerHTML = `<li class="saved failed">${esc(err.message)}</li>`; }
}

/** The shipment the drawer is showing. */
const currentShip = () => {
  const list = state.detail.shipments;
  return list.find((x) => x.id === state.shipId) || list[0];
};

function renderDrawer() {
  const { order: o, shipments, documents, events } = state.detail;
  const m = state.meta;
  const ship = currentShip();
  if (!ship) return renderDrawerNoShipment();
  state.shipId = ship.id;
  const courier = courierById(ship.courier_partner_id);
  const autoLink = Boolean(courier?.tracking_url_template);
  const notes = events.filter((e) => e.event_type === 'note_added');
  const live = documents.filter((d) => !d.removed_at);
  const has = (t) => live.some((d) => d.document_type === t);
  // In a shared shipment the photos and papers are the shipment's (kept on its lead order).
  const proofDocs = state.detail.shipmentDocuments || documents;

  $('#dTitle').textContent = `Order ${orderNo(o)}`;
  $('#dSub').textContent = [o.channel_label, o.dispatch_type && typeLabel(o.dispatch_type), o.destination_name, o.order_date && dateTime(o.order_date),
    o.order_status === 'cancelled' && 'Order cancelled'].filter(Boolean).join(' · ');
  queueMicrotask(() => loadStock(ship.id));

  $('#dBody').innerHTML = `
    ${orderFacts(o)}
    <section class="dsec">
      <h3 class="dsec-title">Shipment <span class="dsec-meta">${indicator(ship.shipment_status)}</span></h3>
      ${sharedBlock(o, ship)}
      ${shipments.length > 1 ? `<div class="ship-tabs" role="tablist" aria-label="Shipments">${shipments.map((x, i) => `
        <button type="button" role="tab" class="pill${x.id === ship.id ? ' on' : ''}" data-ship="${x.id}" aria-selected="${x.id === ship.id}">
          ${i + 1} · ${esc(x.tracking_id || 'no AWB')}</button>`).join('')}</div>` : ''}
      ${externalBanner(tracked(ship) && ship.courier_check === 'delivery_attempted' ? { ...ship, courier_check: null } : ship)}
      ${trackingBanner(ship)}
      ${!canEdit() ? `<dl class="kv">
        <dt>Courier</dt><dd>${esc(courier?.name || '—')}</dd>
        <dt>AWB / Tracking ID</dt><dd class="mono">${esc(ship.tracking_id || '—')}</dd>
        <dt>Tracking link</dt><dd>${ship.tracking_url ? `<a class="track-link" href="${esc(ship.tracking_url)}" target="_blank" rel="noopener noreferrer">Open tracking</a>` : '—'}</dd>
        <dt>Shipment status</dt><dd>${indicator(ship.shipment_status)}</dd>
        <dt>Expected delivery</dt><dd>${esc(ship.expected_delivery_date ? day(ship.expected_delivery_date) : '—')}</dd>
      </dl>` : `<form id="shipForm" class="form-grid" novalidate>
        <label class="fld"><span>Courier</span>
          <select class="select" name="courier_partner_id">${opt('', 'Choose courier', !ship.courier_partner_id)}
            ${m.couriers.filter((c) => c.active || c.id === ship.courier_partner_id).map((c) => opt(c.id, c.name, c.id === ship.courier_partner_id)).join('')}
          </select></label>
        <label class="fld"><span>AWB / Tracking ID</span><input class="input mono" name="tracking_id" value="${esc(ship.tracking_id || '')}" maxlength="80" autocomplete="off" /></label>
        <label class="fld wide"><span>Tracking link</span>
          <input class="input" name="tracking_url" value="${esc(ship.tracking_url || '')}" ${autoLink ? 'readonly' : ''}
                 placeholder="${autoLink ? 'Filled from the courier and AWB' : 'Paste a link, if the courier gives one'}" maxlength="500" autocomplete="off" />
          <span class="help" id="trackHelp">${trackHelp(courier)}</span>
          ${ship.tracking_url ? `<span class="help"><a class="track-link" href="${esc(ship.tracking_url)}" target="_blank" rel="noopener noreferrer">Open tracking</a></span>` : ''}</label>
        <label class="fld"><span>Shipment status</span>
          <select class="select" name="shipment_status">${m.shipmentStatuses.map((s) => opt(s, label(s), s === ship.shipment_status)).join('')}</select></label>
        <label class="fld"><span>Expected delivery</span><input class="input" type="date" name="expected_delivery_date" value="${esc(ship.expected_delivery_date || '')}" /></label>
      </form>`}
      <dl class="kv" style="margin-top:12px">
        <dt>Dispatch date</dt><dd>${ship.dispatch_date ? esc(dateTime(ship.dispatch_date)) : '—'}</dd>
        <dt>Delivered</dt><dd>${ship.delivered_at ? esc(dateTime(ship.delivered_at)) : '—'}</dd>
      </dl>
      <div id="dStock" class="stock-block"></div>
      ${canEdit() ? `<div class="form-actions"><button class="btn primary" type="button" id="dShipSave">Save shipment</button>
        ${ship.external_fulfillment_id ? '' : `<button class="btn" type="button" data-edit-ship="${o.id}">${icon('pencil')}Edit shipment</button>`}
        ${(NEXT_STEPS[ship.shipment_status] || []).map((s) => `<button class="btn" type="button" data-step="${s}">${esc(STEP_TEXT[s])}</button>`).join('')}</div>` : ''}
    </section>

    ${drawerCommon(o, documents, proofDocs, events, notes)}`;
  renderIcons();
}

/** What a person must do about a Delta Velocity or Shiprocket parcel, or one cancelled in Shopify after dispatch (lib/courier-check.js decides; the API sends courier_check). */
const COURIER_CHECK = {
  left_not_dispatched: 'The courier has this parcel, but its stock has not left here yet: it could not be reserved automatically (an unmapped product, not enough stock, or no products on the order). Fix that and confirm the batches below, then set the shipment status to match.',
  delivery_attempted: 'Delivery was attempted and not completed. Follow up with the customer or the courier; the status is not changed for you.',
  booking_cancelled: 'This booking was cancelled in Delta Velocity or Shiprocket. Check whether the parcel was rebooked or is not going.',
  cancelled_in_shopify: 'This order was cancelled in Shopify after its parcel was dispatched, so its stock has already been deducted and Briyo has not cancelled it. Check with the courier whether the parcel actually left. If it comes back (or never left), mark the shipment RTO and record the return in Inventory, then cancel the order here.',
};
/** The banner on a shipment mirrored from Shopify: Buy with Amazon (Amazon's stock), or Delta Velocity / Shiprocket (ours). */
const AGGREGATOR_NAME = { deltavelocity: 'Delta Velocity', shiprocket: 'Shiprocket' };
function externalBanner(ship) {
  // Cancelled in Shopify after dispatch: any parcel, ours or an aggregator's.
  if (ship.courier_check === 'cancelled_in_shopify') {
    return `<div class="banner mock" role="status" style="margin:8px 0"><b>Courier update to check.</b> ${esc(COURIER_CHECK.cancelled_in_shopify)}</div>`
      + externalBanner({ ...ship, courier_check: null });
  }
  if (!ship.external_fulfillment_id) return '';
  const state = ship.external_carrier ? ` (${esc(ship.external_carrier)}${ship.external_display_status ? ` · ${esc(label(String(ship.external_display_status).toLowerCase()))}` : ''})` : '';
  if (ship.external_provider === 'bwa') {
    return `<div class="banner mock" style="margin:8px 0">Fulfilled externally by <b>Buy with Amazon</b> — mirrored from Shopify${state}. It updates on each Shopify sync. No Briyo stock is reserved or deducted for it.</div>`;
  }
  const check = COURIER_CHECK[ship.courier_check];
  return `<div class="banner" style="margin:8px 0">Booked through <b>${esc(AGGREGATOR_NAME[ship.external_provider] || 'the aggregator')}</b> — courier, AWB and tracking link from Shopify${state}. It updates on each Shopify sync; when the courier picks it up, stock is reserved by earliest expiry (unless batches were confirmed) and deducted.</div>`
    + (check ? `<div class="banner mock" role="status" style="margin:8px 0"><b>Courier update to check.</b> ${esc(check)}</div>` : '');
}

/** What Shiprocket itself last said: status, failed attempts with the courier's own words, and what to do next. */
function trackingBanner(ship) {
  if (!tracked(ship)) return '';
  const ndr = isNdr(ship);
  const back = ship.shipment_status === 'rto' && ship.rto_received_at;
  const facts = [`<b>${esc(ship.track_status)}</b>${ship.track_status_at ? ` (${esc(dateTime(ship.track_status_at))})` : ''}`];
  if (ship.ndr_last_at) {
    facts.push(`${esc(attemptsText(ship))}, last on ${esc(dateTime(ship.ndr_last_at))}: <b>${esc(ship.ndr_reason || 'no reason given')}</b>`
      + (ship.ndr_remark && ship.ndr_remark !== ship.ndr_reason ? ` <span class="soft">(courier wrote: ${esc(ship.ndr_remark)})</span>` : ''));
  }
  const todo = ndr ? 'Call the customer, then ask for a re-attempt or a return in Shiprocket. It goes back by itself if nobody replies in time.'
    : back ? 'The parcel is back. Check it and record the return below, so its stock is added again.' : '';
  return `<div class="banner${ndr || back ? ' mock' : ''}"${ndr || back ? ' role="status"' : ''} style="margin:8px 0">Shiprocket: ${facts.join('. ')}.${todo ? ` ${esc(todo)}` : ''}</div>`;
}

/** Channels whose orders carry Briyo's own master SKU codes. Every other channel is a marketplace. */
const OWN_STORE_CHANNELS = new Set(['website']);
const isMarketplace = (channel) => Boolean(channel) && !OWN_STORE_CHANNELS.has(channel);

/**
 * The one SKU staff use to identify a product on this order's channel:
 *   Marketplaces (Amazon, Blinkit, Zepto, Tata 1mg…) → SKU = the platform's
 *     own SKU (what its seller panel shows), with the master Briyo SKU beside
 *     it, labelled, and Amazon's ASIN where known.
 *   Website / Shopify → SKU = the master Briyo SKU (Shopify uses it as is).
 * A marketplace SKU with no master SKU is flagged; it blocks dispatch until mapped.
 */
function skuIdentity({ channel, code, briyo, briyoId, asin = null, compact = false }) {
  const link = (text) => (briyoId ? `<a class="mono" href="/inventory?sku=${briyoId}">${esc(text)}</a>` : `<span class="mono">${esc(text)}</span>`);
  const sameAsMaster = briyoId && code && briyo && code.toLowerCase() === briyo.toLowerCase();
  if (isMarketplace(channel) && !sameAsMaster) {
    const primary = code ? `SKU <b class="mono">${esc(code)}</b>` : 'SKU <span class="soft">none</span>';
    const second = briyoId ? `Briyo SKU ${link(briyo)}`
      : '<span class="mini-tag warn" title="This platform SKU is not mapped to a master Briyo SKU yet. Stock cannot be reserved or dispatched until an admin maps it in Inventory → Unmapped platform SKUs.">Briyo SKU not mapped</span>';
    return [primary, second, !compact && asin ? `ASIN <span class="mono">${esc(asin)}</span>` : ''].filter(Boolean).join(' · ');
  }
  const own = briyo || code;
  if (!own) return '';
  return `SKU <b>${link(own)}</b>${briyoId ? '' : ' <span class="mini-tag" title="This SKU is not in the SKU master yet.">Not in SKU master</span>'}`;
}
const skuLine = (o, it) => skuIdentity({ channel: o.channel, code: it.sku, briyo: it.canonical_sku, briyoId: it.sku_id, asin: it.asin });

/**
 * Orders list: each line's SKU under the order number, one identifier per row
 * so a narrow column never breaks a code in half. Amazon: SKU (seller SKU),
 * then the Briyo SKU or "not mapped". Other channels: SKU (the Briyo SKU).
 */
function lineSkus(o) {
  const lines = o.line_skus || [];
  if (!lines.length) return '';
  const qty = (l) => (l.quantity > 1 ? ` ×${l.quantity}` : '');
  const own = (l) => l.sku_id && l.code && l.briyo_sku && l.code.toLowerCase() === l.briyo_sku.toLowerCase();
  const rows = lines.slice(0, 2).flatMap((l) => (isMarketplace(o.channel) && !own(l)
    ? [`<span class="ls" title="${esc(o.channel_label)} SKU ${esc(l.code || '')}">SKU <b>${esc(l.code || '—')}</b>${qty(l)}</span>`,
      l.sku_id ? `<span class="ls" title="Master Briyo SKU ${esc(l.briyo_sku)}">Briyo SKU ${esc(l.briyo_sku)}</span>`
        : '<span class="ls warn-text" title="This platform SKU is not mapped to a master Briyo SKU yet">Briyo SKU not mapped</span>']
    : [`<span class="ls" title="SKU ${esc(l.briyo_sku || l.code || '')}">SKU <b>${esc(l.briyo_sku || l.code || '—')}</b>${qty(l)}</span>`]));
  return `<span class="cell-sub line-skus">${rows.join('')}${lines.length > 2 ? `<span class="ls">+${lines.length - 2} more</span>` : ''}</span>`;
}

const canMapSkus = () => Boolean(state.me?.caps?.includes('inventory.catalog'));

/**
 * Orders list, Item column: which Briyo product each line is, for every channel except the website (its lines carry
 * Briyo's own SKUs, shown under the order number as before). The product comes from the SKU master through the line's
 * link, so a platform SKU mapped later in Inventory shows here at once — the order is never re-imported. A line not
 * linked yet says so and shows what the channel called it; the product is never guessed.
 */
function itemLines(o, { max = 2 } = {}) {
  const lines = o.line_skus || [];
  if (!lines.length) return '<span class="muted-cell" title="No products on this order yet">No items</span>';
  // Physical units of the product: a pack listing (units_per_listing > 1, as stock reservation counts it) says both
  // how many listings and how many units — "×6 (2 × pack of 3)" — never just the listing count.
  const per = (l) => Math.max(1, Number(l.units_per_listing) || 1);
  const units = (l) => l.quantity * per(l);
  const qty = (l) => (per(l) > 1 ? ` <span class="it-qty">×${esc(units(l))} (${esc(l.quantity)} × pack of ${esc(per(l))})</span>`
    : l.quantity > 1 ? ` <span class="it-qty">×${esc(l.quantity)}</span>` : '');
  const nameOf = (l) => [l.product, l.variant].filter(Boolean).join(' — ') || l.briyo_sku;
  // Each line's name is cut at two lines on its own; the quantity after it is never cut off.
  const one = (l) => {
    if (l.sku_id) {
      const packs = per(l) > 1 ? ` · ${units(l)} units: ${l.quantity} × pack of ${per(l)}` : '';
      return `<span class="it" title="${esc(`${nameOf(l)} · Briyo SKU ${l.briyo_sku}${packs}`)}"><span class="it-name">${esc(nameOf(l))}</span>${qty(l)}</span>`;
    }
    if (l.review) {
      return `<span class="it" title="${esc(`Not matched to a Briyo product yet: ${l.title || 'no name'}. Open the order and use Match product.`)}">`
        + `<span class="it-name"><span class="warn-text">Not matched</span> · ${esc(l.title || '—')}</span>${qty(l)}</span>`;
    }
    // Inventory maps by code: a line with no code is never sent there.
    const why = !l.code ? 'It has no product code, so it cannot be mapped in Inventory, which works by code.'
      : l.mappable ? 'Once it is mapped in Inventory, this order shows the product.'
      : `${o.channel_label || 'This channel'} has no product-code list in Inventory yet, so its SKUs cannot be mapped there.`;
    const what = l.code ? `${o.channel_label || 'Platform'} SKU ${l.code}` : `${o.channel_label || 'Platform'} line with no SKU`;
    return `<span class="it" title="${esc(`${what}${l.title ? ` — ${l.title}` : ''} is not mapped to a Briyo product. ${why}`)}">`
      + `<span class="it-name"><span class="warn-text">Not mapped</span> · <span class="mono">${esc(l.code || '—')}</span></span>${qty(l)}</span>`;
  };
  const more = lines.length > max
    ? `<span class="it soft" title="${esc(lines.slice(max).map((l) => (l.sku_id ? nameOf(l) : l.title || l.code || '—')).join('\n'))}">+${lines.length - max} more</span>` : '';
  // Platform SKUs are mapped in Inventory (Unmapped SKUs); a "not matched yet" line is matched in the order itself.
  const mapLink = canMapSkus() && lines.some((l) => !l.sku_id && !l.review && l.code && l.mappable)
    ? '<a class="it-act" href="/inventory?view=unmapped">Map in Inventory</a>' : '';
  return `<span class="item-lines">${lines.slice(0, max).map(one).join('')}${more}${mapLink}</span>`;
}
const itemCell = (o) => (isMarketplace(o.channel) ? itemLines(o)
  : '<span class="muted-cell" title="Website orders carry Briyo SKUs directly — see the SKU under the order number">—</span>');

/** Line items, as the marketplace listed them. Manual orders have none. */
const PARCEL_LEFT = new Set(['dispatched', 'in_transit', 'out_for_delivery', 'delivered', 'delivery_failed', 'rto']);
/**
 * Hand-entered orders take products here — not a real Amazon order (403-6620554-6141152), whose products come from
 * the Amazon sync, but an FBA stock transfer (FBA15MSVQLSF) does. lib/orders.js decides again.
 */
const isAmazonOrderNo = (v) => /^\d{3}-\d{7}-\d{7}$/.test(String(v || '').trim());
/** An order straight from Amazon may ship without an AWB (Amazon tracks it); lib/orders.js awbOptional decides again. */
const awbOptional = (channel, number) => channel === 'amazon' && isAmazonOrderNo(number);
const AWB_OPTIONAL_NOTE = 'optional for orders straight from Amazon';
const takesManualLines = (o) => o.source === 'manual' && (o.channel !== 'amazon' || !isAmazonOrderNo(o.source_order_id));
const manualLinesOpen = (o) => takesManualLines(o) && canEdit() && o.order_status !== 'cancelled'
  && !(state.detail?.shipments || []).some((x) => PARCEL_LEFT.has(x.shipment_status));

/** Line items, as the marketplace listed them — or, on a hand-entered order, the products staff added. */
/**
 * A website line Shopify sent with no product code: until a person matches it to a Briyo product it holds back
 * stock reservation and dispatch. Inventory managers match it here (product, units per listing, reason), and can
 * undo that before stock is reserved; everyone else sees what it is.
 */
function codelessHtml(it, skuOptions) {
  if (!it.codeless_import) return '';
  if (it.matched_units_per_listing !== null && it.matched_units_per_listing !== undefined) {
    const by = [it.matched_by, it.matched_at ? dateShort(it.matched_at) : ''].filter(Boolean).join(', ');
    return `<div style="font-size:12px" class="soft">Matched by hand · ${esc(it.matched_units_per_listing)} unit${it.matched_units_per_listing === 1 ? '' : 's'} per listing${by ? ` · ${esc(by)}` : ''}${it.match_reason ? ` — ${esc(it.match_reason)}` : ''}</div>
      ${canMapSkus() ? `<div class="ml-row ml-match"><input class="input" data-cl-unreason="${it.id}" maxlength="300" placeholder="Why remove this match" aria-label="Reason for removing the match" />
        <button class="btn" type="button" data-cl-unmatch="${it.id}">Unmatch</button></div>` : ''}`;
  }
  if (it.sku_id !== null) return '';
  return `<div style="font-size:12px"><span class="warn-text">No product code from Shopify — no stock can be reserved for this order until the line is matched.</span></div>
    ${canMapSkus() ? `<div class="ml-row ml-match cl-match"><select class="select" data-cl-sku="${it.id}" aria-label="Briyo product for ${esc(it.title || 'this line')}"><option value="">Choose the Briyo product</option>${skuOptions}</select>
      <input class="input ml-qty cl-units" type="number" min="1" max="1000" step="1" inputmode="numeric" value="1" data-cl-units="${it.id}" aria-label="Units per listing" title="Master units in one listing (a pack of 3 is 3)" />
      <input class="input" data-cl-reason="${it.id}" maxlength="300" placeholder="Why this product (e.g. label checked)" aria-label="Reason for the match" />
      <button class="btn" type="button" data-cl-match="${it.id}">Match product</button></div>` : '<div class="soft" style="font-size:12px">An Inventory manager can match it to a Briyo product.</div>'}`;
}

function itemsSection(o, items) {
  const manual = takesManualLines(o);
  if (!items.length && !manual) return '';
  const open = manualLinesOpen(o);
  // Physical units (packs counted as their units); a line not mapped yet is counted apart, never as units.
  const unitsNote = unmappedUnitsNote(items);
  const skus = state.lineSkus || [];
  const skuOptions = skus.map((k) => `<option value="${k.id}">${esc(k.sku)} — ${esc([k.product_name, k.variant_name].filter(Boolean).join(' '))}</option>`).join('');
  const row = (it) => {
    const own = open && String(it.source_line_item_id || '').startsWith('manual:');
    // The retailer's own name/code (e.g. Medkart), kept beside the Briyo product, never in place of it.
    const retailer = it.retailer_product_name || it.retailer_product_code
      ? `Retailer: ${esc(it.retailer_product_name || '—')}${it.retailer_product_code ? ` · code ${esc(it.retailer_product_code)}` : ' · no code'}` : '';
    const label = it.needs_review ? `<span class="warn-text">Not matched to a Briyo product yet — no stock is taken until it is.</span>` : '';
    return `
        <div class="item-row${it.needs_review ? ' needs-review' : ''}">
          <div class="t"><div>${esc(it.needs_review ? (it.retailer_product_name || 'Retailer product') : (it.canonical_product && it.retailer_product_name ? it.canonical_product : it.title || it.sku || 'Item'))}</div>
            <div class="muted" style="font-size:12px">${[it.needs_review ? '' : skuLine(o, it), retailer,
              it.promotion_discount ? `Discount ${esc(money(it.promotion_discount))}` : '',
              it.shipping_price ? `Shipping ${esc(money(it.shipping_price))}` : ''].filter(Boolean).join(' · ')}</div>
            ${label ? `<div style="font-size:12px">${label}</div>` : ''}
            ${codelessHtml(it, skuOptions)}
            ${it.needs_review && open ? `<div class="ml-row ml-match"><select class="select" data-line-match-sku="${it.id}" aria-label="Briyo product for ${esc(it.retailer_product_name || 'this line')}"><option value="">Choose the Briyo product</option>${skuOptions}</select>
              <button class="btn" type="button" data-line-match="${it.id}">Match product</button>
              <label class="soft ml-remember"><input type="checkbox" data-line-remember="${it.id}" /> Remember for this retailer's next orders</label></div>` : ''}</div>
          ${own ? `<div class="n ml-edit"><input class="input ml-qty" type="number" min="1" step="1" inputmode="numeric" value="${esc(it.quantity)}" aria-label="Quantity of ${esc(it.sku || it.retailer_product_name || 'line')}" data-line-qty="${it.id}" />
            <input class="input ml-amt" inputmode="decimal" value="${esc(it.item_price ?? '')}" placeholder="₹ line total" aria-label="Line total (₹)" title="Line total for all units on this line — not a unit price" data-line-amt="${it.id}" />
            <button class="btn" type="button" data-line-save="${it.id}">Save</button><button class="linkish" type="button" data-line-remove="${it.id}" data-line-sku="${esc(it.sku || it.retailer_product_name || 'this line')}">Remove</button></div>`
          : `<div class="n"><div>× ${esc(it.quantity)}</div><div class="muted" style="font-size:12px">${esc(amount(it.item_price))}</div></div>`}
        </div>`;
  };
  return `<section class="dsec" id="dItems">
      <h3 class="dsec-title">${manual ? 'Products' : 'Items'} <span class="dsec-meta soft"${unitsNote ? ` title="${esc(unitsNote)}"` : ''}>${esc(unitSummaryText(items))}</span></h3>
      ${items.length ? `<div class="item-list">${items.map(row).join('')}</div>` : ''}
      ${manual && !items.length && !open ? '<p class="muted" style="margin:0">No products recorded on this order.</p>' : ''}
      ${open ? `<div class="ml-add">
        <p class="muted" style="margin:${items.length ? '12px' : '0'} 0 8px">Add product / inventory line — the master SKU and how many units travel. After the stock cutover a parcel cannot be dispatched until its products are here.
          For a retailer that orders by its own product names (e.g. Medkart), add its name and code too; if you are not sure which Briyo product it is, choose "Not matched yet" — it is flagged and takes no stock until matched.</p>
        <div class="ml-row">
          <select class="select" id="mlSku" aria-label="Product (master SKU)"><option value="">Choose a product</option><option value="unmatched">Not matched yet (match later)</option>${skuOptions}</select>
          <input class="input ml-qty" id="mlQty" type="number" min="1" step="1" inputmode="numeric" value="1" aria-label="Quantity (units)" />
          <input class="input ml-amt" id="mlAmt" inputmode="decimal" placeholder="₹ line total" aria-label="Line total (₹): price × quantity for the whole line, optional" title="Line total for all units on this line — not a unit price" />
        </div>
        <div class="ml-row">
          <input class="input" id="mlRName" maxlength="300" placeholder="Retailer's product name (optional)" aria-label="Retailer's product name" />
          <input class="input" id="mlRCode" maxlength="120" placeholder="Retailer's code (optional)" aria-label="Retailer's product code" />
          <button class="btn" type="button" id="mlAdd">Add product / inventory line</button>
        </div></div>`
      : manual && items.length ? '<p class="muted" style="margin:10px 0 0;font-size:12px">Products are fixed once stock is reserved or the parcel has left.</p>' : ''}
    </section>`;
}

/**
 * The affiliate evidence a Shopify order carried. A trusted click id (our own __briyo_ref/__briyo_click) is what
 * attributes; GoKwik's landing path and UTMs are shown as evidence only, with why nobody was credited.
 */
function referralText(r) {
  if (!r) return '';
  if (r.ref || r.click) return `Trusted referral ${r.ref || '—'} · click ${r.click || '—'}`;
  if (r.source !== 'gokwik_full_url') return '';
  const facts = [`GoKwik landing /r/${r.landing_ref}`, r.utm_campaign ? `utm_campaign ${r.utm_campaign}` : '', r.conflict ? 'conflict' : '',
    'no trusted click id', 'not attributed', 'no commission'].filter(Boolean);
  return `${facts.join(' · ')}${r.reason ? ` — ${r.reason}` : ''}`;
}

/** What the Amazon report said beyond the order's own fields. */
/** Shopify's own record, for reference. Its fulfilments are not Briyo shipments. */
function shopifyDetails(s) {
  if (!s) return '';
  const to = s.ship_to || {};
  const place = [to.address_1, to.address_2, to.city, to.state, to.postal_code].filter(Boolean).join(', ');
  const tracking = (s.fulfillments || []).flatMap((f) => (f.tracking || []).map((t) => [t.company, t.number].filter(Boolean).join(' ')));
  const rows = [
    ['Ship To', [to.name, place, to.phone].filter(Boolean).join(' · ')],
    ['Shopify Payment', [s.financial_status && label(s.financial_status.toLowerCase()), (s.gateways || []).join(', ')].filter(Boolean).join(' · ')],
    ['Shopify Fulfilment', [s.fulfillment_status && label(s.fulfillment_status.toLowerCase()), tracking.length ? `tracking ${tracking.join(', ')}` : ''].filter(Boolean).join(' · ')
      + (s.fulfillment_status && s.fulfillment_status !== 'UNFULFILLED' ? ' (Shopify\'s record — not a Briyo shipment)' : '')],
    ['Shipping', (s.shipping_lines || []).map((l) => [l.title, l.price !== null && l.price !== undefined ? money(l.price) : null].filter(Boolean).join(' ')).join(', ')],
    ['Cancelled in Shopify', s.cancelled_at ? `${dateTime(s.cancelled_at)}${s.cancel_reason ? ` · ${label(s.cancel_reason.toLowerCase())}` : ''}` : ''],
    ['Tags', (s.tags || []).join(', ')],
    ['Affiliate referral', referralText(s.referral)],
    ['Shopify Note', s.note],
  ].filter(([, v]) => v);
  return rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('');
}

function amazonDetails(a) {
  if (!a) return '';
  const to = a.ship_to || {};
  const place = [to.city, to.state, to.postal_code].filter(Boolean).join(', ');
  const win = (from, until) => [from && dateShort(from), until && dateShort(until)].filter(Boolean).join(' – ');
  const rows = [
    ['Ship To', [to.name, place].filter(Boolean).join(' · ')],
    ['Service Level', a.ship_service_level],
    ['Ship By', win(a.earliest_ship_date, a.latest_ship_date)],
    ['Deliver By', win(a.earliest_delivery_date, a.latest_delivery_date)],
    ['Amazon Flags', [a.is_prime && 'Prime', a.is_business_order && 'Business', a.fulfilled_by, a.is_amazon_invoiced && 'Amazon invoiced'].filter(Boolean).join(' · ')],
    ['PO Number', a.purchase_order_number],
    ['Delivery Note', a.delivery_instructions],
  ].filter(([, v]) => v);
  return rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('');
}

/** Proof, notes, items, order details and activity: the same with or without a shipment. */
/**
 * The facts people look for first, in one line at the top of the drawer: value, payment, customer, order status.
 * The full, editable details stay in "Order details" below.
 */
function orderFacts(o) {
  const pay = payText(o) + (o.payment_method && !o.payment_status ? ' · status not recorded' : '');
  const fact = (k, v, title = '') => `<div class="of"><span>${esc(k)}</span><b${title ? ` title="${esc(title)}"` : ''}>${v}</b></div>`;
  return `<div class="order-facts">
    ${fact('Value', o.order_value === null || o.order_value === undefined ? '<span class="muted">Not entered</span>' : esc(`${money(o.order_value)}${o.currency && o.currency !== 'INR' ? ` ${o.currency}` : ''}`))}
    ${fact('Payment', pay ? esc(pay) : '<span class="muted">Not known</span>', payText(o) ? payTitle(o) : '')}
    ${fact('Customer', o.customer_name ? esc(o.customer_name) : '<span class="muted">—</span>')}
    ${fact('Order', indicator(o.order_status))}
  </div>`;
}

function drawerCommon(o, documents, proofDocs, events, notes) {
  const m = state.meta;
  // What was ordered and the order's details come before proof and notes: they are what people open the drawer for.
  return `
    ${itemsSection(o, state.detail.items || [])}
    ${orderDetailsSection(o, m)}

    <section class="dsec">
      <h3 class="dsec-title">Dispatch Proof &amp; Documents</h3>
      ${retryBanner(o.id)}
      ${proofSection(o, proofDocs)}
      ${state.detail.sharedWith && documents.length ? `<div class="proof-group"><div class="proof-h">This order's own documents</div>${docRows(o, documents)}</div>` : ''}
    </section>

    <section class="dsec">
      <h3 class="dsec-title">Notes</h3>
      ${canEdit() ? `<textarea class="input" id="dNote" placeholder="Add a note — it is saved to the activity and cannot be edited" aria-label="New note" maxlength="2000"></textarea>
      <div class="form-actions"><button class="btn" type="button" id="dNoteAdd">Add note</button></div>` : (notes.length ? '' : '<p class="muted" style="margin:0">No notes.</p>')}
      ${notes.length ? `<ul class="d-history" style="margin-top:12px">${notes.slice(0, 5).map((n) => `
        <li><span style="min-width:0;white-space:pre-wrap">${esc(n.metadata.note)}</span><span class="d-when">${esc(n.actor || 'Someone')}, ${esc(dateTime(n.at))}</span></li>`).join('')}</ul>` : ''}
    </section>

    <section class="dsec">
      <h3 class="dsec-title">Activity</h3>
      <div class="timeline">${events.map((e) => {
        const [ico, tone, text] = describeEvent(e);
        return `<div class="act">
          <span class="act-ico ${tone}">${icon(ico)}</span>
          <div style="min-width:0"><div class="act-title">${text}</div><div class="act-meta">${esc(e.actor || 'System')}</div></div>
          <span class="act-time">${esc(dateTime(e.at))}</span></div>`;
      }).join('')}</div>
    </section>`;
}

/** Order details: collapsed (its summary line carries value and customer), with the order status control. */
function orderDetailsSection(o, m) {
  return `
    <details class="dsec more-sec">
      <summary class="dsec-title">Order details <span class="dsec-meta soft">${esc([amount(o.order_value), o.customer_name].filter((x) => x && x !== '—').join(' · ') || 'value, customer, payment')}</span></summary>
      <dl class="kv" style="margin-top:10px">
        <dt>Order Number</dt><dd class="mono">${esc(orderNo(o))}</dd>
        ${isShopify(o) ? `<dt>Shopify ID</dt><dd class="mono soft">${esc(o.source_payload?.shopify?.legacy_id || o.source_order_id)}</dd>` : ''}
        <dt>Channel</dt><dd>${esc(channelOf(o))}</dd>
        <dt>Dispatch type</dt><dd>${o.dispatch_type ? esc(typeLabel(o.dispatch_type)) : '<span class="muted">Not set</span>'}</dd>
        ${o.destination_name ? `<dt>Destination</dt><dd>${esc(o.destination_name)}</dd>` : ''}
        <dt>Order date</dt><dd>${o.order_date ? esc(dateTime(o.order_date)) : '<span class="muted">Not entered</span>'}</dd>
        <dt>Order Value</dt><dd>${o.order_value === null ? '<span class="muted">Not entered</span>' : esc(`${money(o.order_value)}${o.currency && o.currency !== 'INR' ? ` ${o.currency}` : ''}`)}</dd>
        <dt>Customer</dt><dd>${esc([o.customer_name, o.customer_phone, o.customer_email].filter(Boolean).join(' · ') || '—')}</dd>
        <dt>Payment</dt><dd>${esc([o.payment_method && label(o.payment_method), o.payment_status && label(o.payment_status)].filter(Boolean).join(' · ') || 'Not known')}</dd>
        <dt>Fulfillment</dt><dd>${esc(o.fulfillment_type ? label(o.fulfillment_type) : 'Not set')}</dd>
        <dt>Entered</dt><dd>${esc(o.created_by || 'System')}, ${esc(dateTime(o.created_at))}${o.source === 'amazon_import' ? ' · Amazon import' : isShopify(o) ? ' · Shopify sync' : ''}</dd>
        ${amazonDetails(o.source_payload?.amazon)}
        ${shopifyDetails(o.source_payload?.shopify)}
      </dl>
      ${canEdit() ? `<div class="d-row" style="margin-top:12px">
        <label class="d-label" for="dOrderStatus">Order status</label>
        <select class="select" id="dOrderStatus">${m.orderStatuses.map((s) => opt(s, label(s), s === o.order_status)).join('')}</select>
      </div>
      <div class="form-actions"><button class="btn" type="button" id="dEdit">${icon('pencil')}Edit order details</button></div>`
        : `<dl class="kv" style="margin-top:10px"><dt>Order Status</dt><dd>${indicator(o.order_status)}</dd></dl>`}
    </details>`;
}

/**
 * Dispatch in one step (POST /api/orders/:id/dispatch): courier + AWB → the shipment, stock reserved from the
 * earliest-expiring batches, dispatched, stock deducted. The server applies every rule (lib/bulk-dispatch.js).
 */
function dispatchForm(o) {
  const website = o.channel === 'website';
  // Flipkart gives the courier and AWB once the label is made (lib/flipkart-sync.js): filled in, still editable.
  const fk = o.source_payload?.flipkart || {};
  const fkCourier = fk.courier ? state.meta.couriers.find((c) => c.active && (fk.courier.toLowerCase().replace(/[^a-z]/g, '').includes(c.name.toLowerCase().replace(/[^a-z]/g, ''))
    || c.name.toLowerCase().replace(/[^a-z]/g, '').includes(fk.courier.toLowerCase().replace(/[^a-z]/g, '')))) : null;
  return `<form id="dDispatchForm" novalidate>
    <div class="form-grid">
      <label class="fld"><span>Courier</span><select class="select" name="courier_partner_id">${opt('', 'Choose courier', !fkCourier)}${state.meta.couriers.filter((c) => c.active).map((c) => opt(c.id, c.name, fkCourier?.id === c.id)).join('')}</select></label>
      <label class="fld"><span>AWB / Tracking ID${awbOptional(o.channel, o.source_order_id) ? ` <span class="soft">(${AWB_OPTIONAL_NOTE})</span>` : ''}</span><input class="input mono" name="tracking_id" maxlength="80" autocomplete="off" spellcheck="false" value="${esc(fk.tracking_id || '')}" /></label>
    </div>
    ${fk.tracking_id ? `<p class="imp-note">Courier and AWB filled in from Flipkart (${esc(fk.courier || 'courier')} · ${esc(fk.tracking_id)}). Check them before dispatching.</p>` : ''}
    <p class="imp-note">This creates the shipment, takes the stock from the earliest-expiring batches and marks it <b>dispatched</b>: the stock is deducted now.${website
    ? ' <b>Booked in Shiprocket or Delta Velocity?</b> Don\'t dispatch it here. The courier and AWB come from Shopify by themselves on the next sync, and the stock comes off when the courier picks it up.' : ''}</p>
    <div class="form-error" id="dDispatchError" role="alert" hidden></div>
    <div class="form-actions" style="margin-top:8px"><button class="btn" type="button" id="dDispatchCancel">Cancel</button>
      <button class="btn primary" type="submit" id="dDispatchGo">${icon('truck')}Dispatch and deduct stock</button></div>
  </form>`;
}

async function submitDispatch(form) {
  const o = state.detail.order;
  const err = $('#dDispatchError');
  err.hidden = true;
  const courier = form.courier_partner_id.value;
  const awb = form.tracking_id.value.trim();
  if (!courier) { err.textContent = 'Choose the courier.'; err.hidden = false; form.courier_partner_id.focus(); return; }
  if (!awb && !awbOptional(o.channel, o.source_order_id)) { err.textContent = 'Enter the AWB / tracking ID.'; err.hidden = false; form.tracking_id.focus(); return; }
  const btn = $('#dDispatchGo');
  btn.disabled = true;
  try {
    const r = await api(`/api/orders/${o.id}/dispatch`, { method: 'POST', body: JSON.stringify({ courier_partner_id: courier, tracking_id: awb }) });
    state.dispatchOpen = null;
    await openOrder(o.id, { shipmentId: r.shipmentId });
    $('#dSaved').className = 'saved';
    $('#dSaved').textContent = r.units ? `Dispatched · ${r.units} unit${r.units === 1 ? '' : 's'} deducted` : 'Dispatched';
    load();
  } catch (x) {
    err.textContent = x.message;
    err.hidden = false;
    btn.disabled = false;
  }
}

/** An order no shipment has been made for yet, e.g. one just imported from Amazon. */
function renderDrawerNoShipment() {
  const { order: o, documents, events } = state.detail;
  state.shipId = null;
  const notes = events.filter((e) => e.event_type === 'note_added');
  $('#dTitle').textContent = `Order ${orderNo(o)}`;
  $('#dSub').textContent = [o.channel_label, o.dispatch_type && typeLabel(o.dispatch_type), o.destination_name, o.order_date && dateTime(o.order_date),
    o.order_status === 'cancelled' && 'Order cancelled'].filter(Boolean).join(' · ');
  $('#dBody').innerHTML = `
    ${orderFacts(o)}
    <section class="dsec">
      <h3 class="dsec-title">Shipment <span class="dsec-meta">${NO_SHIPMENT}</span></h3>
      <p class="imp-note" style="margin:0 0 12px">Nothing has been shipped for this order. <b>Dispatch</b> it in one step with its courier and AWB (stock comes off now), or create a shipment to pack first — several orders can share one parcel and AWB.</p>
      ${o.order_status === 'cancelled' || !canEdit() ? '' : state.dispatchOpen === o.id ? dispatchForm(o) : `<div class="form-actions" style="margin-top:0">
        <button class="btn primary" type="button" id="dDispatch">${icon('truck')}Dispatch</button>
        <button class="btn" type="button" id="dShipNew">${icon('package-plus')}Create shipment</button>
        <button class="btn" type="button" id="dShipPick">${icon('list-checks')}Choose more orders for it</button></div>`}
    </section>
    ${drawerCommon(o, documents, documents, events, notes)}`;
  renderIcons();
}

const fmtVal = (k, v) => {
  if (v === null || v === undefined || v === '') return '—';
  if (k === 'courier_partner_id') return courierById(v)?.name || `#${v}`;
  if (k === 'order_value') return money(v);
  if (k === 'channel') return channelLabel(v);
  if (k === 'dispatch_type') return typeLabel(v);
  if (k === 'destination_id') return destinationName(v);
  if (/_date$|_at$/.test(k) && k !== 'expected_delivery_date') return dateTime(v);
  if (/status$/.test(k)) return label(v);
  return String(v);
};
const FIELD_NAME = {
  order_value: 'value', source_order_id: 'order number', customer_name: 'name', customer_phone: 'phone',
  customer_email: 'email', payment_method: 'payment method', payment_status: 'payment status',
  order_date: 'order date', courier_partner_id: 'courier', tracking_id: 'AWB', tracking_url: 'tracking link',
  expected_delivery_date: 'expected delivery', dispatch_date: 'dispatched', delivered_at: 'delivered',
  dispatch_type: 'dispatch type', destination_id: 'destination',
};
const changeList = (changes) => Object.entries(changes || {})
  .map(([k, c]) => `${esc(FIELD_NAME[k] || label(k).toLowerCase())} <b>${esc(fmtVal(k, c.from))}</b> → <b>${esc(fmtVal(k, c.to))}</b>`)
  .join('; ');

function describeEvent(e) {
  const md = e.metadata || {};
  const ch = md.changes || {};
  switch (e.event_type) {
    case 'shipment_created': return ['package-plus', 'info', md.orders > 1 ? `Shipment created for ${md.orders} orders` : 'Shipment created'];
    case 'shipment_added': return ['package-plus', 'info', 'Another shipment added to this order'];
    case 'shipment_order_attached': return ['package-plus', 'info', `Order ${esc(md.source_order_id)} added to this shipment`];
    case 'shipment_order_detached': return ['package-minus', 'warn', `Order ${esc(md.source_order_id)} taken out of this shipment`];
    case 'attached_to_shipment': return ['package', 'info', `Added to the shipment of order ${esc(md.lead_source_order_id)}${md.tracking_id ? ` (AWB ${esc(md.tracking_id)})` : ''}`];
    case 'detached_from_shipment': return ['package-minus', 'warn', 'Taken out of the shared shipment'];
    case 'order_created': return ['plus', 'info', `${md.source === 'amazon_import' ? 'Imported from Amazon ·' : md.source === 'shopify_sync' ? 'Imported from Shopify ·' : `Order created · ${esc(channelLabel(md.channel))}`} ${esc(md.shopify_name || md.source_order_id)}${md.order_value === null || md.order_value === undefined ? '' : ` · ${esc(money(md.order_value))}`}`];
    case 'order_status_changed': return ['circle-dot', ch.order_status?.to === 'cancelled' ? 'bad' : '', `Order ${esc(label(ch.order_status?.from))} → <b>${esc(label(ch.order_status?.to))}</b>${md.reason === 'cancelled in Shopify' ? ' - followed the Shopify cancellation' : ''}`];
    case 'shipment_status_changed': {
      const to = ch.shipment_status?.to;
      const tone = to === 'delivered' ? 'good' : ['delivery_failed', 'rto', 'cancelled'].includes(to) ? 'bad' : 'info';
      return ['truck', tone, `Shipment ${esc(label(ch.shipment_status?.from))} → <b>${esc(label(to))}</b>${md.reason === 'cancelled in Shopify' ? ' - followed the Shopify cancellation' : ''}`];
    }
    case 'delivery_attempt_failed': return ['phone-missed', 'bad', `Delivery failed${md.attempts ? ` · attempt ${esc(md.attempts)}` : ''} · <b>${esc(md.reason || 'no reason given')}</b>${md.at ? ` · ${esc(dateTime(md.at))}` : ''}`];
    case 'rto_received_back': return ['undo-2', 'warn', `RTO parcel delivered back to us${md.at ? ` · ${esc(dateTime(md.at))}` : ''}`];
    case 'courier_changed': return ['building-2', '', `Courier: ${changeList(ch)}`];
    case 'tracking_changed': return ['scan-barcode', '', `Tracking: ${changeList(ch)}`];
    case 'shipment_dates_changed': return ['calendar', '', `Dates: ${changeList(ch)}`];
    case 'order_edited': return ['pencil', '', `Edited: ${changeList(ch)}`];
    case 'document_uploaded': return md.document_type === 'dispatch_product_image'
      ? ['camera', 'good', `Dispatch product image uploaded · ${esc(md.filename)}`]
      : ['file-up', 'good', `Uploaded ${esc(label(md.document_type).toLowerCase())} · ${esc(md.filename)}`];
    case 'document_removed': return md.document_type === 'dispatch_product_image'
      ? ['camera-off', 'warn', `Dispatch product image removed · ${esc(md.filename)}`]
      : ['file-x', 'warn', `Removed ${esc(label(md.document_type).toLowerCase())} · ${esc(md.filename)}`];
    case 'amazon_import_updated': {
      const parts = [changeList(ch), md.items_added && `${md.items_added} item${md.items_added > 1 ? 's' : ''} added`,
        md.items_updated && `${md.items_updated} item${md.items_updated > 1 ? 's' : ''} updated`,
        md.details_changed && 'Amazon details refreshed'].filter(Boolean);
      return ['file-down', 'info', `Updated from Amazon import${parts.length ? `: ${parts.join('; ')}` : ''}`];
    }
    case 'shopify_sync_updated': {
      const parts = [changeList(ch), md.items_added && `${md.items_added} item${md.items_added > 1 ? 's' : ''} added`,
        md.items_updated && `${md.items_updated} item${md.items_updated > 1 ? 's' : ''} updated`].filter(Boolean);
      return ['refresh-cw', 'info', `Updated from Shopify${parts.length ? `: ${parts.join('; ')}` : ''}`];
    }
    case 'shopify_sync_conflict': return ['triangle-alert', 'warn', `Shopify sync conflict: ${esc(md.detail || md.kind)}`];
    case 'note_added': return ['message-square-text', '', `Note: ${esc(md.note)}`];
    case 'item_added': return md.needs_review
      ? ['package-plus', 'warn', `Retailer line added (not matched yet${md.ambiguous_match ? ' — saved match ambiguous' : ''}) · ${esc(md.retailer_product)}${md.retailer_code ? ` · code ${esc(md.retailer_code)}` : ''} × ${esc(md.quantity)}`]
      : md.saved_match ? ['package-plus', 'info', `Retailer line added · ${esc(md.retailer_product)} → <b>${esc(md.sku)}</b> (saved match) × ${esc(md.quantity)}`]
      : ['package-plus', 'info', `Product added · ${esc(md.sku)} × ${esc(md.quantity)}${md.retailer_product ? ` · retailer: ${esc(md.retailer_product)}` : ''}`];
    case 'item_matched': return ['link', 'info', `Retailer line matched · ${esc(md.retailer_product)}${md.retailer_code ? ` (${esc(md.retailer_code)})` : ''} → <b>${esc(md.sku)}</b>${md.remembered ? ' · saved for next orders' : ''}`];
    case 'item_updated': return ['pencil', '', `Line changed · ${esc(md.sku || md.retailer_product || '')}: ${esc(Object.keys(md.changes || {}).join(', '))}`];
    case 'item_quantity_changed': return ['pencil', '', `Product quantity · ${esc(md.sku)}: ${esc(md.from)} → <b>${esc(md.to)}</b>`];
    case 'item_matched_manually': return ['link', 'info', `Line matched by hand · ${esc(md.title || 'line')} → <b>${esc(md.sku)}</b>, ${esc(md.units_per_listing)} per listing — ${esc(md.reason)}`];
    case 'item_unmatched_manually': return ['unlink', 'warn', `Hand match removed · ${esc(md.title || 'line')} (was ${esc(md.sku || '—')}) — ${esc(md.reason)}`];
    case 'item_match_superseded': return ['link', 'warn', `Shopify now sends code ${esc(md.code)} for a line matched by hand (was ${esc(md.from?.sku || '—')}, ${esc(md.from?.units_per_listing)} per listing) → ${md.to?.resolved ? `<b>${esc(md.to.sku)}</b>` : 'not mapped yet'}`];
    case 'item_removed': return ['package-minus', 'warn', `Product removed · ${esc(md.sku || md.retailer_product || 'line')} × ${esc(md.quantity)}`];
    case 'stock_returned': return ['undo-2', md.held ? 'warn' : 'info', `Return received${md.source === 'courier_rto' ? ' (RTO)' : ''} · ${(md.lines || []).map((x) => `${esc(x.sku)} ${esc(x.batch)} × ${esc(x.quantity)} ${x.condition === 'sellable' ? 'to stock' : esc(x.condition)}`).join(', ')}${md.reason ? ` — ${esc(md.reason)}` : ''}`];
    case 'stock_released': return ['package-open', 'warn', `Reserved stock released${md.reason === 'order cancelled' ? ' — order cancelled' : md.reason === 'cancelled in Shopify' ? ' - cancelled in Shopify' : ''}`];
    case 'amazon_import_lines_locked': return ['lock', 'warn', `Amazon import did not change ${md.lines} item${md.lines > 1 ? 's' : ''}: stock for this order has already been dispatched`];
    default: return ['activity', '', esc(label(e.event_type))];
  }
}

/**
 * Every edit carries the version it was based on; a stale one is refused.
 * Order fields and shipment fields are separate records with separate versions.
 */
// One drawer save at a time: a double click on Save or a status button sends one request (the second used to
// come back as a version conflict). The buttons are disabled while it is out.
let patching = false;
const drawerActions = () => [...document.querySelectorAll('#dShipSave, #dBody [data-step], #dOrderStatus')];
async function patchOrder(fields, doneText = 'Saved', { shipment = false } = {}) {
  if (patching) return false;
  patching = true;
  drawerActions().forEach((b) => { b.disabled = true; });
  try { return await patchOrderNow(fields, doneText, { shipment }); } finally {
    patching = false;
    drawerActions().forEach((b) => { b.disabled = false; });
  }
}
/** What dispatching did to stock: the units deducted, or the supported reason none were. */
const STOCK_NONE = {
  external: 'no Briyo stock deducted — fulfilled by Buy with Amazon',
  historical: 'no stock deducted — dated before the stock cutover',
  not_tracked: 'no stock deducted — its products are not stock-tracked',
  already_sent: 'no stock deducted — its other parcels already carried everything',
  no_orders: 'no stock deducted — every order in it is cancelled',
};
function stockNote(stock) {
  if (!stock || stock.reason === 'repeated') return '';
  if (stock.reason === 'deducted') return ` · ${count(stock.deducted)} unit${stock.deducted === 1 ? '' : 's'} deducted from stock`;
  return STOCK_NONE[stock.reason] ? ` · ${STOCK_NONE[stock.reason]}` : '';
}
async function patchOrderNow(fields, doneText, { shipment }) {
  const o = state.detail.order;
  const ship = currentShip();
  const url = shipment ? `/api/orders/${ship.order_id || o.id}/shipments/${ship.id}` : `/api/orders/${o.id}`;
  const version = shipment ? ship.version : o.version;
  const saved = $('#dSaved');
  saved.className = 'saved pending';
  saved.textContent = 'Saving…';
  try {
    const data = await api(url, { method: 'PATCH', body: JSON.stringify({ ...fields, version }) });
    const text = data.changed ? `${doneText}${stockNote(data.stock)}` : 'Nothing changed';
    saved.className = 'saved';
    saved.textContent = text;
    await openOrder(o.id);
    saved.textContent = text;
    load();
    return true;
  } catch (err) {
    saved.className = 'saved failed';
    saved.textContent = err.message;
    if (err.status === 409 && err.data?.conflict) {
      // Someone else saved first: show their version, keep the message.
      state.detail = await api(`/api/orders/${o.id}`).catch(() => state.detail);
      renderDrawer();
      load();
    }
    return false;
  }
}

function trackHelp(courier) {
  if (!courier) return 'Choose a courier first.';
  if (!courier.tracking_url_template) return 'This courier has no link pattern, so paste one if you have it.';
  return courier.template_verified_at
    ? 'Built from the courier\'s link pattern when you save.'
    : 'Built from the courier\'s link pattern when you save. The pattern has not been checked with a real AWB yet.';
}

const dBody = $('#dBody');
let attachTimer;
dBody.addEventListener('input', (e) => {
  if (e.target.id === 'dAttachQ') { clearTimeout(attachTimer); attachTimer = setTimeout(loadAttachable, 250); }
});
onLeave(() => clearTimeout(attachTimer));
// The sync status loops stop with the page (they used to fire once more after leaving).
onLeave(() => { clearTimeout(shopifyTimer); clearTimeout(amazonTimer); });

dBody.addEventListener('change', async (e) => {
  if (e.target.id === 'dPhotos') {
    const files = [...e.target.files];
    if (!files.length) return;
    const saved = $('#dSaved');
    const problems = files.map((f) => fileProblem(f, 'dispatch_product_image')).filter(Boolean);
    if (problems.length) { saved.className = 'saved failed'; saved.textContent = problems.join(' '); e.target.value = ''; return; }
    saved.className = 'saved pending';
    const id = state.detail.order.id;
    const failed = await uploadAll(proofOrderId(), files.map((file) => ({ file, type: 'dispatch_product_image' })), saved);
    await openOrder(id);
    $('#dSaved').className = failed.length ? 'saved failed' : 'saved';
    $('#dSaved').textContent = failed.length ? `${failed.length} of ${files.length} photo${files.length === 1 ? '' : 's'} did not upload — see Retry above.`
      : `${files.length} photo${files.length === 1 ? '' : 's'} added`;
    load();
    return;
  }
  if (e.target.name === 'type' && e.target.closest('#uploadForm')) {
    e.target.form.file.accept = acceptFor(e.target.value);
    return;
  }
  if (e.target.id === 'dOrderStatus') {
    // Cancelling an order is confirmed first (nothing else about it changes); saying no puts the select back.
    if (e.target.value === 'cancelled' && !(await confirmDialog({ title: `Cancel order ${orderNo(state.detail.order)}?`,
      body: 'The order is marked cancelled and the change is recorded in its activity.', confirmLabel: 'Cancel order', cancelLabel: 'Keep order', danger: true }))) {
      e.target.value = state.detail.order.order_status;
      return;
    }
    // Not saved (refused or failed): the select goes back to what is stored, so it never shows a change that did not happen.
    const sel = e.target;
    if (!(await patchOrder({ order_status: sel.value }, 'Order status saved')) && sel.isConnected) sel.value = state.detail.order.order_status;
  }
  if (e.target.name === 'courier_partner_id') {
    // Show straight away whether the link will be generated or typed.
    const c = courierById(e.target.value);
    const url = $('#shipForm [name=tracking_url]');
    url.readOnly = Boolean(c?.tracking_url_template);
    url.placeholder = url.readOnly ? 'Filled from the courier and AWB' : 'Paste a link, if the courier gives one';
    $('#trackHelp').textContent = trackHelp(c);
  }
});

function shipmentFields() {
  const f = new FormData($('#shipForm'));
  const courier = courierById(f.get('courier_partner_id'));
  const out = {
    courier_partner_id: f.get('courier_partner_id') || null,
    tracking_id: f.get('tracking_id'),
    expected_delivery_date: f.get('expected_delivery_date') || null,
    shipment_status: f.get('shipment_status'),
  };
  // A generated link is the server's job; only a hand-typed one is sent.
  if (!courier?.tracking_url_template) out.tracking_url = f.get('tracking_url');
  return out;
}

dBody.addEventListener('click', async (e) => {
  const openOther = e.target.closest('[data-open-order]');
  if (openOther && !openOther.disabled) return openOrder(Number(openOther.dataset.openOrder));
  if (e.target.closest('#dAttachOpen')) { $('#dAttach').hidden = false; e.target.closest('#dAttachOpen').hidden = true; return loadAttachable(); }
  if (e.target.closest('#dAttachCancel')) { $('#dAttach').hidden = true; $('#dAttachOpen').hidden = false; return; }
  if (e.target.closest('#dAttachSave')) {
    const ship = currentShip();
    const orderIds = [...document.querySelectorAll('#dAttachList input:checked')].map((i) => Number(i.value));
    const num = $('#dNewNum').value.trim();
    const newOrders = num ? [{ source_order_id: num, order_date: $('#dNewDate').value || undefined, order_value: $('#dNewValue').value }] : [];
    const saved = $('#dSaved');
    if (!orderIds.length && !newOrders.length) { saved.className = 'saved failed'; saved.textContent = 'Tick an order or enter a new order number.'; return; }
    saved.className = 'saved pending'; saved.textContent = 'Adding…';
    try {
      const r = await api(`/api/orders/shipments/${ship.id}/orders`, { method: 'POST', body: JSON.stringify({ order_ids: orderIds, new_orders: newOrders }) });
      await openOrder(state.detail.order.id, { shipmentId: ship.id });
      $('#dSaved').className = 'saved';
      $('#dSaved').textContent = `${r.attached.length} order${r.attached.length === 1 ? '' : 's'} added — ${r.members.length} in this shipment`;
      load();
    } catch (err) { saved.className = 'saved failed'; saved.textContent = err.message; }
    return;
  }
  const detach = e.target.closest('[data-detach]');
  if (detach) {
    if (!confirm('Take this order out of the shipment? It keeps its own details; the change is recorded.')) return;
    const ship = currentShip();
    try {
      await api(`/api/orders/shipments/${ship.id}/orders/${detach.dataset.detach}`, { method: 'DELETE' });
      await openOrder(state.detail.order.id);
      $('#dSaved').className = 'saved'; $('#dSaved').textContent = 'Order taken out of the shipment';
      load();
    } catch (err) { $('#dSaved').className = 'saved failed'; $('#dSaved').textContent = err.message; }
    return;
  }
  if (e.target.closest('#dRetry')) {
    const { orderId, items } = state.retry;
    const btn = e.target.closest('#dRetry');
    btn.disabled = true;
    const saved = $('#dSaved');
    saved.className = 'saved pending';
    const failed = await uploadAll(orderId, items, saved);
    await openOrder(orderId);
    $('#dSaved').className = failed.length ? 'saved failed' : 'saved';
    $('#dSaved').textContent = failed.length ? `${failed.length} still did not upload.` : 'All uploads went through';
    load();
    return;
  }
  if (e.target.closest('#dRetryDrop')) { state.retry = null; return renderDrawer(); }
  const tab = e.target.closest('[data-ship]');
  if (tab) { state.shipId = Number(tab.dataset.ship); $('#dSaved').textContent = ''; return renderDrawer(); }
  const editShip = e.target.closest('[data-edit-ship]');
  if (editShip) return openShipEdit(Number(editShip.dataset.editShip));
  if (e.target.closest('#dShipSave')) return patchOrder(shipmentFields(), 'Shipment saved', { shipment: true });
  if (e.target.closest('#dReturnOpen, #dReturnCancel')) {
    state.returnOpen = e.target.closest('#dReturnOpen') ? currentShip().id : null;
    state.returnReq = crypto.randomUUID();
    renderStock();
    if (state.returnOpen) $('#dReturnForm [name="reason"]')?.focus();
    return;
  }
  if (e.target.closest('#dReserve')) return reserveStock();
  if (e.target.closest('#dRelease')) return releaseStock();
  if (e.target.closest('[data-alloc-add]')) {
    const box = e.target.closest('.alloc');
    const row = box.querySelector('.alloc-row').cloneNode(true);
    row.querySelector('[data-alloc-batch]').value = '';
    row.querySelector('[data-alloc-qty]').value = '';
    box.insertBefore(row, e.target.closest('[data-alloc-add]'));
    return null;
  }
  const step = e.target.closest('[data-step]');
  if (step) {
    return patchOrder({ ...shipmentFields(), shipment_status: step.dataset.step },
      STEP_TEXT[step.dataset.step].replace(/^Mark /, 'Marked '), { shipment: true });
  }
  if (e.target.closest('#dEdit')) return openForm(state.detail.order);
  if (e.target.closest('#dDispatch, #dDispatchCancel')) {
    state.dispatchOpen = e.target.closest('#dDispatch') ? state.detail.order.id : null;
    renderDrawer();
    if (state.dispatchOpen) $('#dDispatchForm [name="courier_partner_id"]')?.focus();
    return null;
  }
  // No shipment yet: start one with this order, now or after choosing more in the list.
  if (e.target.closest('#dShipNew, #dShipPick')) {
    const o = state.detail.order;
    if (!state.sel.has(o.id)) state.sel = new Map([[o.id, o], ...state.sel]);
    renderRows();
    if (e.target.closest('#dShipNew')) return openShipNew();
    return closeDrawer();
  }
  // Products on a hand-entered order: nothing is saved until a product and quantity are chosen and added.
  const clAct = e.target.closest('[data-cl-match], [data-cl-unmatch]');
  if (clAct) {
    const oid = state.detail.order.id;
    const fail = (msg) => { $('#dSaved').className = 'saved failed'; $('#dSaved').textContent = msg; };
    let url; let body; let done;
    if (clAct.dataset.clMatch) {
      const id = clAct.dataset.clMatch;
      const sku = $(`[data-cl-sku="${id}"]`).value;
      const units = $(`[data-cl-units="${id}"]`).value.trim();
      const reason = $(`[data-cl-reason="${id}"]`).value.trim();
      if (!sku) return fail('Choose the Briyo product first.');
      if (!/^\d+$/.test(units) || Number(units) < 1 || Number(units) > 1000) return fail('Units per listing must be a whole number from 1 to 1000.');
      if (reason.length < 3) return fail('Say why this line is this product.');
      const name = $(`[data-cl-sku="${id}"]`).selectedOptions[0]?.textContent || 'this product';
      if (!confirm(`Match this line to ${name}, ${units} unit${units === '1' ? '' : 's'} per listing? Stock is taken from it when the parcel is dispatched.`)) return null;
      url = `/api/inventory/order-lines/${id}/match`; body = { sku_id: sku, units_per_listing: units, reason }; done = 'Line matched';
    } else {
      const id = clAct.dataset.clUnmatch;
      const reason = $(`[data-cl-unreason="${id}"]`).value.trim();
      if (reason.length < 3) return fail('Say why the match is being removed.');
      url = `/api/inventory/order-lines/${id}/unmatch`; body = { reason }; done = 'Match removed';
    }
    clAct.disabled = true;
    try {
      await api(url, { method: 'POST', body: JSON.stringify(body) });
      await openOrder(oid);
      $('#dSaved').className = 'saved'; $('#dSaved').textContent = done;
      load();
    } catch (err) { clAct.disabled = false; fail(err.message); }
    return null;
  }
  const lineAct = e.target.closest('#mlAdd, [data-line-save], [data-line-remove], [data-line-match]');
  if (lineAct) {
    const oid = state.detail.order.id;
    let req; let done;
    if (lineAct.id === 'mlAdd') {
      if (!$('#mlSku').value) { $('#dSaved').className = 'saved failed'; $('#dSaved').textContent = 'Choose the product first.'; return; }
      const unmatched = $('#mlSku').value === 'unmatched';
      req = [`/api/orders/${oid}/items`, { method: 'POST', body: JSON.stringify({ ...(unmatched ? { unmatched: true } : { sku_id: $('#mlSku').value }), quantity: $('#mlQty').value,
        item_price: $('#mlAmt').value, retailer_product_name: $('#mlRName').value, retailer_product_code: $('#mlRCode').value }) }];
      done = unmatched ? 'Line added' : 'Product added';
    } else if (lineAct.dataset.lineMatch) {
      const sku = $(`[data-line-match-sku="${lineAct.dataset.lineMatch}"]`).value;
      if (!sku) { $('#dSaved').className = 'saved failed'; $('#dSaved').textContent = 'Choose the Briyo product first.'; return; }
      const remember = $(`[data-line-remember="${lineAct.dataset.lineMatch}"]`)?.checked === true;
      req = [`/api/orders/${oid}/items/${lineAct.dataset.lineMatch}/match`, { method: 'POST', body: JSON.stringify({ sku_id: sku, remember }) }];
      done = remember ? 'Line matched — saved for this retailer\'s next orders' : 'Line matched';
    } else if (lineAct.dataset.lineSave) {
      const id = lineAct.dataset.lineSave;
      req = [`/api/orders/${oid}/items/${id}`, { method: 'PATCH', body: JSON.stringify({ quantity: $(`[data-line-qty="${id}"]`).value, item_price: $(`[data-line-amt="${id}"]`).value }) }];
      done = 'Line saved';
    } else {
      if (!confirm(`Remove ${lineAct.dataset.lineSku} from this order?`)) return;
      req = [`/api/orders/${oid}/items/${lineAct.dataset.lineRemove}`, { method: 'DELETE' }];
      done = 'Product removed';
    }
    lineAct.disabled = true;
    try {
      const res = await api(...req);
      await openOrder(oid);
      $('#dSaved').className = 'saved';
      $('#dSaved').textContent = res.savedMatch ? `Line added — matched to ${res.savedMatch} from this retailer's saved matches`
        : res.ambiguous ? 'Line added — not matched: the saved match for this retailer product points to more than one product'
        : res.needsReview ? 'Line added — not matched yet' : done;
    } catch (err) {
      lineAct.disabled = false;
      $('#dSaved').className = 'saved failed';
      $('#dSaved').textContent = err.message;
    }
    return;
  }
  if (e.target.closest('#dNoteAdd')) {
    const note = $('#dNote').value.trim();
    if (!note) return;
    const btn = e.target.closest('#dNoteAdd');
    btn.disabled = true;
    try {
      await api(`/api/orders/${state.detail.order.id}/notes`, { method: 'POST', body: JSON.stringify({ note }) });
      await openOrder(state.detail.order.id);
      $('#dSaved').className = 'saved';
      $('#dSaved').textContent = 'Note added';
    } catch (err) {
      btn.disabled = false;
      $('#dSaved').className = 'saved failed';
      $('#dSaved').textContent = err.message;
    }
    return;
  }
  const rm = e.target.closest('[data-remove-doc]');
  if (rm) {
    if (!confirm('Remove this from the order? It stays in the activity record.')) return;
    try {
      await api(`/api/orders/${rm.dataset.docOrder || state.detail.order.id}/documents/${rm.dataset.removeDoc}`, { method: 'DELETE' });
      await openOrder(state.detail.order.id);
      $('#dSaved').textContent = 'Document removed';
      load();
    } catch (err) {
      $('#dSaved').className = 'saved failed';
      $('#dSaved').textContent = err.message;
    }
  }
});

// Receive return: what is damaged is not sellable — typing a damaged count lowers the sellable one to match.
dBody.addEventListener('input', (e) => {
  const dmg = e.target.closest('[data-ret="damaged"]');
  if (!dmg) return;
  const n = Math.max(0, Math.min(Number(dmg.dataset.retMax) || 0, Number.parseInt(dmg.value, 10) || 0));
  dmg.closest('[data-ret-batch]').querySelector('[data-ret="sellable"]').value = String(Math.max((Number(dmg.dataset.retMax) || 0) - n, 0));
});
dBody.addEventListener('submit', async (e) => {
  if (e.target.id === 'dDispatchForm') { e.preventDefault(); return submitDispatch(e.target); }
  if (e.target.id === 'dReturnForm') { e.preventDefault(); return submitReturn(e.target); }
  if (e.target.id === 'shipForm') { e.preventDefault(); return patchOrder(shipmentFields(), 'Shipment saved', { shipment: true }); }
  if (e.target.id !== 'uploadForm') return;
  e.preventDefault();
  const form = e.target;
  const file = form.file.files[0];
  const saved = $('#dSaved');
  if (!file) { saved.className = 'saved failed'; saved.textContent = 'Choose a file first.'; return; }
  const problem = fileProblem(file, form.type.value);
  if (problem) { saved.className = 'saved failed'; saved.textContent = problem; return; }
  const btn = $('#uploadBtn');
  btn.disabled = true;
  saved.className = 'saved pending';
  saved.textContent = `Uploading ${file.name}…`;
  try {
    await api(`/api/orders/${proofOrderId()}/documents?type=${encodeURIComponent(form.type.value)}`, {
      method: 'POST', body: file,
      headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-Filename': encodeURIComponent(file.name) },
    });
    await openOrder(state.detail.order.id);
    $('#dSaved').className = 'saved';
    $('#dSaved').textContent = 'Uploaded';
    load();
  } catch (err) {
    btn.disabled = false;
    saved.className = 'saved failed';
    saved.textContent = err.message;
  }
});

/* ------------------------------------------------------------------ create / edit */

/** Edit an existing order's details. New work starts from New Shipment instead. */
function openForm(order) {
  state.editing = order;
  const form = $('#orderForm');
  form.reset();
  $('#formError').hidden = true;
  $('#fSaved').textContent = '';
  fillRoute(form, '#fDestField', { type: order.dispatch_type || '', channel: order.channel, destination: order.destination_id || '', required: false });
  // An old channel (or one switched off) still shows for the order it belongs to.
  if (!form.channel.value && order.channel) form.channel.insertAdjacentHTML('beforeend', opt(order.channel, channelLabel(order.channel), true));
  form.payment_status.innerHTML = opt('', 'Not known', !order?.payment_status)
    + state.meta.paymentStatuses.map((s) => opt(s, label(s), s === order?.payment_status)).join('');
  form.payment_method.innerHTML = opt('', 'Not known', !order?.payment_method)
    + state.meta.paymentMethods.map((s) => opt(s, label(s), s === order?.payment_method)).join('');
  form.fulfillment_type.innerHTML = opt('', 'Not set', !order?.fulfillment_type)
    + state.meta.fulfillmentTypes.map((s) => opt(s, label(s), s === order?.fulfillment_type)).join('');
  if (order) {
    for (const k of ['source_order_id', 'customer_name', 'customer_phone', 'customer_email']) form[k].value = order[k] || '';
    form.order_value.value = order.order_value ?? '';
    form.order_date.value = toTeamInput(order.order_date);
    form.currency.value = order.currency && order.currency !== 'INR' ? order.currency : '';
  }
  // Editing opens the extra fields when any are filled; a new order starts folded.
  $('#moreDetails').open = ['customer_name', 'customer_phone', 'customer_email', 'payment_method',
    'payment_status', 'fulfillment_type'].some((k) => order[k]);
  // An imported order keeps the channel and number its import finds it by (the server refuses a change too).
  const imported = order.source && order.source !== 'manual';
  form.source_order_id.readOnly = imported;
  form.channel.disabled = imported;
  form.source_order_id.title = imported ? 'Imported orders keep the number their import uses.' : '';
  // The date box shows minutes only; remember what it showed so an untouched date is never sent back (rounded).
  // An existing date can be corrected but not removed; an imported order's date comes from its channel.
  form.order_date.dataset.initial = form.order_date.value;
  form.order_date.readOnly = Boolean(imported && order.order_date);
  form.order_date.title = imported && order.order_date ? 'Imported orders keep the order date their channel sent.'
    : order.order_date ? 'Can be corrected, not removed.' : '';
  $('#fTitle').textContent = `Edit order ${order.source_order_id}`;
  $('#fSubmit').textContent = 'Save changes';
  $('#formDrawer').hidden = false;
  $('#drawerScrim').hidden = false;
  form.source_order_id.focus();
}

function closeForm() {
  $('#formDrawer').hidden = true;
  state.editing = null;
  if ($('#drawer').hidden) $('#drawerScrim').hidden = true;
}

/*
 * Edit shipment: corrects the order number, courier, AWB, tracking link and expected delivery of an existing
 * shipment through PATCH …/shipments/:id/details — one transaction, both versions checked, only the fields that were
 * actually changed are sent. Status, dates that record events, stock and money are not on this form.
 */
const shipEdit = { order: null, ship: null, saving: false };
async function openShipEdit(orderId) {
  const form = $('#shipEditForm');
  form.reset();
  $('#seError').hidden = true;
  $('#seSaved').textContent = '';
  let data;
  try { data = await api(`/api/orders/${orderId}`); } catch (err) { return toast(err.message, { tone: 'bad' }); }
  const o = data.order;
  // The shipment open in the drawer for this order, else the order's own shipment, else the parcel it rides in.
  const list = data.shipments || [];
  const ship = (state.openId === o.id && list.find((x) => x.id === state.shipId)) || list.find((x) => Number(x.order_id) === Number(o.id)) || list[0];
  if (!ship) return toast('This order has no shipment yet.', { tone: 'bad' });
  if (ship.external_fulfillment_id) return toast('This shipment is mirrored from Shopify (Buy with Amazon, Delta Velocity or Shiprocket); its courier, AWB and link come from Shopify.', { tone: 'bad' });
  Object.assign(shipEdit, { order: o, ship });
  // The order number belongs to the shipment's own (lead) order, and only one entered by hand: imports find theirs by it.
  const ownOrder = Number(ship.order_id) === Number(o.id);
  const canRename = ownOrder && o.source === 'manual';
  form.source_order_id.value = o.source_order_id || '';
  form.source_order_id.readOnly = !canRename;
  $('#seOrderHelp').textContent = !ownOrder ? 'This order shares another order\'s parcel; change its number from its own Order details.'
    : !canRename ? 'Imported orders keep the number their import uses.' : 'Must be unique within the channel.';
  form.courier_partner_id.innerHTML = opt('', 'Choose courier', !ship.courier_partner_id)
    + state.meta.couriers.filter((c) => c.active || c.id === ship.courier_partner_id).map((c) => opt(c.id, c.name, c.id === ship.courier_partner_id)).join('');
  form.tracking_id.value = ship.tracking_id || '';
  form.tracking_url.value = ship.tracking_url || '';
  form.expected_delivery_date.value = ship.expected_delivery_date || '';
  syncShipEditLink();
  $('#seTitle').textContent = `Edit shipment — order ${orderNo(o)}`;
  $('#shipEditDrawer').hidden = false;
  $('#drawerScrim').hidden = false;
  (canRename ? form.source_order_id : form.tracking_id).focus();
}
/** A courier with a link pattern fills the link itself (never sent from here); otherwise it is typed. */
function syncShipEditLink() {
  const form = $('#shipEditForm');
  const courier = courierById(form.courier_partner_id.value);
  const auto = Boolean(courier?.tracking_url_template);
  form.tracking_url.readOnly = auto;
  form.tracking_url.placeholder = auto ? 'Filled from the courier and AWB' : 'Paste a link, if the courier gives one';
  $('#seTrackHelp').textContent = trackHelp(courier);
}
function closeShipEdit() {
  $('#shipEditDrawer').hidden = true;
  Object.assign(shipEdit, { order: null, ship: null });
  if ($('#drawer').hidden && $('#formDrawer').hidden) $('#drawerScrim').hidden = true;
}
$('#shipEditForm').addEventListener('change', (e) => { if (e.target.name === 'courier_partner_id') syncShipEditLink(); });
$('#seClose').addEventListener('click', closeShipEdit);
$('#seCancel').addEventListener('click', closeShipEdit);
$('#shipEditForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (shipEdit.saving || !shipEdit.ship) return;
  const form = e.target; const { order: o, ship } = shipEdit;
  const err = $('#seError'); err.hidden = true;
  for (const el of form.querySelectorAll('[aria-invalid]')) el.removeAttribute('aria-invalid');
  const was = { source_order_id: o.source_order_id || '', courier_partner_id: ship.courier_partner_id ? String(ship.courier_partner_id) : '',
    tracking_id: ship.tracking_id || '', tracking_url: ship.tracking_url || '', expected_delivery_date: ship.expected_delivery_date || '' };
  const now = Object.fromEntries(Object.keys(was).map((k) => [k, String(form[k].value).trim()]));
  const changed = Object.fromEntries(Object.keys(was).filter((k) => now[k] !== was[k]).map((k) => [k, now[k]]));
  if (form.source_order_id.readOnly) delete changed.source_order_id;
  if (form.tracking_url.readOnly) delete changed.tracking_url;   // generated by the server from the courier and AWB
  if (changed.source_order_id === '') { err.textContent = 'Order number cannot be blank.'; err.hidden = false; form.source_order_id.setAttribute('aria-invalid', 'true'); return; }
  if (!Object.keys(changed).length) { $('#seSaved').textContent = 'Nothing changed.'; return; }
  const btn = $('#seSubmit');
  shipEdit.saving = true; btn.disabled = true; $('#seSaved').textContent = 'Saving…';
  try {
    await api(`/api/orders/${ship.order_id}/shipments/${ship.id}/details`, { method: 'PATCH',
      body: JSON.stringify({ ...changed, order_version: o.version, shipment_version: ship.version }) });
    closeShipEdit();
    toast('Shipment updated.');
    load();
    if (state.openId === o.id && !$('#drawer').hidden) openOrder(o.id);
  } catch (ex) {
    err.textContent = ex.message; err.hidden = false;
    const field = ex.data?.field && form[ex.data.field];
    if (field) { field.setAttribute('aria-invalid', 'true'); field.focus(); }
    $('#seSaved').textContent = '';
  } finally { shipEdit.saving = false; btn.disabled = false; }
});

$('#orderForm').addEventListener('change', (e) => {
  if (['dispatch_type', 'channel'].includes(e.target.name)) routeChanged(e.target.form, '#fDestField', e.target.name, false);
});

$('#orderForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  const err = $('#formError');
  err.hidden = true;
  const body = Object.fromEntries(new FormData(form));
  if (form.channel.disabled) body.channel = state.editing.channel;   // an imported order's channel, shown but not editable
  // Only send the route when it is set or being changed, so editing an older
  // order without a dispatch type does not demand one.
  if (!body.dispatch_type && !state.editing.dispatch_type) { delete body.dispatch_type; delete body.destination_id; }
  else if ($('#fDestField').hidden) body.destination_id = '';
  if (body.dispatch_type && !$('#fDestField').hidden && !body.destination_id) {
    err.textContent = 'Choose the destination.'; err.hidden = false; return;
  }
  const missing = [['channel', 'channel'], ['source_order_id', 'order number']]
    .filter(([k]) => !String(body[k] || '').trim()).map(([, l]) => l);
  if (missing.length) { err.textContent = `Enter the ${missing.join(', ')}.`; err.hidden = false; return; }
  // Order date is sent as wall-clock time; the server reads it in the team's timezone. Only when it was changed:
  // the box holds the stored date rounded to the minute, and the server refuses removing a date that is set.
  if (form.order_date.validity.badInput) { err.textContent = 'Enter the complete order date and time.'; err.hidden = false; return; }
  if (body.order_date === form.order_date.dataset.initial) delete body.order_date;
  else if (form.order_date.dataset.initial && !body.order_date) {
    err.textContent = 'An order date cannot be removed once it is set. Enter the correct date instead.'; err.hidden = false; return;
  }
  const btn = $('#fSubmit');
  btn.disabled = true;
  try {
    const o = state.editing;
    await api(`/api/orders/${o.id}`, { method: 'PATCH', body: JSON.stringify({ ...body, version: o.version }) });
    closeForm();
    await openOrder(o.id);
    $('#dSaved').textContent = 'Order details saved';
    load();
  } catch (ex) {
    err.innerHTML = esc(ex.message) + (ex.data?.existingId
      ? ` <a href="/orders?open=${ex.data.existingId}" data-goto="${ex.data.existingId}">Open it</a>` : '');
    err.hidden = false;
  } finally {
    btn.disabled = false;
  }
});
$('#formError').addEventListener('click', (e) => {
  const a = e.target.closest('[data-goto]');
  if (!a) return;
  e.preventDefault();
  closeForm();
  openOrder(Number(a.dataset.goto));
});

/* ------------------------------------------------------------------ route pickers */

/**
 * Dispatch type → channel → destination, for a form with those three selects.
 * Each choice narrows the next; a destination only shows for types that need one.
 */
function fillRoute(form, fieldId, { type = '', channel = '', destination = '', required = true } = {}) {
  const m = state.meta;
  form.dispatch_type.innerHTML = opt('', required ? 'Choose type' : 'Not set', !type)
    + m.dispatchTypes.map((t) => opt(t.key, t.label, t.key === type)).join('');
  const chans = channelsFor(type);
  if (channel && !chans.some((c) => c.key === channel)) channel = '';
  form.channel.innerHTML = opt('', 'Choose channel', !channel) + chans.map((c) => opt(c.key, c.label, c.key === channel)).join('');
  // A sole channel is picked for you — except the website: its orders normally come through Shopify Sync.
  if (!channel && chans.length === 1 && chans[0].key !== 'website') form.channel.value = chans[0].key;
  const needs = m.dispatchTypes.find((t) => t.key === type)?.needsDestination;
  const dests = needs ? destinationsFor(form.channel.value, type) : [];
  form.destination_id.innerHTML = opt('', form.channel.value ? 'Choose destination' : 'Choose the channel first', !destination)
    + dests.map((d) => opt(d.id, d.name, String(d.id) === String(destination))).join('');
  $(fieldId).hidden = !needs;
  websiteWarning(form);
}

/**
 * A website order typed in by hand blocks the real one: Shopify Sync holds back an
 * order whose number already exists (lib/shopify-orders.js), so its products never
 * arrive. Allowed, but never by accident.
 */
function websiteWarning(form) {
  const w = form.querySelector('.website-warn');
  if (w) w.hidden = form.channel.value !== 'website';
}

function routeChanged(form, fieldId, changed, required) {
  fillRoute(form, fieldId, {
    type: form.dispatch_type.value,
    channel: form.channel.value,
    destination: changed === 'destination_id' ? form.destination_id.value : '',
    required,
  });
}

/* ------------------------------------------------------------------ new shipment */


function openCreate() {
  const f = $('#createForm');
  f.reset();
  state.addToExisting = false;
  $('#cError').hidden = true;
  $('#cExists').hidden = true;
  $('#cSaved').textContent = '';
  $('#cSubmit').textContent = 'Create shipment';
  const m = state.meta;
  fillRoute(f, '#cDestField', { type: state.type === 'none' ? '' : state.type, channel: state.f.channel });
  $('#cExtras').innerHTML = '';
  $('#cProds').innerHTML = '';
  syncExtras();
  prodSummary();
  loadLineSkus();
  f.courier_partner_id.innerHTML = opt('', 'Choose courier', true)
    + m.couriers.filter((c) => c.active).map((c) => opt(c.id, c.name)).join('');
  // Packed by default: an AWB means ready to go, not gone. Dispatch is chosen.
  f.shipment_status.innerHTML = m.shipmentStatuses.filter((x) => x !== 'cancelled')
    .map((x) => opt(x, label(x), x === 'packed')).join('');
  f.payment_status.innerHTML = opt('', 'Not known', true) + m.paymentStatuses.map((x) => opt(x, label(x))).join('');
  f.payment_method.innerHTML = opt('', 'Not known', true) + m.paymentMethods.map((x) => opt(x, label(x))).join('');
  f.fulfillment_type.innerHTML = opt('', 'Not set', true) + m.fulfillmentTypes.map((x) => opt(x, label(x))).join('');
  const docsOff = Boolean(m.storage.error);
  for (const input of [f.dispatch_files, f.invoice_file, f.receipt_file]) input.disabled = docsOff;
  $('#cDocsNote').textContent = docsOff ? m.storage.error
    : `Invoice and receipt: ${formatNames('tax_invoice')}. Photos: ${formatNames('dispatch_product_image')}. Up to ${bytes(m.maxDocumentBytes)} each.`;
  showPreviews([]);
  $('#createDrawer').hidden = false;
  $('#drawerScrim').hidden = false;
  (f.dispatch_type.value ? (f.channel.value ? f.source_order_id : f.channel) : f.dispatch_type).focus();
}

function closeCreate() {
  $('#createDrawer').hidden = true;
  if ($('#drawer').hidden && $('#formDrawer').hidden) $('#drawerScrim').hidden = true;
}


let previewUrls = [];
/** Local previews of the chosen photos, before anything is uploaded. */
function showPreviews(files) {
  for (const u of previewUrls) URL.revokeObjectURL(u);
  previewUrls = files.map((f) => URL.createObjectURL(f));
  const host = $('#cThumbs');
  host.hidden = !files.length;
  host.innerHTML = files.map((f, i) => `<figure class="thumb"><img src="${previewUrls[i]}" alt="${esc(f.name)}" /></figure>`).join('')
    + (files.length ? `<span class="soft thumbs-n">${files.length} photo${files.length === 1 ? '' : 's'} selected</span>` : '');
}
/** Extra orders in the same parcel — Amazon only, where several orders go under one AWB. */
function syncExtras() {
  const amazon = $('#createForm').channel.value === 'amazon';
  $('#cExtraSec').hidden = !amazon;
  if (!amazon) $('#cExtras').innerHTML = '';
  // A real Amazon order's products come from the Amazon sync; every other hand-entered order (an FBA transfer too) takes them here.
  const fromAmazon = amazon && isAmazonOrderNo($('#createForm').source_order_id.value);
  $('#cProdSec').hidden = fromAmazon;
  $('#cProdAmazon').hidden = !fromAmazon;
  if (fromAmazon) { $('#cProds').innerHTML = ''; prodSummary(); }
  // The AWB is optional for an order straight from Amazon.
  $('#cAwbReq').hidden = fromAmazon;
  $('#cAwbOpt').hidden = !fromAmazon;
}

// ---- New Shipment products: one row per product (a master SKU and the units packed), checked before saving.
const skuName = (k) => [k.product_name, k.variant_name].filter(Boolean).join(' — ') || k.sku;
async function loadLineSkus() {
  if (!state.lineSkus) state.lineSkus = (await api('/api/orders/line-skus').catch(() => ({ skus: [] }))).skus || [];
  return state.lineSkus;
}
async function addProdRow() {
  const skus = await loadLineSkus();
  const n = $('#cProds').children.length + 1;
  $('#cProds').insertAdjacentHTML('beforeend', `<div class="prod-row">
    <select class="select p-sku" aria-label="Product ${n}">${opt('', skus.length ? 'Choose product' : 'No active products', true)}${skus.map((k) => opt(k.id, `${skuName(k)} · ${k.sku}`)).join('')}</select>
    <input class="input p-qty" inputmode="numeric" placeholder="Units" aria-label="Units of product ${n}" autocomplete="off" />
    <button type="button" class="icon-btn bare p-remove" title="Remove" aria-label="Remove product ${n}">${icon('x')}</button></div>`);
  renderIcons();
  $('#cProds .prod-row:last-child .p-sku').focus();
  prodSummary();
}
/** The rows as lines, with a message per row that cannot be saved. A row left completely empty is ignored. */
function prodLines() {
  const lines = []; const problems = []; const seen = new Map();
  [...document.querySelectorAll('#cProds .prod-row')].forEach((r, i) => {
    const sku = r.querySelector('.p-sku').value;
    const q = r.querySelector('.p-qty').value.trim();
    r.classList.remove('bad');
    if (!sku && !q) return;
    const name = sku ? skuName((state.lineSkus || []).find((k) => String(k.id) === sku) || {}) : '';
    let why = null;
    if (!sku) why = 'choose the product';
    else if (!/^\d+$/.test(q) || Number(q) < 1) why = 'enter the units packed (a whole number, at least 1)';
    else if (seen.has(sku)) why = `${name} is already on row ${seen.get(sku)} — put the whole quantity on one row`;
    if (why) { problems.push(`Product row ${i + 1}: ${why}.`); r.classList.add('bad'); return; }
    seen.set(sku, i + 1);
    lines.push({ sku_id: Number(sku), quantity: Number(q), name, row: i });
  });
  return { lines, problems };
}
function prodSummary() {
  const { lines } = prodLines();
  const units = lines.reduce((t, l) => t + l.quantity, 0);
  $('#cProdSum').textContent = lines.length ? `${count(lines.length)} product${lines.length === 1 ? '' : 's'} · ${count(units)} unit${units === 1 ? '' : 's'}` : 'none added';
  document.querySelectorAll('#cProds .prod-row').forEach((r) => r.classList.remove('bad'));
}
$('#cAddProd').addEventListener('click', addProdRow);
$('#cProds').addEventListener('click', (e) => { const x = e.target.closest('.p-remove'); if (x) { x.closest('.prod-row').remove(); prodSummary(); } });
$('#cProds').addEventListener('input', prodSummary);
$('#cProds').addEventListener('change', prodSummary);
function addExtraRow() {
  $('#cExtras').insertAdjacentHTML('beforeend', `<div class="extra-row">
    <input class="input plain mono x-num" placeholder="Amazon order number" aria-label="Amazon order number" autocomplete="off" />
    <input class="input plain x-date" type="datetime-local" required aria-required="true" aria-label="Order date (IST), required for a new order" title="Order date (IST) — required for a new order" />
    <input class="input plain x-value" inputmode="decimal" placeholder="Value (₹)" aria-label="Order value" autocomplete="off" />
    <button type="button" class="icon-btn bare x-remove" title="Remove" aria-label="Remove this order">${icon('x')}</button></div>`);
  renderIcons();
  $('#cExtras .extra-row:last-child .x-num').focus();
}
$('#cAddExtra').addEventListener('click', addExtraRow);
$('#cExtras').addEventListener('click', (e) => { const x = e.target.closest('.x-remove'); if (x) x.closest('.extra-row').remove(); });
const extraOrders = () => [...document.querySelectorAll('#cExtras .extra-row')]
  .map((r) => ({ source_order_id: r.querySelector('.x-num').value.trim(), order_date: r.querySelector('.x-date').value || undefined, order_value: r.querySelector('.x-value').value }))
  .filter((x) => x.source_order_id);

$('#createForm').source_order_id.addEventListener('input', syncExtras);
$('#createForm').addEventListener('change', (e) => {
  if (e.target.name === 'dispatch_files') showPreviews([...e.target.files]);
  if (['dispatch_type', 'channel'].includes(e.target.name)) { routeChanged(e.target.form, '#cDestField', e.target.name, true); syncExtras(); }
});

const orderFieldsReset = () => {
  state.addToExisting = false;
  $('#cExists').hidden = true;
  $('#cSubmit').textContent = 'Create shipment';
};

$('#createForm').addEventListener('input', (e) => {
  // Changing which order this is voids an "add to existing" confirmation.
  if (['channel', 'source_order_id', 'dispatch_type', 'destination_id'].includes(e.target.name) && state.addToExisting) orderFieldsReset();
});

$('#createForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const err = $('#cError');
  err.hidden = true;
  const body = Object.fromEntries(new FormData(f));
  delete body.invoice_file; delete body.receipt_file; delete body.dispatch_files;
  const extras = extraOrders();
  if (extras.length) body.extra_orders = extras;
  const nums = [body.source_order_id, ...extras.map((x) => x.source_order_id)].map((n) => String(n || '').trim().toLowerCase());
  if (new Set(nums).size !== nums.length) { err.textContent = 'The same order number is entered twice.'; err.hidden = false; return; }
  const needsDest = !$('#cDestField').hidden;
  if (!needsDest) delete body.destination_id;
  const noAwb = awbOptional(body.channel, body.source_order_id) && extras.every((x) => awbOptional(body.channel, x.source_order_id));
  const missing = [['dispatch_type', 'dispatch type'], ['channel', 'channel'], ...(needsDest ? [['destination_id', 'destination']] : []),
    ['source_order_id', 'order number'], ['courier_partner_id', 'courier partner'], ...(noAwb ? [] : [['tracking_id', 'tracking ID / AWB']])]
    .filter(([k]) => !String(body[k] || '').trim()).map(([, l]) => l);
  if (missing.length) { err.textContent = `Enter the ${missing.join(', ')}.`; err.hidden = false; return; }
  const prods = $('#cProdSec').hidden ? { lines: [], problems: [] } : prodLines();
  if (prods.problems.length) { err.textContent = prods.problems.join(' '); err.hidden = false; err.scrollIntoView({ block: 'nearest' }); return; }
  if (prods.lines.length) body.lines = prods.lines.map((l) => ({ sku_id: l.sku_id, quantity: l.quantity }));
  // Dispatched (or later): the shipment is saved as Packed, any photos
  // (optional) go up, then it moves to the chosen status. With products, it
  // stays Packed: their batches are confirmed in the order first.
  const SHIPPED = ['dispatched', 'in_transit', 'out_for_delivery', 'delivered', 'delivery_failed', 'rto'];
  let target = body.shipment_status;
  const holdForStock = SHIPPED.includes(target) && prods.lines.length > 0;
  if (SHIPPED.includes(target)) body.shipment_status = 'packed';
  if (holdForStock) target = 'packed';
  // Photos first: they are the primary proof. Receipt and invoice are optional.
  const items = [
    ...[...f.dispatch_files.files].map((file) => ({ file, type: 'dispatch_product_image' })),
    ...[[f.invoice_file.files[0], 'tax_invoice'], [f.receipt_file.files[0], 'courier_receipt']]
      .filter(([file]) => file).map(([file, type]) => ({ file, type })),
  ];
  const problems = items.map((x) => fileProblem(x.file, x.type)).filter(Boolean);
  if (problems.length) { err.textContent = problems.join(' '); err.hidden = false; return; }
  const btn = $('#cSubmit');
  btn.disabled = true;
  $('#cSaved').className = 'saved pending';
  $('#cSaved').textContent = 'Saving…';
  try {
    const data = await api('/api/orders/shipments', {
      method: 'POST', body: JSON.stringify({ ...body, addToExisting: state.addToExisting }),
    });
    // Documents go up once the shipment exists. A failed upload never undoes the
    // shipment; the drawer lists what failed with a Retry that keeps the files.
    const failed = await uploadAll(data.orderId, items, $('#cSaved'));
    let moveError = null;
    let moved = '';
    if (target !== body.shipment_status) {
      try {
        const { shipments } = await api(`/api/orders/${data.orderId}`);
        const ship = shipments.find((x) => x.id === data.shipmentId);
        const m = await api(`/api/orders/${data.orderId}/shipments/${ship.id}`, {
          method: 'PATCH', body: JSON.stringify({ shipment_status: target, version: ship.version }),
        });
        moved = stockNote(m.stock);
      } catch (ex2) { moveError = ex2.message; }
    }
    showPreviews([]);
    closeCreate();
    await load();
    await openOrder(data.orderId, { shipmentId: data.shipmentId });
    const saved = $('#dSaved');
    saved.className = failed.length || moveError ? 'saved failed' : 'saved';
    const withProds = prods.lines.length ? ` with ${count(prods.lines.length)} product${prods.lines.length === 1 ? '' : 's'}` : '';
    saved.textContent = failed.length
      ? `Shipment saved as Packed, but ${failed.length} of ${items.length} upload${items.length === 1 ? '' : 's'} failed — Retry is under Dispatch Proof.`
      : moveError ? `Shipment saved as Packed. ${moveError}`
        : holdForStock ? `Shipment saved as Packed${withProds}. Confirm the stock batches packed, then mark it dispatched.`
          : `${data.createdOrder ? `Shipment created${extras.length ? ` with ${extras.length + 1} orders` : ''}${withProds}` : `Shipment added to this order${withProds}`}${moved}`;
  } catch (ex) {
    $('#cSaved').textContent = '';
    if (ex.data?.orderExists) {
      // Never a second order: show the one that exists and offer to add to it.
      const d = ex.data;
      $('#cExistsText').innerHTML = `<b>${esc(ex.message)}</b>`
        + (d.shipments?.length
          ? `<ul class="d-history" style="margin:8px 0 0">${d.shipments.map((x) => `<li><span>${esc(x.courier || 'No courier')} · <span class="mono">${esc(x.awb || 'no AWB')}</span></span><span class="d-when">${esc(label(x.status))}</span></li>`).join('')}</ul>`
          : '<div class="soft" style="margin-top:4px">It has no courier or AWB yet.</div>');
      $('#cAddExisting').textContent = d.canFillShipment ? 'Add this shipment to it' : 'Add as another shipment';
      $('#cOpenExisting').dataset.goto = d.existingId;
      $('#cExists').hidden = false;
      $('#cExists').scrollIntoView({ block: 'nearest' });
    } else {
      err.innerHTML = esc(ex.message) + (ex.data?.existingId
        ? ` <a href="/orders?open=${ex.data.existingId}" data-goto="${ex.data.existingId}">Open the order</a>` : '');
      err.hidden = false;
      // A product line the server refused: mark its row (the server counts only the rows that were sent).
      const row = Number.isInteger(ex.data?.line) ? prods.lines[ex.data.line]?.row : undefined;
      if (row !== undefined) document.querySelectorAll('#cProds .prod-row')[row]?.classList.add('bad');
    }
  } finally {
    btn.disabled = false;
  }
});

$('#cAddExisting').addEventListener('click', () => {
  state.addToExisting = true;
  $('#createForm').requestSubmit();
});
$('#createDrawer').addEventListener('click', (e) => {
  const a = e.target.closest('[data-goto]');
  if (!a) return;
  e.preventDefault();
  closeCreate();
  openOrder(Number(a.dataset.goto));
});

/* ------------------------------------------------------------------ wiring */

function fillFilters() {
  const m = state.meta;
  $('#fstatus').innerHTML = opt('', 'Order status') + m.orderStatuses.map((s) => opt(s, label(s))).join('');
  $('#fshipment').innerHTML = opt('', 'Shipment') + opt('none', 'No shipment yet') + m.shipmentStatuses.map((s) => opt(s, label(s))).join('');
  $('#fcourier').innerHTML = opt('', 'Courier') + opt('none', 'No courier') + m.couriers.map((c) => opt(c.id, c.name)).join('');
  const ids = { status: 'fstatus', shipment: 'fshipment', courier: 'fcourier', invoice: 'finvoice', tracking: 'ftracking', from: 'ffrom', to: 'fto' };
  for (const [k, id] of Object.entries(ids)) {
    $(`#${id}`).value = state.f[k];
    $(`#${id}`).classList.toggle('on', Boolean(state.f[k]));
  }
  $('#q').value = state.f.q;
}

/* ------------------------------------------------------------ shipment stock */

/**
 * Stock for the shipment on screen: what its orders need per SKU, the FEFO
 * batch suggestion (changeable), and Reserve / Release. Dispatch then deducts
 * exactly what is reserved; the server refuses it otherwise.
 */
// Batch dates are calendar days ('YYYY-MM-DD'): formatted in UTC from their own parts so no timezone shifts them.
const calendarDay = (d) => formatDayKey(d);   // DD-MM-YYYY from the key's own parts

async function loadStock(shipmentId) {
  const host = $('#dStock');
  if (!host) return;
  try {
    const { stock } = await api(`/api/inventory/shipments/${shipmentId}`);
    if (currentShip()?.id !== shipmentId) return;
    state.stock = stock;
    renderStock();
  } catch (err) {
    host.innerHTML = err.status === 403 ? '' : `<p class="saved failed">${esc(err.message)}</p>`;
  }
}

function renderStock() {
  const st = state.stock;
  const host = $('#dStock');
  if (!host || !st || st.state === 'no_items') { if (host) host.innerHTML = ''; return; }
  if (st.state === 'stranded') {
    // Set aside for orders that no longer need it (e.g. cancelled): release it.
    host.innerHTML = `<div class="stock-head bad">${icon('triangle-alert')}Stock is reserved but no order in this shipment needs it</div>
      <div class="soft stock-from">${st.stranded_reservations.map((r) => `<span class="mono">${esc(r.batch_number)}</span> × ${count(r.quantity)}`).join(', ')}</div>
      ${canEdit() ? '<div class="form-actions"><button class="btn" type="button" id="dRelease">Release</button></div>' : ''}`;
    renderIcons();
    return;
  }
  const done = st.state === 'dispatched';
  const editable = canEdit() && !done && !['dispatched', 'in_transit', 'out_for_delivery', 'delivered', 'delivery_failed', 'rto', 'cancelled'].includes(st.status);
  const head = {
    reserved: `${icon('circle-check')}Stock reserved — ready to dispatch`,
    needs_reservation: `${icon('package-search')}Confirm the batches to reserve stock before dispatch`,
    insufficient: `${icon('triangle-alert')}Not enough stock`,
    unmapped: `${icon('triangle-alert')}SKU not mapped to a Briyo SKU — cannot dispatch`,
    dispatched: `${icon('package-check')}Stock deducted at dispatch`,
  }[st.state];
  const tone = { reserved: 'good', dispatched: 'good', needs_reservation: '', insufficient: 'bad', unmapped: 'bad' }[st.state];
  const allocFor = (l) => (l.reserved.length ? l.reserved.map((r) => ({ batch_id: r.batch_id, quantity: r.quantity }))
    : l.suggestion.picks.length ? l.suggestion.picks : [{ batch_id: '', quantity: l.required }]);
  const batchOpts = (l, sel) => opt('', 'Choose batch', !sel) + l.batches.filter((b) => b.effective_status === 'active' && (b.available > 0 || b.id === sel))
    .map((b) => opt(b.id, `${b.batch_number} · exp ${calendarDay(b.expiry_date)} · ${b.available} free${b.location ? ` · ${b.location}` : ''}`, b.id === sel)).join('');
  host.innerHTML = `
    <div class="stock-head ${tone}">${head}${st.orders.length > 1 ? `<span class="soft"> · ${st.orders.length} orders</span>` : ''}</div>
    ${st.unmapped.length ? `<ul class="stock-unmapped">${st.unmapped.map((u) => `<li>SKU <b class="mono">${esc(u.code || '—')}</b> × ${esc(u.quantity)} · <span class="mini-tag warn">Briyo SKU not mapped</span>
      <span class="soft">order ${esc(u.order_number)}</span></li>`).join('')}</ul>
      <p class="imp-note">An admin maps these to a master SKU in <a href="/inventory?view=unmapped">Inventory → Unmapped platform SKUs</a>. No stock is guessed or deducted.</p>` : ''}
    ${st.lines.map((l) => `<div class="stock-line" data-line="${l.sku_id}">
      <div class="stock-line-head">
        <span>${isMarketplace(st.channel) && (l.codes || []).some((c) => c.toLowerCase() !== l.sku.toLowerCase())
          ? `SKU <b class="mono">${esc((l.codes || []).join(', ') || '—')}</b> · Briyo SKU <a class="mono" href="/inventory?sku=${l.sku_id}">${esc(l.sku)}</a>`
          : `SKU <b><a class="mono" href="/inventory?sku=${l.sku_id}">${esc(l.sku)}</a></b>`}
          <span class="soft">${esc(l.product_name)}${l.variant_name ? ` · ${esc(l.variant_name)}` : ''}</span>${l.bundles?.length ? ` <span class="mini-tag">in bundle ${esc(l.bundles.join(', '))}</span>` : ''}</span>
        <span class="stock-nums">${st.split && !done
          ? `<b>${count(l.required)}</b> left to send of ${count(l.ordered)} ordered`
          : `<b>${count(l.required)}</b> needed`}${done ? '' : ` · ${count(l.available)} available to dispatch ${l.enough ? '<span class="ok-mark">✓</span>' : '<span class="mini-tag warn">Insufficient</span>'}`}</span>
      </div>
      ${done ? `<div class="soft stock-from">Deducted from ${l.dispatched.map((d) => `<span class="mono">${esc(d.batch_number)}</span> −${count(d.quantity)}${returnedText(d.returned)}`).join(', ')}</div>`
        : editable ? `<div class="alloc">${allocFor(l).map((a) => `<div class="alloc-row"><select class="select" data-alloc-batch aria-label="Batch for ${esc(l.sku)}">${batchOpts(l, a.batch_id)}</select>
            <input class="input" data-alloc-qty inputmode="numeric" value="${esc(a.quantity)}" aria-label="Quantity" /></div>`).join('')}
            <button type="button" class="linkish" data-alloc-add>+ another batch</button></div>`
          : `<div class="soft stock-from">${l.reserved.map((r) => `<span class="mono">${esc(r.batch_number)}</span> × ${count(r.quantity)}`).join(', ') || 'Nothing reserved'}</div>`}
      ${!done && l.suggestion.short && !l.reserved_quantity ? `<div class="warn-text stock-from">Short by ${count(l.suggestion.short)}</div>` : ''}
    </div>`).join('')}
    ${st.shelf_rule && !done ? `<p class="imp-note">${esc(st.shelf_rule.label)} accepts only batches with ${st.shelf_rule.min_pct}% or more shelf life left: older batches are not offered here (Inventory → Alerts).</p>` : ''}
    ${st.split && !done ? '<p class="imp-note">This order is split across several shipments. Reserve only what goes in this parcel; the rest stays for the others.</p>' : ''}
    ${st.untracked?.length ? `<p class="imp-note">${st.untracked.map((u) => `<span class="mono">${esc(u.sku)}</span>`).join(', ')} not inventory-tracked — no stock needed.</p>` : ''}
    ${done && canMoveStock() ? returnBlock(st) : ''}
    ${editable && st.lines.length && !st.unmapped.length ? `<div class="form-actions">
      <button class="btn" type="button" id="dReserve">${st.state === 'reserved' ? 'Update reservation' : 'Reserve stock'}</button>
      ${st.lines.some((l) => l.reserved.length) ? '<button class="btn" type="button" id="dRelease">Release</button>' : ''}</div>` : ''}`;
  renderIcons();
}

/** " · 2 back (1 held)" after a batch that left, once a return was received for it. */
function returnedText(r) {
  if (!r?.total) return '';
  const held = r.damaged + r.quarantined;
  return ` <span class="mini-tag">${count(r.total)} returned${held ? ` · ${count(r.sellable)} to stock, ${count(held)} held` : ' to stock'}</span>`;
}

/**
 * Receive return: for a parcel that came back (RTO or a customer return), the units checked per batch it left from —
 * sellable back into that batch, damaged held apart. Never more than left on the shipment.
 */
function returnBlock(st) {
  // Every batch that left (st.left), not only the lines still needed: an order cancelled after dispatch still returns.
  const left = (st.left || []).filter((d) => d.returnable > 0);
  if (!left.length) return '';
  if (state.returnOpen !== st.shipment_id) {
    return `<div class="form-actions"><button class="btn" type="button" id="dReturnOpen">${icon('undo-2')}Receive return</button></div>`;
  }
  return `<form class="ret-form" id="dReturnForm" novalidate>
      <h4 class="dsec-title" style="margin:12px 0 6px">Receive return</h4>
      <p class="imp-note" style="margin:0 0 8px">Open the parcel and count what came back. Sellable units go back into the batch they left from and can be sold again; damaged ones are held apart and never sold. Leave 0 for what did not come back.</p>
      <div class="ret-rows">${left.map((d) => `<div class="ret-row" data-ret-batch="${d.batch_id}">
        <div class="ret-what"><b class="mono">${esc(d.sku)}</b> <span class="soft">${esc(d.product_name || '')}</span><div class="soft">Batch <span class="mono">${esc(d.batch_number)}</span> · ${count(d.returnable)} can come back</div></div>
        <label class="ret-n"><span>Sellable</span><input class="input" data-ret="sellable" type="number" min="0" max="${d.returnable}" step="1" inputmode="numeric" value="${d.returnable}" /></label>
        <label class="ret-n"><span>Damaged</span><input class="input" data-ret="damaged" data-ret-max="${d.returnable}" type="number" min="0" max="${d.returnable}" step="1" inputmode="numeric" value="0" /></label>
      </div>`).join('')}</div>
      <div class="ret-meta">
        <label class="fld"><span>Came back as</span><select class="select" name="source">${opt('courier_rto', 'Courier RTO', true)}${opt('customer', 'Customer return')}${opt('marketplace', 'Marketplace return')}</select></label>
        <label class="fld"><span>Reason</span><input class="input" name="reason" maxlength="300" required placeholder="RTO — customer not reachable" /></label>
      </div>
      <p class="saved failed" id="dReturnError" hidden></p>
      <div class="form-actions"><button class="btn primary" type="submit" id="dReturnGo">Add to stock</button><button class="btn" type="button" id="dReturnCancel">Cancel</button></div>
    </form>`;
}

async function submitReturn(form) {
  const err = $('#dReturnError');
  err.hidden = true;
  const lines = [...form.querySelectorAll('[data-ret-batch]')].map((r) => ({
    batch_id: r.dataset.retBatch,
    sellable: r.querySelector('[data-ret="sellable"]').value.trim(),
    damaged: r.querySelector('[data-ret="damaged"]').value.trim(),
  }));
  const btn = $('#dReturnGo');
  btn.disabled = true;
  try {
    const shipmentId = currentShip().id;
    const r = await api(`/api/inventory/shipments/${shipmentId}/return`, { method: 'POST',
      body: JSON.stringify({ lines, source: form.source.value, reason: form.reason.value, request_id: state.returnReq }) });
    state.returnOpen = null;
    state.stock = r.stock;
    const back = (r.returned || []).reduce((n, x) => n + (x.condition === 'sellable' ? x.quantity : 0), 0);
    const held = (r.returned || []).reduce((n, x) => n + (x.condition === 'sellable' ? 0 : x.quantity), 0);
    await openOrder(state.detail.order.id, { shipmentId });
    $('#dSaved').className = 'saved';
    $('#dSaved').textContent = r.repeated ? 'Return already recorded' : `Return received — ${back} back in stock${held ? `, ${held} held as damaged` : ''}`;
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
    btn.disabled = false;
  }
}

async function reserveStock() {
  const allocations = [];
  for (const row of $$('#dStock [data-line]')) {
    for (const a of row.querySelectorAll('.alloc-row')) {
      const b = a.querySelector('[data-alloc-batch]').value;
      const q = a.querySelector('[data-alloc-qty]').value.trim();
      if (b || (q && q !== '0')) allocations.push({ batch_id: b, quantity: q });
    }
  }
  const saved = $('#dSaved');
  saved.className = 'saved pending';
  saved.textContent = 'Reserving…';
  try {
    const r = await api(`/api/inventory/shipments/${currentShip().id}/reserve`, { method: 'POST', body: JSON.stringify({ allocations }) });
    state.stock = r.stock;
    renderStock();
    saved.className = 'saved';
    saved.textContent = 'Stock reserved';
  } catch (err) { saved.className = 'saved failed'; saved.textContent = err.message; }
}

async function releaseStock() {
  const saved = $('#dSaved');
  try {
    const r = await api(`/api/inventory/shipments/${currentShip().id}/release`, { method: 'POST' });
    state.stock = r.stock;
    renderStock();
    saved.className = 'saved';
    saved.textContent = 'Reservation released';
  } catch (err) { saved.className = 'saved failed'; saved.textContent = err.message; }
}

/* ---------------------------------------------- one shipment, several orders */

/** The orders ticked so far, and whether they can travel together. */
function renderSelection() {
  const list = [...state.sel.values()];
  $('#selBar').hidden = !list.length;
  if (!list.length) return;
  const first = list[0];
  const mixed = list.some((o) => o.channel !== first.channel || (o.dispatch_type || '') !== (first.dispatch_type || '')
    || (o.destination_id ?? null) !== (first.destination_id ?? null));
  $('#selText').innerHTML = `<b>${count(list.length)}</b> order${list.length > 1 ? 's' : ''} chosen`
    + (mixed ? ' · <span class="warn-text">only orders of the same channel, type and destination can share a shipment</span>' : '');
  $('#selShip').disabled = mixed;
}

function togglePick(id, on) {
  const o = state.orders.find((x) => x.id === id) || (state.detail?.order.id === id ? state.detail.order : null);
  if (on && o) state.sel.set(id, o); else state.sel.delete(id);
  renderSelection();
}

function openShipNew() {
  const list = [...state.sel.values()];
  if (!list.length) return;
  const f = $('#shipNewForm');
  f.reset();
  $('#sError').hidden = true;
  $('#sSaved').textContent = '';
  f.courier_partner_id.innerHTML = opt('', 'Choose courier', true)
    + state.meta.couriers.filter((c) => c.active).map((c) => opt(c.id, c.name)).join('');
  $('#sTitle').textContent = list.length > 1 ? `Create shipment · ${list.length} orders` : 'Create shipment';
  const total = list.reduce((n, o) => n + (o.order_value || 0), 0);
  $('#sAwbOpt').hidden = !list.every((o) => awbOptional(o.channel, o.source_order_id));
  $('#sTotal').textContent = `${list[0].channel_label}${list[0].dispatch_type ? ` · ${typeLabel(list[0].dispatch_type)}` : ''} · ${money(total)}`;
  $('#sOrders').innerHTML = list.map((o, i) => `<li><span class="mono">${esc(o.source_order_id)}</span>
    ${i === 0 ? '<span class="mini-tag">Main</span>' : ''}<span class="soft">${esc(day(o.order_date))}</span><span class="num">${esc(amount(o.order_value))}</span>
    <button type="button" class="icon-btn bare" data-unpick="${o.id}" title="Leave out" aria-label="Leave order ${esc(o.source_order_id)} out">${icon('x')}</button></li>`).join('');
  $('#shipDrawer').hidden = false;
  $('#drawerScrim').hidden = false;
  renderIcons();
  f.courier_partner_id.focus();
}

function closeShipNew() {
  $('#shipDrawer').hidden = true;
  if ($('#drawer').hidden && $('#formDrawer').hidden && $('#createDrawer').hidden && $('#importDrawer').hidden && $('#bulkDrawer').hidden) $('#drawerScrim').hidden = true;
}

async function submitShipNew(e) {
  e.preventDefault();
  const f = $('#shipNewForm');
  const err = $('#sError');
  err.hidden = true;
  if (!f.courier_partner_id.value) { err.textContent = 'Choose the courier partner.'; err.hidden = false; return; }
  if (!f.tracking_id.value.trim() && ![...state.sel.values()].every((o) => awbOptional(o.channel, o.source_order_id))) {
    err.textContent = 'Enter the AWB / tracking ID.'; err.hidden = false; return;
  }
  $('#sSubmit').disabled = true;
  $('#sSaved').textContent = 'Creating…';
  try {
    const r = await api('/api/orders/shipments/from-orders', {
      method: 'POST',
      body: JSON.stringify({
        order_ids: [...state.sel.keys()], courier_partner_id: f.courier_partner_id.value,
        tracking_id: f.tracking_id.value.trim(), tracking_url: f.tracking_url.value.trim() || undefined,
        shipment_status: f.shipment_status.value,
      }),
    });
    state.sel.clear();
    closeShipNew();
    load();
    openOrder(r.orderId, { shipmentId: r.shipmentId });
  } catch (x) {
    err.textContent = x.message;
    err.hidden = false;
  } finally {
    $('#sSubmit').disabled = false;
    $('#sSaved').textContent = '';
  }
}

/* ---------------------------------------------------------- Amazon import */

const imp = { file: null, busy: false, done: false };

function openImport() {
  imp.file = null; imp.done = false;
  $('#iFile').value = '';
  $('#iResult').innerHTML = '';
  $('#iError').hidden = true;
  $('#iSaved').textContent = '';
  $('#iSubmit').disabled = true;
  $('#iSubmit').textContent = 'Import';
  $('#iCancel').textContent = 'Cancel';
  $('#importDrawer').hidden = false;
  $('#drawerScrim').hidden = false;
  $('#iFile').focus();
  loadImportHistory();
}

async function loadImportHistory() {
  try {
    const { imports } = await api('/api/orders/import/history');
    $('#iHistory').innerHTML = imports.length ? `<section class="dsec">
      <h3 class="dsec-title">Recent imports</h3>
      <div class="imp-scroll"><table class="imp-errors"><thead><tr><th>When</th><th>By</th><th>File</th><th>Rows</th><th>New</th><th>Updated</th><th>Items</th><th>Dup.</th><th>Errors</th></tr></thead><tbody>
      ${imports.map((x) => `<tr><td>${esc(dateTime(x.imported_at))}</td><td>${esc(x.imported_by || '—')}</td><td>${esc(x.filename || '—')}</td>
        <td class="num">${count(x.rows_processed)}</td><td class="num">${count(x.orders_created)}</td><td class="num">${count(x.orders_updated)}</td>
        <td class="num">${count(x.items_created)}</td><td class="num">${count(x.duplicate_rows)}</td><td class="num">${count(x.error_rows)}</td></tr>`).join('')}
      </tbody></table></div></section>` : '';
  } catch { $('#iHistory').innerHTML = ''; }
}

function closeImport() {
  if (imp.busy) return;
  $('#importDrawer').hidden = true;
  if ($('#drawer').hidden && $('#formDrawer').hidden && $('#createDrawer').hidden && $('#bulkDrawer').hidden) $('#drawerScrim').hidden = true;
}

const importError = (msg) => { $('#iError').textContent = msg; $('#iError').hidden = !msg; };

async function sendImport(step) {
  const res = await fetch(`/api/orders/import/amazon/${step}`, {
    method: 'POST', body: imp.file, headers: { 'x-filename': encodeURIComponent(imp.file.name) },
  });
  const data = await res.json().catch(() => ({ ok: false, error: res.status === 413 ? 'The file is too large (15 MB at most).' : `HTTP ${res.status}` }));
  if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

const stat = (n, text, tone = '') => `<div class="imp-stat ${tone}"><b>${typeof n === 'number' ? count(n) : esc(n)}</b><span>${esc(text)}</span></div>`;

function errorTable(errors, total) {
  if (!total) return '';
  return `<section class="dsec">
      <h3 class="dsec-title">Rows not imported <span class="dsec-meta soft">${count(total)}${total > errors.length ? `, first ${count(errors.length)} shown` : ''}</span></h3>
      <p class="imp-note" style="margin:0 0 4px">An order with any bad row is left out whole, so it is never half-imported. Fix the file and import it again.</p>
      <div class="imp-scroll"><table class="imp-errors"><thead><tr><th>Row</th><th>Order</th><th>Reason</th></tr></thead><tbody>
        ${errors.map((e) => `<tr><td class="mono">${e.row}</td><td class="mono">${esc(e.orderId || '—')}</td><td>${esc(e.reason)}</td></tr>`).join('')}
      </tbody></table></div>
    </section>`;
}

async function previewImport() {
  importError('');
  $('#iSubmit').disabled = true;
  if (!imp.file) { $('#iResult').innerHTML = ''; return; }
  $('#iResult').innerHTML = '<section class="dsec"><p class="muted" style="margin:0">Reading the file…</p></section>';
  try {
    const p = await sendImport('preview');
    const s = p.summary;
    $('#iResult').innerHTML = `
      <section class="dsec">
        <h3 class="dsec-title">Preview <span class="dsec-meta soft">nothing saved yet</span></h3>
        <div class="imp-stats">
          ${stat(s.rows, 'Rows in file')}
          ${stat(s.ordersInFile, 'Unique orders')}
          ${stat(s.lineItems, 'Line items')}
          ${stat(s.newOrders, 'New orders')}
          ${stat(s.existingOrders, `Already here${s.existingOrders ? ` (${count(s.ordersToUpdate)} to update)` : ''}`)}
          ${stat(s.newLineItems, 'New line items')}
          ${stat(s.duplicateRows, 'Duplicate rows', s.duplicateRows ? 'warn' : '')}
          ${stat(p.errorCount, 'Rows with errors', p.errorCount ? 'bad' : '')}
          ${stat(money(s.orderValue), 'Order value in file')}
          ${stat(s.unmappedSkus, 'Unmapped SKUs', s.unmappedSkus ? 'warn' : '')}
        </div>
        ${p.unmapped?.length ? `<p class="imp-note"><b>Unmapped SKUs:</b> ${p.unmapped.slice(0, 12).map((u) => `<span class="mono">${esc(u.code || '—')}</span> (${count(u.lines)})`).join(', ')}${p.unmapped.length > 12 ? ` and ${count(p.unmapped.length - 12)} more` : ''}.
          These orders import normally but show "Briyo SKU not mapped" and cannot be dispatched until an admin maps each code to a Briyo SKU in Inventory. No SKU is created.</p>` : ''}
        <p class="imp-note">${[
          s.promotionRows && `${count(s.promotionRows)} promotion row${s.promotionRows > 1 ? 's' : ''} folded into their items.`,
          s.skippedOrders && `${count(s.skippedOrders)} order${s.skippedOrders > 1 ? 's' : ''} will be skipped because of errors.`,
          s.lockedLineItems && `${count(s.lockedLineItems)} item change${s.lockedLineItems > 1 ? 's' : ''} on ${count(s.lockedOrders)} already-dispatched order${s.lockedOrders > 1 ? 's' : ''} will not be applied: their stock has left and their lines are kept as dispatched.`,
          'Order value is what buyers paid: items with tax, plus shipping, less discounts.',
        ].filter(Boolean).map(esc).join(' ')}</p>
      </section>
      ${errorTable(p.errors, p.errorCount)}`;
    const work = s.newOrders + s.ordersToUpdate;
    $('#iSubmit').disabled = !work;
    $('#iSubmit').textContent = work ? `Import ${count(work)} order${work > 1 ? 's' : ''}` : 'Nothing to import';
  } catch (err) {
    $('#iResult').innerHTML = '';
    importError(err.message);
  }
}

async function commitImport() {
  if (!imp.file || imp.busy) return;
  imp.busy = true;
  $('#iSubmit').disabled = true;
  $('#iSaved').textContent = 'Importing…';
  try {
    const r = await sendImport('commit');
    const s = r.summary;
    imp.done = true;
    $('#iResult').innerHTML = `
      <section class="dsec">
        <h3 class="dsec-title">Imported <span class="dsec-meta">${indicator('completed')}</span></h3>
        <div class="imp-stats">
          ${stat(s.ordersCreated, 'Orders added')}
          ${stat(s.ordersUpdated, 'Orders updated')}
          ${stat(s.ordersUnchanged, 'Already up to date')}
          ${stat(s.lineItemsAdded, 'Line items added')}
          ${stat(s.lineItemsUpdated, 'Line items updated')}
          ${stat(s.duplicateRows, 'Duplicate rows skipped', s.duplicateRows ? 'warn' : '')}
          ${stat(r.errorCount, 'Rows not imported', r.errorCount ? 'bad' : '')}
        </div>
        <p class="imp-note">No shipments were created. To ship, tick the orders in the list (Shipment → No shipment yet) and choose Create Shipment.</p>
      </section>
      ${errorTable(r.errors, r.errorCount)}`;
    $('#iSaved').textContent = '';
    $('#iSubmit').textContent = 'Done';
    $('#iSubmit').disabled = false;
    $('#iCancel').textContent = 'Close';
    load();
    loadImportHistory();
  } catch (err) {
    $('#iSaved').textContent = '';
    importError(`${err.message} Nothing was saved.`);
    $('#iSubmit').disabled = false;
  } finally {
    imp.busy = false;
  }
}

/* ---------------------------------------------------- bulk dispatch (Amazon or website) */

// The server takes at most this many rows per request (lib/bulk-dispatch.js MAX_COMMIT_ROWS), so no request runs long.
const BULK_CHUNK = 25;
const bulk = { file: null, rows: [], busy: false, done: false, channel: 'amazon' };
// The channels a file can be for (lib/bulk-dispatch.js CHANNELS): what the order id is, and a template row.
const BULK_CHANNELS = {
  amazon: { help: 'Amazon order ids, from orders already imported from the order report. The AWB is optional for them (leave the cell blank); an FBA transfer still needs one.', example: '402-1234567-1234567,AWB-FOR-THIS-ORDER,Amazon Shipping' },
  website: { help: 'Shopify order numbers (#1001 or 1001). Buy with Amazon, Delta Velocity and Shiprocket orders are refused: their parcels come from Shopify.', example: '#1001,AWB-FOR-THIS-ORDER,Delhivery' },
};
const bulkError = (msg) => { $('#bError').textContent = msg; $('#bError').hidden = !msg; };
const bulkLeaveGuard = (e) => { e.preventDefault(); e.returnValue = ''; };

function openBulk() {
  Object.assign(bulk, { file: null, rows: [], done: false });
  $('#bFile').value = '';
  $('#bResult').innerHTML = '';
  bulkError('');
  $('#bSaved').textContent = '';
  const channels = state.meta.channels.filter((c) => BULK_CHANNELS[c.key]);
  $('#bChannel').innerHTML = channels.map((c) => opt(c.key, c.label, c.key === 'amazon')).join('');
  bulkChannelChanged();
  $('#bSubmit').disabled = true;
  $('#bSubmit').textContent = 'Dispatch';
  $('#bCancel').textContent = 'Cancel';
  $('#bulkDrawer').hidden = false;
  $('#drawerScrim').hidden = false;
  $('#bFile').focus();
}

// Amazon orders mostly go with Amazon's own courier; website orders with one of ours, so there is no default.
function bulkChannelChanged() {
  const ch = $('#bChannel').value;
  const couriers = state.meta.couriers.filter((c) => c.active);
  const amazon = ch === 'amazon' && couriers.find((c) => /^amazon/i.test(c.name));
  $('#bCourier').innerHTML = opt('', 'Choose the courier') + couriers.map((c) => opt(c.id, c.name, amazon && c.id === amazon.id)).join('');
  $('#bChannelHelp').textContent = BULK_CHANNELS[ch]?.help || '';
}

function closeBulk() {
  if (bulk.busy) return;
  $('#bulkDrawer').hidden = true;
  if ($('#drawer').hidden && $('#formDrawer').hidden && $('#createDrawer').hidden && $('#importDrawer').hidden && $('#shipDrawer').hidden) $('#drawerScrim').hidden = true;
}

function downloadBulkTemplate(e) {
  e.preventDefault();
  const csv = `order-id,awb,courier\n${(BULK_CHANNELS[$('#bChannel').value] || BULK_CHANNELS.amazon).example}\n`;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = 'bulk-dispatch-template.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const BULK_STATUS = { ready: 'Ready', already: 'Already dispatched', duplicate: 'Repeated row', error: 'Problem', dispatched: 'Dispatched' };

function bulkRowsTable(rows, { units = false } = {}) {
  return `<div class="imp-scroll"><table class="imp-errors"><thead><tr><th>Row</th><th>Order</th><th>AWB</th><th>Courier</th>${units ? '<th>Units</th>' : '<th>Reason</th>'}</tr></thead><tbody>
    ${rows.map((r) => `<tr><td class="mono">${r.row ?? '—'}</td><td class="mono">${esc(r.orderId || '—')}</td><td class="mono">${esc(r.awb || '—')}</td><td>${esc(r.courier || '—')}</td>
      ${units ? `<td class="num">${count(r.units || 0)}${r.note ? ` <span class="soft">${esc(r.note)}</span>` : ''}</td>` : `<td>${esc(r.reason || BULK_STATUS[r.status] || '')}</td>`}</tr>`).join('')}
  </tbody></table></div>`;
}

async function previewBulk() {
  bulkError('');
  $('#bSubmit').disabled = true;
  bulk.rows = [];
  if (!bulk.file) { $('#bResult').innerHTML = ''; return; }
  $('#bResult').innerHTML = '<section class="dsec"><p class="muted" style="margin:0">Checking the file…</p></section>';
  try {
    const res = await fetch(`/api/orders/bulk-dispatch/preview?channel=${encodeURIComponent($('#bChannel').value)}&courier=${encodeURIComponent($('#bCourier').value)}`, {
      method: 'POST', body: bulk.file, headers: { 'x-filename': encodeURIComponent(bulk.file.name) },
    });
    const p = await res.json().catch(() => ({ ok: false, error: res.status === 413 ? 'The file is too large (15 MB at most).' : `HTTP ${res.status}` }));
    if (!res.ok || p.ok === false) throw new Error(p.error || `HTTP ${res.status}`);
    const s = p.summary;
    const ready = p.rows.filter((r) => r.status === 'ready');
    const problems = p.rows.filter((r) => r.status === 'error' || r.status === 'duplicate');
    const already = p.rows.filter((r) => r.status === 'already');
    bulk.rows = ready;
    bulk.channel = p.channel;
    $('#bResult').innerHTML = `
      <section class="dsec">
        <h3 class="dsec-title">Preview <span class="dsec-meta soft">nothing saved yet</span></h3>
        <div class="imp-stats">
          ${stat(s.rows, 'Rows in file')}
          ${stat(s.ready, 'Ready to dispatch')}
          ${stat(s.units, 'Units to deduct')}
          ${stat(s.already, 'Already dispatched')}
          ${stat(s.errors, 'Rows with problems', s.errors ? 'bad' : '')}
          ${stat(s.duplicates, 'Repeated rows', s.duplicates ? 'warn' : '')}
        </div>
        ${s.errors ? '<p class="imp-note">Rows with problems are left out; the rest can still go. Fix them and upload the same file again — what was dispatched is skipped.</p>' : ''}
      </section>
      ${p.stock.length ? `<section class="dsec">
        <h3 class="dsec-title">Stock <span class="dsec-meta soft">${count(p.stock.length)} SKU${p.stock.length > 1 ? 's' : ''}</span></h3>
        <div class="imp-scroll"><table class="imp-errors"><thead><tr><th>SKU</th><th>Needed</th><th>Available</th><th>Short</th></tr></thead><tbody>
          ${p.stock.map((x) => `<tr><td class="mono">${esc(x.sku)}</td><td class="num">${count(x.needed)}</td><td class="num">${count(x.available)}</td><td class="num">${x.short ? `<b>${count(x.short)}</b>` : '—'}</td></tr>`).join('')}
        </tbody></table></div>
        ${p.stock.some((x) => x.short) ? '<p class="imp-note">When a SKU runs short, rows are served in file order: the later ones wait. Receive the stock in Inventory, then upload the file again.</p>' : ''}
      </section>` : ''}
      ${problems.length ? `<section class="dsec"><h3 class="dsec-title">Rows left out <span class="dsec-meta soft">${count(problems.length)}</span></h3>${bulkRowsTable(problems)}</section>` : ''}
      ${ready.length ? `<details class="dsec"><summary class="dsec-title" style="cursor:pointer">Ready to dispatch <span class="dsec-meta soft">${count(ready.length)}</span></summary>${bulkRowsTable(ready, { units: true })}</details>` : ''}
      ${already.length ? `<details class="dsec"><summary class="dsec-title" style="cursor:pointer">Already dispatched <span class="dsec-meta soft">${count(already.length)}, skipped</span></summary>${bulkRowsTable(already)}</details>` : ''}`;
    $('#bSubmit').disabled = !ready.length;
    $('#bSubmit').textContent = ready.length ? `Dispatch ${count(ready.length)} order${ready.length > 1 ? 's' : ''}` : 'Nothing to dispatch';
  } catch (err) {
    $('#bResult').innerHTML = '';
    bulkError(err.message);
  }
}

async function commitBulk() {
  if (!bulk.rows.length || bulk.busy) return;
  bulk.busy = true;
  $('#bSubmit').disabled = true;
  $('#bCancel').disabled = true;
  window.addEventListener('beforeunload', bulkLeaveGuard);
  const total = bulk.rows.length;
  const results = [];
  let stopped = null;
  try {
    for (let i = 0; i < total; i += BULK_CHUNK) {
      $('#bSaved').textContent = `Dispatching… ${count(i)} of ${count(total)}`;
      try {
        const r = await api('/api/orders/bulk-dispatch/commit', {
          method: 'POST',
          body: JSON.stringify({ filename: bulk.file?.name, channel: bulk.channel, rows: bulk.rows.slice(i, i + BULK_CHUNK).map(({ row, orderId, awb, courierId }) => ({ row, orderId, awb, courierId })) }),
        });
        results.push(...r.results);
      } catch (err) { stopped = { at: i, message: err.message }; break; }
    }
  } finally {
    bulk.busy = false;
    $('#bCancel').disabled = false;
    window.removeEventListener('beforeunload', bulkLeaveGuard);
  }
  const courierOf = new Map(bulk.rows.map((r) => [r.row, r.courier]));
  const withCourier = (list) => list.map((r) => ({ ...r, courier: courierOf.get(r.row) }));
  const sent = results.filter((r) => r.status === 'dispatched');
  const already = results.filter((r) => r.status === 'already');
  const failed = withCourier(results.filter((r) => r.status === 'error'));
  bulk.done = true;
  bulk.rows = [];
  $('#bResult').innerHTML = `
    <section class="dsec">
      <h3 class="dsec-title">${stopped ? 'Stopped' : 'Dispatched'} ${stopped || failed.length ? '' : `<span class="dsec-meta">${indicator('completed')}</span>`}</h3>
      <div class="imp-stats">
        ${stat(sent.length, 'Orders dispatched')}
        ${stat(sent.reduce((s, r) => s + (r.units || 0), 0), 'Units deducted')}
        ${stat(already.length, 'Already dispatched')}
        ${stat(failed.length, 'Not dispatched', failed.length ? 'bad' : '')}
      </div>
      ${stopped ? `<p class="imp-note"><b>Stopped after ${count(stopped.at)} of ${count(total)} rows:</b> ${esc(stopped.message)} The orders dispatched so far are saved. Upload the same file again to finish the rest; those already dispatched are skipped.</p>` : ''}
    </section>
    ${failed.length ? `<section class="dsec"><h3 class="dsec-title">Not dispatched <span class="dsec-meta soft">${count(failed.length)}</span></h3>
      <p class="imp-note" style="margin:0 0 4px">Nothing was changed for these orders.</p>${bulkRowsTable(failed)}</section>` : ''}`;
  $('#bSaved').textContent = '';
  $('#bSubmit').textContent = 'Done';
  $('#bSubmit').disabled = false;
  $('#bCancel').textContent = 'Close';
  load();
}

/* ------------------------------------------------------------------ Shopify button: sync new and changed orders */

const syncNote = (html, tone = '') => {
  const el = $('#shopifySync');
  el.className = `banner${tone ? ` ${tone}` : ''}`;
  el.innerHTML = html;
  el.hidden = !html;
};
/**
 * The Shopify button: 'idle' → Shopify; 'starting' → disabled while the start request is out; 'running' → a red
 * "Stop Shopify Sync" (one click asks the server to stop); 'stopping' → disabled until the current page finishes.
 */
const shopifyBusy = (on, mode = on ? 'running' : 'idle') => {
  const b = $('#shopifyOrders');
  const stop = mode === 'running' || mode === 'stopping';
  b.dataset.mode = mode;
  b.disabled = mode === 'starting' || mode === 'stopping';
  b.classList.toggle('danger', stop);
  b.setAttribute('aria-busy', on ? 'true' : 'false');
  b.title = stop ? 'Stop the Shopify sync after the current page' : 'Sync new and changed Shopify orders';
  b.querySelector('.shopify-mark').hidden = stop;
  $('#shopifyLabel').textContent = mode === 'running' ? 'Stop Shopify Sync' : mode === 'stopping' ? 'Stopping…' : mode === 'starting' ? 'Syncing…' : 'Shopify';
};
const duration = (ms) => (ms === null || ms === undefined ? '' : ms < 60000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60000)} min`);

/** Syncs orders changed since the last sync (the server refuses a second sync with 409) and follows it to the end. */
async function startShopifySync() {
  if ($('#shopifyOrders').disabled) return;
  shopifyBusy(true, 'starting');
  syncNote('Syncing new and changed Shopify orders…');
  try {
    await api('/api/orders/shopify/sync-updates', { method: 'POST' });
  } catch (err) {
    // Already running (another click, another admin, or the poll): follow that run instead.
    if (!(err.status === 409 && err.data?.syncRunning)) { shopifyBusy(false); syncNote(esc(err.message), 'error'); return; }
  }
  followShopifySync();
}

/** The red button: one stop request; the page in progress finishes, then the sync ends and the banner says so. */
async function stopShopifySync() {
  const b = $('#shopifyOrders');
  if (b.dataset.mode !== 'running' || b.disabled) return;
  shopifyBusy(true, 'stopping');
  syncNote('Stopping the Shopify sync after the current page…');
  // The run being stopped (from the last status): the server refuses a stop meant for a run that already ended.
  try { await api('/api/orders/shopify/sync/cancel', { method: 'POST', body: JSON.stringify({ runId: Number(b.dataset.runId) || null }) }); } catch (err) {
    // Nothing running any more (it just finished, or the stop was for an older run): show how it actually ended.
    if (err.status !== 409) { shopifyBusy(true); syncNote(esc(err.message), 'error'); return; }
  }
  // Keep "Stopping…" until the server reports an end; the status poll (and a cut-off run, at once) settles it.
  followShopifySync();
}
const onShopifyClick = () => ($('#shopifyOrders').dataset.mode === 'running' ? stopShopifySync() : startShopifySync());

/** "12 s ago" / "3 min ago" for the run's last heartbeat. */
const agoText = (iso) => { const ms = Date.now() - new Date(iso).getTime(); return !Number.isFinite(ms) ? '' : ms < 60000 ? `${Math.max(1, Math.round(ms / 1000))} s ago` : `${Math.round(ms / 60000)} min ago`; };
const istTime = (iso) => new Date(iso).toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).replace(/\//g, '-').replace(',', '');
// One status poll at a time: a stop click also asks, so the page never runs two polling loops.
let shopifyFollowing = false;
let shopifyTimer = null;
async function followShopifySync() {
  clearTimeout(shopifyTimer);
  if (shopifyFollowing) return;
  shopifyFollowing = true;
  let s;
  try { s = await api('/api/orders/shopify/sync-updates'); } catch (err) {
    shopifyFollowing = false;
    // A failed status request says nothing about the sync: keep the button as it was, say so, and ask again shortly.
    syncNote(`Could not check the Shopify sync (${esc(err.message)}). Checking again…`, 'error');
    shopifyTimer = setTimeout(followShopifySync, 5000);
    return;
  }
  shopifyFollowing = false;
  if (s.runId) $('#shopifyOrders').dataset.runId = s.runId;
  if (s.state === 'running') {
    shopifyBusy(true, s.stopping || $('#shopifyOrders').dataset.mode === 'stopping' ? 'stopping' : 'running');
    // Facts, not an animation: what was fetched, where it is (fetching, applying a page, waiting for Shopify's rate limit), and when it last moved.
    const doing = s.phase === 'waiting' ? 'waiting for Shopify’s rate limit' : s.phase === 'applying' ? 'saving a page' : 'fetching';
    const facts = `<span class="soft">${count(s.fetched || 0)} fetched so far${s.pages ? ` · ${count(s.pages)} page${s.pages === 1 ? '' : 's'} saved` : ''} · ${doing}${s.lastProgressAt ? ` · last progress ${esc(agoText(s.lastProgressAt))}` : ''}</span>`;
    syncNote(s.stopping ? `Stopping the Shopify sync after the current page… ${facts}`
      : `Syncing new and changed Shopify orders… ${facts}`);
    shopifyTimer = setTimeout(followShopifySync, 2500);
    return;
  }
  shopifyBusy(false);
  if (s.state === 'interrupted') {
    syncNote(`<b>Shopify sync interrupted</b> — no progress since ${esc(istTime(s.lastProgressAt))} IST, after ${count(s.fetched)} fetched (the server restarted or the run stopped responding). Orders saved before then are kept; nothing after that was marked as synced. Click Shopify to continue.`, 'error');
    load();
    return;
  }
  if (s.state === 'completed') {
    syncNote(`<b>Shopify ${s.mode === 'all' ? 'full-history sync' : 'orders up to date'}</b>${s.durationMs ? ` · ${esc(duration(s.durationMs))}` : ''}<div class="sync-facts">
      <span>${count(s.fetched)} fetched</span><span>${count(s.created)} new</span><span>${count(s.updated)} updated</span>
      <span>${count(s.conflicts)} conflict${s.conflicts === 1 ? '' : 's'}</span><span>${count(s.unmappedLines)} unmapped line${s.unmappedLines === 1 ? '' : 's'}</span>
      <span>BWA shipments: ${count(s.externalCreated)} created, ${count(s.externalUpdated)} updated</span></div>`, 'success');
    load();
  } else if (s.state === 'partial' && s.stopped) {
    syncNote(`<b>Shopify sync stopped</b><div class="sync-facts stop-facts"><span>${count(s.fetched)} fetched</span><span>${count(s.created)} new</span><span>${count(s.updated)} updated</span></div>Click Shopify to continue.`);
    load();
  } else if (s.state === 'failed' || s.state === 'partial') {
    syncNote(`<b>Shopify sync stopped</b> after ${count(s.fetched)} orders${s.failure ? ` — ${esc(s.failure)}` : ''}. Click Shopify again to continue from where it stopped.`, 'error');
    load();
  }
}

/* ------------------------------------------------------------------ Amazon button: sync new and changed orders */

const amazonNote = (html, tone = '') => {
  const el = $('#amazonSync');
  el.className = `banner${tone ? ` ${tone}` : ''}`;
  el.innerHTML = html;
  el.hidden = !html;
};
const amazonBusy = (on) => {
  const b = $('#amazonOrders');
  b.disabled = on;
  b.setAttribute('aria-busy', on ? 'true' : 'false');
  $('#amazonLabel').textContent = on ? 'Syncing…' : 'Amazon';
};
const amazonFacts = (s) => `<div class="sync-facts amazon-facts">
  <span>${count(s.fetched || 0)} fetched</span><span>${count(s.created || 0)} new</span><span>${count(s.updated || 0)} updated</span>
  <span>${count(s.conflicts || 0)} conflict${s.conflicts === 1 ? '' : 's'}</span><span>${count(s.unmappedLines || 0)} unmapped line${s.unmappedLines === 1 ? '' : 's'}</span>
  ${s.runs > 1 ? `<span>${count(s.runs)} runs</span>` : ''}${s.durationMs ? `<span>${esc(duration(s.durationMs))}</span>` : ''}</div>`;
let amazonFollowing = false;

/**
 * One click: the server continues an unfinished window or syncs orders changed since the last sync (it refuses a
 * second sync with 409). The page never sends a window; only the very first sync asks for a start date.
 */
async function startAmazonSync(initialSince = null) {
  if ($('#amazonOrders').disabled) return;
  amazonBusy(true);
  amazonNote('<b>Amazon Syncing…</b>');
  try {
    await api('/api/orders/amazon/sync', { method: 'POST', body: JSON.stringify(initialSince ? { initial_since: initialSince } : {}) });
  } catch (err) {
    if (err.status === 409 && err.data?.needsInitialSince) { amazonBusy(false); askAmazonStart(); return; }
    // Already running (another click or another admin): follow that sync instead.
    if (!(err.status === 409 && err.data?.syncRunning)) { amazonBusy(false); amazonNote(esc(err.message), 'error'); return; }
  }
  followAmazonSync();
}

/** The first sync only: Amazon has no checkpoint yet, so an admin picks how far back to start (up to 90 days). */
function askAmazonStart() {
  const today = new Date();
  const ymd = (d) => d.toISOString().slice(0, 10);
  amazonNote(`<b>First Amazon sync.</b> Import Amazon orders changed since:
    <span class="amazon-start"><input class="input" type="date" id="amazonSince" min="${ymd(new Date(today - 89 * 86400000))}" max="${ymd(today)}" value="${ymd(new Date(today - 7 * 86400000))}" />
    <button class="btn primary" id="amazonStartBtn" type="button">Start sync</button></span>
    <span class="soft">After this, Amazon always continues from its last sync.</span>`);
  $('#amazonStartBtn').addEventListener('click', () => {
    const v = $('#amazonSince').value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return;
    startAmazonSync(`${v}T00:00:00+05:30`);                     // the start of that IST day
  });
}

let amazonTimer = null;
async function followAmazonSync() {
  if (amazonFollowing) return;
  amazonFollowing = true;
  let s;
  try { s = await api('/api/orders/amazon/sync/status'); } catch (err) { amazonFollowing = false; amazonBusy(false); amazonNote(esc(err.message), 'error'); return; }
  amazonFollowing = false;
  if (s.state === 'running') {
    amazonBusy(true);
    // A chain past its first run is working through a large window, run by run (Amazon allows ~1 page per 3 minutes after a burst).
    amazonNote(`<b>${s.runs > 1 ? 'Amazon sync continuing…' : 'Amazon Syncing…'}</b> <span class="soft">${count(s.fetched || 0)} fetched so far</span>`);
    amazonTimer = setTimeout(followAmazonSync, 2500);
    return;
  }
  amazonBusy(false);
  if (s.state === 'completed') {
    amazonNote(`<b>Amazon orders up to date</b>${amazonFacts(s)}`, 'success');
    load();
  } else if (s.state === 'partial') {
    amazonNote(`<b>Amazon sync paused part-way</b> after ${count(s.fetched)} orders${s.throttled ? ' — Amazon asked us to slow down' : ''}. Click Amazon to continue from where it stopped.${amazonFacts(s)}`);
    load();
  } else if (s.state === 'failed' || s.state === 'interrupted') {
    const why = s.state === 'interrupted' ? 'it stopped making progress (the server restarted). Click Amazon to continue from where it stopped.' : s.throttled ? 'Amazon kept limiting requests. Wait a few minutes, then click Amazon to continue from where it stopped.'
      : `${esc(s.failure || 'The sync stopped')}${/[.!?]$/.test(s.failure || '') ? '' : '.'} Click Amazon to continue from where it stopped.`;
    amazonNote(`<b>Amazon sync stopped</b> — ${why}${amazonFacts(s)}`, 'error');
    load();
  }
}

function bind() {
  const ids = { status: 'fstatus', shipment: 'fshipment', courier: 'fcourier', invoice: 'finvoice', tracking: 'ftracking', from: 'ffrom', to: 'fto' };
  for (const [k, id] of Object.entries(ids)) {
    $(`#${id}`).addEventListener('change', (e) => {
      state.f[k] = e.target.value;
      e.target.classList.toggle('on', Boolean(e.target.value));
      writeUrl(); load();
    });
  }
  // Channel and destination options depend on the tab, so they are filled by renderTabs.
  $('#fchannel').addEventListener('change', (e) => {
    state.f.channel = e.target.value;
    state.f.destination = '';   // a destination belongs to one channel
    writeUrl(); load();
  });
  $('#fdest').addEventListener('change', (e) => { state.f.destination = e.target.value; writeUrl(); load(); });
  $('#filtersMore').addEventListener('click', () => syncMoreFilters({ toggle: true }));
  let t;
  $('#q').addEventListener('input', (e) => {
    clearTimeout(t);
    t = setTimeout(() => { state.f.q = e.target.value.trim(); writeUrl(); load(); }, 250);
  });
  $('#fclear').addEventListener('click', () => {
    for (const k of FILTER_KEYS) state.f[k] = '';
    fillFilters(); writeUrl(); load();
  });
  // A dispatch-type tab is a place you can go Back to, so it is a history entry.
  $('#channelTabs').addEventListener('click', (e) => {
    const b = e.target.closest('[data-type]');
    if (!b || b.dataset.type === state.type) return;
    navigate(typeUrl(b.dataset.type));
  });
  const rowOpen = (e) => {
    const edit = e.target.closest('[data-edit-ship]');
    if (edit) return openShipEdit(Number(edit.dataset.editShip));
    if (e.target.closest('a, .pick')) return;
    const r = e.target.closest('[data-id]');
    if (r) openOrder(Number(r.dataset.id));
  };
  for (const host of [$('#rows'), $('#clist')]) {
    host.addEventListener('change', (e) => {
      const box = e.target.closest('[data-pick]');
      if (box) togglePick(Number(box.dataset.pick), box.checked);
    });
  }
  $('#selClear').addEventListener('click', () => { state.sel.clear(); renderRows(); });
  $('#selShip').addEventListener('click', openShipNew);
  $('#sClose').addEventListener('click', closeShipNew);
  $('#sCancel').addEventListener('click', closeShipNew);
  $('#shipNewForm').addEventListener('submit', submitShipNew);
  $('#sOrders').addEventListener('click', (e) => {
    const b = e.target.closest('[data-unpick]');
    if (!b) return;
    state.sel.delete(Number(b.dataset.unpick));
    renderRows();
    if (state.sel.size) openShipNew(); else closeShipNew();
  });
  $('#rows').addEventListener('click', rowOpen);
  $('#clist').addEventListener('click', rowOpen);
  for (const host of [$('#rows'), $('#clist')]) {
    host.addEventListener('keydown', (e) => { if (e.key === 'Enter' || (e.key === ' ' && e.target.matches('[tabindex]'))) { if (e.key === ' ') e.preventDefault(); rowOpen(e); } });
  }
  $('#moreBtn').addEventListener('click', () => load({ append: true }));
  $('#refresh').addEventListener('click', () => { load(); if (state.openId) openOrder(state.openId); });
  $('#newShipment').addEventListener('click', openCreate);
  $('#importOrders').addEventListener('click', openImport);
  $('#iClose').addEventListener('click', closeImport);
  // One click: sync orders changed in Shopify since the last sync (no panel). Refresh above only reloads the list.
  $('#shopifyOrders').addEventListener('click', onShopifyClick);
  // One click: sync Amazon orders (no panel). Only the very first sync asks for a start date.
  $('#amazonOrders').addEventListener('click', () => startAmazonSync());
  $('#iCancel').addEventListener('click', closeImport);
  $('#iFile').addEventListener('change', (e) => { imp.file = e.target.files[0] || null; imp.done = false; previewImport(); });
  $('#iSubmit').addEventListener('click', () => (imp.done ? closeImport() : commitImport()));
  $('#bulkDispatch').addEventListener('click', openBulk);
  for (const b of $$('#exportMenu [data-export]')) b.addEventListener('click', () => downloadOrders(b.dataset.export));
  $('#bClose').addEventListener('click', closeBulk);
  $('#bCancel').addEventListener('click', closeBulk);
  $('#bTemplate').addEventListener('click', downloadBulkTemplate);
  $('#bFile').addEventListener('change', (e) => { bulk.file = e.target.files[0] || null; bulk.done = false; previewBulk(); });
  $('#bCourier').addEventListener('change', () => { if (bulk.file && !bulk.busy) { bulk.done = false; previewBulk(); } });
  $('#bChannel').addEventListener('change', () => { bulkChannelChanged(); if (bulk.file && !bulk.busy) { bulk.done = false; previewBulk(); } });
  $('#bSubmit').addEventListener('click', () => (bulk.done ? closeBulk() : commitBulk()));
  $('#cClose').addEventListener('click', closeCreate);
  $('#cCancel').addEventListener('click', closeCreate);
  $('#dClose').addEventListener('click', closeDrawer);
  $('#dPrev').addEventListener('click', () => stepOrder(-1));
  $('#dNext').addEventListener('click', () => stepOrder(1));
  $('#fClose').addEventListener('click', closeForm);
  $('#fCancel').addEventListener('click', closeForm);
  const closeTop = () => {
    if (!$('#shipDrawer').hidden) closeShipNew();
    else if (!$('#bulkDrawer').hidden) closeBulk();
    else if (!$('#importDrawer').hidden) closeImport();
    else if (!$('#createDrawer').hidden) closeCreate();
    else if (!$('#formDrawer').hidden) closeForm();
    else if (!$('#drawer').hidden) closeDrawer();
  };
  $('#drawerScrim').addEventListener('click', closeTop);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeTop(); }, { signal: pageSignal() });
  // J / K: next / previous order while the order drawer is open (never while typing in a field).
  document.addEventListener('keydown', (e) => {
    if ($('#drawer').hidden || e.ctrlKey || e.metaKey || e.altKey || e.target.closest('input, textarea, select, [contenteditable]')) return;
    if (e.key === 'j' || e.key === 'J') { e.preventDefault(); stepOrder(1); }
    if (e.key === 'k' || e.key === 'K') { e.preventDefault(); stepOrder(-1); }
  }, { signal: pageSignal() });
  onLeave(() => clearTimeout(t));
  // Same page, new query (a sidebar channel or queue link, Back/Forward):
  // refresh the list in place, keeping scroll, instead of reloading the page.
  onQueryChange(async () => {
    const wasOpen = state.openId;
    readUrl();
    fillFilters();
    const loading = load();
    if (state.openId && state.openId !== wasOpen) openOrder(state.openId);
    else if (!state.openId && !$('#drawer').hidden) closeDrawer();
    await loading;
  });
}

(async function init() {
  try {
    // The orders themselves do not depend on meta: request all three at once
    // rather than waiting for meta before asking for the orders.
    readUrl();
    const firstOrders = api(ordersUrl(false));
    firstOrders.catch(() => {});
    const [me, meta] = await Promise.all([api('/auth/me'), ordersMeta()]);
    state.meta = meta;
    state.me = me;
    setTimezone(meta.timezone);
    for (const el of $$('.tz-note')) el.textContent = meta.timezone === 'Asia/Kolkata' ? '(IST)' : `(${meta.timezone})`;
    initShell(me);
    // Shopify connection and sync are admin-only (the API enforces it too).
    $('#shopifyOrders').hidden = !me.isAdmin;
    // A sync already under way (started elsewhere, or before a reload): show it and follow it.
    if (me.isAdmin) api('/api/orders/shopify/sync-updates').then((st) => { if (st.state === 'running' || st.state === 'interrupted') followShopifySync(); }).catch(() => {});
    // Amazon sync is admin-only too (the API enforces it); follow one already running.
    $('#amazonOrders').hidden = !me.isAdmin;
    if (me.isAdmin) api('/api/orders/amazon/sync/status').then((st) => { if (st.state === 'running') followAmazonSync(); }).catch(() => {});
    fillFilters();
    bind();
    await load({ pending: firstOrders });
    if (state.openId) openOrder(state.openId);
  } catch (err) {
    $('#pageSub').textContent = '';
    $('#alerts').innerHTML = `<div class="alert">${icon('circle-alert')}<span>${esc(err.message)}</span></div>`;
    renderIcons();
  }
}());
