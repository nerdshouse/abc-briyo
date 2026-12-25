-- Automatic recovery link (lib/recovery-link.js). Additive only: new columns and an index.
-- The app applies the same statements on start (lib/db.js ensureSchema), so running this by hand is optional.
ALTER TABLE abandoned_carts ADD COLUMN IF NOT EXISTS recovery_superseded_by BIGINT;
ALTER TABLE abandoned_carts ADD COLUMN IF NOT EXISTS recovery_link_source TEXT;
ALTER TABLE abandoned_carts ADD COLUMN IF NOT EXISTS recovery_linked_at TIMESTAMPTZ;
ALTER TABLE abandoned_carts ADD COLUMN IF NOT EXISTS first_called_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS abandoned_carts_recovered_order_idx
  ON abandoned_carts (recovered_order_id) WHERE recovered_order_id IS NOT NULL;

-- first_called_at for carts worked before the column existed.
UPDATE abandoned_carts c SET first_called_at = e.at
  FROM (SELECT cart_id, min(at) AS at FROM cart_events
         WHERE kind = 'status' AND from_status = 'Not called' AND to_status IS DISTINCT FROM 'Not called'
         GROUP BY cart_id) e
 WHERE e.cart_id = c.id AND c.first_called_at IS NULL;
