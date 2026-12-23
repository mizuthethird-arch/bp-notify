/** Port for sending a WhatsApp text (WireMock in dev, the Cloud API in prod). */
export interface WhatsappSender {
  send(message: { to: string; text: string }): Promise<{ providerId: string }>;
}
