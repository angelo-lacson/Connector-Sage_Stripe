/**
 * Batch windowing — which batch an invoice belongs to and when that batch
 * posts.
 *
 * Rules, from the finance walkthrough and the Dec Week 5 reference file:
 *
 * - Batches are calendar weeks starting **Monday**, clipped at month
 *   boundaries so no window ever spans a month end (mapping spec §4).
 * - Evidence for Monday: the reference batch covers Mon Dec 29 – Wed Dec 31
 *   2025 and is named "Week 5" — exactly the fifth Monday-start window of a
 *   December that begins on a Monday.
 * - The window end is the JE posting date, and `DESCRIPTION` is derived from
 *   the window range: `JE to Record AR Stripe invoice Dec 29 to 31`
 *   (byte-identical to the reference file for that window).
 * - The walkthrough's "four batches for any month" is approximate. Clipping
 *   yields 4–6 windows depending on how the month lands: Feb 2027 has exactly
 *   4, Aug 2026 has 6 — the last being the single day Mon Aug 31, rendered
 *   "Aug 31 to 31". No single-day batch appears in any reference artifact, so
 *   that rendering is a guess to be confirmed the first time one occurs.
 * - Only the "Dec 29 to 31" description string is evidenced, and the parity
 *   comparator deliberately ignores DESCRIPTION — so the rendering for other
 *   shapes (single-digit days: "Dec 1 to 7" vs "Dec 01 to 07") is unverified
 *   and nothing automated will catch it. Confirm against the next real batch.
 *
 * Callers pass ISO `YYYY-MM-DD` dates. Extracting that date from Stripe's UTC
 * `created` timestamp — including which timezone defines "the day" — is the
 * normalizer's decision, not this module's.
 */

export interface BatchWindow {
  /** Stable identifier, `YYYY-MM-Wn` — `2025-12-W5` is the reference batch. */
  readonly id: string;
  /** ISO `YYYY-MM-DD`, inclusive. */
  readonly start: string;
  /** ISO `YYYY-MM-DD`, inclusive. Always in the same month as `start`. */
  readonly end: string;
  /** The JE posting date — always the window end (mapping spec §4). */
  readonly postingDate: string;
  /** The entry `DESCRIPTION`, e.g. `JE to Record AR Stripe invoice Dec 29 to 31`. */
  readonly description: string;
}

export class BatchWindowError extends Error {
  override readonly name = 'BatchWindowError';
}

const MONTH_ABBREV = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
] as const;

/** All batch windows of a month, in order. They tile the month exactly. */
export function windowsForMonth(year: number, month: number): BatchWindow[] {
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    throw new BatchWindowError(`invalid month: ${String(year)}-${String(month)}`);
  }

  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const windows: BatchWindow[] = [];
  let start = 1;
  while (start <= lastDay) {
    // Days remaining until the Sunday of the week containing `start`.
    const dow = new Date(Date.UTC(year, month - 1, start)).getUTCDay();
    const untilSunday = 6 - ((dow + 6) % 7);
    const end = Math.min(start + untilSunday, lastDay);

    windows.push({
      id: `${String(year)}-${pad2(month)}-W${String(windows.length + 1)}`,
      start: isoDate(year, month, start),
      end: isoDate(year, month, end),
      postingDate: isoDate(year, month, end),
      description: `JE to Record AR Stripe invoice ${MONTH_ABBREV[month - 1]!} ${String(start)} to ${String(end)}`,
    });
    start = end + 1;
  }
  return windows;
}

/**
 * The window with this id, e.g. `2025-12-W5`. The inverse of `BatchWindow.id`,
 * needed because a scheduled batch run is told which window to close by id
 * rather than by date.
 */
export function windowById(id: string): BatchWindow {
  const m = /^(\d{4})-(\d{2})-W(\d{1,2})$/.exec(id);
  if (!m) throw new BatchWindowError(`not a window id: ${JSON.stringify(id)}`);
  const windows = windowsForMonth(Number(m[1]), Number(m[2]));
  const found = windows.find((w) => w.id === id);
  if (found === undefined) {
    throw new BatchWindowError(
      `${id} does not exist — ${String(windows.length)} windows in that month`,
    );
  }
  return found;
}

/** The batch window containing the given ISO `YYYY-MM-DD` date. */
export function windowFor(date: string): BatchWindow {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) throw new BatchWindowError(`not an ISO YYYY-MM-DD date: ${JSON.stringify(date)}`);
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (isoDate(year, month, day) !== date || new Date(Date.UTC(year, month - 1, day)).getUTCDate() !== day) {
    throw new BatchWindowError(`no such calendar date: ${date}`);
  }

  // Windows tile the month, so exactly one contains the date.
  return windowsForMonth(year, month).find((w) => w.start <= date && date <= w.end)!;
}

function isoDate(year: number, month: number, day: number): string {
  return `${String(year)}-${pad2(month)}-${pad2(day)}`;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}
