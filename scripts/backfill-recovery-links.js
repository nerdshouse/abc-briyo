import 'dotenv/config';
import { getPool, isMockMode } from '../lib/db.js';
import { phonesSince, relinkPhones, planForPhones, RECOVERED_STATUS } from '../lib/recovery-link.js';

/**
 * One-off backfill of the automatic recovery link (lib/recovery-link.js) for carts since a date.
 *
 *   node scripts/backfill-recovery-links.js --dry-run                      counts only, changes nothing
 *   node scripts/backfill-recovery-links.js --since=2026-11-01 --dry-run
 *   node scripts/backfill-recovery-links.js --apply                        write (refused on production without --production)
 *
 * --since         carts abandoned on or after this date, IST (default 2026-11-01)
 * --report-since  the counts printed are for carts on or after this date (default 2026-12-01)
 *
 * The dry run runs inside a READ ONLY transaction and never runs schema changes, so it is safe on a read-only role.
 * It prints counts only: no phone numbers or names.
 */
const args = process.argv.slice(2);
const opt = (k, d) => (args.find((a) => a.startsWith(`--${k}=`)) || '').split('=')[1] || d;
const DRY = args.includes('--dry-run') || !args.includes('--apply');
const SINCE = `${opt('since', '2026-11-01')}T00:00:00+05:30`;
const REPORT = `${opt('report-since', '2026-12-01')}T00:00:00+05:30`;

if (isMockMode()) { console.error('DATABASE_URL is not set.'); process.exit(1); }
if (args.includes('--dry-run') && args.includes('--apply')) { console.error('Choose --dry-run or --apply, not both.'); process.exit(1); }

const pool = getPool();
const client = await pool.connect();
try {
  if (DRY) await client.query('BEGIN TRANSACTION READ ONLY');
  else {
    const { rows } = await client.query('SELECT env FROM app_environment').catch(() => ({ rows: [] }));
    if (rows[0]?.env === 'production' && !args.includes('--production')) {
      console.error('This is the PRODUCTION database. Re-run with --production as well to write to it.');
      process.exit(1);
    }
  }
  const phones = await phonesSince(SINCE, client);
  const plan = await planForPhones(phones, { db: client, since: SINCE });
  const report = plan.filter((p) => new Date(p.cart.abandoned_at) >= new Date(REPORT));
  const { rows: [all] } = await client.query(
    `SELECT count(*)::int AS n, count(*) FILTER (WHERE status = $2)::int AS manual
       FROM abandoned_carts WHERE coalesce(abandoned_at, received_at) >= $1::timestamptz`, [REPORT, RECOVERED_STATUS]);
  const count = (rows, f) => rows.filter(f).length;
  const summary = {
    mode: DRY ? 'dry-run (nothing written)' : 'apply',
    carts_since_report_date: all.n,
    with_valid_phone: report.length,
    linked: count(report, (p) => p.linkedOrder),
    superseded: count(report, (p) => p.state === 'superseded'),
    marked_recovered: all.manual,
    marked_recovered_and_linked: count(report, (p) => p.cart.status === RECOVERED_STATUS && p.linkedOrder),
    flagged: count(report, (p) => p.flag),
    flagged_marked_no_order: count(report, (p) => p.cart.status === RECOVERED_STATUS && !p.linkedOrder),
    flagged_order_not_marked: count(report, (p) => p.cart.status !== RECOVERED_STATUS && p.linkedOrder),
    already_ordered: count(report, (p) => p.prior),
    already_ordered_leaving_to_call: count(plan, (p) => p.priorKind === 'alreadyOrdered' && p.cart.status === 'Not called'),
    changes_since_backfill_date: plan.reduce((acc, p) => { for (const k of [p.kind, p.priorKind]) if (k) acc[k] = (acc[k] || 0) + 1; return acc; }, {}),
  };
  // Carts marked Recovered with no usable phone cannot be linked: they are flagged too.
  const noPhone = all.manual - count(report, (p) => p.cart.status === RECOVERED_STATUS);
  if (noPhone > 0) { summary.flagged += noPhone; summary.flagged_marked_no_order += noPhone; }
  if (!DRY) {
    const r = await relinkPhones(phones, { db: client, since: SINCE });
    summary.written = r.changes;
  }
  console.log(`Report from ${REPORT.slice(0, 10)}; backfill from ${SINCE.slice(0, 10)}`);
  console.log(JSON.stringify(summary, null, 2));
  if (DRY) await client.query('ROLLBACK');
} catch (err) {
  if (DRY) await client.query('ROLLBACK').catch(() => {});
  console.error('Backfill failed:', err.message);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
