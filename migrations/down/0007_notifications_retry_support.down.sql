ALTER TABLE notifications
  DROP COLUMN variables,
  MODIFY COLUMN status ENUM('queued', 'sent', 'failed') NOT NULL DEFAULT 'queued';
