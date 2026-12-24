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
  - `order.created` and `order.status_changed` with a phone also queue the messages described in "WhatsApp and SMS"
  - `order.collected` (sends the receipt `order_receipt` when the order has an email)
  - `reservation.created` (pushes to the phones of the owner)
  - `feedback.received` (raises `alert.raised` of kind `low_rating` for the owner when the rating is 2 or less)
- **Produced (outbox)**:
  - `whatsapp.message_received` (a customer wrote on WhatsApp; bp-channels keeps the conversation)
  - `alert.raised` (a late order: still `new` after the `order.late` rule threshold, once per order; carries the roles that see it and no contact data)
  - `notification.failed` (order mails are sent by the retry worker and retry 3 times at 1, 5, and 30 minutes; `data_export` is sent post-commit with a 2-minute grace lease and a narrow send-before-commit window, failing immediately on error)

## Environment Variables

| Variable                 | Default                                | Description                                                       |
| ------------------------ | -------------------------------------- | ----------------------------------------------------------------- |
| `VENUE_ID`               | `11111111-1111-1111-1111-111111111111` | Venue identifier                                                  |
| `PROVIDER_MAIL`          | `mock`                                 | Mail provider mode (`mock` \| `real`)                             |
| `MAIL_SMTP_HOST`         | `mailpit`                              | SMTP host                                                         |
| `MAIL_SMTP_PORT`         | `1025`                                 | SMTP port                                                         |
| `MAIL_FROM`              | `no-reply@barpraza.gal`                | Sender address                                                    |
| `RECIPIENT_HASH_SALT`    | `bp-notify`                            | Salt for SHA-256 recipient hashing                                |
| `RETRY_POLL_MS`          | `30000`                                | Retry worker poll interval (ms)                                   |
| `CONTACT_RETENTION_DAYS` | `90`                                   | Days before `order_contacts` rows and the delivery log are purged |
| `RETENTION`              | `off`                                  | `on` deletes old entries of the delivery log once a day           |

## Mail port

`MailSender` (`src/ports/mail.ts`) is the only way the service sends email. `createMailSender` picks the adapter from `PROVIDER_MAIL`: `mock` sends to Mailpit, `real` sends to `MAIL_SMTP_HOST` and fails to start while that host is still `mailpit`. `test/mail-contract.ts` holds the cases every adapter must pass; pass a new target to `describeMailContract` to run them against a provider sandbox.

## WhatsApp and SMS

- A customer who writes to the bar on WhatsApp accepts messages about their orders there. `BAJA`, `BAIXA` or `STOP` ends it. Only a hash of the phone is kept.
- That customer gets the confirmation and "ready" on WhatsApp. Everyone else with a phone gets "ready" by SMS.
- "Ready" waits for the push. When a device got it, no message is sent. When WhatsApp fails or reports that it could not deliver, the SMS goes at once.
- The receipts move a notification to `delivered` or `failed` and never back.
- The flags `channels.whatsapp` and `channels.sms` of bp-ops turn each one on.
- `POST /internal/review-messages` asks a customer with marketing consent for a Google review.

| Variable                                           | Description                                           |
| -------------------------------------------------- | ----------------------------------------------------- |
| `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`     | Check the webhook of WhatsApp (16 characters or more) |
| `SMS_AUTH_TOKEN`                                   | Sends SMS and checks their receipts                   |
| `SMS_URL`, `SMS_ACCOUNT_SID`, `SMS_FROM`           | The SMS provider, WireMock by default                 |
| `PUBLIC_WEBHOOKS_URL`                              | Public address of `/api/v1/webhooks`, without a slash |
| `IDENTITY_URL`, `OPS_URL`, `SERVICE_CLIENT_SECRET` | Read the feature flags                                |

Each secret can come from a file with `_FILE`. Outside the 24 hours after a customer writes, the real WhatsApp only accepts approved templates: set them up at go-live.

## Messages for other services

`POST /internal/notifications` (scope `notifications.send`) sends one message at once: `{ template, channel, to, locale, variables }`. The texts live in `src/domain/message-texts.ts`, in Spanish and Galician, and every mail has the Bar Praza frame. The log keeps the template, a hash of the address and the result, never the variables. It is not tried again: the caller decides.

| Template                                                              | Channels         | Variables                                 |
| --------------------------------------------------------------------- | ---------------- | ----------------------------------------- |
| `staff_magic_link`                                                    | email            | `code` (6 digits)                         |
| `staff_invitation`, `staff_password_reset`, `customer_password_reset` | email            | `link`                                    |
| `customer_email_change`, `customer_account_exists`, `data_export`     | email            | `link`                                    |
| `staff_password_changed`                                              | email            |                                           |
| `order_receipt`                                                       | email            | `orderNumber`, `total`                    |
| `invoice_copy`                                                        | email            | `number`, `link`                          |
| `gift_card`                                                           | email            | `code`, `amount`, `expires_on`, `message` |
| `reservation_confirmed`, `reservation_cancelled`                      | email, SMS       | `name`, `date`, `time`, `party_size`      |
| `waitlist_reopened`                                                   | email, SMS, push | `url`                                     |

## Alert rules

`GET /api/v1/alert-rules` (needs `settings.manage`) returns the rules of the venue and creates the defaults on first read: `order.created` sound, `order.late` sound after 10 minutes, `stock.low` push (off). Notify keeps the status of each order in `order_tracking`; the retry worker tick raises one `alert.raised` for each order that is still `new` past the threshold. An order that moved on, was cancelled or collected, or was already alerted raises nothing. Editing the rules comes with **T238**.

## Run the Tests

```sh
sh scripts/docker-test.sh "pnpm coverage"
```

## Open Points

- Editing alert rules and push for low stock come with **T238**.
- The real mail relay is chosen later; `PROVIDER_MAIL=real` already sends through `MAIL_SMTP_HOST` and refuses the Mailpit default.
