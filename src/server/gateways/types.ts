/**
 * The contract between the payments core and one payment gateway. The core owns everything else: amounts, the payments
 * table, enforcement on submit, record mapping, webhooks routing and the reconciliation sweep. Other plugins add gateways
 * with `app.pm.get(PluginPaymentsServer).gateways.register(adapter)`.
 */

export type PlainObject = Record<string, unknown>;

/** An account's credentials, with `{{$env.NAME}}` secrets already resolved. */
export interface GatewayAccount {
  name: string;
  gateway: string;
  mode: 'test' | 'live' | string;
  /** Public key the browser may see: Razorpay key ID, Stripe publishable key. */
  publicKey: string;
  secretKey: string;
  webhookSecret: string;
}

/** A payment as the gateway reports it, in the core's terms. Amounts are in the currency's smallest unit. */
export interface RemotePayment {
  /** The gateway's payment id (Razorpay `pay_…`, Stripe `pi_…`). */
  id?: string;
  /**
   * - `paid`: money taken (captured).
   * - `authorized`: approved but not captured yet; the core captures it unless the form turns that off.
   * - `processing`: confirms later (for example a bank debit).
   * - `open`: nothing paid yet.
   */
  status: 'paid' | 'authorized' | 'processing' | 'open' | 'failed' | 'expired';
  amount: number;
  currency: string;
  method?: string;
  email?: string;
  contact?: string;
  error?: string;
  /** Total refunded so far, in the smallest unit. */
  amountRefunded?: number;
}

export interface CreateCheckoutInput {
  /** The core's reference for this payment, to store on the gateway side (receipt, metadata). */
  reference: string;
  amount: number;
  currency: string;
  /** Shown to the visitor, e.g. "Order for Asha". */
  description?: string;
  companyName?: string;
  logoUrl?: string;
  themeColor?: string;
  prefill: { name?: string; email?: string; contact?: string };
  /** Form fields to attach to the payment on the gateway side. */
  notes: Record<string, string>;
  capture: 'automatic' | 'manual';
  expiresAt: Date;
  locale?: string;
}

export interface CreatedCheckout {
  /** The gateway's id for this checkout (Razorpay order, Stripe Checkout Session). */
  orderId: string;
  /** Sent to the browser as-is. Must not contain secrets. */
  checkout: PlainObject;
}

export interface WebhookEvent {
  /** Delivery id used to ignore duplicates. */
  eventId?: string;
  type: string;
  /** The gateway order id the event is about. */
  orderId?: string;
  /** The payment's state after the event, when the event carries one. */
  payment?: RemotePayment;
}

export type HeaderReader = (name: string) => string | undefined;

export class GatewayApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'GatewayApiError';
  }
}

/** Thrown when what the browser or a webhook sent is not authentic. Its message is an i18n key of this plugin. */
export class VerificationError extends Error {
  constructor(message = 'The webhook signature is not valid') {
    super(message);
    this.name = 'VerificationError';
  }
}

export interface ServerGateway {
  /** Stored on accounts, e.g. `razorpay`. */
  readonly type: string;
  /** Product name shown to admins and, by default, to visitors. */
  readonly title: string;
  createCheckout(account: GatewayAccount, input: CreateCheckoutInput): Promise<CreatedCheckout>;
  /**
   * Checks what the browser sent after the gateway's checkout finished and returns the payment as the gateway reports
   * it. Must not trust the browser: verify a signature or ask the gateway.
   */
  confirm(account: GatewayAccount, orderId: string, clientResult: PlainObject): Promise<RemotePayment>;
  /** The best payment made against an order (a successful one if any), asked from the gateway. */
  fetchStatus(account: GatewayAccount, orderId: string): Promise<RemotePayment>;
  /** Captures an authorized payment. */
  capture(account: GatewayAccount, orderId: string, payment: RemotePayment): Promise<RemotePayment>;
  /** Verifies and decodes a webhook delivery. Throws `VerificationError` when it is not authentic. */
  parseWebhook(account: GatewayAccount, rawBody: string | Buffer, header: HeaderReader): Promise<WebhookEvent>;
  /** Releases an unpaid checkout so it can no longer be paid, where the gateway allows it. */
  cancel?(account: GatewayAccount, orderId: string): Promise<void>;
  /** Cheap authenticated call used by "Test connection". */
  ping(account: GatewayAccount): Promise<void>;
}
