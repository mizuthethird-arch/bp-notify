CREATE TABLE notification_templates (
  `key` VARCHAR(100) NOT NULL,
  channel ENUM('email', 'push', 'sms', 'whatsapp') NOT NULL,
  locale ENUM('es', 'gl') NOT NULL,
  subject VARCHAR(255) NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (`key`, channel, locale)
);

INSERT INTO notification_templates (`key`, channel, locale, subject, body) VALUES
  ('order_confirmed', 'email', 'es', 'Pedido #{{orderNumber}} confirmado', '<p>Tu pedido #{{orderNumber}} está confirmado para recoger a las {{pickupAt}}. Total: {{totalEur}} EUR.</p>'),
  ('order_confirmed', 'email', 'gl', 'Pedido #{{orderNumber}} confirmado', '<p>O teu pedido #{{orderNumber}} está confirmado para recoller ás {{pickupAt}}. Total: {{totalEur}} EUR.</p>'),
  ('order_ready', 'email', 'es', 'Tu pedido está listo para recoger', '<p>Tu pedido {{orderId}} ya está listo en Bar Praza.</p>'),
  ('order_ready', 'email', 'gl', 'O teu pedido está listo para recoller', '<p>O teu pedido {{orderId}} xa está listo en Bar Praza.</p>'),
  ('order_cancelled', 'email', 'es', 'Pedido cancelado', '<p>Tu pedido {{orderId}} ha sido cancelado. Motivo: {{reason}}</p>'),
  ('order_cancelled', 'email', 'gl', 'Pedido cancelado', '<p>O teu pedido {{orderId}} foi cancelado. Motivo: {{reason}}</p>'),
  ('data_export', 'email', 'es', 'Tu exportación de datos', '<p>Tu exportación de datos personales está disponible aquí: {{exportUrl}}</p>'),
  ('data_export', 'email', 'gl', 'A túa exportación de datos', '<p>A túa exportación de datos persoais está dispoñible aquí: {{exportUrl}}</p>'),
  ('staff_invited', 'email', 'es', 'Invitación al equipo de Bar Praza', '<p>Has sido invitado al equipo de Bar Praza. Tu invitación caduca el {{expiresAt}}.</p>'),
  ('staff_invited', 'email', 'gl', 'Invitación ao equipo de Bar Praza', '<p>Foches convidado ao equipo de Bar Praza. A túa invitación caduca o {{expiresAt}}.</p>');
