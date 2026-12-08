import crypto from 'crypto';
import { safeEqualHex } from './razorpay';
import {
  CreateCheckoutInput,
  GatewayAccount,
  GatewayApiError,
  HeaderReader,
  PlainObject,
  RemotePayment,
  ServerGateway,
  VerificationError,
  WebhookEvent,
} from './types';

const API_BASE = 'https://api.stripe.com/v1';
/** Pinned so Stripe's account-level default version cannot change the shape of responses. Matches Stripe.js `endive`. */
export const STRIPE_API_VERSION = '2026-11-18.endive';
const REQUEST_TIMEOUT_MS = 20_000;
/** Stripe allows 50 metadata keys; keys up to 40 characters, values up to 500. */
const MAX_METADATA = 50;
/** Webhook deliveries older than this are refused, against replays. */
const WEBHOOK_TOLERANCE_SECONDS = 300;
/** Checkout Sessions must expire between 30 minutes and 24 hours after creation. */
const MIN_EXPIRY_SECONDS = 30 * 60 + 60;
const MAX_EXPIRY_SECONDS = 24 * 60 * 60 - 60;

interface StripeCharge {
  id: string;
  amount_refunded?: number;
  payment_method_details?: { type?: string };
}

interface StripePaymentIntent {
  id: string;
  status: string;
  amount: number;
  currency: string;
  latest_charge?: StripeCharge | string | null;
  last_payment_error?: { message?: string } | null;
}

export interface StripeCheckoutSession {
  id: string;
  status: 'open' | 'complete' | 'expired' | null;
  payment_status: 'paid' | 'unpaid' | 'no_payment_required';
  amount_total: number | null;
  currency: string | null;
  client_secret?: string | null;
  payment_intent?: StripePaymentIntent | string | null;
  customer_details?: { email?: string | null; phone?: string | null } | null;
}

interface StripeEvent {
  id: string;
  type: string;
  data?: { object?: PlainObject };
}

/** The Stripe REST calls the adapter makes. Tests replace it with a fake. */
export interface StripeApi {
  request<T>(account: GatewayAccount, method: 'GET' | 'POST', path: string, params?: PlainObject): Promise<T>;
}

/** Encodes nested params the way Stripe expects: `line_items[0][price_data][currency]=inr`. */
export function encodeForm(params: PlainObject, prefix = '', out = new URLSearchParams()) {
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) {
      continue;
    }
    const name = prefix ? `${prefix}[${key}]` : key;
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        if (item && typeof item === 'object') {
          encodeForm(item as PlainObject, `${name}[${index}]`, out);
        } else {
          out.append(`${name}[${index}]`, String(item));
        }
      });
    } else if (typeof value === 'object') {
      encodeForm(value as PlainObject, name, out);
    } else {
      out.append(name, String(value));
    }
  }
  return out;
}

export const stripeHttpApi: StripeApi = {
  async request<T>(account: GatewayAccount, method: 'GET' | 'POST', path: string, params: PlainObject = {}) {
    const query = encodeForm(params).toString();
    const url = method === 'GET' && query ? `${API_BASE}${path}?${query}` : `${API_BASE}${path}`;
    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${account.secretKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Stripe-Version': STRIPE_API_VERSION,
      },
      body: method === 'POST' ? query : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await response.text();
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = undefined;
    }
    if (!response.ok) {
      const error = (data as { error?: { code?: string; message?: string } } | undefined)?.error;
      throw new GatewayApiError(
        error?.message || `Stripe request failed with HTTP ${response.status}`,
        response.status,
        error?.code,
      );
    }
    return data as T;
  },
};

