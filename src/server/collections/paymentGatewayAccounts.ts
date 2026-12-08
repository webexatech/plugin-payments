import { defineCollection } from '@nocobase/database';

/**
 * Credentials of one gateway account (Razorpay, Stripe, …). Several may exist, for example a test and a live one; each
 * form picks the accounts visitors can pay with. Secrets accept `{{$env.NAME}}` so they can live in encrypted environment
 * variables instead of this table.
 */
export default defineCollection({
  name: 'paymentGatewayAccounts',
  dataCategory: 'system',
  filterTargetKey: 'name',
  migrationRules: ['overwrite', 'schema-only'],
  createdBy: true,
  updatedBy: true,
  fields: [
    { type: 'uid', name: 'name', unique: true, prefix: 'acc_' },
    { type: 'string', name: 'gateway' },
    { type: 'string', name: 'title' },
    /** Shown to visitors when a form offers several payment methods. Defaults to the gateway's name. */
    { type: 'string', name: 'label' },
    { type: 'string', name: 'mode', defaultValue: 'test' },
    /** Razorpay key ID, Stripe publishable key. */
    { type: 'string', name: 'publicKey' },
    /** Razorpay key secret, Stripe secret or restricted key. */
    { type: 'text', name: 'secretKey', hidden: true },
    { type: 'text', name: 'webhookSecret', hidden: true },
    { type: 'boolean', name: 'enabled', defaultValue: true },
  ],
});
