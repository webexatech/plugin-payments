import type { CheckoutOrder } from '../../../common/constants';
import { loadScript } from '../loadScript';
import { CheckoutDismissedError, ClientGateway, PaymentUi } from '../types';

/** Stripe.js on the same release train as the server's pinned API version (`endive`). */
const SCRIPT_URL = 'https://js.stripe.com/endive/stripe.js';

interface StripeCheckoutData {
  publishableKey: string;
  clientSecret: string;
}

interface EmbeddedCheckout {
  mount(element: HTMLElement): void;
  destroy(): void;
}

interface EmbeddedCheckoutOptions {
  fetchClientSecret: () => Promise<string>;
  onComplete: () => void;
}

interface StripeInstance {
  createEmbeddedCheckoutPage?(options: EmbeddedCheckoutOptions): Promise<EmbeddedCheckout>;
  /** Name of the same call in older Stripe.js releases. */
  initEmbeddedCheckout?(options: EmbeddedCheckoutOptions): Promise<EmbeddedCheckout>;
}

type StripeFactory = (publishableKey: string) => StripeInstance;

/**
 * Stripe Checkout, embedded in a dialog on the form page. The session is created with `redirect_on_completion: never`,
 * so Stripe offers only payment methods that keep the visitor here, and `onComplete` fires once they have paid.
 */
export const stripeClientGateway: ClientGateway = {
  type: 'stripe',
  admin: {
    title: 'Stripe',
    publicKeyLabel: 'Publishable key',
    publicKeyPlaceholder: 'pk_test_...',
    secretKeyLabel: 'Secret key',
    keysHelp:
      'Find the keys in the Stripe Dashboard under Developers → API keys. A restricted key (rk_) with write access to Checkout Sessions and PaymentIntents is safer than the secret key.',
    webhookEvents: [
      'checkout.session.completed',
      'checkout.session.async_payment_succeeded',
      'checkout.session.async_payment_failed',
      'checkout.session.expired',
      'charge.refunded',
    ],
  },
  async open(order: CheckoutOrder, ui: PaymentUi) {
    await loadScript(SCRIPT_URL);
    const factory = (window as Window & { Stripe?: StripeFactory }).Stripe;
    if (!factory) {
      throw new Error('Stripe.js did not load');
    }
    const data = order.checkout as unknown as StripeCheckoutData;
    const stripe = factory(data.publishableKey);
    const create = (stripe.createEmbeddedCheckoutPage || stripe.initEmbeddedCheckout)?.bind(stripe);
    if (!create) {
      throw new Error('This Stripe.js release has no embedded Checkout');
    }

    return new Promise((resolve, reject) => {
      let checkout: EmbeddedCheckout | null = null;
      let panel: { element: HTMLElement; close: () => void } | null = null;
      let finished = false;
      const finish = () => {
        finished = true;
        checkout?.destroy();
        checkout = null;
      };
      const start = async () => {
        panel = await ui.openPanel({
          title: ui.t('Pay {{amount}}', { amount: order.displayAmount }),
          onCancel: () => {
            if (!finished) {
              finish();
              reject(new CheckoutDismissedError());
            }
          },
        });
        checkout = await create({
          fetchClientSecret: async () => data.clientSecret,
          onComplete: () => {
            finish();
            panel?.close();
            resolve({});
          },
        });
        if (finished) {
          // The visitor closed the dialog while Checkout was loading.
          finish();
          return;
        }
        checkout.mount(panel.element);
      };
      start().catch((error) => {
        finish();
        panel?.close();
        reject(error);
      });
    });
  },
};
