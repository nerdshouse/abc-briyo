import 'dotenv/config';
import { ensureSchema, getPool, isMockMode } from '../lib/db.js';
import { ensureOrdersSchema, inTransaction } from '../lib/orders.js';
import { ensureInventorySchema } from '../lib/inventory.js';
import { followShopifyCancellations } from '../lib/shopify-orders.js';

/**
 * One-off catch-up for website orders Shopify cancelled before the sync followed cancellations
 * (lib/shopify-orders.js followShopifyCancellations). The sync only sees an order again when Shopify changes it,
 * so orders cancelled earlier stay open until this runs once.
 *
 *   node scripts/follow-shopify-cancellations.js                         dry run: lists what would be cancelled / flagged
 *   node scripts/follow-shopify-cancellations.js --apply                 write (refused on production without --production)
 *   node scripts/follow-shopify-cancellations.js --apply --production    write to production
 *
 * Not dispatched (Not ready / Packed) → order and parcel cancelled, reserved stock released, "cancelled in Shopify".
 * Dispatched or later → left open, one conflict recorded, listed under Orders → "Courier updates to check".
 */
const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const PRODUCTION_OK = args.includes('--production');
const ACTOR = 'Briyo OS (Shopify cancellation catch-up)';

if (isMockMode()) { console.error('DATABASE_URL is not set.'); process.exit(1); }
await ensureSchema();
await ensureOrdersSchema();
await ensureInventorySchema();
if (APPLY) {
  const { rows } = await getPool().query('SELECT env FROM app_environment');
  if (rows[0]?.env === 'production' && !PRODUCTION_OK) {
    console.error('This is the PRODUCTION database. Re-run with --production as well to write to it.');
    process.exit(1);
  }
}
console.log(APPLY ? 'APPLYING\n' : 'DRY RUN — nothing will be written (use --apply)\n');
const r = APPLY
  ? await inTransaction((client) => followShopifyCancellations(client, { actor: ACTOR }))
  : await followShopifyCancellations(getPool(), { actor: ACTOR, dryRun: true });
console.log(`${APPLY ? 'Cancelled' : 'Would cancel'} ${r.cancelled.length} order(s):`);
for (const c of r.cancelled) {
  console.log(`  ${c.name}  shipments ${c.shipments.map((s) => `${s.id} (${s.from}${s.tracking_id ? `, AWB ${s.tracking_id}` : ''})`).join(', ') || 'none'}${APPLY ? `  reservations released ${c.released}` : ''}`);
}
console.log(`\nLeft open for a person (${r.flagged.length}):`);
for (const f of r.flagged) console.log(`  ${f.name}  ${f.kind}`);
await getPool().end();
