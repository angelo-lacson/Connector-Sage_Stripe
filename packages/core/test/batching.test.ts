import { describe, expect, it } from 'vitest';

import {
  BatchWindowError,
  windowById,
  windowFor,
  windowsForMonth,
  type BatchWindow,
} from '../src/batching/window.js';

describe('windowsForMonth', () => {
  it('reproduces the December 2025 reference batches, including Week 5', () => {
    const windows = windowsForMonth(2025, 12);
    expect(windows.map((w) => [w.start, w.end])).toEqual([
      ['2025-12-01', '2025-12-07'],
      ['2025-12-08', '2025-12-14'],
      ['2025-12-15', '2025-12-21'],
      ['2025-12-22', '2025-12-28'],
      ['2025-12-29', '2025-12-31'],
    ]);

    // Week 5 is the reference artifact — every derived field must match it.
    const w5 = windows[4]!;
    expect(w5.id).toBe('2025-12-W5');
    expect(w5.postingDate).toBe('2025-12-31');
    expect(w5.description).toBe('JE to Record AR Stripe invoice Dec 29 to 31');
  });

  it('clips the leading partial week when the month starts mid-week', () => {
    // Jan 1 2026 is a Thursday.
    const windows = windowsForMonth(2026, 1);
    expect(windows[0]).toMatchObject({ start: '2026-01-01', end: '2026-01-04' });
    expect(windows.at(-1)).toMatchObject({ start: '2026-01-26', end: '2026-01-31' });
    expect(windows).toHaveLength(5);
  });

  it('yields exactly four full weeks for a Monday-start February', () => {
    // Feb 2027: starts Monday, 28 days — the walkthrough's "four batches" case.
    const windows = windowsForMonth(2027, 2);
    expect(windows).toHaveLength(4);
    expect(windows.every((w) => spanDays(w) === 7)).toBe(true);
    expect(windows.at(-1)).toMatchObject({ end: '2027-02-28', postingDate: '2027-02-28' });
  });

  it('produces a single-day window when the month ends on a Monday', () => {
    // Aug 31 2026 is a Monday.
    const windows = windowsForMonth(2026, 8);
    expect(windows).toHaveLength(6);
    expect(windows.at(-1)).toMatchObject({
      id: '2026-08-W6',
      start: '2026-08-31',
      end: '2026-08-31',
      description: 'JE to Record AR Stripe invoice Aug 31 to 31',
    });
  });

  it('tiles every month exactly — no gaps, no overlaps, no month-end spans', () => {
    for (let year = 2025; year <= 2028; year++) {
      for (let month = 1; month <= 12; month++) {
        const windows = windowsForMonth(year, month);
        const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();

        expect(windows[0]!.start).toBe(iso(year, month, 1));
        expect(windows.at(-1)!.end).toBe(iso(year, month, lastDay));
        for (let i = 1; i < windows.length; i++) {
          expect(dayAfter(windows[i - 1]!.end)).toBe(windows[i]!.start);
        }
        for (const w of windows) {
          expect(w.start.slice(0, 7)).toBe(w.end.slice(0, 7));
          expect(spanDays(w)).toBeLessThanOrEqual(7);
        }
      }
    }
  });

  it('rejects an invalid month', () => {
    expect(() => windowsForMonth(2026, 0)).toThrow(BatchWindowError);
    expect(() => windowsForMonth(2026, 13)).toThrow(BatchWindowError);
    expect(() => windowsForMonth(2026.5, 6)).toThrow(BatchWindowError);
  });
});

describe('windowFor', () => {
  it('places a date in its containing window', () => {
    expect(windowFor('2025-12-30').id).toBe('2025-12-W5');
    expect(windowFor('2025-12-29').id).toBe('2025-12-W5');
    expect(windowFor('2025-12-28').id).toBe('2025-12-W4');
    expect(windowFor('2026-01-01').id).toBe('2026-01-W1');
  });

  it('handles leap day', () => {
    expect(windowFor('2028-02-29')).toMatchObject({ start: '2028-02-28', end: '2028-02-29' });
  });

  it('agrees with windowsForMonth for every day of a year', () => {
    for (let month = 1; month <= 12; month++) {
      const windows = windowsForMonth(2026, month);
      const lastDay = new Date(Date.UTC(2026, month, 0)).getUTCDate();
      for (let day = 1; day <= lastDay; day++) {
        const date = iso(2026, month, day);
        const w = windowFor(date);
        expect(windows).toContainEqual(w);
        expect(w.start <= date && date <= w.end).toBe(true);
      }
    }
  });

  it('rejects malformed and impossible dates', () => {
    expect(() => windowFor('12/30/2025')).toThrow(BatchWindowError);
    expect(() => windowFor('2025-12-3')).toThrow(BatchWindowError);
    expect(() => windowFor('2026-02-30')).toThrow(BatchWindowError);
    expect(() => windowFor('2026-00-10')).toThrow(BatchWindowError);
  });
});

function iso(year: number, month: number, day: number): string {
  return `${String(year)}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function spanDays(w: BatchWindow): number {
  return (Date.parse(w.end) - Date.parse(w.start)) / 86_400_000 + 1;
}

function dayAfter(date: string): string {
  const next = new Date(Date.parse(date) + 86_400_000);
  return next.toISOString().slice(0, 10);
}

describe('windowById', () => {
  it('round-trips every window id back to the same window', () => {
    for (let month = 1; month <= 12; month++) {
      for (const w of windowsForMonth(2026, month)) {
        expect(windowById(w.id)).toEqual(w);
      }
    }
  });

  it('finds the December reference batch', () => {
    expect(windowById('2025-12-W5')).toMatchObject({
      start: '2025-12-29',
      end: '2025-12-31',
      postingDate: '2025-12-31',
      description: 'JE to Record AR Stripe invoice Dec 29 to 31',
    });
  });

  it('rejects a malformed id, and one that names a window the month does not have', () => {
    expect(() => windowById('2025-12')).toThrow(BatchWindowError);
    expect(() => windowById('Dec-W5')).toThrow(BatchWindowError);
    // February 2027 starts on a Monday and has exactly four windows.
    expect(() => windowById('2027-02-W5')).toThrow(BatchWindowError);
  });
});
