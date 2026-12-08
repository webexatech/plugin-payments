# Payments for NocoBase public forms

Collect payments on NocoBase **public forms** with **Razorpay** and **Stripe**. It works with both the v1 (schema) and the v2 (FlowEngine) form editors. A form can offer several payment methods, and the visitor picks one after clicking Submit. The server works out the amount and checks every payment, and it refuses a submission that has not been paid, even one sent straight to the API.

## Features

- **Payment on any public form.** Turn it on per form; forms without payment keep working as before.
- **Several gateways, no conflicts.** Each form lists the accounts it offers (for example Razorpay for UPI and Stripe for international cards), in your order. With one, the visitor goes straight to it; with several, they choose. Switching method cancels the unpaid attempt, so a visitor cannot pay twice by accident.
- **Four ways to set the amount** (per form):
  - a **fixed amount**
  - a **number field** (for example a donation), with optional minimum and maximum
  - the price field of a **linked record** (a belongs-to or many-to-many field such as a plan or product). It can be multiplied by a quantity field, and several picked records are added up.
  - a **Math.js expression** over form fields and the linked record, such as `{{seats}} * {{plan.price}} + 99`

  Prices of linked records are always read from the database, never from the browser.
- **Two record modes** (per form):
  - **After payment.** The record is created only once the payment is verified, so no unpaid rows are left behind.
  - **Pending first.** The record is created as pending, then updated to paid or failed. The visitor can retry from the same page, with another method if the form offers one.
- **Payment details saved on the record.** Optional mapping to fields of your collection: status (with your own values for pending, paid, failed and refunded), payment method, gateway order ID, payment ID and amount paid.
- **Checkout options.** Business name, description (with `{{field}}` values), prefill of name, email and phone, and form fields sent to the gateway (Razorpay notes, Stripe metadata). Logo and theme colour apply to Razorpay; Stripe uses the branding from your Stripe Dashboard.
- **Reliability**
  - Payments are verified with the gateway: Razorpay by signature and by asking the API, Stripe by asking the API.
  - Authorized payments are captured automatically (optional).
  - Every minute the plugin asks the gateways about open payments, expires stale ones, and creates the record for a visitor who paid but closed the page. Delayed payment methods (bank debits) are followed until they confirm.
- **Security**
  - The browser only ever receives the public key (and, for Stripe, the session's client secret).
  - A payment can create one record only, and only with the exact values it was priced on.
  - Secrets can be read from encrypted environment variables (`{{$env.NAME}}`).
- **Admin page.** Under *Settings → Payments*, with three tabs: Forms, Payments (status, gateway, amounts, event log, "Check with gateway") and Accounts (test and live, "Test connection").
- English and Simplified Chinese.

## Requirements

- NocoBase 2.x, with the built-in **Public forms** plugin enabled.
- A Razorpay or Stripe account. Test-mode keys are enough to try it.

## Install

```bash
yarn pm add @webexatech/plugin-payments
yarn pm enable @webexatech/plugin-payments
```

Or upload the release `.tgz` under *Plugin manager → Add new*. Restart the app after adding a plugin with Docker.

## Set up

1. **Add accounts.** Go to *Settings → Payments → Accounts → Add account*, pick the gateway, and enter its keys. Use test keys first, then click **Test connection**.
   - **Razorpay:** Key ID and Key Secret from *Dashboard → Account & Settings → API Keys*.
   - **Stripe:** publishable key and secret key from *Dashboard → Developers → API keys*. A restricted key (`rk_…`) with write access to Checkout Sessions and PaymentIntents is safer than the secret key.
   - *Name shown to visitors* is what the visitor sees when a form offers several methods, for example "UPI, cards and netbanking" or "International cards".
2. **Prepare the collection (optional).** Add fields to the form's collection for what you want stored on each record, such as a single-line text *Payment status*, *Payment method* and *Payment ID*, and a number *Amount paid*.
3. **Configure the form.** On the **Forms** tab, click **Configure** on a public form. Turn on *Require payment on this form*, then choose the payment methods offered, the currency, when the record is created, where the amount comes from, and the fields to fill. All offered accounts must accept the form's currency.
4. **Webhooks (recommended, needed before going live).** Copy the webhook URL shown for the account, `https://<your-host>/api/paymentWebhook:receive?account=<account>`, and add it in the gateway's dashboard. Save its signing secret on the account here.
   - **Razorpay events:** `payment.authorized`, `payment.captured`, `payment.failed`, `order.paid`, `refund.processed`.
   - **Stripe events:** `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`, `charge.refunded`.
5. **Test.** Open the public form, submit it, and pay.
   - **Razorpay:** card `4111 1111 1111 1111` (any future expiry, any CVV), UPI `success@razorpay`, or `failure@razorpay` to see a failure.
   - **Stripe:** card `4242 4242 4242 4242` (any future expiry, any CVC), `4000 0000 0000 9995` to see a decline, `4000 0025 0000 3155` for 3-D Secure.

When you are ready, add live accounts and switch the form to them.

## How it works

1. The visitor clicks **Submit**. The plugin intercepts the submit and asks the server for the amount (`paymentCheckout:quote`). The visitor confirms it, or picks a payment method when there are several.
2. The server creates the payment with that gateway (`paymentCheckout:createOrder`): a Razorpay order, or a Stripe Checkout Session shown embedded in a dialog. The visitor pays without leaving the page.
3. The server confirms the payment with the gateway (`paymentCheckout:verify`), capturing it when needed.
4. The submit is sent with header `X-Payment-Reference`. A server middleware checks that:
   - the payment belongs to this form and is paid (or, in pending-first mode, open);
   - it has not been used before;
   - the submitted values are exactly those it was priced on.

   It then adds the payment fields to the record. Submissions without a valid payment are rejected with HTTP 402 or 409.

In pending-first mode, steps 2–3 and 4 swap. Record creation goes through NocoBase's normal create action, so workflows triggered by the form still run.

## Adding gateways

Gateways are adapters. Another plugin can add one by registering a server adapter (`app.pm.get('@webexatech/plugin-payments').gateways.register(adapter)`, implementing `ServerGateway`) and a browser adapter (`registerClientGateway()` from `@webexatech/plugin-payments/client-v2`).

## Notes and limits

- One currency per form. Amounts are stored in the smallest unit (paise, cents).
- Stripe shows only payment methods that keep the visitor on the page; methods that redirect to a bank or wallet site are not offered.
- Refunds are made in the gateway's dashboard. With webhooks on, a full refund sets the record to the refunded value.
- For a sub-app in multi-app setups, add `&__appName=<app>` to the webhook URL.

## License

Apache-2.0 © Webexa Technologies LLP
