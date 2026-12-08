import crypto from 'crypto';
import {
  GatewayAccount,
  GatewayApiError,
  PlainObject,
  RemotePayment,
  ServerGateway,
  WebhookEvent,
  VerificationError,
} from './types';

const API_BASE = 'https://api.razorpay.com/v1';
const REQUEST_TIMEOUT_MS = 20_000;
/** Razorpay allows at most 15 notes per order. */
const MAX_NOTES = 15;

export interface RazorpayOrder {
  id: string;
  amount: number;
  currency: string;
  receipt?: string;
  status: string;
}

export interface RazorpayPayment {
  id: string;
  order_id?: string;
  amount: number;
  currency: string;
  status: 'created' | 'authorized' | 'captured' | 'refunded' | 'failed' | string;
  method?: string;
  email?: string;
  contact?: string;
  error_description?: string;
  amount_refunded?: number;
}

/** The Razorpay REST calls the adapter makes. Tests replace it with a fake. */
export interface RazorpayApi {
  createOrder(
    account: GatewayAccount,
    input: { amount: number; currency: string; receipt: string; notes: Record<string, string> },
  ): Promise<RazorpayOrder>;
  fetchPayment(account: GatewayAccount, paymentId: string): Promise<RazorpayPayment>;
  /** All payment attempts made against an order. */
  fetchOrderPayments(account: GatewayAccount, orderId: string): Promise<RazorpayPayment[]>;
  capturePayment(
    account: GatewayAccount,
    paymentId: string,
    amount: number,
    currency: string,
  ): Promise<RazorpayPayment>;
  ping(account: GatewayAccount): Promise<void>;
}

async function call<T>(account: GatewayAccount, method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const auth = Buffer.from(`${account.publicKey}:${account.secretKey}`).toString('base64');
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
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
    const error = (data as { error?: { code?: string; description?: string } } | undefined)?.error;
    throw new GatewayApiError(
      error?.description || `Razorpay request failed with HTTP ${response.status}`,
      response.status,
      error?.code,
    );
  }
  return data as T;
}

export const razorpayHttpApi: RazorpayApi = {
  createOrder: (account, input) => call<RazorpayOrder>(account, 'POST', '/orders', input),
  fetchPayment: (account, paymentId) =>
    call<RazorpayPayment>(account, 'GET', `/payments/${encodeURIComponent(paymentId)}`),
  async fetchOrderPayments(account, orderId) {
    const result = await call<{ items?: RazorpayPayment[] }>(
      account,
      'GET',
      `/orders/${encodeURIComponent(orderId)}/payments`,
    );
    return result?.items || [];
  },
  capturePayment: (account, paymentId, amount, currency) =>
    call<RazorpayPayment>(account, 'POST', `/payments/${encodeURIComponent(paymentId)}/capture`, { amount, currency }),
  async ping(account) {
    await call<unknown>(account, 'GET', '/orders?count=1');
  },
};

