import type { Model } from '@nocobase/database';
import type Application from '@nocobase/server';
import crypto from 'crypto';
import {
  CheckoutOrder,
  COLLECTION_ACCOUNTS,
  COLLECTION_FORM_SETTINGS,
  COLLECTION_PAYMENTS,
  currencyFractionDigits,
  DEFAULT_STATUS_VALUES,
  formatMinorAmount,
  PaymentMethodOption,
  PaymentQuote,
  PaymentStatus,
  PublicPaymentConfig,
  RecordMode,
  StatusValues,
  VerifyResult,
} from '../common/constants';
import { AmountDataAccess, AmountError, AmountSettings, computeAmount } from './amount';
import {
  GatewayAccount,
  GatewayApiError,
  GatewayRegistry,
  HeaderReader,
  RemotePayment,
  ServerGateway,
  VerificationError,
} from './gateways';
import { getPath, hashValues, isPlainObject, PlainObject, scalarText } from './values';

/** An error with an HTTP status whose message is an i18n key of this plugin. */
export class PaymentError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly params: Record<string, string | number> = {},
  ) {
    super(message);
    this.name = 'PaymentError';
  }
}

export interface FormSettings extends AmountSettings {
  formKey: string;
  enabled?: boolean;
  accountNames?: string[] | null;
  recordMode?: RecordMode | string | null;
  companyName?: string | null;
  description?: string | null;
  logoUrl?: string | null;
  themeColor?: string | null;
  prefillNameField?: string | null;
  prefillEmailField?: string | null;
  prefillContactField?: string | null;
  notesFields?: string[] | null;
  statusField?: string | null;
  statusValues?: StatusValues | null;
  gatewayField?: string | null;
  orderIdField?: string | null;
  paymentIdField?: string | null;
  amountPaidField?: string | null;
  confirmBeforePay?: boolean;
  retryAllowed?: boolean;
  autoCapture?: boolean;
  orderExpiryMinutes?: number | null;
  createIfAbandoned?: boolean;
  abandonedAfterMinutes?: number | null;
}

export interface PublicFormTarget {
  formKey: string;
  dataSourceKey: string;
  collectionName: string;
}

interface ResolvedAccount {
  account: GatewayAccount;
  gateway: ServerGateway;
  label: string;
}

interface PaymentEvent {
  at: string;
  type: string;
  detail?: string;
  eventId?: string;
}

interface RecordRepository {
  find(options: { filter: PlainObject }): Promise<unknown[]>;
  create(options: { values: PlainObject }): Promise<unknown>;
  update(options: { filterByTk: string | number; values: PlainObject }): Promise<unknown>;
}

interface CollectionFieldLike {
  type?: string;
  options?: { type?: string; target?: string; targetKey?: string };
}

interface CollectionManagerLike {
  getCollection(name: string): { getField(name: string): CollectionFieldLike | undefined } | undefined;
  getRepository(name: string): RecordRepository;
}

/** Statuses a payment can still move on from by itself, so the sweep keeps asking the gateway about them. */
const OPEN_STATUSES: PaymentStatus[] = ['created', 'failed', 'processing'];
/** Statuses an attempt may be replaced from: nothing was paid. */
const REPLACEABLE_STATUSES: PaymentStatus[] = ['created', 'failed', 'expired'];
const SWEEP_MIN_AGE_MINUTES = 5;
/** Delayed methods (bank debits) can take days; stop asking after this. */
const SWEEP_MAX_AGE_DAYS = 14;
const MAX_NOTES = 13;

function toPlain(value: unknown): PlainObject {
  if (value && typeof value === 'object' && 'toJSON' in value && typeof value.toJSON === 'function') {
    return value.toJSON() as PlainObject;
  }
  return isPlainObject(value) ? value : {};
}

/** The id of a record returned by a create action, whatever shape the body has. */
export function getRecordId(body: unknown): string | number | null {
  const record = isPlainObject(body) && 'data' in body ? body.data : body;
  if (!record || typeof record !== 'object') {
    return null;
  }
  if ('get' in record && typeof record.get === 'function') {
    const model = record as Model;
    const key = (model.constructor as typeof Model).primaryKeyAttribute || 'id';
    return model.get(key) as string | number;
  }
  const id = (record as PlainObject).id;
  return typeof id === 'string' || typeof id === 'number' ? id : null;
}

