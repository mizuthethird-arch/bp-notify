import { createSmtpMailSender } from '../src/adapters/providers/smtp-mail.js';
import { startFakeSmtp } from './helpers/fake-smtp.js';
import { describeMailContract, type MailContractTarget } from './mail-contract.js';

describeMailContract('smtp adapter on a local server', async (): Promise<MailContractTarget> => {
  const smtp = await startFakeSmtp();
  return {
    sender: createSmtpMailSender({ host: '127.0.0.1', port: smtp.port, from: 'no-reply@barpraza.gal' }),
    delivered: async () => smtp.received,
    rejectedAddress: 'reject@example.test',
    stop: smtp.close,
  };
});
