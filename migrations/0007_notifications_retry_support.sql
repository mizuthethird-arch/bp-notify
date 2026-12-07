ALTER TABLE notifications
  MODIFY COLUMN status ENUM('queued', 'sent', 'failed', 'skipped') NOT NULL DEFAULT 'queued',
  ADD COLUMN variables JSON NULL;
