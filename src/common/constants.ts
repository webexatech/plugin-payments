/** Shared between the server and both client runtimes. Keep this file free of runtime imports. */

export const PLUGIN_PACKAGE = '@webexatech/plugin-payments';

export const ACL_SNIPPET = 'pm.payments';

/** Header the browser sends on a public-form submit to name the payment that pays for it. */
export const PAYMENT_HEADER = 'X-Payment-Reference';

export const RESOURCE_CHECKOUT = 'paymentCheckout';
export const RESOURCE_WEBHOOK = 'paymentWebhook';
export const RESOURCE_ADMIN = 'paymentAdmin';
export const COLLECTION_ACCOUNTS = 'paymentGatewayAccounts';
export const COLLECTION_FORM_SETTINGS = 'paymentFormSettings';
export const COLLECTION_PAYMENTS = 'paymentTransactions';

/** `afterPayment`: the record is created only once the payment is verified. `pendingFirst`: created as pending, then updated. */
export type RecordMode = 'afterPayment' | 'pendingFirst';

export type AmountMode = 'fixed' | 'field' | 'association' | 'expression';

/** `major`: the source holds rupees (or the currency's main unit). `minor`: it already holds paise (smallest unit). */
export type AmountUnit = 'major' | 'minor';

export type RoundingMode = 'round' | 'ceil' | 'floor';

/**
 * - `created`: waiting for the visitor to pay.
 * - `processing`: the visitor paid with a method that confirms later (for example a bank debit).
 * - `cancelled`: replaced by another attempt, for example when the visitor switched to another payment method.
 */
export type PaymentStatus = 'created' | 'processing' | 'paid' | 'failed' | 'refunded' | 'expired' | 'cancelled';

export interface StatusValues {
  pending?: string;
  paid?: string;
  failed?: string;
  refunded?: string;
}

export const DEFAULT_STATUS_VALUES: Required<StatusValues> = {
  pending: 'pending',
  paid: 'paid',
  failed: 'failed',
  refunded: 'refunded',
};

/** A payment method a visitor can choose on a form: one gateway account. */
export interface PaymentMethodOption {
  account: string;
  gateway: string;
  label: string;
  /** Test-mode account: no real money is charged. */
  testMode: boolean;
}

/** What the browser learns about a form's payment settings. Never contains secrets. */
export interface PublicPaymentConfig {
  enabled: boolean;
  recordMode?: RecordMode;
  confirmBeforePay?: boolean;
  retryAllowed?: boolean;
  methods?: PaymentMethodOption[];
}

/** Returned by `paymentCheckout:quote`. */
export interface PaymentQuote {
  amount: number;
  currency: string;
  displayAmount: string;
}

/** Returned by `paymentCheckout:createOrder`: the payment, plus what the gateway's browser code needs to open. */
export interface CheckoutOrder extends PaymentQuote {
  /** Our own unguessable id of the payment; the submit carries it in `X-Payment-Reference`. */
  reference: string;
  gateway: string;
  account: string;
  recordMode: RecordMode;
  testMode: boolean;
  /** Gateway-specific data for the browser, e.g. Razorpay's key ID and order ID, or Stripe's client secret. */
  checkout: Record<string, unknown>;
}

/** Returned by `paymentCheckout:verify`. */
export interface VerifyResult {
  reference: string;
  /** `processing`: accepted by the gateway but not confirmed yet; the record is created once it is. */
  status: 'paid' | 'processing';
}

/** Number of digits after the decimal point in a currency's smallest unit (INR: 2, JPY: 0, KWD: 3). */
export function currencyFractionDigits(currency: string): number {
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
}

/** Formats an amount held in the currency's smallest unit, e.g. (125000, 'INR') => "₹1,250.00". */
export function formatMinorAmount(amount: number, currency: string, locale = 'en-IN'): string {
  const digits = currencyFractionDigits(currency);
  const major = amount / 10 ** digits;
  try {
    return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(major);
  } catch {
    return `${major.toFixed(digits)} ${currency}`;
  }
}

/** A field of a public form's collection, as `paymentAdmin:formFields` describes it for the settings UI. */
export interface FormFieldInfo {
  name: string;
  title?: unknown;
  type?: string;
  interface?: string;
  target?: string;
  targetFields?: FormFieldInfo[];
}

/** A public form as listed on the settings page. */
export interface PublicFormSummary {
  key: string;
  title?: string;
  collection?: string;
  version?: string;
  formEnabled: boolean;
  paymentEnabled: boolean;
}

/** A gateway the server knows, as listed for the settings UI. */
export interface GatewaySummary {
  type: string;
  title: string;
}