function parseFormCollection(collection: unknown) {
  const keys = String(collection ?? '').split(':');
  const collectionName = keys.pop() || '';
  return { collectionName, dataSourceKey: keys.pop() || 'main' };
}

function newReference() {
  return `pay_${crypto.randomBytes(16).toString('base64url')}`;
}

export class PaymentService {
  constructor(
    private readonly app: Application,
    readonly gateways: GatewayRegistry,
  ) {}

  private get db() {
    return this.app.db;
  }

  private get payments() {
    return this.db.getRepository(COLLECTION_PAYMENTS);
  }

  // ---------------------------------------------------------------- lookups

  async getFormSettings(formKey: string): Promise<FormSettings | null> {
    if (!formKey) {
      return null;
    }
    const record = await this.db.getRepository(COLLECTION_FORM_SETTINGS).findOne({ filter: { formKey } });
    return record ? (record.toJSON() as FormSettings) : null;
  }

  /** The public-forms plugin owns this collection; without it the plugin has nothing to attach payments to. */
  publicForms() {
    if (!this.db.getCollection('publicForms')) {
      throw new PaymentError(400, 'Enable the Public forms plugin first');
    }
    return this.db.getRepository('publicForms');
  }

  async getPublicFormTarget(formKey: string): Promise<PublicFormTarget> {
    const form = await this.publicForms().findOne({ filter: { key: formKey } });
    if (!form) {
      throw new PaymentError(404, 'The form is not found');
    }
    if (!form.get('enabled')) {
      throw new PaymentError(403, 'The form is not enabled');
    }
    return { formKey, ...parseFormCollection(form.get('collection')) };
  }

  /** Decodes and checks the public form token the browser holds (`X-Form-Token`). */
  async checkFormToken(token: string | undefined, formKey?: string) {
    if (!token) {
      throw new PaymentError(401, 'Public form token is required');
    }
    let decoded: PlainObject;
    try {
      decoded = (await this.app.authManager.jwt.decode(token)) as PlainObject;
    } catch {
      throw new PaymentError(401, 'Invalid public form token');
    }
    const tokenFormKey = typeof decoded?.formKey === 'string' ? decoded.formKey : '';
    if (!tokenFormKey || (formKey && tokenFormKey !== formKey)) {
      throw new PaymentError(401, 'Invalid public form token');
    }
    return this.getPublicFormTarget(tokenFormKey);
  }

  gatewayFor(type: string): ServerGateway {
    const gateway = this.gateways.get(type);
    if (!gateway) {
      throw new PaymentError(400, 'The payment gateway "{{gateway}}" is not available', { gateway: type || '-' });
    }
    return gateway;
  }

  /** Hidden fields are not in `toJSON()`, so read them with `get()`. Secrets may be `{{$env.NAME}}` templates. */
  resolveAccount(record: Model): ResolvedAccount {
    const render = (value: unknown) => {
      const text = typeof value === 'string' ? value.trim() : '';
      if (!text) {
        return '';
      }
      const rendered = this.app.environment?.renderJsonTemplate(text);
      return typeof rendered === 'string' ? rendered.trim() : '';
    };
    const gateway = this.gatewayFor(record.get('gateway') as string);
    const account: GatewayAccount = {
      name: record.get('name') as string,
      gateway: gateway.type,
      mode: (record.get('mode') as string) || 'test',
      publicKey: render(record.get('publicKey')),
      secretKey: render(record.get('secretKey')),
      webhookSecret: render(record.get('webhookSecret')),
    };
    if (!account.publicKey || !account.secretKey) {
      throw new PaymentError(400, 'The payment account "{{name}}" has no public key or secret key', {
        name: (record.get('title') as string) || account.name,
      });
    }
    return { account, gateway, label: (record.get('label') as string) || gateway.title };
  }

  async getAccount(name: string | null | undefined, { requireEnabled = true } = {}): Promise<ResolvedAccount> {
    const record = name ? await this.db.getRepository(COLLECTION_ACCOUNTS).findOne({ filter: { name } }) : null;
    if (!record || (requireEnabled && !record.get('enabled'))) {
      throw new PaymentError(400, 'The payment account is not found or not enabled');
    }
    return this.resolveAccount(record);
  }

