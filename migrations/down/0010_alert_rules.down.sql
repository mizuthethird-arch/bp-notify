DROP TABLE staff_alert_rules;

ALTER TABLE order_tracking
  DROP KEY idx_order_tracking_late,
  DROP COLUMN late_alerted_at,
  DROP COLUMN status;
