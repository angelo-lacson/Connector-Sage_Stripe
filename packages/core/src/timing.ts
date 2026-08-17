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
