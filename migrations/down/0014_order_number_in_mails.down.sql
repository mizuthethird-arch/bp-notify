UPDATE notification_templates SET body = REPLACE(body, '#{{orderNumber}}', '{{orderId}}')
WHERE `key` IN ('order_ready', 'order_cancelled') AND channel = 'email';
