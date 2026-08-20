/**
 * When the GL-AR journal posts for a Stripe invoice (Leg A).
 *
 * Emergence demo: `on_finalized` — post as soon as the invoice is issued.
 * TUT / PortCo: `on_paid` — wait until the customer pays.
 * AutoHub production (later): `weekly_batch` — Monday window close only.
 */

export const JE_TIMING_VALUES = ['on_finalized', 'on_paid', 'weekly_batch'] as const;
export type JeTiming = (typeof JE_TIMING_VALUES)[number];

export function isJeTiming(raw: string): raw is JeTiming {
  return (JE_TIMING_VALUES as readonly string[]).includes(raw);
}

export function postsArOnInvoiceFinalized(timing: JeTiming): boolean {
  return timing === 'on_finalized';
}

export function postsArOnInvoicePaid(timing: JeTiming): boolean {
  return timing === 'on_paid';
}

/**
 * *How* a Stripe invoice is recorded in Sage — the sibling question to when.
 *
 * `journal` — post the GL-AR journal entry (`Dr 11001 / Cr 23000`). Reproduces
 * ERO's upload file line for line; this is what ships today.
 *
 * `subledger` — create an AR invoice document instead, and let Intacct post the
 * GL from its own AR configuration. Asked for by Mohit Anand on 19 Aug 2026 so
 * that Sage can produce an **AR aging**, which a journal cannot.
 *
 * Never both: each would book the receivable once, so running both double-counts.
 */
export const AR_POSTING_MODE_VALUES = ['journal', 'subledger'] as const;
export type ArPostingMode = (typeof AR_POSTING_MODE_VALUES)[number];

export function isArPostingMode(raw: string): raw is ArPostingMode {
  return (AR_POSTING_MODE_VALUES as readonly string[]).includes(raw);
}

/** True when the GL-AR journal is this tenant's receivable entry. */
export function postsArJournal(mode: ArPostingMode): boolean {
  return mode === 'journal';
}

/** True when the AR sub-ledger document is this tenant's receivable entry. */
export function postsArSubledger(mode: ArPostingMode): boolean {
  return mode === 'subledger';
}
