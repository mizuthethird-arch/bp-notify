ALTER TABLE staff_alert_rules
  MODIFY event ENUM('order.created', 'order.late', 'stock.low', 'print.failed', 'customer.erasure_requested') NOT NULL;

ALTER TABLE order_tracking
  ADD COLUMN late_pushed_at DATETIME(3) NULL;

ALTER TABLE push_subscriptions
  ADD COLUMN staff_id VARCHAR(64) NULL,
  ADD COLUMN staff_role VARCHAR(40) NULL,
  ADD KEY idx_push_staff (venue_id, kind, staff_role),
  ADD KEY idx_push_staff_id (staff_id);

CREATE TABLE alert_quiet_hours (
  venue_id VARCHAR(64) NOT NULL PRIMARY KEY,
  from_time CHAR(5) NOT NULL,
  to_time CHAR(5) NOT NULL
);
