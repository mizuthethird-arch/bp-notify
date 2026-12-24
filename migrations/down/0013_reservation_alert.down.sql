DELETE FROM staff_alert_rules WHERE event = 'reservation.created';

ALTER TABLE staff_alert_rules
  MODIFY event ENUM('order.created', 'order.late', 'stock.low', 'print.failed', 'customer.erasure_requested') NOT NULL;
