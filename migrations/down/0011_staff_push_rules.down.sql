DROP TABLE alert_quiet_hours;

ALTER TABLE push_subscriptions
  DROP KEY idx_push_staff_id,
  DROP KEY idx_push_staff,
  DROP COLUMN staff_role,
  DROP COLUMN staff_id;

ALTER TABLE order_tracking
  DROP COLUMN late_pushed_at;

DELETE FROM staff_alert_rules WHERE event IN ('print.failed', 'customer.erasure_requested');

ALTER TABLE staff_alert_rules
  MODIFY event ENUM('order.created', 'order.late', 'stock.low') NOT NULL;
