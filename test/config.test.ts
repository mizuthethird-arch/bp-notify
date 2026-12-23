import { describe, expect, it } from 'vitest';
import { loadNotifyConfig } from '../src/config.js';

const baseEnv = {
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
  JWKS_URL: 'http://identity:3000/.well-known/jwks.json',
  JWT_ISSUER: 'https://identity.barpraza.test',
  WHATSAPP_APP_SECRET: 'whatsapp-app-secret',
  WHATSAPP_VERIFY_TOKEN: 'whatsapp-verify-token',
  SMS_AUTH_TOKEN: 'sms-auth-token-dev',
  PUBLIC_WEBHOOKS_URL: 'https://bp.localhost/api/v1/webhooks',
  IDENTITY_URL: 'http://identity:3000',
  OPS_URL: 'http://ops:3000',
  SERVICE_CLIENT_SECRET: 'secret',
  CSRF_ALLOWED_ORIGINS: 'https://bp.localhost, https://pwa.bp.localhost',
};

describe('loadNotifyConfig', () => {
  it('loads defaults and overrides for notify settings', () => {
    const config = loadNotifyConfig(baseEnv);

    expect(config.PROVIDER_MAIL).toBe('mock');
    expect(config.MAIL_SMTP_HOST).toBe('mailpit');
    expect(config.MAIL_SMTP_PORT).toBe(1025);
    expect(config.WHATSAPP_URL).toBe('http://wiremock:8080/sms-whatsapp/whatsapp/v21.0/dev-phone-id');
    expect(config.MAIL_FROM).toBe('no-reply@barpraza.gal');
    expect(config.VENUE_ID).toBe('11111111-1111-1111-1111-111111111111');
    expect(config.PROVIDER_WEBPUSH).toBe('mock');
    expect(config.PUSH_ALLOWED_ORIGINS).toBeUndefined();
    expect(config.VAPID_PUBLIC_KEY_FILE).toBe('/run/secrets/vapid_public_key');
    expect(config.STAFF_COOKIE).toBe('__Host-bp_s_at');
    expect(config.CUSTOMER_COOKIE).toBe('__Host-bp_c_at');
    expect(config.CSRF_ALLOWED_ORIGINS).toEqual(['https://bp.localhost', 'https://pwa.bp.localhost']);
  });

  it('reads the push allow list from a comma separated variable', () => {
    const config = loadNotifyConfig({
      ...baseEnv,
      PUSH_ALLOWED_ORIGINS: 'https://fcm.googleapis.com, http://push-sink:4030',
    });
    expect(config.PUSH_ALLOWED_ORIGINS).toEqual(['https://fcm.googleapis.com', 'http://push-sink:4030']);
  });

  it.each([
    'JWKS_URL',
    'JWT_ISSUER',
    'CSRF_ALLOWED_ORIGINS',
    'WHATSAPP_APP_SECRET',
    'WHATSAPP_VERIFY_TOKEN',
    'SMS_AUTH_TOKEN',
    'PUBLIC_WEBHOOKS_URL',
    'SERVICE_CLIENT_SECRET',
  ])('refuses to start without %s', (name) => {
    const env: Record<string, string> = { ...baseEnv };
    delete env[name];
    expect(() => loadNotifyConfig(env)).toThrow();
  });
});
