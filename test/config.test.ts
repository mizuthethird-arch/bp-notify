import { describe, expect, it } from 'vitest';
import { loadNotifyConfig } from '../src/config.js';

describe('loadNotifyConfig', () => {
  it('loads defaults and overrides for notify settings', () => {
    const config = loadNotifyConfig({
      SERVICE_NAME: 'bp-notify',
      NODE_ENV: 'test',
      PORT: '3000',
      LOG_LEVEL: 'silent',
      DB_HOST: 'localhost',
      DB_PORT: '3306',
      DB_NAME: 'notify',
      DB_USER: 'notify',
      DB_PASSWORD: 'secret',
      RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
    });

    expect(config.PROVIDER_MAIL).toBe('mock');
    expect(config.MAIL_SMTP_HOST).toBe('mailpit');
    expect(config.MAIL_SMTP_PORT).toBe(1025);
    expect(config.MAIL_FROM).toBe('no-reply@barpraza.gal');
    expect(config.VENUE_ID).toBe('11111111-1111-1111-1111-111111111111');
  });
});
