ALTER TABLE order_contacts
  MODIFY COLUMN email VARCHAR(320) NULL,
  ADD COLUMN phone VARCHAR(20) NULL;

ALTER TABLE notifications
  MODIFY COLUMN status ENUM('queued', 'sent', 'failed', 'skipped', 'delivered') NOT NULL DEFAULT 'queued',
  ADD KEY idx_notifications_provider (provider_id);

CREATE TABLE whatsapp_opt_ins (
  phone_hash CHAR(64) NOT NULL PRIMARY KEY,
  opted_in_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
);

INSERT INTO notification_templates (`key`, channel, locale, subject, body) VALUES
  ('order_confirmed', 'whatsapp', 'es', '', 'Bar Praza: pedido {{orderNumber}} confirmado para las {{pickupTime}}. Te avisamos aquí cuando esté listo. Escribe BAJA si no quieres más mensajes.'),
  ('order_confirmed', 'whatsapp', 'gl', '', 'Bar Praza: pedido {{orderNumber}} confirmado para as {{pickupTime}}. Avisámoste aquí cando estea listo. Escribe BAIXA se non queres máis mensaxes.'),
  ('order_ready', 'whatsapp', 'es', '', 'Bar Praza: tu pedido {{orderNumber}} está listo. Ya puedes recogerlo.'),
  ('order_ready', 'whatsapp', 'gl', '', 'Bar Praza: o teu pedido {{orderNumber}} está listo. Xa podes recollelo.'),
  ('order_ready', 'sms', 'es', '', 'Bar Praza: tu pedido {{orderNumber}} ya se puede recoger.'),
  ('order_ready', 'sms', 'gl', '', 'Bar Praza: o teu pedido {{orderNumber}} xa se pode recoller.'),
  ('review_request', 'email', 'es', '¿Nos dejas una reseña?', '<p>Gracias por tu valoración. Si quieres, cuéntalo también en Google: <a href="{{reviewUrl}}">{{reviewUrl}}</a></p><p>Recibes este correo porque aceptaste nuestras comunicaciones. Puedes cambiarlo en tu cuenta.</p>'),
  ('review_request', 'email', 'gl', 'Déixasnos unha recensión?', '<p>Grazas pola túa valoración. Se queres, cóntao tamén en Google: <a href="{{reviewUrl}}">{{reviewUrl}}</a></p><p>Recibes este correo porque aceptaches as nosas comunicacións. Podes cambialo na túa conta.</p>');