  /** The form's accounts that can take payments now, in the order the form lists them. */
  async formAccounts(settings: FormSettings) {
    const names = Array.isArray(settings.accountNames) ? settings.accountNames.filter(Boolean) : [];
    if (!names.length) {
      return [];
    }
    const records = await this.db
      .getRepository(COLLECTION_ACCOUNTS)
      .find({ filter: { name: { $in: names }, enabled: true } });
    const byName = new Map<string, Model>(records.map((record) => [record.get('name') as string, record]));
    const accounts: Array<ResolvedAccount & { title: string }> = [];
    for (const name of names) {
      const record = byName.get(name);
      if (!record || !this.gateways.get(record.get('gateway') as string)) {
        continue;
      }
      try {
        accounts.push({ ...this.resolveAccount(record), title: (record.get('title') as string) || name });
      } catch (error) {
        this.app.logger.warn(`[payments] account ${name} skipped: ${(error as Error).message}`);
      }
    }
    return accounts;
  }

  private collectionManager(dataSourceKey: string): CollectionManagerLike {
    const dataSource = this.app.dataSourceManager.dataSources.get(dataSourceKey);
    if (!dataSource) {
      throw new PaymentError(400, 'The data source "{{name}}" is not found', { name: dataSourceKey });
    }
    return dataSource.collectionManager as unknown as CollectionManagerLike;
  }

  amountDataAccess(target: Pick<PublicFormTarget, 'dataSourceKey' | 'collectionName'>): AmountDataAccess {
    const manager = this.collectionManager(target.dataSourceKey);
    return {
      getField: (name) => {
        const field = manager.getCollection(target.collectionName)?.getField(name);
        if (!field) {
          return undefined;
        }
        return {
          type: field.options?.type || field.type || '',
          target: field.options?.target,
          targetKey: field.options?.targetKey,
        };
      },
      findRecords: async (collectionName, targetKey, keys) => {
        const records = await manager.getRepository(collectionName).find({ filter: { [targetKey]: { $in: keys } } });
        return records.map(toPlain);
      },
    };
  }

  statusValues(settings: FormSettings | null): Required<StatusValues> {
    const values = { ...DEFAULT_STATUS_VALUES };
    const configured = isPlainObject(settings?.statusValues) ? settings.statusValues : {};
    for (const key of Object.keys(values) as Array<keyof StatusValues>) {
      const value = configured[key];
      if (typeof value === 'string' && value.trim()) {
        values[key] = value.trim();
      }
    }
    return values;
  }

  // ---------------------------------------------------------------- browser-facing actions

  async getPublicConfig(formKey: string): Promise<PublicPaymentConfig> {
    const settings = await this.getFormSettings(formKey);
    if (!settings?.enabled) {
      return { enabled: false };
    }
    const methods: PaymentMethodOption[] = (await this.formAccounts(settings)).map(({ account, label }) => ({
      account: account.name,
      gateway: account.gateway,
      label,
      testMode: account.mode !== 'live',
    }));
    return {
      enabled: true,
      recordMode: settings.recordMode === 'pendingFirst' ? 'pendingFirst' : 'afterPayment',
      confirmBeforePay: settings.confirmBeforePay !== false,
      retryAllowed: settings.retryAllowed !== false,
      methods,
    };
  }

  private async requireEnabledSettings(formKey: string) {
    const settings = await this.getFormSettings(formKey);
    if (!settings?.enabled) {
      throw new PaymentError(400, 'Payment is not enabled for this form');
    }
    return settings;
  }

  /** Price check without creating a payment, so the visitor sees the amount before choosing how to pay. */
  async quote(target: PublicFormTarget, values: unknown): Promise<PaymentQuote> {
    const settings = await this.requireEnabledSettings(target.formKey);
    const { amount, currency } = await computeAmount(settings, values, this.amountDataAccess(target));
    return { amount, currency, displayAmount: formatMinorAmount(amount, currency) };
  }

  async findPaymentByReference(reference: string) {
    if (!reference) {
      return null;
    }
    return this.payments.findOne({ filter: { reference } });
  }

