import type { Context, Next } from '@nocobase/actions';
import type { Model } from '@nocobase/database';
import { Plugin } from '@nocobase/server';
import {
  ACL_SNIPPET,
  COLLECTION_ACCOUNTS,
  COLLECTION_FORM_SETTINGS,
  COLLECTION_PAYMENTS,
  PAYMENT_HEADER,
  PLUGIN_PACKAGE,
  RESOURCE_ADMIN,
  RESOURCE_CHECKOUT,
  RESOURCE_WEBHOOK,
} from '../common/constants';
import { AmountError } from './amount';
import { GatewayApiError, GatewayRegistry, RazorpayGateway, StripeGateway } from './gateways';
import { getRecordId, PaymentError, PaymentService } from './service';
import { isPlainObject, PlainObject } from './values';

const SWEEP_INTERVAL_MS = 60_000;
const SECRET_FIELDS = ['secretKey', 'webhookSecret'];

interface PublicFormContext {
  formKey: string;
  collectionName: string;
}

type PublicFormRequest = Context & { PublicForm?: PublicFormContext };

interface FieldSummary {
  name: string;
  title?: unknown;
  type?: string;
  interface?: string;
  target?: string;
  targetFields?: FieldSummary[];
}

interface CollectionFieldOptions {
  name: string;
  type?: string;
  interface?: string;
  target?: string;
  uiSchema?: { title?: unknown };
}

interface CollectionWithFields {
  getFields(): Array<{ options: CollectionFieldOptions }>;
}

function summarizeFields(collection: CollectionWithFields | undefined): FieldSummary[] {
  if (!collection) {
    return [];
  }
  return collection
    .getFields()
    .map(({ options }) => ({
      name: options.name,
      title: options.uiSchema?.title,
      type: options.type,
      interface: options.interface,
      target: options.target,
    }))
    .filter((field) => field.interface);
}

export class PluginPaymentsServer extends Plugin {
  /** Payment gateways. Other plugins add theirs with `register()` in their own `load()`. */
  readonly gateways = new GatewayRegistry();
  service: PaymentService;
  private sweepTimer: NodeJS.Timeout | null = null;
  private sweeping = false;

  async load() {
    this.gateways.register(new RazorpayGateway());
    this.gateways.register(new StripeGateway());
    this.service = new PaymentService(this.app, this.gateways);

    this.app.acl.registerSnippet({
      name: ACL_SNIPPET,
      actions: [
        `${COLLECTION_ACCOUNTS}:*`,
        `${COLLECTION_FORM_SETTINGS}:*`,
        `${COLLECTION_PAYMENTS}:*`,
        `${RESOURCE_ADMIN}:*`,
      ],
    });
    this.app.acl.allow(RESOURCE_CHECKOUT, ['getConfig', 'quote', 'createOrder', 'verify'], 'public');
    this.app.acl.allow(RESOURCE_WEBHOOK, ['receive'], 'public');

    this.app.resourceManager.define({
      name: RESOURCE_CHECKOUT,
      actions: {
        getConfig: this.wrap(async (ctx) => {
          const formKey = String(ctx.action.params.formKey || ctx.action.params.filterByTk || '');
          ctx.body = await this.service.getPublicConfig(formKey);
        }),
        quote: this.wrap(async (ctx) => {
          const target = await this.service.checkFormToken(ctx.get('X-Form-Token'));
          ctx.body = await this.service.quote(target, this.body(ctx).values);
        }),
        createOrder: this.wrap(async (ctx) => {
          const target = await this.service.checkFormToken(ctx.get('X-Form-Token'));
          const body = this.body(ctx);
          ctx.body = await this.service.createOrder(target, {
            values: body.values,
            account: typeof body.account === 'string' ? body.account : undefined,
            replaces: typeof body.replaces === 'string' ? body.replaces : undefined,
          });
        }),
        verify: this.wrap(async (ctx) => {
          const target = await this.service.checkFormToken(ctx.get('X-Form-Token'));
          const body = this.body(ctx);
          ctx.body = await this.service.verify(
            target,
            String(body.reference || ''),
            isPlainObject(body.result) ? body.result : {},
          );
        }),
      },
    });

    this.app.resourceManager.define({
      name: RESOURCE_WEBHOOK,
      actions: {
        receive: this.wrap(async (ctx) => {
          const rawBody = (ctx.request as { rawBody?: string }).rawBody;
          const result = await this.service.handleWebhook(String(ctx.action.params.account || ''), rawBody, (name) =>
            ctx.get(name),
          );
          ctx.withoutDataWrapping = true;
          ctx.body = { ok: true, ...result };
        }),
      },
    });

    this.app.resourceManager.define({
      name: RESOURCE_ADMIN,
      actions: {
        gateways: this.wrap(async (ctx) => {
          ctx.body = this.gateways.list();
        }),
        testConnection: this.wrap(async (ctx) => {
          const { account, gateway } = await this.service.getAccount(String(ctx.action.params.filterByTk || ''), {
            requireEnabled: false,
          });
          await gateway.ping(account);
          ctx.body = { ok: true };
        }),
        forms: this.wrap(async (ctx) => {
          const forms = await this.service.publicForms().find({ sort: ['-createdAt'] });
          const settings = await this.db.getRepository(COLLECTION_FORM_SETTINGS).find();
          const enabled = new Map(settings.map((item) => [item.get('formKey'), !!item.get('enabled')]));
          ctx.body = forms.map((form) => ({
            key: form.get('key'),
            title: form.get('title'),
            collection: form.get('collection'),
            version: form.get('version') || 'v1',
            formEnabled: !!form.get('enabled'),
            paymentEnabled: enabled.get(form.get('key')) || false,
          }));
        }),
        formFields: this.wrap(async (ctx) => {
          const target = await this.service.getPublicFormTarget(String(ctx.action.params.formKey || ''));
          const dataSource = this.app.dataSourceManager.dataSources.get(target.dataSourceKey);
          const manager = dataSource?.collectionManager;
          const collection = manager?.getCollection(target.collectionName) as unknown as CollectionWithFields;
          const fields = summarizeFields(collection).map((field) =>
            field.target
              ? {
                  ...field,
                  targetFields: summarizeFields(manager.getCollection(field.target) as unknown as CollectionWithFields),
                }
              : field,
          );
          ctx.body = { ...target, fields };
        }),
        syncPayment: this.wrap(async (ctx) => {
          const payment = await this.db
            .getRepository(COLLECTION_PAYMENTS)
            .findOne({ filterByTk: String(ctx.action.params.filterByTk || '') });
          if (!payment) {
            throw new PaymentError(404, 'The payment is not found');
          }
          await this.service.syncPayment(payment, 'admin');
          await payment.reload();
          ctx.body = payment.toJSON();
        }),
      },
    });

    this.keepSecretsWhenBlank();

    this.app.dataSourceManager.afterAddDataSource((dataSource) => {
      dataSource.acl.use(this.enforcePayment, { tag: 'form-payment', before: 'core' });
    });

    this.app.on('afterStart', () => this.startSweep());
    this.app.on('beforeStop', () => this.stopSweep());
  }

