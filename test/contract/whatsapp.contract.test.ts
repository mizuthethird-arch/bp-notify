import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWhatsappSender } from '../../src/adapters/providers/whatsapp-cloud.js';
import { startWiremock, type Wiremock } from '../wiremock.js';

let wiremock: Wiremock;
beforeAll(async () => {
  wiremock = await startWiremock('sms-whatsapp');
});
afterAll(() => wiremock.stop());

const send = (text: string) =>
  createWhatsappSender({ url: `${wiremock.url}/whatsapp/v21.0/dev-phone-id`, token: 'dev-token' }).send({
    to: '34600000000',
    text,
    notificationId: 'n-1',
  });

describe('WhatsApp Cloud API', () => {
  it('takes a text and answers with the id of the message', async () => {
    expect(await send('Tu pedido está listo')).toEqual({ providerId: 'wamid.DEV0000000000000000' });
    const { body, headers } = await wiremock.lastRequest();
    expect(JSON.parse(body)).toEqual({
      messaging_product: 'whatsapp',
      to: '34600000000',
      type: 'text',
      text: { body: 'Tu pedido está listo' },
    });
    expect(headers['authorization']).toBe('Bearer dev-token');
  });

  it('rejects with its status when the recipient is not allowed', async () => {
    await expect(send('error-case')).rejects.toThrow('whatsapp_400');
  });
});