  /**
   * Starts a payment with one of the form's accounts. `replaces` names the visitor's previous attempt on this page: it is
   * cancelled so it cannot be paid as well, and in "pending first" mode the new attempt takes over its record.
   */
  async createOrder(
    target: PublicFormTarget,
    input: { values: unknown; account?: string; replaces?: string },
  ): Promise<CheckoutOrder> {
    const settings = await this.requireEnabledSettings(target.formKey);
    const accounts = await this.formAccounts(settings);
    const chosen = input.account ? accounts.find((item) => item.account.name === input.account) : accounts[0];
    if (!chosen) {
      throw new PaymentError(400, 'This payment method is not available for this form');
    }
    const { account, gateway } = chosen;

    let previous = input.replaces ? await this.findPaymentByReference(input.replaces) : null;
    if (previous && (previous.get('formKey') !== target.formKey || previous.get('replacedBy'))) {
      previous = null;
    }
    if (previous && !REPLACEABLE_STATUSES.includes(previous.get('status') as PaymentStatus)) {
      if (previous.get('recordId')) {
        // A retry for a "pending first" record that got paid meanwhile (for example by a late webhook).
        throw new PaymentError(409, 'This payment is already complete');
      }
      // A paid "after payment" attempt is never cancelled: if its submit never happens, the sweep saves it.
      previous = null;
    }
    // A "pending first" record already exists for the previous attempt: keep paying for exactly what it holds.
    const takesOverRecord = !!previous?.get('recordId');
    const recordMode: RecordMode = takesOverRecord
      ? (previous.get('recordMode') as RecordMode)
      : settings.recordMode === 'pendingFirst'
        ? 'pendingFirst'
        : 'afterPayment';
    const plainValues: PlainObject = takesOverRecord
      ? (previous.get('values') as PlainObject) || {}
      : isPlainObject(input.values)
        ? input.values
        : {};
    const { amount, currency } = await computeAmount(settings, plainValues, this.amountDataAccess(target));

    const reference = newReference();
    const row = await this.payments.create({
      values: {
        reference,
        formKey: target.formKey,
        gateway: gateway.type,
        accountName: account.name,
        mode: account.mode,
        recordMode,
        amount,
        currency,
        status: 'created',
        valuesHash: hashValues(plainValues),
        values: plainValues,
        dataSourceKey: target.dataSourceKey,
        collectionName: target.collectionName,
        recordId: takesOverRecord ? previous.get('recordId') : null,
        consumedAt: takesOverRecord ? previous.get('consumedAt') || new Date() : null,
        events: [],
      },
    });

    const notes: Record<string, string> = { form: target.formKey, reference };
    for (const field of settings.notesFields || []) {
      const text = scalarText(getPath(plainValues, field), 256);
      if (text && Object.keys(notes).length < MAX_NOTES + 2) {
        notes[field] = text;
      }
    }
    const prefill = {
      name: scalarText(getPath(plainValues, settings.prefillNameField)),
      email: scalarText(getPath(plainValues, settings.prefillEmailField)),
      contact: scalarText(getPath(plainValues, settings.prefillContactField)),
    };
    const expiryMinutes = Math.max(SWEEP_MIN_AGE_MINUTES, Number(settings.orderExpiryMinutes) || 30);

    let created: Awaited<ReturnType<ServerGateway['createCheckout']>>;
    try {
      created = await gateway.createCheckout(account, {
        reference,
        amount,
        currency,
        description: this.renderDescription(settings.description, plainValues),
        companyName: settings.companyName || undefined,
        logoUrl: settings.logoUrl || undefined,
        themeColor: settings.themeColor || undefined,
        prefill,
        notes,
        capture: settings.autoCapture === false ? 'manual' : 'automatic',
        expiresAt: new Date(Date.now() + expiryMinutes * 60_000),
      });
    } catch (error) {
      await row.destroy();
      if (error instanceof GatewayApiError) {
        throw new PaymentError(502, '{{gateway}} could not start the payment: {{reason}}', {
          gateway: gateway.title,
          reason: error.message,
        });
      }
      throw error;
    }
    await row.update({ orderId: created.orderId });
    if (previous) {
      await this.replace(previous, reference);
    }

    return {
      reference,
      gateway: gateway.type,
      account: account.name,
      amount,
      currency,
      displayAmount: formatMinorAmount(amount, currency),
      recordMode,
      testMode: account.mode !== 'live',
      checkout: created.checkout,
    };
  }

  /** Cancels an unpaid attempt the visitor gave up on for a new one. */
  private async replace(previous: Model, reference: string) {
    const [updated] = await this.payments.model.update(
      { status: 'cancelled', replacedBy: reference },
      { where: { id: previous.get('id'), status: REPLACEABLE_STATUSES, replacedBy: null } },
    );
    if (!updated) {
      return;
    }
    await previous.reload();
    await this.logEvent(previous, 'replaced', reference);
    try {
      const { account, gateway } = await this.getAccount(previous.get('accountName') as string, {
        requireEnabled: false,
      });
      await gateway.cancel?.(account, previous.get('orderId') as string);
    } catch (error) {
      await this.logEvent(previous, 'cancel.failed', (error as Error).message);
    }
  }