/** Checks a `Stripe-Signature` header: HMAC-SHA256 of `${t}.${rawBody}` must match one of its `v1` entries. */
export function verifyStripeSignature(
  rawBody: string | Buffer,
  header: string | undefined,
  secret: string,
  now = Date.now(),
): boolean {
  if (!header || !secret || rawBody === undefined || rawBody === null) {
    return false;
  }
  let timestamp = '';
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const index = part.indexOf('=');
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key === 't') {
      timestamp = value;
    } else if (key === 'v1') {
      signatures.push(value);
    }
  }
  if (!/^\d+$/.test(timestamp) || !signatures.length) {
    return false;
  }
  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody.toString()}`).digest('hex');
  if (!signatures.some((signature) => safeEqualHex(expected, signature))) {
    return false;
  }
  return Math.abs(now / 1000 - Number(timestamp)) <= WEBHOOK_TOLERANCE_SECONDS;
}

/** Builds a `Stripe-Signature` header the way Stripe does. For tests. */
export function stripeSignatureForTest(secret: string, rawBody: string, timestamp = Math.floor(Date.now() / 1000)) {
  const signature = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return `t=${timestamp},v1=${signature}`;
}

/** Maps a Checkout Session (with `payment_intent.latest_charge` expanded) to the core's terms. */
export function sessionToRemotePayment(session: StripeCheckoutSession): RemotePayment {
  const intent = session.payment_intent && typeof session.payment_intent === 'object' ? session.payment_intent : null;
  const charge = intent?.latest_charge && typeof intent.latest_charge === 'object' ? intent.latest_charge : null;
  let status: RemotePayment['status'] = 'open';
  if (session.status === 'expired') {
    status = 'expired';
  } else if (session.status === 'complete') {
    if (session.payment_status === 'paid' || session.payment_status === 'no_payment_required') {
      status = 'paid';
    } else if (intent?.status === 'requires_capture') {
      status = 'authorized';
    } else if (intent?.status === 'requires_payment_method' || intent?.status === 'canceled') {
      status = 'failed';
    } else {
      status = 'processing';
    }
  }
  return {
    id: intent?.id || (typeof session.payment_intent === 'string' ? session.payment_intent : undefined),
    status,
    amount: Number(session.amount_total ?? intent?.amount ?? 0),
    currency: String(session.currency || intent?.currency || '').toUpperCase(),
    method: charge?.payment_method_details?.type,
    email: session.customer_details?.email || undefined,
    contact: session.customer_details?.phone || undefined,
    error: intent?.last_payment_error?.message,
    amountRefunded: Number(charge?.amount_refunded) || 0,
  };
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Stripe Checkout Sessions shown as an embedded form (`ui_mode: embedded_page`) inside a dialog on the form page.
 * `redirect_on_completion: never` keeps the visitor on the page: Stripe then offers only payment methods that do not
 * leave the site.
 */
export class StripeGateway implements ServerGateway {
  readonly type = 'stripe';
  readonly title = 'Stripe';

  constructor(private readonly api: StripeApi = stripeHttpApi) {}

  private fetchSession(account: GatewayAccount, sessionId: string) {
    return this.api.request<StripeCheckoutSession>(
      account,
      'GET',
      `/checkout/sessions/${encodeURIComponent(sessionId)}`,
      {
        expand: ['payment_intent', 'payment_intent.latest_charge'],
      },
    );
  }

  async createCheckout(account: GatewayAccount, input: CreateCheckoutInput) {
    const metadata: Record<string, string> = {};
    for (const [key, value] of Object.entries(input.notes)) {
      if (Object.keys(metadata).length < MAX_METADATA) {
        metadata[key.slice(0, 40)] = value.slice(0, 500);
      }
    }
    const now = Math.floor(Date.now() / 1000);
    const wanted = Math.floor(input.expiresAt.getTime() / 1000) - now;
    const expiresIn = Math.min(MAX_EXPIRY_SECONDS, Math.max(MIN_EXPIRY_SECONDS, wanted));
    const session = await this.api.request<StripeCheckoutSession>(account, 'POST', '/checkout/sessions', {
      mode: 'payment',
      ui_mode: 'embedded_page',
      redirect_on_completion: 'never',
      client_reference_id: input.reference,
      customer_email: input.prefill.email && EMAIL.test(input.prefill.email) ? input.prefill.email : undefined,
      expires_at: now + expiresIn,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: input.currency.toLowerCase(),
            unit_amount: input.amount,
            product_data: { name: (input.description || input.companyName || 'Payment').slice(0, 250) },
          },
        },
      ],
      metadata,
      payment_intent_data: {
        capture_method: input.capture === 'manual' ? 'manual' : undefined,
        description: input.description,
        metadata,
      },
    });
    if (!session.client_secret) {
      throw new GatewayApiError('Stripe did not return a client secret for the Checkout Session', 502);
    }
    return {
      orderId: session.id,
      checkout: { publishableKey: account.publicKey, clientSecret: session.client_secret },
    };
  }

  /** Embedded Checkout's completion callback carries nothing signed, so ask Stripe. */
  async confirm(account: GatewayAccount, orderId: string) {
    return this.fetchStatus(account, orderId);
  }

  async fetchStatus(account: GatewayAccount, orderId: string) {
    return sessionToRemotePayment(await this.fetchSession(account, orderId));
  }

  async capture(account: GatewayAccount, orderId: string, payment: RemotePayment) {
    await this.api.request(account, 'POST', `/payment_intents/${encodeURIComponent(payment.id)}/capture`);
    return this.fetchStatus(account, orderId);
  }

  async parseWebhook(account: GatewayAccount, rawBody: string | Buffer, header: HeaderReader): Promise<WebhookEvent> {
    if (!verifyStripeSignature(rawBody, header('Stripe-Signature'), account.webhookSecret)) {
      throw new VerificationError();
    }
    const event = JSON.parse(rawBody.toString()) as StripeEvent;
    const object = event.data?.object || {};
    const result: WebhookEvent = { eventId: event.id, type: event.type || 'unknown' };
    if (event.type?.startsWith('checkout.session.')) {
      result.orderId = String(object.id || '');
    } else if (event.type?.startsWith('charge.') && typeof object.payment_intent === 'string') {
      // Refunds arrive on the charge; find the Checkout Session that created its PaymentIntent.
      const sessions = await this.api.request<{ data?: Array<{ id: string }> }>(account, 'GET', '/checkout/sessions', {
        payment_intent: object.payment_intent,
        limit: 1,
      });
      result.orderId = sessions?.data?.[0]?.id;
    }
    // No `payment`: the event's copy may be stale and lacks the expanded PaymentIntent, so the core asks for the current
    // state with `fetchStatus`, and only for its own orders.
    return result;
  }

  async cancel(account: GatewayAccount, orderId: string) {
    await this.api.request(account, 'POST', `/checkout/sessions/${encodeURIComponent(orderId)}/expire`);
  }

  async ping(account: GatewayAccount) {
    await this.api.request(account, 'GET', '/checkout/sessions', { limit: 1 });
  }
}