function hmacHex(secret: string, payload: string | Buffer) {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

/** Constant-time comparison of an expected hex digest with a value received from outside. */
export function safeEqualHex(expected: string, actual: unknown) {
  if (typeof actual !== 'string' || !/^[0-9a-f]+$/i.test(actual)) {
    return false;
  }
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(actual, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Checkout success handler signature: HMAC-SHA256(`order_id|payment_id`, key secret). */
export function verifyPaymentSignature(orderId: string, paymentId: string, signature: unknown, keySecret: string) {
  if (!orderId || !paymentId || !keySecret) {
    return false;
  }
  return safeEqualHex(hmacHex(keySecret, `${orderId}|${paymentId}`), signature);
}

/** Webhook signature: HMAC-SHA256(raw request body, webhook secret), sent in `X-Razorpay-Signature`. */
export function verifyWebhookSignature(rawBody: string | Buffer, signature: unknown, webhookSecret: string) {
  if (!webhookSecret || rawBody === undefined || rawBody === null) {
    return false;
  }
  return safeEqualHex(hmacHex(webhookSecret, rawBody), signature);
}

/** Signs a payload the way Razorpay does. For tests. */
export function signForTest(secret: string, payload: string) {
  return hmacHex(secret, payload);
}

export function toRemotePayment(payment: RazorpayPayment): RemotePayment {
  const statuses: Record<string, RemotePayment['status']> = {
    captured: 'paid',
    refunded: 'paid',
    authorized: 'authorized',
    failed: 'failed',
  };
  return {
    id: payment.id,
    status: statuses[payment.status] || 'open',
    amount: Number(payment.amount),
    currency: payment.currency,
    method: payment.method,
    email: payment.email,
    contact: payment.contact,
    error: payment.error_description,
    amountRefunded: Number(payment.amount_refunded) || 0,
  };
}

interface RazorpayWebhookBody {
  event?: string;
  payload?: {
    payment?: { entity?: RazorpayPayment };
    order?: { entity?: { id?: string } };
  };
}

/** Razorpay Orders API + Standard Checkout. */
export class RazorpayGateway implements ServerGateway {
  readonly type = 'razorpay';
  readonly title = 'Razorpay';

  constructor(private readonly api: RazorpayApi = razorpayHttpApi) {}

  async createCheckout(account: GatewayAccount, input: Parameters<ServerGateway['createCheckout']>[1]) {
    const notes: Record<string, string> = {};
    for (const [key, value] of Object.entries(input.notes)) {
      if (Object.keys(notes).length < MAX_NOTES) {
        notes[key.slice(0, 40)] = value.slice(0, 256);
      }
    }
    const order = await this.api.createOrder(account, {
      amount: input.amount,
      currency: input.currency,
      receipt: input.reference.slice(0, 40),
      notes,
    });
    return {
      orderId: order.id,
      checkout: {
        keyId: account.publicKey,
        orderId: order.id,
        name: input.companyName,
        description: input.description,
        image: input.logoUrl,
        themeColor: input.themeColor,
        prefill: input.prefill,
      },
    };
  }

  async confirm(account: GatewayAccount, orderId: string, clientResult: PlainObject) {
    const paymentId = String(clientResult.paymentId || '');
    if (!verifyPaymentSignature(orderId, paymentId, clientResult.signature, account.secretKey)) {
      throw new VerificationError('The payment signature is not valid');
    }
    const payment = await this.api.fetchPayment(account, paymentId);
    if (payment.order_id && payment.order_id !== orderId) {
      throw new VerificationError('The payment does not belong to this order');
    }
    return toRemotePayment(payment);
  }

  async fetchStatus(account: GatewayAccount, orderId: string): Promise<RemotePayment> {
    const attempts = await this.api.fetchOrderPayments(account, orderId);
    const best =
      attempts.find((item) => item.status === 'captured' || item.status === 'refunded') ||
      attempts.find((item) => item.status === 'authorized') ||
      attempts.find((item) => item.status === 'failed');
    return best ? toRemotePayment(best) : { status: 'open', amount: 0, currency: '' };
  }

  async capture(account: GatewayAccount, _orderId: string, payment: RemotePayment) {
    return toRemotePayment(await this.api.capturePayment(account, payment.id, payment.amount, payment.currency));
  }

  async parseWebhook(account: GatewayAccount, rawBody: string | Buffer, header: (name: string) => string | undefined) {
    if (!verifyWebhookSignature(rawBody, header('X-Razorpay-Signature'), account.webhookSecret)) {
      throw new VerificationError();
    }
    const body = JSON.parse(rawBody.toString()) as RazorpayWebhookBody;
    const entity = body.payload?.payment?.entity;
    const event: WebhookEvent = {
      eventId: header('X-Razorpay-Event-Id') || undefined,
      type: body.event || 'unknown',
      orderId: entity?.order_id || body.payload?.order?.entity?.id,
    };
    if (entity) {
      event.payment = toRemotePayment(entity);
    }
    return event;
  }

  ping(account: GatewayAccount) {
    return this.api.ping(account);
  }
}
