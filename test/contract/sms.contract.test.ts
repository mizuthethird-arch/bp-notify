import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTwilioSender } from '../../src/adapters/providers/twilio-sms.js';
import { startWiremock, type Wiremock } from '../wiremock.js';

let wiremock: Wiremock;
beforeAll(async () => {
  wiremock = await startWiremock('sms-whatsapp');
});
afterAll(() => wiremock.stop());

const send = (text: string) =>
  createTwilioSender({
    url: `${wiremock.url}/twilio`,
    accountSid: 'AC00000000000000000000000000000000',
    authToken: 'dev-auth-token',
    from: '+34900000000',
    webhooksUrl: 'https://bp.localhost/api/v1/webhooks',
  }).send({ to: '34600000000', text, notificationId: 'n-1' });

describe('Twilio Messages API', () => {
  it('takes an SMS and answers with its id', async () => {
    expect(await send('Tu pedido está listo')).toEqual({ providerId: 'SM00000000000000000000000000000000' });
    expect(Object.fromEntries(new URLSearchParams((await wiremock.lastRequest()).body))).toEqual({
      To: '+34600000000',
      From: '+34900000000',
      Body: 'Tu pedido está listo',
      StatusCallback: 'https://bp.localhost/api/v1/webhooks/sms/twilio?n=n-1',
    });
  });

  it('rejects with its status when the number is not valid', async () => {
    await expect(send('error-case')).rejects.toThrow('sms_400');
  });
});
