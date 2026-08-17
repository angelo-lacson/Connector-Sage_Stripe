/**
 * Intacct REST AR payment — apply cash to one invoice (A1).
 *
 * Live Emergence (2026-08-17):
 * - Cash GL `10000` is Mercury Checking, account key `6`. Sending `{ id }`
 *   without `{ key }` on `undepositedGLAccount` creates a summary that stores
 *   neither bank nor undeposited funds; the payment then fails AR-0174.
 * - Create a payment-summary first (`glPostingDate` = receipt/GL date), then
 *   POST the payment with `paymentSummary: { key, id }`.
 * - Apply via `paymentDetails[].arInvoice` + `txnCurrency.paymentAmount`.
 * - The only date field on REST `accounts-receivable/payment` is `paidDate`
 *   (`Y-m-d`). XML `RECEIPTDATE` is not mapped; POST still returns AR-0033.
 *
 * Do not send `lines` — that is the GL line collection, not invoice apply.
 */

import { formatCents } from '@stripe-sage/core';

export const AR_PAYMENT_PATH = '/objects/accounts-receivable/payment';
export const AR_PAYMENT_SUMMARY_PATH = '/objects/accounts-receivable/payment-summary';

export interface ArPaymentInput {
  readonly sageInvoiceKey: string;
  readonly customerId: string;
  readonly amountCents: number;
  /** ISO `YYYY-MM-DD`. */
  readonly receivedDate: string;
  /** GL cash account. Emergence: `10000`. */
  readonly cashGlAccount: string;
  readonly paymentMethod: string;
  readonly documentNumber: string;
  readonly description: string;
}

export interface IntacctArPaymentPayload {
  readonly customer: { readonly id: string };
  readonly paymentMethod: string;
  readonly paidDate: string;
  readonly undepositedGLAccount: { readonly id: string };
  readonly documentNumber: string;
  readonly description: string;
  readonly paymentDetails: readonly {
    readonly arInvoice: { readonly key: string };
    readonly txnCurrency: { readonly paymentAmount: string };
  }[];
}

export function toArPaymentPayload(input: ArPaymentInput): IntacctArPaymentPayload {
  const paymentAmount = formatCents(input.amountCents);
  return {
    customer: { id: input.customerId },
    paymentMethod: input.paymentMethod,
    paidDate: input.receivedDate,
    undepositedGLAccount: { id: input.cashGlAccount },
    documentNumber: input.documentNumber,
    description: input.description,
    paymentDetails: [
      {
        arInvoice: { key: input.sageInvoiceKey },
        txnCurrency: { paymentAmount },
      },
    ],
  };
}

export function arPaymentHintOf(payload: IntacctArPaymentPayload): string {
  const detail = payload.paymentDetails[0];
  return `invoice=${detail?.arInvoice.key ?? ''} customer=${payload.customer.id} amount=${detail?.txnCurrency.paymentAmount ?? ''} cash=${payload.undepositedGLAccount.id}`;
}
