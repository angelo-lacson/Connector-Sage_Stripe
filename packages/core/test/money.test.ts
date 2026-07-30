import { describe, expect, it } from 'vitest';
import { allocateDiscount, formatCents, MoneyParseError, parseAmountToCents } from '../src/money.js';

describe('parseAmountToCents', () => {
  it('parses the shapes that appear in the Dec W5 template', () => {
    // The legacy file uses minimal decimals: `950`, `1121.1`, `397.81`.
    expect(parseAmountToCents('950')).toBe(95000);
    expect(parseAmountToCents('1121.1')).toBe(112110);
    expect(parseAmountToCents('397.81')).toBe(39781);
    expect(parseAmountToCents('46.59')).toBe(4659);
    expect(parseAmountToCents('999.5')).toBe(99950);
    expect(parseAmountToCents('1999')).toBe(199900);
  });

  it('is exact where float math is not', () => {
    // Math.round(1121.1 * 100) survives, but 8.56-style values are why we
    // parse strings instead of multiplying floats.
    expect(parseAmountToCents('8.56')).toBe(856);
    expect(parseAmountToCents('0.07')).toBe(7);
    expect(parseAmountToCents('1234567.89')).toBe(123456789);
  });

  it('tolerates surrounding whitespace', () => {
    expect(parseAmountToCents('  866.67  ')).toBe(86667);
  });

  it('handles negatives, for credit memos and partner rebates', () => {
    expect(parseAmountToCents('-500')).toBe(-50000);
    expect(parseAmountToCents('-12.34')).toBe(-1234);
  });

  it('rejects anything that is not a plain 2dp amount', () => {
    for (const bad of ['', 'abc', '1.234', '1,600', '$950', '1e3', '.5', '950.']) {
      expect(() => parseAmountToCents(bad), bad).toThrow(MoneyParseError);
    }
  });
});

describe('formatCents', () => {
  it('always renders two decimal places', () => {
    expect(formatCents(95000)).toBe('950.00');
    expect(formatCents(112110)).toBe('1121.10');
    expect(formatCents(7)).toBe('0.07');
    expect(formatCents(0)).toBe('0.00');
    expect(formatCents(-1234)).toBe('-12.34');
  });
});

describe('allocateDiscount', () => {
  it('guarantees net + discount === gross', () => {
    // Rates chosen to land on repeating decimals — the case that breaks naive
    // independent rounding.
    for (const gross of [100000, 160000, 49500, 199900, 4659, 1]) {
      for (const rate of [0, 1 / 3, 1 / 7, 0.135, 0.5, 0.28571, 1]) {
        const { netCents, discountCents } = allocateDiscount(gross, rate);
        expect(netCents + discountCents, `${gross} @ ${rate}`).toBe(gross);
        expect(Number.isInteger(netCents)).toBe(true);
        expect(Number.isInteger(discountCents)).toBe(true);
      }
    }
  });

  it('reproduces the repeating-decimal split from the template', () => {
    // Walser Nissan Wayzata PR-008: 866.67 + 133.33 = 1000.00
    expect(allocateDiscount(100000, 1 / 7.5)).toEqual({ netCents: 86667, discountCents: 13333 });
  });

  it('rejects out-of-range input', () => {
    expect(() => allocateDiscount(1000, -0.1)).toThrow(RangeError);
    expect(() => allocateDiscount(1000, 1.5)).toThrow(RangeError);
    expect(() => allocateDiscount(10.5, 0.5)).toThrow(RangeError);
  });
});