  /** Fills `{{field}}` placeholders with submitted values (plain text only). */
  renderDescription(template: string | null | undefined, values: PlainObject) {
    if (!template) {
      return undefined;
    }
    const text = template.replace(
      /{{\s*([\w$.-]+)\s*}}/g,
      (_, path: string) => scalarText(getPath(values, path)) ?? '',
    );
    return text.trim().slice(0, 255) || undefined;
  }

  /** Called by the browser once the gateway's checkout reports success. */
  async verify(target: PublicFormTarget, reference: string, clientResult: PlainObject): Promise<VerifyResult> {
    const payment = await this.findPaymentByReference(reference);
    if (!payment || payment.get('formKey') !== target.formKey) {
      throw new PaymentError(404, 'The payment is not found');
    }
    const { account, gateway } = await this.getAccount(payment.get('accountName') as string, { requireEnabled: false });
    let remote: RemotePayment;
    try {
      remote = await gateway.confirm(account, payment.get('orderId') as string, clientResult);
    } catch (error) {
      if (error instanceof VerificationError) {
        await this.logEvent(payment, 'verify.rejected', error.message);
        throw new PaymentError(400, error.message);
      }
      throw error;
    }
    await this.settle(payment, remote, 'verify');
    await payment.reload();
    const status = payment.get('status') as PaymentStatus;
    if (status === 'paid' || status === 'processing') {
      return { reference, status };
    }
    throw new PaymentError(402, 'The payment was not completed');
  }

  // ---------------------------------------------------------------- payment state

  /** Applies a payment as the gateway reports it: captures it if needed, then records the outcome. */
  async settle(payment: Model, remote: RemotePayment, source: string, eventId?: string) {
    const settings = await this.getFormSettings(payment.get('formKey') as string);
    const manualCapture = settings?.autoCapture === false;
    let current = remote;
    if (current.status === 'authorized' && !manualCapture) {
      const { account, gateway } = await this.getAccount(payment.get('accountName') as string, {
        requireEnabled: false,
      });
      const orderId = payment.get('orderId') as string;
      try {
        current = await gateway.capture(account, orderId, current);
      } catch (error) {
        // Another node, or the gateway's own auto-capture, may have captured it already.
        current = await gateway.fetchStatus(account, orderId);
        if (current.status !== 'paid') {
          await this.logEvent(payment, 'capture.failed', (error as Error).message);
          throw new PaymentError(502, 'The payment could not be captured: {{reason}}', {
            reason: (error as Error).message,
          });
        }
      }
    }
    if (current.status === 'paid' || (current.status === 'authorized' && manualCapture)) {
      if (Number(current.amountRefunded) > 0 && Number(current.amountRefunded) >= Number(payment.get('amount'))) {
        await this.markRefunded(payment, current, source, eventId);
      } else {
        await this.markPaid(payment, current, source, eventId);
      }
    } else if (current.status === 'processing') {
      await this.markProcessing(payment, current, source, eventId);
    } else if (current.status === 'failed') {
      await this.markFailed(payment, current.error || 'failed', source, eventId);
    } else if (current.status === 'expired') {
      await this.markExpired(payment, source);
    } else if (eventId) {
      await this.logEvent(payment, `${source}.${current.status}`, current.id, eventId);
    }
  }

  private paymentDetails(remote: RemotePayment) {
    return {
      paymentId: remote.id || null,
      method: remote.method || null,
      email: remote.email || null,
      contact: remote.contact || null,
    };
  }

  async markPaid(payment: Model, remote: RemotePayment, source: string, eventId?: string) {
    if (Number(remote.amount) !== Number(payment.get('amount')) || remote.currency !== payment.get('currency')) {
      await this.logEvent(payment, 'amount.mismatch', `${remote.amount} ${remote.currency}`, eventId);
      await payment.update({ error: `Paid amount ${remote.amount} ${remote.currency} does not match the payment` });
      return;
    }
    const alreadyPaid = payment.get('status') === 'paid' && payment.get('paymentId') === (remote.id || null);
    const replaced = !!payment.get('replacedBy');
    if (!alreadyPaid) {
      await payment.update({
        status: 'paid',
        ...this.paymentDetails(remote),
        paidAt: payment.get('paidAt') || new Date(),
        error: replaced
          ? 'Paid after the visitor started another payment attempt. Check for a double payment and refund one.'
          : null,
      });
    }
    await this.logEvent(payment, `paid.${source}`, remote.id, eventId);
    if (!alreadyPaid && !replaced) {
      await this.updateLinkedRecord(payment, 'paid');
    }
  }

