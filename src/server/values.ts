import crypto from 'crypto';

export type PlainObject = Record<string, unknown>;

export function isPlainObject(value: unknown): value is PlainObject {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** JSON with object keys sorted at every level, so the same values always give the same text. */
export function canonicalStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalStringify(value[key])}`).join(',')}}`;
  }
  if (value === undefined) {
    return 'null';
  }
  return JSON.stringify(value);
}

/** Fingerprint of submitted form values: the submit must carry exactly the values the order was priced on. */
export function hashValues(values: unknown) {
  return crypto
    .createHash('sha256')
    .update(canonicalStringify(values ?? {}))
    .digest('hex');
}

/** Reads `a.b.c` from nested values. */
export function getPath(values: unknown, path?: string | null): unknown {
  if (!path) {
    return undefined;
  }
  let current: unknown = values;
  for (const part of path.split('.')) {
    if (!isPlainObject(current)) {
      return undefined;
    }
    current = current[part];
  }
  return current;
}

/** Text of a scalar for Razorpay notes and prefill; objects and arrays are skipped. */
export function scalarText(value: unknown, maxLength = 255): string | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    const text = String(value).trim();
    return text ? text.slice(0, maxLength) : undefined;
  }
  return undefined;
}
