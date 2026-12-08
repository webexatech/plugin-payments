import { beforeEach, describe, expect, it } from 'vitest';
import {
  encodeForm,
  sessionToRemotePayment,
  StripeApi,
  StripeCheckoutSession,
  StripeGateway,
  stripeSignatureForTest,
  verifyStripeSignature,
} from '../gateways/stripe';
import { GatewayAccount, PlainObject, VerificationError } from '../gateways/types';

const account: GatewayAccount = {
  name: 'acc',
  gateway: 'stripe',
  mode: 'test',
  publicKey: 'pk_test_1',
  secretKey: 'sk_test_1',
  webhookSecret: 'whsec_1',
};

const session = (overrides: Partial<StripeCheckoutSession> = {}): StripeCheckoutSession => ({
  id: 'cs_1',
  status: 'complete',
  payment_status: 'paid',
  amount_total: 5000,
  currency: 'usd',
  payment_intent: {
    id: 'pi_1',
    status: 'succeeded',
    amount: 5000,
    currency: 'usd',
    latest_charge: { id: 'ch_1', amount_refunded: 0, payment_method_details: { type: 'card' } },
  },
  customer_details: { email: 'a@example.com', phone: null },
  ...overrides,
});

describe('Stripe helpers', () => {
  it('encodes nested params the way Stripe expects', () => {
    const encoded = encodeForm({
      mode: 'payment',
      skip: undefined,
      line_items: [{ quantity: 1, price_data: { currency: 'inr', unit_amount: 100 } }],
      expand: ['payment_intent'],
      metadata: { a: 'b' },
    });
    expect(decodeURIComponent(encoded.toString())).toBe(
      'mode=payment&line_items[0][quantity]=1&line_items[0][price_data][currency]=inr&line_items[0][price_data][unit_amount]=100&expand[0]=payment_intent&metadata[a]=b',
    );
  });

  it('verifies Stripe-Signature headers, with a replay window', () => {
    const raw = '{"id":"evt_1"}';
    const now = Date.now();
    const header = stripeSignatureForTest('whsec_1', raw, Math.floor(now / 1000));
    expect(verifyStripeSignature(raw, header, 'whsec_1', now)).toBe(true);
    expect(verifyStripeSignature(raw, `${header},v0=abc,secret=whsec_****`, 'whsec_1', now)).toBe(true);
    expect(verifyStripeSignature(raw, header, 'whsec_other', now)).toBe(false);
    expect(verifyStripeSignature(`${raw} `, header, 'whsec_1', now)).toBe(false);
    expect(verifyStripeSignature(raw, header, 'whsec_1', now + 10 * 60_000)).toBe(false);
    expect(verifyStripeSignature(raw, 'v1=abc', 'whsec_1', now)).toBe(false);
    expect(verifyStripeSignature(raw, undefined, 'whsec_1', now)).toBe(false);
  });

  it('maps Checkout Sessions to payment states', () => {
    expect(sessionToRemotePayment(session())).toEqual({
      id: 'pi_1',
      status: 'paid',
      amount: 5000,
      currency: 'USD',
      method: 'card',
      email: 'a@example.com',
      contact: undefined,
      error: undefined,
      amountRefunded: 0,
    });
    expect(sessionToRemotePayment(session({ status: 'open', payment_status: 'unpaid' })).status).toBe('open');
    expect(sessionToRemotePayment(session({ status: 'expired', payment_status: 'unpaid' })).status).toBe('expired');
    const unpaid = (status: string) =>
      sessionToRemotePayment(
        session({ payment_status: 'unpaid', payment_intent: { id: 'pi_1', status, amount: 5000, currency: 'usd' } }),
      ).status;
    expect(unpaid('requires_capture')).toBe('authorized');
    expect(unpaid('processing')).toBe('processing');
    expect(unpaid('requires_payment_method')).toBe('failed');
  });
});

