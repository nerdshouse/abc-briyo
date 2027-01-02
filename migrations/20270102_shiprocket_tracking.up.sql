-- What Shiprocket says about a parcel: status, failed attempts, reason, RTO (lib/courier-tracking.js). Additive only.
-- The app applies the same statements on start (lib/orders.js ensureOrdersSchema), so running this by hand is optional.
ALTER TABLE order_shipments ADD COLUMN IF NOT EXISTS track_awb TEXT;
ALTER TABLE order_shipments ADD COLUMN IF NOT EXISTS track_status_id INTEGER;
ALTER TABLE order_shipments ADD COLUMN IF NOT EXISTS track_status TEXT;
ALTER TABLE order_shipments ADD COLUMN IF NOT EXISTS track_status_at TIMESTAMPTZ;
ALTER TABLE order_shipments ADD COLUMN IF NOT EXISTS ndr_attempts INTEGER;
ALTER TABLE order_shipments ADD COLUMN IF NOT EXISTS ndr_reason TEXT;
ALTER TABLE order_shipments ADD COLUMN IF NOT EXISTS ndr_remark TEXT;
ALTER TABLE order_shipments ADD COLUMN IF NOT EXISTS ndr_last_at TIMESTAMPTZ;
ALTER TABLE order_shipments ADD COLUMN IF NOT EXISTS rto_received_at TIMESTAMPTZ;
