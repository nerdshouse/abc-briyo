-- An order from the same phone minutes before the cart (lib/recovery-link.js priorOrders). Additive only.
-- The app applies the same statements on start (lib/db.js ensureSchema), so running this by hand is optional.
ALTER TABLE abandoned_carts ADD COLUMN IF NOT EXISTS prior_order_id TEXT;
ALTER TABLE abandoned_carts ADD COLUMN IF NOT EXISTS prior_order_name TEXT;
ALTER TABLE abandoned_carts ADD COLUMN IF NOT EXISTS prior_order_at TIMESTAMPTZ;
