import { describe, expect, it } from 'vitest';

import { clampReportInterval, completedReportInterval } from '../src/activity-flow.js';

describe('clampReportInterval', () => {
  it('retries from Stripe’s earliest available timestamp', () => {
    const requested = { start: Date.parse('2026-08-10T00:00:00.000Z') / 1000, end: Date.parse('2026-08-17T00:00:00.000Z') / 1000 };
    const clamped = clampReportInterval(
      requested,
      'Data for the report type balance.summary.2 is only available starting at 2026-08-11 00:00:00 UTC; you requested `interval_start` = 2026-08-10 00:00:00 UTC.',
    );
    expect(clamped).toEqual({
      start: Date.parse('2026-08-11T00:00:00.000Z') / 1000,
      end: requested.end,
    });
  });

  it('gives up when the error is not an availability window', () => {
    expect(clampReportInterval({ start: 1, end: 2 }, 'interval is invalid')).toBeUndefined();
  });
});

describe('completedReportInterval', () => {
  it('clips a still-open window to the start of the current UTC day', () => {
    const requested = {
      start: Date.parse('2026-08-10T00:00:00.000Z') / 1000,
      end: Date.parse('2026-08-17T00:00:00.000Z') / 1000,
    };
    const now = Date.parse('2026-08-16T19:22:00.000Z') / 1000;
    expect(completedReportInterval(requested, now)).toEqual({
      start: requested.start,
      end: Date.parse('2026-08-16T00:00:00.000Z') / 1000,
    });
  });
});
