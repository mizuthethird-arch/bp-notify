import { sendNotification } from 'web-push';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createWebPushSender } from '../src/adapters/providers/web-push-sender.js';

vi.mock('web-push', () => ({ sendNotification: vi.fn() }));

const send = vi.mocked(sendNotification);
const sender = createWebPushSender({ subject: 'mailto:a@b.test', publicKey: 'pub', privateKey: 'priv' });
const target = { endpoint: 'https://fcm.googleapis.com/x', p256dh: 'p', auth: 'a' };

beforeEach(() => {
  send.mockReset();
});

describe('createWebPushSender', () => {
  it('sends the payload signed with the VAPID details', async () => {
    send.mockResolvedValue({ statusCode: 201, body: '', headers: {} });
    await expect(sender.send(target, '{"body":"x"}')).resolves.toBe('sent');
    expect(send).toHaveBeenCalledWith(
      { endpoint: target.endpoint, keys: { p256dh: 'p', auth: 'a' } },
      '{"body":"x"}',
      expect.objectContaining({ vapidDetails: { subject: 'mailto:a@b.test', publicKey: 'pub', privateKey: 'priv' } }),
    );
  });

  it.each([404, 410])('answers gone when the push service says %i', async (statusCode) => {
    send.mockRejectedValue(Object.assign(new Error('gone'), { statusCode }));
    await expect(sender.send(target, 'x')).resolves.toBe('gone');
  });

  it('throws a short code without the endpoint for any other failure', async () => {
    send.mockRejectedValue(Object.assign(new Error(`failed ${target.endpoint}`), { statusCode: 500 }));
    await expect(sender.send(target, 'x')).rejects.toThrow(/^push_500$/);
    send.mockRejectedValue(new Error('network down'));
    await expect(sender.send(target, 'x')).rejects.toThrow(/^push_failed$/);
  });
});