  async markProcessing(payment: Model, remote: RemotePayment, source: string, eventId?: string) {
    if (payment.get('status') === 'created' || payment.get('status') === 'failed') {
      await payment.update({ status: 'processing', ...this.paymentDetails(remote) });
    }
    await this.logEvent(payment, `processing.${source}`, remote.id, eventId);
  }

  async markFailed(payment: Model, reason: string, source: string, eventId?: string) {
    // A failed attempt does not end the payment: the visitor may retry, and a later success wins.
    if (payment.get('status') === 'created' || payment.get('status') === 'processing') {
      await payment.update({ status: 'failed', error: reason });
      if (!payment.get('replacedBy')) {
        await this.updateLinkedRecord(payment, 'failed');
      }
    }
    await this.logEvent(payment, `failed.${source}`, reason, eventId);
  }

  async markRefunded(payment: Model, remote: RemotePayment, source: string, eventId?: string) {
    if (payment.get('status') !== 'refunded') {
      await payment.update({ status: 'refunded', ...this.paymentDetails(remote) });
      if (!payment.get('replacedBy')) {
        await this.updateLinkedRecord(payment, 'refunded');
      }
    }
    await this.logEvent(payment, `refunded.${source}`, String(remote.amountRefunded ?? ''), eventId);
  }

  private async markExpired(payment: Model, source: string) {
    const [expired] = await this.payments.model.update(
      { status: 'expired' },
      { where: { id: payment.get('id'), status: ['created', 'failed'] } },
    );
    if (expired) {
      await payment.reload();
      await this.logEvent(payment, `expired.${source}`);
      if (!payment.get('replacedBy')) {
        await this.updateLinkedRecord(payment, 'failed');
      }
    }
  }

  /** In "pending first" mode the record already exists; keep its mapped payment fields in step. */
  async updateLinkedRecord(payment: Model, status: 'paid' | 'failed' | 'refunded') {
    const recordId = payment.get('recordId') as string | null;
    if (!recordId) {
      return;
    }
    const settings = await this.getFormSettings(payment.get('formKey') as string);
    if (!settings) {
      return;
    }
    const values = await this.paymentFieldValues(settings, payment, status);
    if (!Object.keys(values).length) {
      return;
    }
    try {
      const manager = this.collectionManager(payment.get('dataSourceKey') as string);
      await manager.getRepository(payment.get('collectionName') as string).update({ filterByTk: recordId, values });
    } catch (error) {
      this.app.logger.warn(`[payments] could not update record ${recordId}: ${(error as Error).message}`);
      await this.logEvent(payment, 'record.update.failed', (error as Error).message);
    }
  }

  /** Values written into the form's collection for the mapped payment fields. */
  async paymentFieldValues(settings: FormSettings, payment: Model, status: 'pending' | 'paid' | 'failed' | 'refunded') {
    const values: PlainObject = {};
    if (settings.statusField) {
      values[settings.statusField] = this.statusValues(settings)[status];
    }
    if (settings.gatewayField) {
      values[settings.gatewayField] =
        this.gateways.get(payment.get('gateway') as string)?.title || payment.get('gateway');
    }
    if (settings.orderIdField) {
      values[settings.orderIdField] = payment.get('orderId');
    }
    if (settings.paymentIdField) {
      values[settings.paymentIdField] = status === 'pending' ? null : payment.get('paymentId') || null;
    }
    if (settings.amountPaidField && (status === 'paid' || status === 'refunded')) {
      const digits = currencyFractionDigits(payment.get('currency') as string);
      values[settings.amountPaidField] = Number(payment.get('amount')) / 10 ** digits;
    }
    return values;
  }

  async logEvent(payment: Model, type: string, detail?: string, eventId?: string) {
    const events = Array.isArray(payment.get('events')) ? [...(payment.get('events') as PaymentEvent[])] : [];
    events.push({ at: new Date().toISOString(), type, detail: detail?.slice(0, 500), eventId });
    await payment.update({ events: events.slice(-50) });
  }

  // ---------------------------------------------------------------- submit enforcement

