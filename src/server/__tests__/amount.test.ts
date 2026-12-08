import { describe, expect, it } from 'vitest';
import { AmountDataAccess, AmountError, AmountSettings, computeAmount } from '../amount';
import { canonicalStringify, hashValues } from '../values';

const plans = [
  { id: 1, title: 'Basic', price: 499 },
  { id: 2, title: 'Pro', price: 1250.5 },
];

const data: AmountDataAccess = {
  getField(name) {
    if (name === 'plan') {
      return { type: 'belongsTo', target: 'plans', targetKey: 'id' };
    }
    if (name === 'addons') {
      return { type: 'belongsToMany', target: 'plans' };
    }
    if (name === 'title') {
      return { type: 'string' };
    }
    return undefined;
  },
  async findRecords(_collection, key, keys) {
    return plans.filter((plan) => keys.some((value) => String(value) === String(plan[key])));
  },
};

const amountOf = (settings: AmountSettings, values: Record<string, unknown> = {}) =>
  computeAmount({ currency: 'INR', ...settings }, values, data);

describe('computeAmount', () => {
  it('uses a fixed amount in rupees and returns paise', async () => {
    await expect(amountOf({ amountMode: 'fixed', fixedAmount: 500 })).resolves.toEqual({
      amount: 50000,
      currency: 'INR',
    });
  });

  it('reads a number field, accepting numeric strings', async () => {
    expect((await amountOf({ amountMode: 'field', amountField: 'donation' }, { donation: '101.10' })).amount).toBe(
      10110,
    );
  });

  it('reads nested field paths', async () => {
    expect((await amountOf({ amountMode: 'field', amountField: 'a.b' }, { a: { b: 2 } })).amount).toBe(200);
  });

  it('treats minor-unit sources as already in paise', async () => {
    expect((await amountOf({ amountMode: 'field', amountField: 'p', amountUnit: 'minor' }, { p: 4999 })).amount).toBe(
      4999,
    );
  });

  it('prices a linked record from the database, ignoring prices sent by the browser', async () => {
    const result = await amountOf(
      { amountMode: 'association', assocField: 'plan', priceField: 'price' },
      { plan: { id: 2, price: 1 } },
    );
    expect(result.amount).toBe(125050);
  });

  it('multiplies by the quantity field', async () => {
    const result = await amountOf(
      { amountMode: 'association', assocField: 'plan', priceField: 'price', quantityField: 'qty' },
      { plan: 1, qty: 3 },
    );
    expect(result.amount).toBe(149700);
  });

  it('sums many-to-many selections', async () => {
    const result = await amountOf(
      { amountMode: 'association', assocField: 'addons', priceField: 'price' },
      { addons: [{ id: 1 }, { id: 2 }, { id: 1 }] },
    );
    expect(result.amount).toBe(174950);
  });

  it('rejects a missing or deleted linked record', async () => {
    await expect(
      amountOf({ amountMode: 'association', assocField: 'plan', priceField: 'price' }, {}),
    ).rejects.toBeInstanceOf(AmountError);
    await expect(
      amountOf({ amountMode: 'association', assocField: 'plan', priceField: 'price' }, { plan: 99 }),
    ).rejects.toThrow('no longer exists');
  });

  it('rejects a linked-record field that is not an association', async () => {
    await expect(
      amountOf({ amountMode: 'association', assocField: 'title', priceField: 'price' }, { title: 'x' }),
    ).rejects.toBeInstanceOf(AmountError);
  });

  it('rejects zero or negative quantities', async () => {
    await expect(
      amountOf(
        { amountMode: 'association', assocField: 'plan', priceField: 'price', quantityField: 'qty' },
        { plan: 1, qty: 0 },
      ),
    ).rejects.toThrow('quantity');
  });

  it('evaluates expressions over form values and the linked record', async () => {
    const result = await amountOf(
      { amountMode: 'expression', assocField: 'plan', expression: '{{plan.price}} * {{seats}} + 99' },
      { plan: { id: 1 }, seats: 2 },
    );
    expect(result.amount).toBe((499 * 2 + 99) * 100);
  });

  it('reports expression errors as amount errors', async () => {
    await expect(amountOf({ amountMode: 'expression', expression: '{{a}} +' }, { a: 1 })).rejects.toBeInstanceOf(
      AmountError,
    );
  });

  it('rounds according to the rounding setting', async () => {
    const base = { amountMode: 'field', amountField: 'v' } as const;
    expect((await amountOf({ ...base, rounding: 'round' }, { v: 10.005 })).amount).toBe(1001);
    expect((await amountOf({ ...base, rounding: 'floor' }, { v: 10.009 })).amount).toBe(1000);
    expect((await amountOf({ ...base, rounding: 'ceil' }, { v: 10.001 })).amount).toBe(1001);
    // 1.1 * 100 is 110.00000000000001 in floating point; it must not become 111 with ceil.
    expect((await amountOf({ ...base, rounding: 'ceil' }, { v: 1.1 })).amount).toBe(110);
  });

  it('enforces minimum and maximum amounts', async () => {
    const base = { amountMode: 'field', amountField: 'v', minAmount: 10, maxAmount: 1000 } as const;
    await expect(amountOf(base, { v: 9.99 })).rejects.toThrow('at least');
    await expect(amountOf(base, { v: 1000.01 })).rejects.toThrow('at most');
    expect((await amountOf(base, { v: 10 })).amount).toBe(1000);
  });

  it('rejects empty, non-numeric and non-positive amounts', async () => {
    const base = { amountMode: 'field', amountField: 'v' } as const;
    await expect(amountOf(base, {})).rejects.toThrow('empty');
    await expect(amountOf(base, { v: 'abc' })).rejects.toThrow('not a number');
    await expect(amountOf(base, { v: -5 })).rejects.toThrow('greater than zero');
  });

  it('uses the currency minor unit (JPY has none)', async () => {
    const result = await computeAmount({ currency: 'JPY', amountMode: 'fixed', fixedAmount: 500 }, {}, data);
    expect(result.amount).toBe(500);
  });
});

describe('values hash', () => {
  it('ignores key order and undefined values', () => {
    expect(hashValues({ a: 1, b: { c: 2, d: [1, 2] } })).toBe(
      hashValues({ b: { d: [1, 2], c: 2 }, a: 1, e: undefined }),
    );
    expect(canonicalStringify({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });

  it('changes when any value changes', () => {
    expect(hashValues({ a: 1 })).not.toBe(hashValues({ a: 2 }));
    expect(hashValues({ a: [1, 2] })).not.toBe(hashValues({ a: [2, 1] }));
  });
});
