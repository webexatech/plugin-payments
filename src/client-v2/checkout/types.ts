import type { CheckoutOrder } from '../../common/constants';

/** Dialogs and toasts the payment flow needs. The interceptor runs outside React, so the host supplies them. */
export interface PaymentUi {
  t(key: string, options?: Record<string, unknown>): string;
  confirm(options: { title: string; content: string; okText: string; cancelText: string }): Promise<boolean>;
  /** Lets the visitor pick one option. Resolves with its value, or `null` when they cancel. */
  choose(options: {
    title: string;
    content: string;
    choices: Array<{ value: string; label: string; hint?: string }>;
    cancelText: string;
  }): Promise<string | null>;
  /**
   * Opens a dialog with an empty area a gateway can mount its own checkout into. `onCancel` runs when the visitor closes
   * it; `close()` closes it from code.
   */
  openPanel(options: { title: string; onCancel: () => void }): Promise<{ element: HTMLElement; close: () => void }>;
  notify(type: 'info' | 'success' | 'warning' | 'error', content: string): void;
}

/** The visitor closed the gateway's checkout without paying. `lastFailure` is the gateway's reason, if one failed. */
export class CheckoutDismissedError extends Error {
  constructor(readonly lastFailure?: string) {
    super('Checkout dismissed');
    this.name = 'CheckoutDismissedError';
  }
}

/** How the settings page describes a gateway's account fields. Texts are i18n keys of this plugin (or plain text). */
export interface GatewayAccountHints {
  title: string;
  publicKeyLabel: string;
  publicKeyPlaceholder?: string;
  secretKeyLabel: string;
  /** Where to find the keys. */
  keysHelp: string;
  /** Webhook events to subscribe to in the gateway's dashboard. */
  webhookEvents: string[];
}

/** The browser side of a payment gateway. Other plugins add theirs with `registerClientGateway()`. */
export interface ClientGateway {
  /** Same as the server gateway's `type`. */
  type: string;
  admin: GatewayAccountHints;
  /**
   * Opens the gateway's checkout for an order. Resolves with what the server gateway's `confirm()` needs once the
   * visitor has paid; rejects with `CheckoutDismissedError` when they close it.
   */
  open(order: CheckoutOrder, ui: PaymentUi): Promise<Record<string, unknown>>;
}
