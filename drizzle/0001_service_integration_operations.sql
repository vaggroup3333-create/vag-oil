-- Apply only to an explicitly selected isolated test database first.
-- No existing ledger data, stock, sales, payments, or customer records are modified.
CREATE TABLE IF NOT EXISTS service_integration_operations (
  ledger_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  scope TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  sale_id TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (operation_id)
);
