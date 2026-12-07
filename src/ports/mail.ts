/** Outgoing email message passed to the mail provider port. */
export interface MailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
}

/** Result returned by a mail provider after accepting a message. */
export interface MailSendResult {
  providerId: string;
}

/** Port for sending email notifications (Mailpit in dev, real SMTP/SES in prod). */
export interface MailSender {
  send(message: MailMessage): Promise<MailSendResult>;
}
