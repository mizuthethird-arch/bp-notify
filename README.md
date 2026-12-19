# bp-notify

Notification service for Bar Praza. Renders `es`/`gl` templates, sends customer emails through the mail port (Mailpit in dev), logs every attempt with hashed recipients, retries failures with backoff, and honours marketing consent and GDPR erasure.

## Events

- **Consumed (`notify.events` quorum queue)**:
  - `order.created` (stores `order_contacts` when `customer_email` is present and sends `order_confirmed`)
  - `order.status_changed` (when `to === 'ready'`, sends `order_ready` using stored `order_contacts`)
  - `order.cancelled` (sends `order_cancelled` using stored `order_contacts`)
  - `consent.changed` (updates `customer_consents`)
  - `customer.erasure_requested` (deletes `notifications`, `customer_consents`, and `order_contacts` for the customer)
  - `customer.export_ready` (sends `data_export` without storing or logging `export_url`)
- **Produced (outbox)**:
  - `notification.failed` (order mails are sent by the retry worker and retry 3 times at 1, 5, and 30 minutes; `data_export` is sent post-commit with a 2-minute grace lease and a narrow send-before-commit window, failing immediately on error)

## Environment Variables

| Variable                 | Default                                | Description                                  |
| ------------------------ | -------------------------------------- | -------------------------------------------- |
| `VENUE_ID`               | `11111111-1111-1111-1111-111111111111` | Venue identifier                             |
| `PROVIDER_MAIL`          | `mock`                                 | Mail provider mode (`mock` \| `real`)        |
| `MAIL_SMTP_HOST`         | `mailpit`                              | SMTP host                                    |
| `MAIL_SMTP_PORT`         | `1025`                                 | SMTP port                                    |
| `MAIL_FROM`              | `no-reply@barpraza.gal`                | Sender address                               |
| `RECIPIENT_HASH_SALT`    | `bp-notify`                            | Salt for SHA-256 recipient hashing           |
| `RETRY_POLL_MS`          | `30000`                                | Retry worker poll interval (ms)              |
| `CONTACT_RETENTION_DAYS` | `90`                                   | Days before `order_contacts` rows are purged |

## Mail port

`MailSender` (`src/ports/mail.ts`) is the only way the service sends email. `createMailSender` picks the adapter from `PROVIDER_MAIL`: `mock` sends to Mailpit, `real` sends to `MAIL_SMTP_HOST` and fails to start while that host is still `mailpit`. `test/mail-contract.ts` holds the cases every adapter must pass; pass a new target to `describeMailContract` to run them against a provider sandbox.

## Run the Tests

```sh
sh scripts/docker-test.sh "pnpm coverage"
```

## Open Points

- Staff invitation emails (`staff.invited`) remain in `bp-identity` until **T240**.
- Web Push (`vapid-key`, subscriptions) is planned for **T212**; staff alert rules for **T214**.
- The real mail relay is chosen later; `PROVIDER_MAIL=real` already sends through `MAIL_SMTP_HOST` and refuses the Mailpit default.
