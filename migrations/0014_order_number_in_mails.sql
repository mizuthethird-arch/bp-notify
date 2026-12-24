UPDATE notification_templates SET body = REPLACE(body, '{{orderId}}', '#{{orderNumber}}')
WHERE `key` IN ('order_ready', 'order_cancelled') AND channel = 'email';
UPDATE notifications n JOIN order_tracking t ON t.order_id = JSON_UNQUOTE(JSON_EXTRACT(n.variables, '$.orderId'))
SET n.variables = JSON_SET(n.variables, '$.orderNumber', CAST(t.order_number AS CHAR))
WHERE n.template IN ('order_ready', 'order_cancelled') AND n.channel = 'email' AND n.status = 'queued';
