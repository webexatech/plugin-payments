import { FlowExitAllException } from '@nocobase/flow-engine';
import axios, { AxiosAdapter, InternalAxiosRequestConfig } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CheckoutOrder, PublicPaymentConfig } from '../../common/constants';
import { decodeFormToken, installPaymentInterceptor, PaymentUi } from '../checkout/paymentInterceptor';
import { registerClientGateway } from '../checkout/registry';
import { CheckoutDismissedError } from '../checkout/types';

function base64url(value: object) {
  return btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const TOKEN = `${base64url({ alg: 'HS256' })}.${base64url({ formKey: 'pf1', collectionName: 'orders' })}.sig`;

const hints = { title: 'X', publicKeyLabel: 'k', secretKeyLabel: 's', keysHelp: '', webhookEvents: [] };
const openA = vi.fn();
const openB = vi.fn();
registerClientGateway({ type: 'gwa', admin: hints, open: openA });
registerClientGateway({ type: 'gwb', admin: hints, open: openB });

describe('payment interceptor', () => {
  let config: PublicPaymentConfig;
  let recordMode: CheckoutOrder['recordMode'];
  let verifyStatus: 'paid' | 'processing';
  let seq: number;
  let seen: InternalAxiosRequestConfig[];
  let ui: PaymentUi & {
    confirm: ReturnType<typeof vi.fn>;
    choose: ReturnType<typeof vi.fn>;
    notify: ReturnType<typeof vi.fn>;
  };
  let client: ReturnType<typeof axios.create>;

  const urls = () => seen.map((request) => request.url);
  const bodyOf = (url: string, index = 0) => JSON.parse(seen.filter((request) => request.url === url)[index].data);
  const submit = (data: object = { name: 'Asha' }, url = 'orders:create', token = TOKEN) =>
    client.post(url, data, { headers: token ? { 'X-Form-Token': token } : {} });

  beforeEach(() => {
    config = {
      enabled: true,
      recordMode: 'afterPayment',
      confirmBeforePay: true,
      retryAllowed: true,
      methods: [{ account: 'a1', gateway: 'gwa', label: 'Gateway A', testMode: true }],
    };
    recordMode = 'afterPayment';
    verifyStatus = 'paid';
    seq = 0;
    seen = [];
    const adapter: AxiosAdapter = async (request) => {
      seen.push(request);
      const body = (data: unknown) => ({ data: { data }, status: 200, statusText: 'OK', headers: {}, config: request });
      if (request.url === 'paymentCheckout:getConfig') {
        return body(config);
      }
      if (request.url === 'paymentCheckout:quote') {
        return body({ amount: 50000, currency: 'INR', displayAmount: '₹500.00' });
      }
      if (request.url === 'paymentCheckout:createOrder') {
        const account = JSON.parse(request.data).account;
        const order: CheckoutOrder = {
          reference: `ref_${++seq}`,
          gateway: config.methods.find((method) => method.account === account).gateway,
          account,
          amount: 50000,
          currency: 'INR',
          displayAmount: '₹500.00',
          recordMode,
          testMode: true,
          checkout: {},
        };
        return body(order);
      }
      if (request.url === 'paymentCheckout:verify') {
        return body({ reference: JSON.parse(request.data).reference, status: verifyStatus });
      }
      return body({ id: 1 });
    };
    client = axios.create({ adapter });
    ui = {
      t: (key, options) => key.replace(/{{(\w+)}}/g, (_, name) => String(options?.[name] ?? '')),
      confirm: vi.fn(async () => true),
      choose: vi.fn(async ({ choices }) => choices[0].value),
      openPanel: vi.fn(),
      notify: vi.fn(),
    };
    installPaymentInterceptor(client, { request: (request) => client.request(request) }, ui);
    openA.mockReset().mockResolvedValue({ signature: 'sig' });
    openB.mockReset().mockResolvedValue({});
  });

  it('decodes the public form claims from the token', () => {
    expect(decodeFormToken(TOKEN)).toEqual({ formKey: 'pf1', collectionName: 'orders' });
    expect(decodeFormToken('not-a-token')).toBeNull();
  });

  it('after payment: quotes, confirms, pays and verifies before the submit is sent', async () => {
    await submit({ name: 'Asha', seats: 2 });

    expect(urls()).toEqual([
      'paymentCheckout:getConfig',
      'paymentCheckout:quote',
      'paymentCheckout:createOrder',
      'paymentCheckout:verify',
      'orders:create',
    ]);
    expect(bodyOf('paymentCheckout:createOrder')).toEqual({ values: { name: 'Asha', seats: 2 }, account: 'a1' });
    expect(bodyOf('paymentCheckout:verify')).toEqual({ reference: 'ref_1', result: { signature: 'sig' } });
    expect(seen[4].headers.get('X-Payment-Reference')).toBe('ref_1');
    expect(ui.confirm).toHaveBeenCalledWith(expect.objectContaining({ okText: 'Pay ₹500.00' }));
    expect(ui.choose).not.toHaveBeenCalled();
  });

  it('lets the visitor choose between several methods and uses that gateway', async () => {
    config.methods.push({ account: 'b1', gateway: 'gwb', label: 'Gateway B', testMode: false });
    ui.choose.mockResolvedValue('b1');
    await submit();

    expect(ui.choose).toHaveBeenCalledWith(
      expect.objectContaining({
        choices: [
          { value: 'a1', label: 'Gateway A', hint: 'Test mode' },
          { value: 'b1', label: 'Gateway B', hint: undefined },
        ],
      }),
    );
    expect(ui.confirm).not.toHaveBeenCalled();
    expect(bodyOf('paymentCheckout:createOrder').account).toBe('b1');
    expect(openB).toHaveBeenCalledTimes(1);
    expect(openA).not.toHaveBeenCalled();
  });

  it('aborts the submit silently when the visitor closes the checkout, and replaces that attempt next time', async () => {
    openA.mockRejectedValueOnce(new CheckoutDismissedError());
    const error = await submit().catch((reason) => reason);

    expect(error).toBeInstanceOf(FlowExitAllException);
    expect(error.config).toEqual({ skipNotify: true });
    expect(urls()).not.toContain('orders:create');
    expect(ui.notify).toHaveBeenCalledWith('info', expect.stringContaining('cancelled'));

    await submit();
    expect(bodyOf('paymentCheckout:createOrder', 1).replaces).toBe('ref_1');
    expect(urls()).toContain('orders:create');
  });

  it('aborts without paying when the visitor cancels the choice', async () => {
    ui.confirm.mockResolvedValue(false);
    await expect(submit()).rejects.toBeInstanceOf(FlowExitAllException);
    expect(openA).not.toHaveBeenCalled();
    expect(urls()).not.toContain('paymentCheckout:createOrder');
  });

  it('skips the quote and confirmation for a single method when the form turns it off', async () => {
    config.confirmBeforePay = false;
    await submit();
    expect(ui.confirm).not.toHaveBeenCalled();
    expect(urls()).not.toContain('paymentCheckout:quote');
    expect(urls()).toContain('orders:create');
  });

  it('reuses a paid attempt when the same values are submitted again', async () => {
    let failSubmit = true;
    const adapter = client.defaults.adapter as AxiosAdapter;
    client.defaults.adapter = async (request) => {
      if (request.url === 'orders:create' && failSubmit) {
        failSubmit = false;
        seen.push(request);
        throw Object.assign(new Error('400'), { isAxiosError: true });
      }
      return adapter(request);
    };
    await expect(submit()).rejects.toThrow('400');
    await submit();
    expect(openA).toHaveBeenCalledTimes(1);
    const submits = seen.filter((request) => request.url === 'orders:create');
    expect(submits.map((request) => request.headers.get('X-Payment-Reference'))).toEqual(['ref_1', 'ref_1']);
  });

  it('delayed payments: does not submit, and tells the visitor it will be saved later', async () => {
    verifyStatus = 'processing';
    await expect(submit()).rejects.toBeInstanceOf(FlowExitAllException);
    expect(urls()).not.toContain('orders:create');
    expect(ui.notify).toHaveBeenCalledWith('info', expect.stringContaining('being processed'));
  });

  it('pending first: sends the submit with the payment, then opens the checkout', async () => {
    config.recordMode = 'pendingFirst';
    recordMode = 'pendingFirst';
    const response = await submit();

    expect(response.data.data).toEqual({ id: 1 });
    expect(urls().slice(-2)).toEqual(['orders:create', 'paymentCheckout:verify']);
    expect(seen.find((request) => request.url === 'orders:create').headers.get('X-Payment-Reference')).toBe('ref_1');
  });

  it('pending first: a retry may switch method, and declining keeps the saved submission', async () => {
    config.recordMode = 'pendingFirst';
    recordMode = 'pendingFirst';
    config.methods.push({ account: 'b1', gateway: 'gwb', label: 'Gateway B', testMode: true });
    openA.mockRejectedValue(new CheckoutDismissedError('Card declined'));
    openB.mockRejectedValue(new CheckoutDismissedError());
    // First choice before the submit, then: retry with B, then pay later.
    ui.choose.mockResolvedValueOnce('a1').mockResolvedValueOnce('b1').mockResolvedValueOnce(null);

    const response = await submit();

    expect(response.status).toBe(200);
    expect(ui.notify).toHaveBeenCalledWith('error', 'Payment failed: Card declined');
    expect(bodyOf('paymentCheckout:createOrder', 1)).toMatchObject({ account: 'b1', replaces: 'ref_1' });
    expect(openB).toHaveBeenCalledTimes(1);
    expect(ui.notify).toHaveBeenCalledWith('warning', expect.stringContaining('pending'));
    expect(urls()).not.toContain('paymentCheckout:verify');
  });

  it('leaves requests alone without a form token, on other collections, and on forms without payment', async () => {
    await submit({}, 'orders:create', '');
    await submit({}, 'attachments:create');
    expect(urls()).toEqual(['orders:create', 'attachments:create']);

    config.enabled = false;
    seen = [];
    await submit();
    expect(urls()).toEqual(['paymentCheckout:getConfig', 'orders:create']);
  });

  it('refuses to submit when no offered method can run in this browser', async () => {
    config.methods = [{ account: 'z', gateway: 'unknown', label: 'Z', testMode: true }];
    await expect(submit()).rejects.toBeInstanceOf(FlowExitAllException);
    expect(ui.notify).toHaveBeenCalledWith('error', expect.stringContaining('No payment method'));
  });

  it('caches the form settings for the page', async () => {
    await submit();
    await submit({ name: 'Other' });
    expect(urls().filter((url) => url === 'paymentCheckout:getConfig')).toHaveLength(1);
  });
});
