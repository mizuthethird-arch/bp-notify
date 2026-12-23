DELETE FROM notification_templates WHERE channel IN ('whatsapp', 'sms') OR `key` = 'review_request';
DROP TABLE whatsapp_opt_ins;
UPDATE notifications SET status = 'sent' WHERE status = 'delivered';
ALTER TABLE notifications
  DROP KEY idx_notifications_provider,
  MODIFY COLUMN status ENUM('queued', 'sent', 'failed', 'skipped') NOT NULL DEFAULT 'queued';
DELETE FROM order_contacts WHERE email IS NULL;
ALTER TABLE order_contacts
  DROP COLUMN phone,
  MODIFY COLUMN email VARCHAR(320) NOT NULL;
