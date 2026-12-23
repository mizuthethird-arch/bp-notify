/** Port for sending an SMS (WireMock in dev, Twilio in prod). The receipt comes back with the notification id. */
export interface SmsSender {
  send(message: { to: string; text: string; notificationId: string }): Promise<{ providerId: string }>;
}
