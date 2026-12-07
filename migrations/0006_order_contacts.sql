CREATE TABLE order_contacts (
  order_id VARCHAR(64) NOT NULL PRIMARY KEY,
  venue_id VARCHAR(64) NOT NULL,
  email VARCHAR(320) NOT NULL,
  customer_id VARCHAR(64) NULL,
  locale ENUM('es', 'gl') NOT NULL DEFAULT 'es',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_order_contacts_customer (customer_id),
  KEY idx_order_contacts_created (created_at)
);
