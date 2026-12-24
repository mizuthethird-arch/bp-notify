/** An image inside the mail, which its HTML shows with `cid:<cid>`. */
export interface InlineImage {
  cid: string;
  filename: string;
  contentType: string;
  base64: string;
}

/** Outgoing email message passed to the mail provider port. */
export interface MailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  images?: InlineImage[];
}

/** Result returned by a mail provider after accepting a message. */
export interface MailSendResult {
  providerId: string;
}

/** Port for sending email notifications (Mailpit in dev, real SMTP/SES in prod). */
export interface MailSender {
  send(message: MailMessage): Promise<MailSendResult>;
}
