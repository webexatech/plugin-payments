# Changelog

## 0.2.0

- Added the `nocobase` keyword to the npm package, so the plugin shows up in npm searches for NocoBase.

## 0.1.0

First release.

- Payments on v1 and v2 public forms with Razorpay and Stripe, set up per form.
- Several payment methods per form: the visitor chooses one; switching cancels the unpaid attempt.
- Stripe Checkout embedded in a dialog on the form page (Checkout Sessions, API version `2026-11-18.endive`).
- Amount from a fixed value, a number field, a linked record's price (× quantity), or a Math.js expression, always computed on the server.
- Record created after payment, or created as pending first and updated.
- Mapping of payment status, payment method, gateway order ID, payment ID and amount paid to fields of the form's collection.
- Server-side enforcement: unpaid, replayed or changed submissions are rejected.
- Webhooks, plus a reconciliation sweep that catches missed webhooks, follows delayed payments and recovers visitors who paid but left.
- Gateway adapter API so other plugins can add gateways.
- Settings page with Forms, Payments and Accounts tabs; English and Simplified Chinese.
