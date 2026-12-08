import type { CheckoutOrder } from '../../../common/constants';
import { loadScript } from '../loadScript';
import { CheckoutDismissedError, ClientGateway } from '../types';

const SCRIPT_URL = 'https://checkout.razorpay.com/v1/checkout.js';

interface RazorpayCheckoutData {
  keyId: string;
  orderId: string;
  name?: string;
  description?: string;
  image?: string;
  themeColor?: string;
  prefill?: { name?: string; email?: string; contact?: string };
}

interface RazorpaySuccessResponse {
  razorpay_payment_id: string;
  razorpay_order_id: string;
  razorpay_signature: string;
}

interface RazorpayInstance {
  open(): void;
  on(event: 'payment.failed', handler: (response: { error?: { description?: string } }) => void): void;
}

type RazorpayConstructor = new (options: Record<string, unknown>) => RazorpayInstance;

/**
 * Razorpay Standard Checkout. Resolves with the signed result once the visitor pays; failed attempts stay inside
 * Checkout, which lets the visitor retry there.
 */
export const razorpayClientGateway: ClientGateway = {
  type: 'razorpay',
  admin: {
    title: 'Razorpay',
    publicKeyLabel: 'Key ID',
    publicKeyPlaceholder: 'rzp_test_...',
    secretKeyLabel: 'Key secret',
    keysHelp: 'Create API keys in the Razorpay Dashboard under Account & Settings → API Keys.',
    webhookEvents: ['payment.authorized', 'payment.captured', 'payment.failed', 'order.paid', 'refund.processed'],
  },
  async open(order: CheckoutOrder) {
    await loadScript(SCRIPT_URL);
    const Razorpay = (window as Window & { Razorpay?: RazorpayConstructor }).Razorpay;
    if (!Razorpay) {
      throw new Error('Razorpay Checkout did not load');
    }
    const data = order.checkout as unknown as RazorpayCheckoutData;
    return new Promise((resolve, reject) => {
      let lastFailure: string | undefined;
      const checkout = new Razorpay({
        key: data.keyId,
        order_id: data.orderId,
        amount: order.amount,
        currency: order.currency,
        name: data.name,
        description: data.description,
        image: data.image,
        prefill: data.prefill,
        theme: data.themeColor ? { color: data.themeColor } : undefined,
        retry: { enabled: true },
        modal: {
          escape: true,
          confirm_close: true,
          ondismiss: () => reject(new CheckoutDismissedError(lastFailure)),
        },
        handler: (response: RazorpaySuccessResponse) =>
          resolve({ paymentId: response.razorpay_payment_id, signature: response.razorpay_signature }),
      });
      checkout.on('payment.failed', (response) => {
        lastFailure = response?.error?.description;
      });
      checkout.open();
    });
  },
};
