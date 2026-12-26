import { test } from 'node:test';
import assert from 'node:assert/strict';
import { last10, linkCartsToOrders, checkFlag, priorOrders } from '../lib/recovery-link.js';

const H = 3600000;
const T0 = new Date('2026-12-10T10:00:00+05:30').getTime();
const at = (hours) => new Date(T0 + hours * H).toISOString();
const cart = (id, hours, phone = '9876543210') => ({ id, phone, abandoned_at: at(hours) });
const order = (id, hours, phones = ['9876543210'], extra = {}) => ({ id, name: `#${id}`, created_at: at(hours), cancelled: false, phones, ...extra });

test('phone normalisation keeps the last 10 digits', () => {
  assert.equal(last10('+91 98765 43210'), '9876543210');
  assert.equal(last10('+91-98765-43210'), '9876543210');
  assert.equal(last10('919876543210'), '9876543210');
  assert.equal(last10('09876543210'), '9876543210');
  assert.equal(last10('9876543210'), '9876543210');
  assert.equal(last10('12345'), null);
  assert.equal(last10(null), null);
});

test('same phone, order before the cart: not a match', () => {
  const r = linkCartsToOrders([cart(1, 0)], [order(100, -1)]);
  assert.equal(r.get('1').state, null);
});

test('order 8 days later: not a match', () => {
  const r = linkCartsToOrders([cart(1, 0)], [order(100, 8 * 24)]);
  assert.equal(r.get('1').state, null);
});

test('order 6 days later, and at the same moment: a match', () => {
  assert.equal(linkCartsToOrders([cart(1, 0)], [order(100, 6 * 24)]).get('1').state, 'linked');
  assert.equal(linkCartsToOrders([cart(1, 0)], [order(100, 0)]).get('1').state, 'linked');
});

test('cancelled order: not a match', () => {
  const r = linkCartsToOrders([cart(1, 0)], [order(100, 2, undefined, { cancelled: true })]);
  assert.equal(r.get('1').state, null);
});

test('two carts and one order: links the latest cart, the older one is superseded', () => {
  const r = linkCartsToOrders([cart(1, 0), cart(2, 5)], [order(100, 6)]);
  assert.equal(r.get('2').state, 'linked');
  assert.equal(r.get('2').order.id, 100);
  assert.equal(r.get('1').state, 'superseded');
  assert.equal(r.get('1').by, 2);
});

test('a cart after the order is not linked to it', () => {
  const r = linkCartsToOrders([cart(1, 0), cart(2, 10)], [order(100, 6)]);
  assert.equal(r.get('1').state, 'linked');
  assert.equal(r.get('2').state, null);
});

test('+91 vs 10-digit numbers: match', () => {
  const r = linkCartsToOrders([cart(1, 0, '+91 98765-43210')], [order(100, 3, ['9876543210'])]);
  assert.equal(r.get('1').state, 'linked');
  const r2 = linkCartsToOrders([cart(1, 0, '9876543210')], [order(100, 3, [null, '+919876543210'])]);
  assert.equal(r2.get('1').state, 'linked');
});

test('matches on any order phone (shipping or billing)', () => {
  const r = linkCartsToOrders([cart(1, 0)], [order(100, 3, ['9000000000', null, '+91 98765 43210'])]);
  assert.equal(r.get('1').state, 'linked');
});

test('the earliest order wins; a second order does not move the link', () => {
  const r = linkCartsToOrders([cart(1, 0)], [order(101, 30), order(100, 3)]);
  assert.equal(r.get('1').order.id, 100);
});

test('two orders, two carts: each order takes the latest cart before it', () => {
  const r = linkCartsToOrders([cart(1, 0), cart(2, 48)], [order(100, 2), order(101, 50)]);
  assert.equal(r.get('1').order.id, 100);
  assert.equal(r.get('2').order.id, 101);
});

test('Check flag: the two disagreements only', () => {
  assert.ok(checkFlag({ status: 'Called – Recovered', recovered_order_id: null }));
  assert.ok(checkFlag({ status: 'Called – No answer', recovered_order_id: '123' }));
  assert.equal(checkFlag({ status: 'Called – Recovered', recovered_order_id: '123' }), null);
  assert.equal(checkFlag({ status: 'Not called', recovered_order_id: null }), null);
});

test('already ordered: an order 1 to 15 minutes before the cart, latest first', () => {
  const m = 1 / 60;
  const pick = (orders) => priorOrders([cart(1, 0, '+91 98765 43210')], orders).get('1')?.id ?? null;
  assert.equal(pick([order(100, -1 * m)]), 100);
  assert.equal(pick([order(100, -15 * m)]), 100);
  assert.equal(pick([order(100, -16 * m)]), null);
  assert.equal(pick([order(100, 0)]), null);          // at the same moment it is a recovery link, not a prior order
  assert.equal(pick([order(100, 1 * m)]), null);
  assert.equal(pick([order(100, -2 * m, undefined, { cancelled: true })]), null);
  assert.equal(pick([order(100, -2 * m, ['9000000000'])]), null);
  assert.equal(pick([order(100, -9 * m), order(101, -2 * m)]), 101);
});

test('Check flag: Already ordered agrees with an order, Bought elsewhere does not', () => {
  assert.equal(checkFlag({ status: 'Called – Already ordered', recovered_order_id: '1' }), null);
  assert.equal(checkFlag({ status: 'Called – Already ordered', recovered_order_id: null }), null);
  assert.equal(checkFlag({ status: 'Called – Bought elsewhere', recovered_order_id: null }), null);
  assert.ok(checkFlag({ status: 'Called – Bought elsewhere', recovered_order_id: '1' }));
});
