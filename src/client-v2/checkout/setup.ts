import type { AxiosInstance } from 'axios';
import { createAntdPaymentUi } from './antdPaymentUi';
import { razorpayClientGateway } from './gateways/razorpay';
import { stripeClientGateway } from './gateways/stripe';
import { ApiRequester, installPaymentInterceptor } from './paymentInterceptor';
import { registerClientGateway } from './registry';

export const SETTINGS_KEY = 'payments';

/** Shared by the v1 and v2 clients: payment on public-form submits, whichever runtime renders the form. */
export function setUpCheckout(
  apiClient: ApiRequester & { axios: AxiosInstance },
  t: (key: string, options?: Record<string, unknown>) => string,
) {
  registerClientGateway(razorpayClientGateway);
  registerClientGateway(stripeClientGateway);
  installPaymentInterceptor(apiClient.axios, apiClient, createAntdPaymentUi(t));
}
