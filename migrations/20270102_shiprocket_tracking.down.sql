-- Reverses 20270102_shiprocket_tracking.up.sql. Deploy the previous app version first: ensureOrdersSchema re-adds these on start.
-- Shipments already moved to RTO or Delivered keep that status; only the courier details are dropped.
ALTER TABLE order_shipments DROP COLUMN IF EXISTS track_awb;
ALTER TABLE order_shipments DROP COLUMN IF EXISTS track_status_id;
ALTER TABLE order_shipments DROP COLUMN IF EXISTS track_status;
ALTER TABLE order_shipments DROP COLUMN IF EXISTS track_status_at;
ALTER TABLE order_shipments DROP COLUMN IF EXISTS ndr_attempts;
ALTER TABLE order_shipments DROP COLUMN IF EXISTS ndr_reason;
ALTER TABLE order_shipments DROP COLUMN IF EXISTS ndr_remark;
ALTER TABLE order_shipments DROP COLUMN IF EXISTS ndr_last_at;
ALTER TABLE order_shipments DROP COLUMN IF EXISTS rto_received_at;
