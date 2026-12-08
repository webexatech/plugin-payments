import { FlowExitAllException } from '@nocobase/flow-engine';
import type { AxiosInstance, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import {
  CheckoutOrder,
  PAYMENT_HEADER,
  PaymentMethodOption,
  PaymentQuote,
  PublicPaymentConfig,
  RESOURCE_CHECKOUT,
  VerifyResult,
} from '../../common/constants';
import { getClientGateway } from './registry';
import { CheckoutDismissedError, PaymentUi } from './types';

export type { PaymentUi } from './types';

const FORM_TOKEN_HEADER = 'X-Form-Token';
const INSTALLED = '__formPaymentInterceptor';
const PENDING = '__formPendingPayment';
/** `orders:create`, `orders:publicSubmit`, optionally with a leading slash or a query string. */
const SUBMIT_URL = /^\/?([^/:?]+):(create|publicSubmit)(?:\?|$)/;

export interface ApiRequester {
  request(config: {
    url: string;
    method: 'get' | 'post';
    params?: Record<string, unknown>;
    data?: unknown;
    headers?: Record<string, string>;
  }): Promise<unknown>;
}

interface PendingPayment {
  order: CheckoutOrder;
  token: string;
  formKey: string;
  values: unknown;
  settings: PublicPaymentConfig;
  methods: PaymentMethodOption[];
}

type PaymentRequestConfig = InternalAxiosRequestConfig & { [PENDING]?: PendingPayment };

interface FormTokenClaims {
  formKey: string;
  collectionName: string;
}

function readHeader(config: InternalAxiosRequestConfig, name: string): string {
  const headers = config.headers as unknown as Record<string, unknown> & { get?: (key: string) => unknown };
  const value = typeof headers?.get === 'function' ? headers.get(name) : headers?.[name];
  return typeof value === 'string' ? value : '';
}

function setHeader(config: InternalAxiosRequestConfig, name: string, value: string) {
  const headers = config.headers as unknown as Record<string, unknown> & { set?: (key: string, v: string) => void };
  if (typeof headers?.set === 'function') {
    headers.set(name, value);
  } else if (headers) {
    headers[name] = value;
  }
}

/** Reads the public-form claims from the JWT payload. The server re-checks the token; this only routes the request. */
export function decodeFormToken(token: string): FormTokenClaims | null {
  try {
    const part = token.split('.')[1];
    if (!part) {
      return null;
    }
    const base64 = part
      .replace(/-/g, '+')
      .replace(/_/g, '/')
      .padEnd(Math.ceil(part.length / 4) * 4, '=');
    const json = new TextDecoder().decode(Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)));
    const claims = JSON.parse(json) as Partial<FormTokenClaims>;
    if (typeof claims.formKey !== 'string' || typeof claims.collectionName !== 'string') {
      return null;
    }
    return { formKey: claims.formKey, collectionName: claims.collectionName };
  } catch {
    return null;
  }
}

function requestValues(data: unknown): unknown {
  if (typeof data === 'string') {
    try {
      return JSON.parse(data);
    } catch {
      return {};
    }
  }
  return data ?? {};
}

function unwrap<T>(response: unknown): T {
  const body = (response as { data?: { data?: T } })?.data;
  return body?.data as T;
}

/** Ends the submit silently: no "save failed" toast in v2 (flow exit), no error notification in either API client. */
function abortSubmit(): never {
  const error = new FlowExitAllException('submitSettings', 'form-payment', 'Payment not completed');
  (error as FlowExitAllException & { config?: { skipNotify: boolean } }).config = { skipNotify: true };
  throw error;
}

/**
 * Adds payment to public-form submits for both client runtimes. Public forms send every request through the app's
 * axios instance with an `X-Form-Token` header (added by plugin-public-forms when its page mounts, so its interceptor
 * runs before this one). A create on the form's own collection is the submit: for a payment-enabled form this prices
 * it on the server, lets the visitor choose how to pay, runs the gateway's checkout, and attaches the payment to the
 * submit.
 */
