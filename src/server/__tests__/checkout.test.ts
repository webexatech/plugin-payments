import { createMockServer, MockServer } from '@nocobase/test';
import crypto from 'crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PAYMENT_HEADER } from '../../common/constants';
import {
  CreateCheckoutInput,
  GatewayAccount,
  HeaderReader,
  PlainObject,
  RemotePayment,
  ServerGateway,
  VerificationError,
} from '../gateways';
import PluginPaymentsServer from '../plugin';

const WEBHOOK_SECRET = 'test_webhook_secret';
const FORM_KEY = 'pf_orders';
const PACKAGE = '@webexatech/plugin-payments';

const sign = (secret: string, payload: string) => crypto.createHmac('sha256', secret).update(payload).digest('hex');

interface FakeOrder {
  input: CreateCheckoutInput;
  account: string;
  payment?: RemotePayment;
  cancelled?: boolean;
}

/** In-memory gateway. `pay()` simulates a visitor completing the gateway's checkout. */
class FakeGateway implements ServerGateway {
  readonly title: string;
  orders = new Map<string, FakeOrder>();
  captured: string[] = [];
  private seq = 0;

  constructor(readonly type: string) {
    this.title = type === 'fake' ? 'Fake Pay' : 'Other Pay';
  }

  async createCheckout(account: GatewayAccount, input: CreateCheckoutInput) {
    const orderId = `${this.type}_order_${++this.seq}`;
    this.orders.set(orderId, { input, account: account.name });
    return { orderId, checkout: { publicKey: account.publicKey, orderId } };
  }
  async confirm(account: GatewayAccount, orderId: string, clientResult: PlainObject) {
    if (clientResult.signature !== sign(account.secretKey, orderId)) {
      throw new VerificationError('The payment signature is not valid');
    }
    return this.fetchStatus(account, orderId);
  }
  async fetchStatus(_account: GatewayAccount, orderId: string): Promise<RemotePayment> {
    const order = this.orders.get(orderId);
    return order?.payment ? { ...order.payment } : { status: 'open', amount: 0, currency: '' };
  }
  async capture(_account: GatewayAccount, orderId: string, payment: RemotePayment) {
    this.captured.push(payment.id);
    this.orders.get(orderId).payment.status = 'paid';
    return this.fetchStatus(_account, orderId);
  }
  async parseWebhook(account: GatewayAccount, rawBody: string | Buffer, header: HeaderReader) {
    if (header('X-Fake-Signature') !== sign(account.webhookSecret, rawBody.toString())) {
      throw new VerificationError();
    }
    const body = JSON.parse(rawBody.toString());
    return { eventId: body.id, type: body.type, orderId: body.orderId };
  }
  async cancel(_account: GatewayAccount, orderId: string) {
    this.orders.get(orderId).cancelled = true;
  }
  async ping() {}

  pay(orderId: string, status: RemotePayment['status'] = 'authorized', amount?: number) {
    const order = this.orders.get(orderId);
    order.payment = {
      id: `pay_${++this.seq}`,
      status,
      amount: amount ?? order.input.amount,
      currency: order.input.currency,
      method: 'upi',
      email: 'visitor@example.com',
    };
    return { signature: sign('secret_acc', orderId) };
  }
}