  private body(ctx: Context): PlainObject {
    return isPlainObject(ctx.action.params.values) ? ctx.action.params.values : {};
  }

  /** Account forms send an empty secret to mean "unchanged": the stored secret is never sent to the browser. */
  private keepSecretsWhenBlank() {
    this.db.on(`${COLLECTION_ACCOUNTS}.beforeSave`, (model: Model) => {
      if (model.isNewRecord) {
        return;
      }
      for (const field of SECRET_FIELDS) {
        if (model.changed(field) && !String(model.get(field) ?? '').trim()) {
          model.set(field, model.previous(field));
        }
      }
    });
  }

  /**
   * Blocks public-form creates on payment-enabled forms unless they name a valid, unused payment priced on the same
   * values. Runs inside the data source ACL chain, which public-forms' `parseToken` has already set `ctx.PublicForm` for.
   */
  enforcePayment = async (ctx: PublicFormRequest, next: Next) => {
    const publicForm = ctx.PublicForm;
    const { actionName, resourceName } = ctx.action || {};
    if (!publicForm || actionName !== 'create' || resourceName !== publicForm.collectionName) {
      return next();
    }
    const settings = await this.service.getFormSettings(publicForm.formKey);
    if (!settings?.enabled) {
      return next();
    }

    let claim: Awaited<ReturnType<PaymentService['claimForSubmit']>>;
    try {
      claim = await this.service.claimForSubmit(
        publicForm.formKey,
        ctx.get(PAYMENT_HEADER) || undefined,
        ctx.action.params.values,
      );
    } catch (error) {
      return this.throwTranslated(ctx, error);
    }

    const values = isPlainObject(ctx.action.params.values) ? ctx.action.params.values : {};
    ctx.action.params.values = { ...values, ...claim.fieldValues };

    try {
      await next();
    } catch (error) {
      await this.service.releaseClaim(claim.payment);
      throw error;
    }

    const recordId = getRecordId(ctx.body);
    if (recordId === null) {
      await this.service.releaseClaim(claim.payment);
      return;
    }
    await this.service.attachRecord(claim.payment, recordId);
    await this.service.logEvent(claim.payment, 'record.created', String(recordId));
  };

  /** Turns service errors into HTTP errors with translated messages. */
  private wrap(handler: (ctx: Context) => Promise<void>) {
    return async (ctx: Context, next: Next) => {
      try {
        await handler(ctx);
      } catch (error) {
        this.throwTranslated(ctx, error);
      }
      await next();
    };
  }

  private throwTranslated(ctx: Context, error: unknown): never {
    if (error instanceof PaymentError || error instanceof AmountError) {
      const status = error instanceof PaymentError ? error.status : 400;
      ctx.throw(status, ctx.t(error.message, { ns: PLUGIN_PACKAGE, ...error.params }));
    }
    if (error instanceof GatewayApiError) {
      ctx.throw(
        502,
        ctx.t('Payment gateway request failed: {{reason}}', { ns: PLUGIN_PACKAGE, reason: error.message }),
      );
    }
    throw error;
  }

  private startSweep() {
    if (this.sweepTimer || process.env.NODE_ENV === 'test') {
      return;
    }
    this.sweepTimer = setInterval(() => {
      this.runSweep();
    }, SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  private async runSweep() {
    if (this.sweeping) {
      return;
    }
    this.sweeping = true;
    try {
      await this.service.sweep();
    } catch (error) {
      this.app.logger.warn(`[payments] sweep failed: ${(error as Error).message}`);
    } finally {
      this.sweeping = false;
    }
  }

  private stopSweep() {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }
}

export default PluginPaymentsServer;
