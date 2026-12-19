CREATE TABLE order_tracking (
  order_id VARCHAR(64) NOT NULL PRIMARY KEY,
  venue_id VARCHAR(64) NOT NULL,
  order_number INT NOT NULL,
  customer_id VARCHAR(64) NULL,
  tracking_token_hash CHAR(64) NULL,
  pickup_at DATETIME(3) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_order_tracking_customer (customer_id),
  KEY idx_order_tracking_created (created_at)
);

CREATE TABLE push_subscriptions (
  id CHAR(36) NOT NULL PRIMARY KEY,
  venue_id VARCHAR(64) NOT NULL,
  kind ENUM('guest', 'customer', 'staff') NOT NULL,
  scope VARCHAR(64) NOT NULL,
  locale ENUM('es', 'gl') NOT NULL DEFAULT 'es',
  endpoint VARCHAR(2048) NOT NULL,
  endpoint_hash CHAR(64) NOT NULL,
  p256dh VARCHAR(128) NOT NULL,
  auth VARCHAR(64) NOT NULL,
  expires_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_push_device (endpoint_hash, kind, scope),
  KEY idx_push_scope (kind, scope),
  KEY idx_push_expires (expires_at)
);
