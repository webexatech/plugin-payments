import evaluators from '@nocobase/evaluators';
import { AmountMode, AmountUnit, currencyFractionDigits, RoundingMode } from '../common/constants';
import { getPath, isPlainObject, PlainObject } from './values';

/** The amount settings of a form (a subset of `razorpayFormSettings`). */
export interface AmountSettings {
  amountMode?: AmountMode | string | null;
  fixedAmount?: number | string | null;
  amountField?: string | null;
  assocField?: string | null;
  priceField?: string | null;
  quantityField?: string | null;
  expression?: string | null;
  amountUnit?: AmountUnit | string | null;
  rounding?: RoundingMode | string | null;
  minAmount?: number | string | null;
  maxAmount?: number | string | null;
  currency?: string | null;
}

export interface AssociationFieldInfo {
  type: string;
  target?: string;
  targetKey?: string;
}

/** How the amount engine reads the form's collection and linked records. */
export interface AmountDataAccess {
  getField(name: string): AssociationFieldInfo | undefined;
  findRecords(collectionName: string, targetKey: string, keys: Array<string | number>): Promise<PlainObject[]>;
}

/** A visitor-facing problem with the amount; the message is an i18n key of this plugin. */
export class AmountError extends Error {
  constructor(
    message: string,
    readonly params: Record<string, string | number> = {},
  ) {
    super(message);
    this.name = 'AmountError';
  }
}

const LINKABLE_TYPES = ['belongsTo', 'belongsToMany', 'belongsToArray'];

function toNumber(value: unknown, label: string): number {
  if (value === null || value === undefined || value === '') {
    throw new AmountError('The amount field "{{field}}" is empty', { field: label });
  }
  const number = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(number)) {
    throw new AmountError('The amount field "{{field}}" is not a number', { field: label });
  }
  return number;
}

function optionalNumber(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') {
    return undefined;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function linkedKeys(value: unknown, targetKey: string): Array<string | number> {
  const items = Array.isArray(value) ? value : value === null || value === undefined ? [] : [value];
  const keys: Array<string | number> = [];
  for (const item of items) {
    const key = isPlainObject(item) ? item[targetKey] : item;
    if (typeof key === 'string' || typeof key === 'number') {
      if (!keys.some((existing) => String(existing) === String(key))) {
        keys.push(key);
      }
    }
  }
  return keys;
}

/** Loads the records picked in the linked-record field, straight from the database (never from the browser). */
async function loadLinkedRecords(settings: AmountSettings, values: PlainObject, data: AmountDataAccess) {
  const fieldName = settings.assocField;
  if (!fieldName) {
    throw new AmountError('No linked-record field is configured');
  }
  const field = data.getField(fieldName);
  if (!field || !LINKABLE_TYPES.includes(field.type) || !field.target) {
    throw new AmountError('"{{field}}" is not a belongs-to or many-to-many field', { field: fieldName });
  }
  const targetKey = field.targetKey || 'id';
  const keys = linkedKeys(values[fieldName], targetKey);
  if (!keys.length) {
    throw new AmountError('Please choose a value for "{{field}}"', { field: fieldName });
  }
  const records = await data.findRecords(field.target, targetKey, keys);
  if (records.length !== keys.length) {
    throw new AmountError('A selected item for "{{field}}" no longer exists', { field: fieldName });
  }
  return { records, many: field.type !== 'belongsTo' };
}

/** Amount in the source's own unit (major or minor), before conversion and rounding. */
async function rawAmount(settings: AmountSettings, values: PlainObject, data: AmountDataAccess): Promise<number> {
  const mode = settings.amountMode || 'fixed';
  switch (mode) {
    case 'fixed':
      return toNumber(settings.fixedAmount, 'fixed amount');
    case 'field':
      if (!settings.amountField) {
        throw new AmountError('No amount field is configured');
      }
      return toNumber(getPath(values, settings.amountField), settings.amountField);
    case 'association': {
      if (!settings.priceField) {
        throw new AmountError('No price field is configured');
      }
      const { records } = await loadLinkedRecords(settings, values, data);
      const price = records.reduce(
        (sum, record) => sum + toNumber(record[settings.priceField], settings.priceField),
        0,
      );
      if (!settings.quantityField) {
        return price;
      }
      const quantity = toNumber(getPath(values, settings.quantityField), settings.quantityField);
      if (quantity <= 0) {
        throw new AmountError('The quantity must be greater than zero');
      }
      return price * quantity;
    }
    case 'expression': {
      if (!settings.expression?.trim()) {
        throw new AmountError('No amount expression is configured');
      }
      const scope: PlainObject = { ...values };
      if (settings.assocField) {
        const { records, many } = await loadLinkedRecords(settings, values, data);
        scope[settings.assocField] = many ? records : records[0];
      }
      const evaluate = evaluators.get('math.js');
      let result: unknown;
      try {
        result = evaluate(settings.expression, scope);
      } catch (error) {
        throw new AmountError('The amount expression could not be calculated: {{reason}}', {
          reason: (error as Error).message,
        });
      }
      return toNumber(result, 'expression');
    }
    default:
      throw new AmountError('Unknown amount mode "{{mode}}"', { mode: String(mode) });
  }
}

function applyRounding(value: number, rounding: AmountSettings['rounding']) {
  // Remove binary noise such as 1.1 * 100 = 110.00000000000001 before rounding.
  const cleaned = Math.round(value * 1e6) / 1e6;
  if (rounding === 'ceil') {
    return Math.ceil(cleaned);
  }
  if (rounding === 'floor') {
    return Math.floor(cleaned);
  }
  return Math.round(cleaned);
}

/**
 * Computes what the visitor pays, in the currency's smallest unit (paise for INR). Always runs on the server, from the
 * submitted values and the database, so the browser cannot change the price.
 */
export async function computeAmount(settings: AmountSettings, values: unknown, data: AmountDataAccess) {
  const currency = settings.currency || 'INR';
  const factor = 10 ** currencyFractionDigits(currency);
  const source = await rawAmount(settings, isPlainObject(values) ? values : {}, data);
  const minor = applyRounding(settings.amountUnit === 'minor' ? source : source * factor, settings.rounding);

  if (minor <= 0) {
    throw new AmountError('The amount to pay must be greater than zero');
  }
  if (!Number.isSafeInteger(minor)) {
    throw new AmountError('The amount to pay is too large');
  }
  const min = optionalNumber(settings.minAmount);
  if (min !== undefined && minor < Math.round(min * factor)) {
    throw new AmountError('The amount must be at least {{min}}', { min });
  }
  const max = optionalNumber(settings.maxAmount);
  if (max !== undefined && minor > Math.round(max * factor)) {
    throw new AmountError('The amount must be at most {{max}}', { max });
  }
  return { amount: minor, currency };
}
