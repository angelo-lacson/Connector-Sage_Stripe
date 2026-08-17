import { describe, expect, it } from 'vitest';

import { toArPaymentPayload } from '../src/ar-payment.js';

describe('toArPaymentPayload', () => {
  it('is Dr cash via undeposited 10000 applied to one invoice', () => {
    expect(
      toArPaymentPayload({
        sageInvoiceKey: '66',
        customerId: 'cus_V4236UthgoMmrv',
        amountCents: 100,
        receivedDate: '2026-08-16',
        cashGlAccount: '10000',
        paymentMethod: 'creditCard',
        documentNumber: 'in_legb',
        description: 'Stripe in_legb',
      }),
    ).toEqual({
      customer: { id: 'cus_V4236UthgoMmrv' },
      paymentMethod: 'creditCard',
      paidDate: '2026-08-16',
      undepositedGLAccount: { id: '10000' },
      documentNumber: 'in_legb',
      description: 'Stripe in_legb',
      paymentDetails: [
        {
          arInvoice: { key: '66' },
          txnCurrency: { paymentAmount: '1.00' },
        },
      ],
    });
  });
});
