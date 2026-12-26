-- Reverses 20261226_already_ordered.up.sql. Deploy the previous app version first: ensureSchema re-adds these on start.
-- Carts saved as "Already ordered" or "Bought elsewhere" keep that status; the previous version shows it as plain text.
ALTER TABLE abandoned_carts DROP COLUMN IF EXISTS prior_order_at;
ALTER TABLE abandoned_carts DROP COLUMN IF EXISTS prior_order_name;
ALTER TABLE abandoned_carts DROP COLUMN IF EXISTS prior_order_id;
