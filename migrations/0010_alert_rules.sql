ALTER TABLE order_tracking
  ADD COLUMN status VARCHAR(20) NOT NULL DEFAULT 'new',
  ADD COLUMN late_alerted_at DATETIME(3) NULL,
  ADD KEY idx_order_tracking_late (venue_id, status, late_alerted_at, created_at);

CREATE TABLE staff_alert_rules (
  id CHAR(36) NOT NULL PRIMARY KEY,
  venue_id VARCHAR(64) NOT NULL,
  event ENUM('order.created', 'order.late', 'stock.low') NOT NULL,
  channel ENUM('sound', 'push') NOT NULL,
  threshold_min INT NOT NULL DEFAULT 0,
  roles JSON NOT NULL,
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_alert_rule (venue_id, event, channel)
);