describe('payments on public forms', () => {
  let app: MockServer;
  let fake: FakeGateway;
  let other: FakeGateway;
  let token: string;
  let plugin: PluginPaymentsServer;

  const prefix = () => app.resourceManager.options.prefix || '';
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => {
    let request = app.agent().post(`${prefix()}/${path}`).set('X-Form-Token', token);
    for (const [key, value] of Object.entries(headers)) {
      request = request.set(key, value);
    }
    return request.send(body as object);
  };
  const createOrder = (values: unknown, extra: PlainObject = {}) =>
    post('paymentCheckout:createOrder', { values, ...extra });
  const verify = (reference: string, result: PlainObject) => post('paymentCheckout:verify', { reference, result });
  const submit = (values: unknown, reference?: string) =>
    post('orders:publicSubmit', values, reference ? { [PAYMENT_HEADER]: reference } : {});
  const setSettings = (values: Record<string, unknown>) =>
    app.db.getRepository('paymentFormSettings').update({ filter: { formKey: FORM_KEY }, values });
  const orders = () => app.db.getRepository('orders').find({ sort: ['id'] });
  const payment = (reference: string) => app.db.getRepository('paymentTransactions').findOne({ filter: { reference } });
  /** Starts a payment and returns its reference and gateway order id. */
  const start = async (values: unknown, extra: PlainObject = {}) => {
    const res = await createOrder(values, extra);
    expect(res.status).toBe(200);
    return { reference: res.body.data.reference as string, orderId: res.body.data.checkout.orderId as string };
  };

  beforeEach(async () => {
    app = await createMockServer({
      acl: true,
      plugins: [
        'error-handler',
        'field-sort',
        'auth',
        'users',
        'acl',
        'data-source-manager',
        'data-source-main',
        'system-settings',
        'ui-schema-storage',
        'public-forms',
        PACKAGE,
      ],
    });
    plugin = app.pm.get(PACKAGE) as PluginPaymentsServer;
    fake = new FakeGateway('fake');
    other = new FakeGateway('other');
    plugin.gateways.register(fake);
    plugin.gateways.register(other);

    app.db.collection({
      name: 'plans',
      fields: [
        { name: 'title', type: 'string' },
        { name: 'price', type: 'double' },
      ],
    });
    app.db.collection({
      name: 'orders',
      fields: [
        { name: 'name', type: 'string', interface: 'input' },
        { name: 'email', type: 'string', interface: 'email' },
        { name: 'seats', type: 'integer', interface: 'integer' },
        { name: 'plan', type: 'belongsTo', target: 'plans', interface: 'm2o' },
        { name: 'paymentStatus', type: 'string', interface: 'input' },
        { name: 'paidWith', type: 'string', interface: 'input' },
        { name: 'gatewayOrder', type: 'string', interface: 'input' },
        { name: 'gatewayPayment', type: 'string', interface: 'input' },
        { name: 'paid', type: 'double', interface: 'number' },
      ],
    });
    await app.db.sync();
    await app.db.getRepository('plans').create({ values: [{ id: 1, title: 'Basic', price: 499 }] });
    await app.db.getRepository('publicForms').create({
      values: { key: FORM_KEY, title: 'Orders', collection: 'main:orders', enabled: true, version: 'v2' },
    });
    await app.db.getRepository('paymentGatewayAccounts').create({
      values: [
        {
          name: 'acc',
          gateway: 'fake',
          title: 'Fake test account',
          mode: 'test',
          publicKey: 'pk_acc',
          secretKey: 'secret_acc',
          webhookSecret: WEBHOOK_SECRET,
          enabled: true,
        },
        {
          name: 'acc2',
          gateway: 'other',
          title: 'Other account',
          label: 'Cards (international)',
          mode: 'test',
          publicKey: 'pk_acc2',
          secretKey: 'secret_acc2',
          enabled: true,
        },
        {
          name: 'off',
          gateway: 'fake',
          title: 'Disabled',
          publicKey: 'pk_off',
          secretKey: 'secret_off',
          enabled: false,
        },
      ],
    });
    await app.db.getRepository('paymentFormSettings').create({
      values: {
        formKey: FORM_KEY,
        enabled: true,
        accountNames: ['acc', 'acc2', 'off'],
        amountMode: 'association',
        assocField: 'plan',
        priceField: 'price',
        quantityField: 'seats',
        recordMode: 'afterPayment',
        prefillEmailField: 'email',
        description: 'Order for {{name}}',
        statusField: 'paymentStatus',
        gatewayField: 'paidWith',
        orderIdField: 'gatewayOrder',
        paymentIdField: 'gatewayPayment',
        amountPaidField: 'paid',
      },
    });
    token = app.authManager.jwt.sign({ formKey: FORM_KEY, collectionName: 'orders', targetCollections: ['plans'] });
  });

  afterEach(async () => {
    await app.destroy();
  });

  const values = { name: 'Asha', email: 'asha@example.com', seats: 2, plan: { id: 1, price: 1 } };

  it('exposes only non-secret settings and the enabled payment methods, in order', async () => {
    const res = await app.agent().get(`${prefix()}/paymentCheckout:getConfig?formKey=${FORM_KEY}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      enabled: true,
      recordMode: 'afterPayment',
      confirmBeforePay: true,
      retryAllowed: true,
      methods: [
        { account: 'acc', gateway: 'fake', label: 'Fake Pay', testMode: true },
        { account: 'acc2', gateway: 'other', label: 'Cards (international)', testMode: true },
      ],
    });
  });

  it('quotes and creates a payment priced on the server, not on the browser', async () => {
    const quote = await post('paymentCheckout:quote', { values });
    expect(quote.body.data).toMatchObject({ amount: 99800, currency: 'INR' });

    const res = await createOrder(values);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      gateway: 'fake',
      account: 'acc',
      amount: 99800,
      currency: 'INR',
      recordMode: 'afterPayment',
      testMode: true,
      checkout: { publicKey: 'pk_acc' },
    });
    expect(res.body.data.reference).toMatch(/^pay_[\w-]{20,}$/);
    expect(JSON.stringify(res.body)).not.toContain('secret_acc');
    const order = fake.orders.get(res.body.data.checkout.orderId);
    expect(order.input).toMatchObject({
      amount: 99800,
      description: 'Order for Asha',
      prefill: { email: 'asha@example.com' },
      capture: 'automatic',
    });
  });

  it('uses the account the visitor chose, and only accounts offered on the form', async () => {
    const res = await createOrder(values, { account: 'acc2' });
    expect(res.body.data).toMatchObject({ gateway: 'other', account: 'acc2' });
    expect(other.orders.size).toBe(1);

    expect((await createOrder(values, { account: 'off' })).status).toBe(400);
    expect((await createOrder(values, { account: 'unknown' })).status).toBe(400);
  });

  it('refuses checkout calls without a valid form token', async () => {
    const res = await app.agent().post(`${prefix()}/paymentCheckout:createOrder`).send({ values });
    expect(res.status).toBe(401);
  });

  it('after payment: pays, verifies, then creates the record with payment fields', async () => {
    const { reference, orderId } = await start(values);
    const verified = await verify(reference, fake.pay(orderId));
    expect(verified.status).toBe(200);
    expect(verified.body.data).toEqual({ reference, status: 'paid' });

    const res = await submit(values, reference);
    expect(res.status).toBe(200);
    const [record] = await orders();
    const row = await payment(reference);
    expect(record.toJSON()).toMatchObject({
      name: 'Asha',
      paymentStatus: 'paid',
      paidWith: 'Fake Pay',
      gatewayOrder: orderId,
      gatewayPayment: row.get('paymentId'),
      paid: 998,
    });
    expect(row.get('recordId')).toBe(String(record.get('id')));
    expect(row.get('consumedAt')).toBeTruthy();
    // The authorized payment was captured.
    expect(fake.captured).toEqual([row.get('paymentId')]);
  });

  it('blocks submissions without a paid payment', async () => {
    expect((await submit(values)).status).toBe(402);
    expect((await submit(values, 'pay_made_up')).status).toBe(402);
    const { reference } = await start(values);
    expect((await submit(values, reference)).status).toBe(402);
    expect(await orders()).toHaveLength(0);
  });

  it('rejects a result the gateway cannot verify', async () => {
    const { reference, orderId } = await start(values);
    fake.pay(orderId);
    const res = await verify(reference, { signature: 'forged' });
    expect(res.status).toBe(400);
    expect((await payment(reference)).get('status')).toBe('created');
  });

  it('rejects changed values and reused payments', async () => {
    const { reference, orderId } = await start(values);
    await verify(reference, fake.pay(orderId));

    expect((await submit({ ...values, seats: 1 }, reference)).status).toBe(409);
    expect((await submit(values, reference)).status).toBe(200);
    expect((await submit(values, reference)).status).toBe(409);
    expect(await orders()).toHaveLength(1);
  });

  it('does not mark paid when the gateway reports another amount', async () => {
    const { reference, orderId } = await start(values);
    const res = await verify(reference, fake.pay(orderId, 'paid', 100));
    expect(res.status).toBe(402);
    expect((await payment(reference)).get('status')).toBe('created');
  });

  it('leaves forms without payment untouched', async () => {
    await setSettings({ enabled: false });
    const res = await submit({ name: 'Free' });
    expect(res.status).toBe(200);
    expect(await orders()).toHaveLength(1);
  });

  it('after payment: switching method cancels the first attempt, and a late payment on it creates nothing', async () => {
    const first = await start(values);
    const second = await start(values, { account: 'acc2', replaces: first.reference });

    const firstRow = await payment(first.reference);
    expect(firstRow.get('status')).toBe('cancelled');
    expect(firstRow.get('replacedBy')).toBe(second.reference);
    expect(fake.orders.get(first.orderId).cancelled).toBe(true);
    expect((await submit(values, first.reference)).status).toBe(409);

    // The visitor somehow still pays the first attempt: it is flagged, and no record is created from it.
    fake.pay(first.orderId, 'paid');
    await plugin.service.syncPayment(firstRow, 'admin');
    await firstRow.reload();
    expect(firstRow.get('status')).toBe('paid');
    expect(firstRow.get('error')).toContain('double payment');
    await app.db
      .getRepository('paymentTransactions')
      .model.update({ paidAt: new Date(Date.now() - 60 * 60_000) }, { where: { reference: first.reference } });
    await plugin.service.sweep();
    expect(await orders()).toHaveLength(0);
  });

  it('pending first: creates a pending record, then marks it paid on verify', async () => {
    await setSettings({ recordMode: 'pendingFirst', statusValues: { pending: 'Awaiting payment', paid: 'Paid' } });
    const { reference, orderId } = await start(values);

    expect((await submit(values, reference)).status).toBe(200);
    let [record] = await orders();
    expect(record.get('paymentStatus')).toBe('Awaiting payment');
    expect(record.get('gatewayOrder')).toBe(orderId);
    expect(record.get('gatewayPayment')).toBeNull();

    await verify(reference, fake.pay(orderId));
    [record] = await orders();
    expect(record.get('paymentStatus')).toBe('Paid');
    expect(record.get('paid')).toBe(998);
  });

  it('pending first: a retry with another method takes over the pending record', async () => {
    await setSettings({ recordMode: 'pendingFirst' });
    const first = await start(values);
    await submit(values, first.reference);

    // Values sent with a retry are ignored: the record's stored values are what is being paid for.
    const res = await createOrder({ ...values, seats: 99 }, { account: 'acc2', replaces: first.reference });
    expect(res.body.data.amount).toBe(99800);
    const second = { reference: res.body.data.reference, orderId: res.body.data.checkout.orderId };
    expect((await payment(first.reference)).get('status')).toBe('cancelled');

    other.pay(second.orderId, 'paid');
    await verify(second.reference, { signature: sign('secret_acc2', second.orderId) });
    const records = await orders();
    expect(records).toHaveLength(1);
    expect(records[0].toJSON()).toMatchObject({
      paymentStatus: 'paid',
      paidWith: 'Other Pay',
      gatewayOrder: second.orderId,
    });
    // The new attempt cannot be used to create a second record.
    expect((await submit(values, second.reference)).status).toBe(409);
  });

  it('never cancels a paid attempt, and refuses a retry for a pending record that got paid meanwhile', async () => {
    const first = await start(values);
    await verify(first.reference, fake.pay(first.orderId));
    expect((await createOrder(values, { replaces: first.reference })).status).toBe(200);
    expect((await payment(first.reference)).get('status')).toBe('paid');

    await setSettings({ recordMode: 'pendingFirst' });
    const pending = await start(values);
    await submit(values, pending.reference);
    fake.pay(pending.orderId, 'paid');
    await plugin.service.syncPayment(await payment(pending.reference), 'sweep');
    expect((await createOrder(values, { replaces: pending.reference })).status).toBe(409);
  });

  it('delayed payments: verify reports processing, and the record is created once the gateway confirms', async () => {
    await setSettings({ createIfAbandoned: false });
    const { reference, orderId } = await start(values);
    const res = await verify(reference, fake.pay(orderId, 'processing'));
    expect(res.body.data.status).toBe('processing');
    expect((await submit(values, reference)).status).toBe(402);

    fake.orders.get(orderId).payment.status = 'paid';
    const row = await payment(reference);
    await plugin.service.syncPayment(row, 'sweep');
    await app.db
      .getRepository('paymentTransactions')
      .model.update({ paidAt: new Date(Date.now() - 60 * 60_000) }, { where: { reference } });
    await plugin.service.sweep();
    const records = await orders();
    expect(records).toHaveLength(1);
    expect(records[0].get('paymentStatus')).toBe('paid');
  });

  describe('webhook', () => {
    const sendWebhook = (body: object, secret = WEBHOOK_SECRET, account = 'acc') => {
      const raw = JSON.stringify(body);
      return app
        .agent()
        .post(`${prefix()}/paymentWebhook:receive?account=${account}`)
        .set('Content-Type', 'application/json')
        .set('X-Fake-Signature', sign(secret, raw))
        .send(raw);
    };

    it('rejects a bad signature, and accounts without a webhook secret', async () => {
      expect((await sendWebhook({ id: 'evt', type: 'paid' }, 'wrong')).status).toBe(401);
      expect((await sendWebhook({ id: 'evt', type: 'paid' }, WEBHOOK_SECRET, 'acc2')).status).toBe(400);
    });

    it('settles from the gateway state, and ignores duplicates', async () => {
      const { reference, orderId } = await start(values);
      fake.pay(orderId, 'paid');
      const body = { id: 'evt_1', type: 'payment.paid', orderId };
      expect((await sendWebhook(body)).status).toBe(200);
      expect((await sendWebhook(body)).body.duplicate).toBe(true);

      const row = await payment(reference);
      expect(row.get('status')).toBe('paid');
      expect(row.get('paymentId')).toBeTruthy();
    });

    it('marks a fully refunded pending-first record as refunded', async () => {
      await setSettings({ recordMode: 'pendingFirst' });
      const { reference, orderId } = await start(values);
      await submit(values, reference);
      fake.pay(orderId, 'paid');
      fake.orders.get(orderId).payment.amountRefunded = 99800;
      await sendWebhook({ id: 'evt_r', type: 'refund', orderId });
      expect((await payment(reference)).get('status')).toBe('refunded');
      expect((await orders())[0].get('paymentStatus')).toBe('refunded');
    });

    it('ignores orders it did not create', async () => {
      const res = await sendWebhook({ id: 'evt_x', type: 'payment.paid', orderId: 'order_other' });
      expect(res.status).toBe(200);
      expect(res.body.handled).toBe(false);
    });
  });

  describe('sweep', () => {
    const age = async (reference: string, field: 'createdAt' | 'paidAt', minutes: number) => {
      await app.db
        .getRepository('paymentTransactions')
        .model.update({ [field]: new Date(Date.now() - minutes * 60_000) }, { where: { reference }, silent: true });
    };

    it('creates the record once for a paid visitor who never came back', async () => {
      const { reference, orderId } = await start(values);
      await verify(reference, fake.pay(orderId));
      await age(reference, 'paidAt', 20);

      await plugin.service.sweep();
      await plugin.service.sweep();

      const records = await orders();
      expect(records).toHaveLength(1);
      expect(records[0].get('paymentStatus')).toBe('paid');
      expect((await submit(values, reference)).status).toBe(409);
    });

    it('settles open payments without a webhook, and expires stale ones', async () => {
      const first = await start(values);
      const second = await start(values);
      fake.pay(first.orderId, 'paid');
      await age(first.reference, 'createdAt', 10);
      await age(second.reference, 'createdAt', 40);

      await plugin.service.sweep();

      expect((await payment(first.reference)).get('status')).toBe('paid');
      expect((await payment(second.reference)).get('status')).toBe('expired');
      expect(fake.orders.get(second.orderId).cancelled).toBe(true);
    });
  });

  it('keeps stored secrets when an account is saved with blank secrets', async () => {
    await app.db
      .getRepository('paymentGatewayAccounts')
      .update({ filterByTk: 'acc', values: { title: 'Renamed', secretKey: '' } });
    const account = await app.db.getRepository('paymentGatewayAccounts').findOne({ filterByTk: 'acc' });
    expect(account.get('secretKey')).toBe('secret_acc');
    expect(account.toJSON()).not.toHaveProperty('secretKey');
  });
});