  /**
   * Called for every public-form create on a form with payment enabled. Takes the payment named by the browser, checks
   * it belongs to this form, is in the right state and was priced on exactly these values, then claims it so it cannot
   * pay for a second record. Returns the payment and the values to merge into the record.
   */
  async claimForSubmit(formKey: string, reference: string | undefined, values: unknown) {
    if (!reference) {
      throw new PaymentError(402, 'Payment is required to submit this form');
    }
    const payment = await this.findPaymentByReference(reference);
    if (!payment || payment.get('formKey') !== formKey) {
      throw new PaymentError(402, 'The payment is not found');
    }
    if (payment.get('consumedAt') || payment.get('replacedBy')) {
      throw new PaymentError(409, 'This payment has already been used for a submission');
    }
    const settings = await this.getFormSettings(formKey);
    const recordMode = payment.get('recordMode') as RecordMode;
    const status = payment.get('status') as PaymentStatus;
    if (recordMode === 'afterPayment' && status !== 'paid') {
      throw new PaymentError(402, 'The payment was not completed');
    }
    if (recordMode === 'pendingFirst' && !['created', 'processing', 'paid'].includes(status)) {
      throw new PaymentError(409, 'This payment can no longer be used. Please submit again.');
    }
    if (hashValues(isPlainObject(values) ? values : {}) !== payment.get('valuesHash')) {
      throw new PaymentError(409, 'The form changed after the payment was started. Please submit again.');
    }
    const [claimed] = await this.payments.model.update(
      { consumedAt: new Date() },
      { where: { id: payment.get('id'), consumedAt: null } },
    );
    if (!claimed) {
      throw new PaymentError(409, 'This payment has already been used for a submission');
    }
    await payment.reload();
    const fieldStatus = status === 'paid' ? 'paid' : 'pending';
    return { payment, fieldValues: settings ? await this.paymentFieldValues(settings, payment, fieldStatus) : {} };
  }

  async releaseClaim(payment: Model) {
    await this.payments.model.update({ consumedAt: null }, { where: { id: payment.get('id') } });
  }

  async attachRecord(payment: Model, recordId: string | number) {
    await this.payments.model.update({ recordId: String(recordId) }, { where: { id: payment.get('id') } });
  }

  // ---------------------------------------------------------------- webhook

  async handleWebhook(accountName: string, rawBody: string | Buffer | undefined, header: HeaderReader) {
    const record = accountName
      ? await this.db.getRepository(COLLECTION_ACCOUNTS).findOne({ filter: { name: accountName } })
      : null;
    if (!record) {
      throw new PaymentError(404, 'The payment account is not found or not enabled');
    }
    const { account, gateway } = this.resolveAccount(record);
    if (!account.webhookSecret) {
      throw new PaymentError(400, 'The payment account has no webhook secret');
    }
    if (rawBody === undefined) {
      throw new PaymentError(401, 'The webhook signature is not valid');
    }
    let event: Awaited<ReturnType<ServerGateway['parseWebhook']>>;
    try {
      event = await gateway.parseWebhook(account, rawBody, header);
    } catch (error) {
      if (error instanceof VerificationError) {
        throw new PaymentError(401, 'The webhook signature is not valid');
      }
      throw error;
    }
    const payment = event.orderId
      ? await this.payments.findOne({ filter: { orderId: event.orderId, accountName: account.name } })
      : null;
    if (!payment) {
      // Not one of ours: the same gateway account may serve other systems.
      return { handled: false };
    }
    const events = (payment.get('events') as PaymentEvent[]) || [];
    if (event.eventId && events.some((item) => item.eventId === event.eventId)) {
      return { handled: true, duplicate: true };
    }
    const remote = event.payment || (await gateway.fetchStatus(account, payment.get('orderId') as string));
    await this.settle(payment, remote, `webhook.${event.type}`, event.eventId);
    // Events that changed nothing are still logged once, so a repeated delivery is recognised.
    await payment.reload();
    if (event.eventId && !((payment.get('events') as PaymentEvent[]) || []).some((e) => e.eventId === event.eventId)) {
      await this.logEvent(payment, `webhook.${event.type}`, remote.status, event.eventId);
    }
    return { handled: true };
  }

  // ---------------------------------------------------------------- reconciliation

