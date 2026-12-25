-- Reverses 20261220_auto_recovery_link.up.sql. Only the objects that migration added.
-- recovered_order_id, recovered_order_name and recovered_at existed before and are kept.
-- Deploy the previous app version first: lib/db.js ensureSchema re-adds these columns on start.
-- Links written by the automatic rule go too (they were all empty before it); any other link is left alone.
UPDATE abandoned_carts SET recovered_order_id = NULL, recovered_order_name = NULL, recovered_at = NULL
 WHERE recovery_link_source = 'shopify_order';
DROP INDEX IF EXISTS abandoned_carts_recovered_order_idx;
ALTER TABLE abandoned_carts DROP COLUMN IF EXISTS first_called_at;
ALTER TABLE abandoned_carts DROP COLUMN IF EXISTS recovery_linked_at;
ALTER TABLE abandoned_carts DROP COLUMN IF EXISTS recovery_link_source;
ALTER TABLE abandoned_carts DROP COLUMN IF EXISTS recovery_superseded_by;