export function installPaymentInterceptor(axios: AxiosInstance, api: ApiRequester, ui: PaymentUi) {
  const marked = axios as AxiosInstance & { [INSTALLED]?: boolean };
  if (marked[INSTALLED]) {
    return;
  }
  marked[INSTALLED] = true;

  const configCache = new Map<string, Promise<PublicPaymentConfig>>();
  /** The visitor's last unfinished attempt per form, replaced (and cancelled) by the next one. */
  const lastAttempt = new Map<string, string>();
  /**
   * A paid "after payment" attempt whose submit has not gone through yet (for example the server refused a field). A
   * new submit with the same values reuses it instead of charging again.
   */
  const paidAttempt = new Map<string, { reference: string; values: string }>();

  const getConfig = (formKey: string) => {
    if (!configCache.has(formKey)) {
      const loading = api
        .request({ url: `${RESOURCE_CHECKOUT}:getConfig`, method: 'get', params: { formKey } })
        .then((response) => unwrap<PublicPaymentConfig>(response) || { enabled: false })
        .catch(() => {
          configCache.delete(formKey);
          // The server still refuses unpaid submits, so failing open here cannot skip payment.
          return { enabled: false } as PublicPaymentConfig;
        });
      configCache.set(formKey, loading);
    }
    return configCache.get(formKey);
  };

  const post = async <T>(action: string, token: string, data: unknown) =>
    unwrap<T>(
      await api.request({
        url: `${RESOURCE_CHECKOUT}:${action}`,
        method: 'post',
        data,
        headers: { [FORM_TOKEN_HEADER]: token },
      }),
    );

  const methodChoices = (methods: PaymentMethodOption[]) =>
    methods.map((method) => ({
      value: method.account,
      label: method.label,
      hint: method.testMode ? ui.t('Test mode') : undefined,
    }));

  /** Shows the amount and lets the visitor pick a payment method. Returns the account, or `null` if they cancel. */
  const chooseMethod = async (
    settings: PublicPaymentConfig,
    methods: PaymentMethodOption[],
    quote: () => Promise<PaymentQuote>,
  ): Promise<string | null> => {
    if (methods.length === 1 && settings.confirmBeforePay === false) {
      return methods[0].account;
    }
    const { displayAmount } = await quote();
    const content = ui.t('You will pay {{amount}} to submit this form.', { amount: displayAmount });
    if (methods.length > 1) {
      return ui.choose({
        title: ui.t('Choose how to pay'),
        content,
        choices: methodChoices(methods),
        cancelText: ui.t('Cancel'),
      });
    }
    const confirmed = await ui.confirm({
      title: ui.t('Confirm payment'),
      content: [content, methods[0].testMode ? ui.t('Test mode: no real money will be charged.') : '']
        .filter(Boolean)
        .join(' '),
      okText: ui.t('Pay {{amount}}', { amount: displayAmount }),
      cancelText: ui.t('Cancel'),
    });
    return confirmed ? methods[0].account : null;
  };

  /** Opens the gateway's checkout and verifies the result on the server. */
  const pay = async (pending: PendingPayment): Promise<VerifyResult['status']> => {
    const gateway = getClientGateway(pending.order.gateway);
    const result = await gateway.open(pending.order, ui);
    const verified = await post<VerifyResult>('verify', pending.token, { reference: pending.order.reference, result });
    return verified.status;
  };

  /** After a "pending first" submit: offers to retry, with another method if the form has several. */
  const askToRetry = async (pending: PendingPayment): Promise<string | null> => {
    const title = ui.t('Payment not completed');
    const content = ui.t(
      'Your submission has been saved, but the payment is still pending. Do you want to try paying again?',
    );
    if (pending.methods.length > 1) {
      return ui.choose({ title, content, choices: methodChoices(pending.methods), cancelText: ui.t('Pay later') });
    }
    const retry = await ui.confirm({ title, content, okText: ui.t('Retry payment'), cancelText: ui.t('Pay later') });
    return retry ? pending.order.account : null;
  };

  const reportFailure = (error: unknown) => {
    if (error instanceof CheckoutDismissedError) {
      if (error.lastFailure) {
        ui.notify('error', ui.t('Payment failed: {{reason}}', { reason: error.lastFailure }));
      }
      return;
    }
    // Request errors were already shown by the API client; anything else is a checkout loading problem.
    if (!(error as { isAxiosError?: boolean })?.isAxiosError) {
      ui.notify('error', ui.t('Could not open the payment window. Please try again.'));
    }
  };

  /** Before the submit ("after payment"): any failure aborts it, and the next submit starts a new attempt. */
  const payBeforeSubmit = async (pending: PendingPayment) => {
    let status: VerifyResult['status'];
    try {
      status = await pay(pending);
    } catch (error) {
      reportFailure(error);
      if (error instanceof CheckoutDismissedError && !error.lastFailure) {
        ui.notify('info', ui.t('Payment cancelled. Your form has not been submitted.'));
      }
      abortSubmit();
    }
    lastAttempt.delete(pending.formKey);
    if (status === 'processing') {
      ui.notify(
        'info',
        ui.t('Your payment is being processed. Your submission will be saved once the payment is confirmed.'),
      );
      abortSubmit();
    }
    paidAttempt.set(pending.formKey, { reference: pending.order.reference, values: JSON.stringify(pending.values) });
    ui.notify('success', ui.t('Payment received'));
  };

  /** After a "pending first" submit: the record exists, so failures are reported and the submit still completes. */
  const payAfterSubmit = async (pending: PendingPayment) => {
    let current = pending;
    for (;;) {
      try {
        const status = await pay(current);
        ui.notify('success', status === 'paid' ? ui.t('Payment received') : ui.t('Your payment is being processed.'));
        return;
      } catch (error) {
        reportFailure(error);
      }
      const account = current.settings.retryAllowed !== false ? await askToRetry(current) : null;
      if (!account) {
        ui.notify('warning', ui.t('Your submission is saved with payment pending.'));
        return;
      }
      if (account !== current.order.account) {
        try {
          const order = await post<CheckoutOrder>('createOrder', current.token, {
            values: current.values,
            account,
            replaces: current.order.reference,
          });
          current = { ...current, order };
        } catch {
          ui.notify('warning', ui.t('Your submission is saved with payment pending.'));
          return;
        }
      }
    }
  };

  axios.interceptors.request.use(async (config: PaymentRequestConfig) => {
    const token = readHeader(config, FORM_TOKEN_HEADER);
    if (!token || readHeader(config, PAYMENT_HEADER)) {
      return config;
    }
    const claims = decodeFormToken(token);
    const match = SUBMIT_URL.exec(config.url || '');
    if (!claims || !match || match[1] !== claims.collectionName) {
      return config;
    }
    const settings = await getConfig(claims.formKey);
    if (!settings.enabled) {
      return config;
    }
    const methods = (settings.methods || []).filter((method) => getClientGateway(method.gateway));
    if (!methods.length) {
      ui.notify('error', ui.t('No payment method is available for this form. Please contact the site owner.'));
      abortSubmit();
    }

    const values = requestValues(config.data);
    const paid = paidAttempt.get(claims.formKey);
    if (paid && paid.values === JSON.stringify(values)) {
      setHeader(config, PAYMENT_HEADER, paid.reference);
      return config;
    }
    let order: CheckoutOrder;
    try {
      const account = await chooseMethod(settings, methods, () => post<PaymentQuote>('quote', token, { values }));
      if (!account) {
        abortSubmit();
      }
      order = await post<CheckoutOrder>('createOrder', token, {
        values,
        account,
        replaces: lastAttempt.get(claims.formKey),
      });
    } catch (error) {
      if (error instanceof FlowExitAllException) {
        throw error;
      }
      // The API client has shown the server's reason (for example an invalid amount).
      abortSubmit();
    }
    lastAttempt.set(claims.formKey, order.reference);

    setHeader(config, PAYMENT_HEADER, order.reference);
    const pending: PendingPayment = { order, token, formKey: claims.formKey, values, settings, methods };
    if (order.recordMode === 'pendingFirst') {
      config[PENDING] = pending;
      return config;
    }
    await payBeforeSubmit(pending);
    return config;
  });

  axios.interceptors.response.use(async (response: AxiosResponse) => {
    const claims = decodeFormToken(readHeader(response.config, FORM_TOKEN_HEADER));
    const reference = readHeader(response.config, PAYMENT_HEADER);
    if (claims && reference && paidAttempt.get(claims.formKey)?.reference === reference) {
      // The paid attempt now holds a record.
      paidAttempt.delete(claims.formKey);
    }
    const pending = (response.config as PaymentRequestConfig)?.[PENDING];
    if (pending) {
      // The record now holds this payment; a new submit must not replace it.
      lastAttempt.delete(pending.formKey);
      await payAfterSubmit(pending);
    }
    return response;
  });
}
