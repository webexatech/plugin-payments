import { defineCollection } from '@nocobase/database';

/** Payment settings of one public form, keyed by the public form's `key`. */
export default defineCollection({
  name: 'paymentFormSettings',
  dataCategory: 'system',
  filterTargetKey: 'formKey',
  migrationRules: ['overwrite', 'schema-only'],
  createdBy: true,
  updatedBy: true,
  fields: [
    { type: 'string', name: 'formKey', unique: true },
    { type: 'boolean', name: 'enabled', defaultValue: false },
    /** Gateway accounts visitors can pay with, in the order they are offered. The first is the default. */
    { type: 'json', name: 'accountNames', defaultValue: [] },
    { type: 'string', name: 'currency', defaultValue: 'INR' },
    { type: 'string', name: 'recordMode', defaultValue: 'afterPayment' },

    // Amount
    { type: 'string', name: 'amountMode', defaultValue: 'fixed' },
    { type: 'double', name: 'fixedAmount' },
    { type: 'string', name: 'amountField' },
    { type: 'string', name: 'assocField' },
    { type: 'string', name: 'priceField' },
    { type: 'string', name: 'quantityField' },
    { type: 'text', name: 'expression' },
    { type: 'string', name: 'amountUnit', defaultValue: 'major' },
    { type: 'string', name: 'rounding', defaultValue: 'round' },
    { type: 'double', name: 'minAmount' },
    { type: 'double', name: 'maxAmount' },

    // Checkout appearance and prefill
    { type: 'string', name: 'companyName' },
    { type: 'text', name: 'description' },
    { type: 'string', name: 'logoUrl' },
    { type: 'string', name: 'themeColor' },
    { type: 'string', name: 'prefillNameField' },
    { type: 'string', name: 'prefillEmailField' },
    { type: 'string', name: 'prefillContactField' },
    { type: 'json', name: 'notesFields', defaultValue: [] },

    // Fields of the form's collection that receive payment data (each optional)
    { type: 'string', name: 'statusField' },
    { type: 'json', name: 'statusValues', defaultValue: {} },
    { type: 'string', name: 'gatewayField' },
    { type: 'string', name: 'orderIdField' },
    { type: 'string', name: 'paymentIdField' },
    { type: 'string', name: 'amountPaidField' },

    // Behaviour
    { type: 'boolean', name: 'confirmBeforePay', defaultValue: true },
    { type: 'boolean', name: 'retryAllowed', defaultValue: true },
    { type: 'boolean', name: 'autoCapture', defaultValue: true },
    { type: 'integer', name: 'orderExpiryMinutes', defaultValue: 30 },
    { type: 'boolean', name: 'createIfAbandoned', defaultValue: true },
    { type: 'integer', name: 'abandonedAfterMinutes', defaultValue: 15 },
  ],
});
