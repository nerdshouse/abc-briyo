import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createShiprocketClient } from '../lib/shiprocket.js';
import { readTracking, nextStatus, plainReason, istToIso } from '../lib/courier-tracking.js';

const scan = (date, activity, id, label) => ({ date, activity, 'sr-status': id, 'sr-status-label': label });
const td = (status, scans, head = {}) => ({ track_status: 1, shipment_status: status, shipment_track: [{ current_status: 'x', ...head }], shipment_track_activities: scans });
const failed = (date, activity) => scan(date, activity, '21', 'UNDELIVERED');

test('times are IST', () => {
  assert.equal(istToIso('2026-12-21 10:22:00'), '2026-12-21T04:52:00.000Z');
  assert.equal(istToIso('NA'), null);
  assert.equal(istToIso(null), null);
});

test('failed attempts are counted in days, and an OTP scan is never the reason', () => {
  const t = readTracking(td(21, [
    failed('2026-12-31 16:25:00', 'CONSIGNEE REFUSED TO ACCEPT'), failed('2026-12-31 16:24:00', 'OTP Validation Successful'),
    failed('2026-12-30 16:40:00', 'CONSIGNEE NOT AVAILABLE;CANT DELIVER'), scan('2026-12-30 09:00:00', 'SHIPMENT OUTSCAN', '17', 'OUT FOR DELIVERY')]));
  assert.equal(t.ndr_attempts, 2);
  assert.equal(t.ndr_reason, 'Customer refused or cancelled');
  assert.equal(t.ndr_remark, 'CONSIGNEE REFUSED TO ACCEPT');
  assert.equal(t.ndr_last_at, '2026-12-31T10:55:00.000Z');
});

test('the latest scan wins whatever order they arrive in', () => {
  const t = readTracking(td(21, [failed('2026-12-29 10:00:00', 'Pending - Consignee Unavailable'), failed('2026-12-30 10:00:00', 'COLLECTABLE AMOUNT NOT READY')]));
  assert.equal(t.ndr_reason, 'Cash not ready');
});

test('"not attempted" is a reason, not an attempt', () => {
  const t = readTracking(td(21, [failed('2026-12-31 20:00:00', 'Pending - Not attempted')]));
  assert.equal(t.ndr_attempts, 0);
  assert.equal(t.ndr_reason, 'Courier did not attempt');
});

test('RTO delivered: back at our warehouse, at the courier\'s time', () => {
  const scans = [scan('2026-12-24 11:47:05', 'RTO - RETURN Accepted', '10', 'RTO DELIVERED'), failed('2026-12-09 12:00:00', 'Pending - Consignee Unavailable')];
  assert.equal(readTracking(td(10, scans, { rto_delivered_date: '2026-12-24 11:47:05' })).rto_received_at, '2026-12-24T06:17:05.000Z');
  assert.equal(readTracking(td(10, scans, { rto_delivered_date: 'NA' })).rto_received_at, '2026-12-24T06:17:05.000Z');
  assert.equal(readTracking(td(46, scans)).rto_received_at, null);
});

test('nothing usable in the answer changes nothing', () => {
  for (const x of [undefined, {}, { track_status: 0, error: 'no shipment' }, { shipment_status: 0 }]) assert.equal(readTracking(x), null);
  assert.equal(readTracking({ shipment_status: 999, shipment_track: [{ current_status: 'Something New' }] }).track_status, 'Something New');
});

test('plain reasons', () => {
  for (const [raw, want] of [['Pending - Code verified cancellation', 'Customer refused or cancelled'], ['ORDER CANCELLED BY CONSIGNEE ? OTP NOT SHARED', 'Customer refused or cancelled'],
    ['ADDRESS INCOMPLETE/ INCORRECT', 'Address problem'], ['NO SUCH CO./CNEE AT GIVEN ADDRESS', 'Address problem'], ['DELIVERY AREA NOT ACCESSIBLE; CNEE NOT REACHABLE', 'Area not covered'],
    ['NEED DEPT NAME/EXTN.NO; CNEE NOT REACHABLE', 'Customer not available'], ['RESIDENCE CLOSED; UNABLE TO DELIVER', 'Customer not available'],
    ['Pending - Delivery Rescheduled by Customer 2027-01-03 00:00:00.000', 'Customer asked for another day'], ['Pending - Consignee to collect from branch', 'Customer will collect from the branch'],
    ['TIME CONSTRAINT;UNABLE TO DELIVER', 'Courier ran out of time'], ['VEHICLE BREAKDOWN', 'Vehicle breakdown'], ['', null]]) assert.equal(plainReason(raw), want, raw);
});

test('status moves forward only; a person\'s Delivery failed moves to RTO only', () => {
  assert.equal(nextStatus(17, 'in_transit'), 'out_for_delivery');
  assert.equal(nextStatus(18, 'out_for_delivery'), null);
  assert.equal(nextStatus(21, 'packed'), 'in_transit');
  assert.equal(nextStatus(21, 'out_for_delivery'), null);
  assert.equal(nextStatus(7, 'in_transit'), 'delivered');
  assert.equal(nextStatus(7, 'delivery_failed'), null);
  assert.equal(nextStatus(46, 'delivery_failed'), 'rto');
  for (const held of ['delivered', 'rto', 'cancelled']) assert.equal(nextStatus(10, held), null);
  for (const nothing of [1, 3, 8, 12, 74, 76]) assert.equal(nextStatus(nothing, 'in_transit'), null);
});

const answer = (status, body, headers = {}) => ({ ok: status < 400, status, headers: { get: (k) => headers[k] ?? null }, text: async () => (body === null ? '' : JSON.stringify(body)) });
const fake = (replies) => {
  const calls = [];
  const waits = [];
  const client = createShiprocketClient({ email: 'api@example.test', password: 'pw-secret', wait: async (ms) => { waits.push(ms); },
    transport: async (url, init) => { calls.push([new URL(url).pathname.replace('/v1/external', ''), JSON.parse(init.body), init.headers.Authorization]); return replies.shift(); } });
  return { client, calls, waits };
};

test('signs in once, and again only after a 401', async () => {
  const ok = answer(200, { A1: { tracking_data: { shipment_status: 21 } } });
  const { client, calls } = fake([answer(200, { token: 't1' }), ok, ok, answer(401, { message: 'Token has expired' }), answer(200, { token: 't2' }), ok]);
  assert.equal((await client.trackAwbs(['A1', 'NOPE'])).size, 1);
  await client.trackAwbs(['A1']);
  await client.trackAwbs(['A1']);
  assert.deepEqual(calls.map((c) => c[0]), ['/auth/login', '/courier/track/awbs', '/courier/track/awbs', '/courier/track/awbs', '/auth/login', '/courier/track/awbs']);
  assert.equal(calls.at(-1)[2], 'Bearer t2');
  assert.deepEqual(calls[1][1], { awbs: ['A1', 'NOPE'] });
});

test('429 waits as told, or a minute; a wrong password is not retried and never shown', async () => {
  const a = fake([answer(200, { token: 't' }), answer(429, null), answer(429, null, { 'retry-after': '20' }), answer(200, {})]);
  assert.equal((await a.client.trackAwbs(['A1'])).size, 0);
  assert.deepEqual(a.waits, [60000, 20000]);
  const b = fake([answer(400, { message: 'Invalid email and password combination' })]);
  await assert.rejects(b.client.trackAwbs(['A1']), (e) => /Invalid email/.test(e.message) && !/pw-secret/.test(e.message));
  assert.equal(b.calls.length, 1);
});