describe('Stripe gateway', () => {
  let calls: Array<{ method: string; path: string; params?: PlainObject }>;
  let responses: Record<string, unknown>;
  let gateway: StripeGateway;

  beforeEach(() => {
    calls = [];
    responses = {};
    const api: StripeApi = {
      async request<T>(_account: GatewayAccount, method: 'GET' | 'POST', path: string, params?: PlainObject) {
        calls.push({ method, path, params });
        return responses[`${method} ${path}`] as T;
      },
    };
    gateway = new StripeGateway(api);
  });

  const input = {
    reference: 'pay_abc',
    amount: 5000,
    currency: 'USD',
    description: 'Order for Asha',
    prefill: { email: 'not-an-email' },
    notes: { form: 'pf1', reference: 'pay_abc' },
    capture: 'manual' as const,
    expiresAt: new Date(Date.now() + 5 * 60_000),
  };

  it('creates an embedded Checkout Session that never leaves the page', async () => {
    responses['POST /checkout/sessions'] = { id: 'cs_1', client_secret: 'cs_1_secret' };
    const result = await gateway.createCheckout(account, input);

    expect(result).toEqual({ orderId: 'cs_1', checkout: { publishableKey: 'pk_test_1', clientSecret: 'cs_1_secret' } });
    const params = calls[0].params;
    expect(params).toMatchObject({
      mode: 'payment',
      ui_mode: 'embedded_page',
      redirect_on_completion: 'never',
      client_reference_id: 'pay_abc',
      customer_email: undefined,
      line_items: [
        { quantity: 1, price_data: { currency: 'usd', unit_amount: 5000, product_data: { name: 'Order for Asha' } } },
      ],
      metadata: { form: 'pf1', reference: 'pay_abc' },
      payment_intent_data: { capture_method: 'manual' },
    });
    expect(params).not.toHaveProperty('payment_method_types');
    // Stripe needs at least 30 minutes; a shorter form limit is raised to that.
    const expiresIn = Number(params.expires_at) - Math.floor(Date.now() / 1000);
    expect(expiresIn).toBeGreaterThanOrEqual(30 * 60);
    expect(expiresIn).toBeLessThan(35 * 60);
  });

  it('confirms by asking Stripe, never trusting the browser', async () => {
    responses['GET /checkout/sessions/cs_1'] = session();
    const remote = await gateway.confirm(account, 'cs_1');
    expect(remote.status).toBe('paid');
    expect(calls[0].params).toEqual({ expand: ['payment_intent', 'payment_intent.latest_charge'] });
  });

  it('parses signed webhooks and finds the session of a refunded charge', async () => {
    const raw = JSON.stringify({ id: 'evt_1', type: 'charge.refunded', data: { object: { payment_intent: 'pi_1' } } });
    responses['GET /checkout/sessions'] = { data: [{ id: 'cs_1' }] };
    const header = stripeSignatureForTest('whsec_1', raw);
    const event = await gateway.parseWebhook(account, raw, (name) =>
      name === 'Stripe-Signature' ? header : undefined,
    );
    expect(event).toEqual({ eventId: 'evt_1', type: 'charge.refunded', orderId: 'cs_1' });

    const completed = JSON.stringify({
      id: 'evt_2',
      type: 'checkout.session.completed',
      data: { object: { id: 'cs_9' } },
    });
    const signed = stripeSignatureForTest('whsec_1', completed);
    expect((await gateway.parseWebhook(account, completed, () => signed)).orderId).toBe('cs_9');

    await expect(gateway.parseWebhook(account, raw, () => 't=1,v1=00')).rejects.toBeInstanceOf(VerificationError);
  });

  it('captures through the PaymentIntent and expires sessions on cancel', async () => {
    responses['GET /checkout/sessions/cs_1'] = session();
    await gateway.capture(account, 'cs_1', { id: 'pi_1', status: 'authorized', amount: 5000, currency: 'USD' });
    await gateway.cancel(account, 'cs_1');
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'POST /payment_intents/pi_1/capture',
      'GET /checkout/sessions/cs_1',
      'POST /checkout/sessions/cs_1/expire',
    ]);
  });
});
