import { beforeEach, describe, expect, it } from 'vitest';
import {
  RazorpayApi,
  RazorpayGateway,
  RazorpayPayment,
  signForTest,
  verifyPaymentSignature,
  verifyWebhookSignature,
} from '../gateways/razorpay';
import { GatewayAccount, VerificationError } from '../gateways/types';

const account: GatewayAccount = {
  name: 'acc',
  gateway: 'razorpay',
  mode: 'test',
  publicKey: 'rzp_test_1',
  secretKey: 'key_secret',
  webhookSecret: 'hook_secret',
};

describe('Razorpay signatures', () => {
  it('verifies the checkout signature over order_id|payment_id', () => {
    const signature = signForTest('key_secret', 'order_1|pay_1');
    expect(verifyPaymentSignature('order_1', 'pay_1', signature, 'key_secret')).toBe(true);
    expect(verifyPaymentSignature('order_1', 'pay_2', signature, 'key_secret')).toBe(false);
    expect(verifyPaymentSignature('order_1', 'pay_1', signature, 'other')).toBe(false);
  });

  it('rejects malformed or missing signatures', () => {
    expect(verifyPaymentSignature('order_1', 'pay_1', undefined, 'key_secret')).toBe(false);
    expect(verifyPaymentSignature('order_1', 'pay_1', 'zz-not-hex', 'key_secret')).toBe(false);
    expect(verifyPaymentSignature('', 'pay_1', 'ab', 'key_secret')).toBe(false);
  });

  it('verifies webhook signatures over the raw body', () => {
    const raw = '{"event":"order.paid"}';
    expect(verifyWebhookSignature(raw, signForTest('hook_secret', raw), 'hook_secret')).toBe(true);
    expect(verifyWebhookSignature(Buffer.from(raw), signForTest('hook_secret', raw), 'hook_secret')).toBe(true);
    expect(verifyWebhookSignature(`${raw} `, signForTest('hook_secret', raw), 'hook_secret')).toBe(false);
    expect(verifyWebhookSignature(raw, signForTest('hook_secret', raw), '')).toBe(false);
  });
});

describe('Razorpay gateway', () => {
  let payments: RazorpayPayment[];
  let created: Parameters<RazorpayApi['createOrder']>[1][];
  let gateway: RazorpayGateway;

  beforeEach(() => {
    payments = [];
    created = [];
    const api: RazorpayApi = {
      async createOrder(_account, input) {
        created.push(input);
        return { id: 'order_1', amount: input.amount, currency: input.currency, status: 'created' };
      },
      async fetchPayment(_account, id) {
        return payments.find((payment) => payment.id === id);
      },
      async fetchOrderPayments() {
        return payments;
      },
      async capturePayment(_account, id) {
        return { ...payments.find((payment) => payment.id === id), status: 'captured' };
      },
      async ping() {},
    };
    gateway = new RazorpayGateway(api);
  });

  it('creates an order and gives the browser only what Checkout needs', async () => {
    const notes = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`field${i}`, 'x'.repeat(300)]));
    const result = await gateway.createCheckout(account, {
      reference: 'pay_abc',
      amount: 50000,
      currency: 'INR',
      description: 'Order',
      companyName: 'Acme',
      prefill: { email: 'a@example.com' },
      notes,
      capture: 'automatic',
      expiresAt: new Date(),
    });
    expect(created[0]).toMatchObject({ amount: 50000, currency: 'INR', receipt: 'pay_abc' });
    expect(Object.keys(created[0].notes)).toHaveLength(15);
    expect(Object.values(created[0].notes)[0]).toHaveLength(256);
    expect(result).toEqual({
      orderId: 'order_1',
      checkout: {
        keyId: 'rzp_test_1',
        orderId: 'order_1',
        name: 'Acme',
        description: 'Order',
        image: undefined,
        themeColor: undefined,
        prefill: { email: 'a@example.com' },
      },
    });
    expect(JSON.stringify(result)).not.toContain('key_secret');
  });

  it('confirms a signed checkout result and maps the payment', async () => {
    payments.push({ id: 'pay_1', order_id: 'order_1', amount: 50000, currency: 'INR', status: 'authorized' });
    const remote = await gateway.confirm(account, 'order_1', {
      paymentId: 'pay_1',
      signature: signForTest('key_secret', 'order_1|pay_1'),
    });
    expect(remote).toMatchObject({ id: 'pay_1', status: 'authorized', amount: 50000, currency: 'INR' });
  });

  it('refuses a forged result or a payment of another order', async () => {
    payments.push({ id: 'pay_1', order_id: 'order_9', amount: 1, currency: 'INR', status: 'captured' });
    await expect(gateway.confirm(account, 'order_1', { paymentId: 'pay_1', signature: 'ab' })).rejects.toBeInstanceOf(
      VerificationError,
    );
    await expect(
      gateway.confirm(account, 'order_1', {
        paymentId: 'pay_1',
        signature: signForTest('key_secret', 'order_1|pay_1'),
      }),
    ).rejects.toBeInstanceOf(VerificationError);
  });

  it('reports the best attempt of an order', async () => {
    expect((await gateway.fetchStatus(account, 'order_1')).status).toBe('open');
    payments.push({ id: 'pay_1', order_id: 'order_1', amount: 1, currency: 'INR', status: 'failed' });
    expect((await gateway.fetchStatus(account, 'order_1')).status).toBe('failed');
    payments.push({ id: 'pay_2', order_id: 'order_1', amount: 1, currency: 'INR', status: 'captured' });
    expect(await gateway.fetchStatus(account, 'order_1')).toMatchObject({ id: 'pay_2', status: 'paid' });
  });

  it('parses signed webhooks, including refunds', async () => {
    const raw = JSON.stringify({
      event: 'refund.processed',
      payload: {
        payment: {
          entity: {
            id: 'pay_1',
            order_id: 'order_1',
            amount: 500,
            currency: 'INR',
            status: 'refunded',
            amount_refunded: 500,
          },
        },
      },
    });
    const headers: Record<string, string> = {
      'X-Razorpay-Signature': signForTest('hook_secret', raw),
      'X-Razorpay-Event-Id': 'evt_1',
    };
    const event = await gateway.parseWebhook(account, raw, (name) => headers[name]);
    expect(event).toMatchObject({
      eventId: 'evt_1',
      type: 'refund.processed',
      orderId: 'order_1',
      payment: { status: 'paid', amountRefunded: 500 },
    });

    headers['X-Razorpay-Signature'] = signForTest('wrong', raw);
    await expect(gateway.parseWebhook(account, raw, (name) => headers[name])).rejects.toBeInstanceOf(VerificationError);
  });
});