  /** Asks the gateway about one payment now. Used by the admin "Check with gateway" button and the sweep. */
  async syncPayment(payment: Model, source: string, now = new Date()) {
    const { account, gateway } = await this.getAccount(payment.get('accountName') as string, { requireEnabled: false });
    const orderId = payment.get('orderId') as string;
    const remote = await gateway.fetchStatus(account, orderId);
    if (remote.status !== 'open') {
      await this.settle(payment, remote, source);
      await payment.reload();
    } else if (source === 'admin') {
      await this.logEvent(payment, 'sync.no-payment');
    }
    if (!['created', 'failed'].includes(payment.get('status') as string)) {
      return;
    }
    const settings = await this.getFormSettings(payment.get('formKey') as string);
    const expiryMinutes = Math.max(SWEEP_MIN_AGE_MINUTES, Number(settings?.orderExpiryMinutes) || 30);
    const createdAt = new Date(payment.get('createdAt') as string).getTime();
    if (now.getTime() - createdAt >= expiryMinutes * 60_000) {
      await this.markExpired(payment, source);
      try {
        await gateway.cancel?.(account, orderId);
      } catch {
        // The gateway expires it on its own; nothing more to do.
      }
    }
  }

  /**
   * Runs every minute. Asks the gateways about payments that are still open (so a missed webhook cannot lose a
   * payment), expires payments past the form's limit, and creates the record for paid "after payment" payments whose
   * visitor never came back.
   */
  async sweep(now = new Date()) {
    const cutoff = new Date(now.getTime() - SWEEP_MIN_AGE_MINUTES * 60_000);
    const oldest = new Date(now.getTime() - SWEEP_MAX_AGE_DAYS * 24 * 60 * 60_000);
    const open = await this.payments.find({
      filter: {
        status: { $in: OPEN_STATUSES },
        orderId: { $ne: null },
        createdAt: { $lt: cutoff, $gt: oldest },
      },
      sort: ['updatedAt'],
      limit: 50,
    });
    for (const payment of open) {
      await this.syncPayment(payment, 'sweep', now).catch((error) =>
        this.app.logger.warn(`[payments] reconcile ${payment.get('reference')}: ${(error as Error).message}`),
      );
    }

    const unclaimed = await this.payments.find({
      filter: {
        status: 'paid',
        recordMode: 'afterPayment',
        consumedAt: null,
        replacedBy: null,
        paidAt: { $lt: cutoff },
      },
      sort: ['paidAt'],
      limit: 20,
    });
    for (const payment of unclaimed) {
      await this.recoverAbandoned(payment, now).catch((error) =>
        this.app.logger.warn(`[payments] recover ${payment.get('reference')}: ${(error as Error).message}`),
      );
    }
  }

  private async recoverAbandoned(payment: Model, now: Date) {
    const settings = await this.getFormSettings(payment.get('formKey') as string);
    // A delayed payment (bank debit) was promised to the visitor: "saved once the payment is confirmed".
    const events = (payment.get('events') as PaymentEvent[]) || [];
    const wasDelayed = events.some((event) => event.type.startsWith('processing.'));
    if (!settings || (settings.createIfAbandoned === false && !wasDelayed)) {
      return;
    }
    const waitMinutes = Math.max(SWEEP_MIN_AGE_MINUTES, Number(settings.abandonedAfterMinutes) || 15);
    const paidAt = new Date(payment.get('paidAt') as string).getTime();
    if (now.getTime() - paidAt < waitMinutes * 60_000) {
      return;
    }
    const [claimed] = await this.payments.model.update(
      { consumedAt: now },
      { where: { id: payment.get('id'), consumedAt: null } },
    );
    if (!claimed) {
      return;
    }
    await payment.reload();
    try {
      const values = {
        ...(isPlainObject(payment.get('values')) ? (payment.get('values') as PlainObject) : {}),
        ...(await this.paymentFieldValues(settings, payment, 'paid')),
      };
      const manager = this.collectionManager(payment.get('dataSourceKey') as string);
      const created = await manager.getRepository(payment.get('collectionName') as string).create({ values });
      const recordId = getRecordId(created);
      if (recordId !== null) {
        await this.attachRecord(payment, recordId);
      }
      await this.logEvent(payment, 'record.created.abandoned', recordId === null ? undefined : String(recordId));
    } catch (error) {
      // Keep it claimed so it is not retried every minute; the admin sees the error on the Payments tab.
      await payment.update({ error: `Automatic record creation failed: ${(error as Error).message}` });
      await this.logEvent(payment, 'record.create.failed', (error as Error).message);
    }
  }
}

export { AmountError };
