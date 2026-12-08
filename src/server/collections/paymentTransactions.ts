import { defineCollection } from '@nocobase/database';

/**
 * One row per payment attempt started on a public form. Amounts are in the currency's smallest unit (paise, cents).
 * `reference` is the unguessable id the browser uses; `orderId` is the gateway's id for the checkout.
 */
export default defineCollection({
  name: 'paymentTransactions',
  dataCategory: 'system',
  migrationRules: ['schema-only'],
  fields: [
    { type: 'bigInt', name: 'id', primaryKey: true, autoIncrement: true },
    { type: 'string', name: 'reference', unique: true },
    { type: 'string', name: 'formKey', index: true },
    { type: 'string', name: 'gateway' },
    { type: 'string', name: 'accountName' },
    { type: 'string', name: 'mode' },
    { type: 'string', name: 'recordMode' },
    { type: 'string', name: 'orderId', index: true },
    { type: 'string', name: 'paymentId', index: true },
    { type: 'bigInt', name: 'amount' },
    { type: 'string', name: 'currency' },
    { type: 'string', name: 'status', defaultValue: 'created', index: true },
    { type: 'string', name: 'method' },
    { type: 'string', name: 'email' },
    { type: 'string', name: 'contact' },
    { type: 'string', name: 'valuesHash' },
    { type: 'json', name: 'values' },
    { type: 'string', name: 'dataSourceKey' },
    { type: 'string', name: 'collectionName' },
    { type: 'string', name: 'recordId' },
    /** Set when the visitor started another attempt instead; this one must no longer create or update a record. */
    { type: 'string', name: 'replacedBy' },
    { type: 'date', name: 'paidAt' },
    { type: 'date', name: 'consumedAt' },
    { type: 'text', name: 'error' },
    { type: 'json', name: 'events', defaultValue: [] },
    { type: 'date', name: 'createdAt' },
    { type: 'date', name: 'updatedAt' },
  ],
});
