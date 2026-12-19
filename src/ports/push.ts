/** Browser subscription a push is sent to. */
export interface PushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** Port for sending a Web Push message. `gone` means the push service forgot the subscription (404 or 410). */
export interface PushSender {
  send(target: PushTarget, payload: string): Promise<'sent' | 'gone'>;
}
