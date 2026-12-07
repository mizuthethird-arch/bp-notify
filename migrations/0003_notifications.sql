CREATE TABLE notifications (
  id CHAR(36) NOT NULL PRIMARY KEY,
  venue_id VARCHAR(64) NOT NULL,
  customer_id VARCHAR(64) NULL,
  recipient_hash CHAR(64) NOT NULL,
  phone_last3 CHAR(3) NULL,
  channel ENUM('email', 'push', 'sms', 'whatsapp') NOT NULL,
  template VARCHAR(100) NOT NULL,
  locale ENUM('es', 'gl') NOT NULL DEFAULT 'es',
  status ENUM('queued', 'sent', 'failed') NOT NULL DEFAULT 'queued',
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  next_retry_at DATETIME(3) NULL,
  provider_id VARCHAR(255) NULL,
  last_error VARCHAR(500) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY idx_notifications_retry (status, next_retry_at),
  KEY idx_notifications_customer (customer_id)
);
