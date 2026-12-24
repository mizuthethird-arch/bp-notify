ALTER TABLE staff_alert_rules
  MODIFY event ENUM('order.created', 'order.late', 'stock.low', 'print.failed', 'customer.erasure_requested', 'reservation.created') NOT NULL;
