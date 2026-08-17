import { describe, expect, it } from 'vitest';

import {
  companyLoginFromUsername,
  parseXmlArPaymentResponse,
  toIntacctXmlDate,
  toXmlArPaymentFunction,
  wrapXmlRequest,
  xmlGatewayAuthFromMap,
  xmlGatewayUrlFromRestBase,
  xmlPaymentMethod,
} from '../src/xml-ar-payment.js';

const SAMPLE_INPUT = {
  sageInvoiceKey: '85',
  customerId: 'cus_V4236UthgoMmrv',
  amountCents: 100,
  receivedDate: '2026-08-17',
  cashGlAccount: '10000',
  paymentMethod: 'creditCard',
  documentNumber: 'in_1U59piFTvObj5mNphZT1bNS1',
  description: 'Stripe in_1U59piFTvObj5mNphZT1bNS1',
};

describe('XML AR payment', () => {
  it('formats RECEIPTDATE as mm/dd/yyyy and undeposited GL as the account number', () => {
    expect(toIntacctXmlDate('2026-08-17')).toBe('08/17/2026');
    expect(xmlPaymentMethod('creditCard')).toBe('Credit Card');
    const xml = toXmlArPaymentFunction(SAMPLE_INPUT, 'cash-in_1');
    expect(xml).toContain('<RECEIPTDATE>08/17/2026</RECEIPTDATE>');
    expect(xml).toContain('<PAYMENTDATE>08/17/2026</PAYMENTDATE>');
    expect(xml).toContain('<UNDEPOSITEDACCOUNTNO>10000</UNDEPOSITEDACCOUNTNO>');
    expect(xml).toContain('<RECORDKEY>85</RECORDKEY>');
    expect(xml).toContain('<TRX_PAYMENTAMOUNT>1.00</TRX_PAYMENTAMOUNT>');
    expect(xml).toContain('<PAYMENTMETHOD>Credit Card</PAYMENTMETHOD>');
  });

  it('wraps sender + company login without treating REST OAuth as the gateway', () => {
    const envelope = wrapXmlRequest(
      {
        senderId: 'demo-sender',
        senderPassword: 'sender-secret',
        companyId: 'emsofttech-imp',
        userId: 'stripe_sage_api',
        userPassword: 'user-secret',
        gatewayUrl: 'https://api.intacct.com/ia/xml/xmlgw.phtml',
      },
      toXmlArPaymentFunction(SAMPLE_INPUT, 'cash-in_1'),
      'cash-in_1',
    );
    expect(envelope).toContain('<senderid>demo-sender</senderid>');
    expect(envelope).toContain('<userid>stripe_sage_api</userid>');
    expect(envelope).toContain('<companyid>emsofttech-imp</companyid>');
    expect(envelope).toContain('<dtdversion>3.0</dtdversion>');
    expect(xmlGatewayUrlFromRestBase('https://api.intacct.com/ia/api/v1')).toBe(
      'https://api.intacct.com/ia/xml/xmlgw.phtml',
    );
    expect(companyLoginFromUsername('stripe_sage_api@emsofttech-imp')).toEqual({
      userId: 'stripe_sage_api',
      companyId: 'emsofttech-imp',
    });
  });

  it('parses success RECORDNO and XML function failures', () => {
    expect(
      parseXmlArPaymentResponse(
        '<response><control><status>success</status></control><operation><result><status>success</status><data><ARPYMT><RECORDNO>99</RECORDNO></ARPYMT></data></result></operation></response>',
      ),
    ).toEqual({ ok: true, recordNo: '99' });
    expect(
      parseXmlArPaymentResponse(
        '<response><operation><result><status>failure</status><errormessage><error><errorno>XL03000006</errorno><description>Sign-in information is incorrect</description></error></errormessage></result></operation></response>',
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining('XL03000006') });
    expect(
      parseXmlArPaymentResponse(
        '<response><control><status>success</status></control><operation><authentication><status>failure</status></authentication><errormessage><error><errorno>XL03000006</errorno><description2>Login information is incorrect</description2></error></errormessage></operation></response>',
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining('XL03000006') });
  });

  it('builds gateway auth from sender keys and falls back to REST when they are missing', () => {
    expect(
      xmlGatewayAuthFromMap(
        { INTACCT_USERNAME: 'stripe_sage_api@emsofttech-imp' },
        'https://api.intacct.com/ia/api/v1',
      ),
    ).toBeUndefined();
    expect(
      xmlGatewayAuthFromMap(
        {
          INTACCT_SENDER_ID: 'demo-sender',
          INTACCT_SENDER_PASSWORD: 'sender-secret',
          INTACCT_USERNAME: 'stripe_sage_api@emsofttech-imp',
        },
        'https://api.intacct.com/ia/api/v1',
      ),
    ).toMatchObject({
      senderId: 'demo-sender',
      companyId: 'emsofttech-imp',
      userId: 'stripe_sage_api',
      userPassword: 'sender-secret',
      gatewayUrl: 'https://api.intacct.com/ia/xml/xmlgw.phtml',
    });
  });
});
