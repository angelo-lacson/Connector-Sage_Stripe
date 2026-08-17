/**
 * Intacct XML Web Services AR payment (`ARPYMT`). REST v1 has no RECEIPTDATE
 * (AR-0033); XML does. Sender + company login come from the app secret.
 */

import { formatCents } from '@stripe-sage/core';

import type { ArPaymentInput } from './ar-payment.js';

export const XML_GATEWAY_DEFAULT = 'https://api.intacct.com/ia/xml/xmlgw.phtml';

export interface XmlGatewayAuth {
  readonly senderId: string;
  readonly senderPassword: string;
  readonly companyId: string;
  readonly userId: string;
  readonly userPassword: string;
  readonly gatewayUrl: string;
}

export function xmlGatewayUrlFromRestBase(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/$/, '');
  if (trimmed.includes('/ia/api/')) return trimmed.replace(/\/ia\/api\/.*$/, '/ia/xml/xmlgw.phtml');
  return XML_GATEWAY_DEFAULT;
}

export function companyLoginFromUsername(username: string): { readonly userId: string; readonly companyId: string } {
  const at = username.lastIndexOf('@');
  if (at <= 0 || at === username.length - 1) return { userId: username, companyId: '' };
  return { userId: username.slice(0, at), companyId: username.slice(at + 1) };
}

/** XML ARPYMT uses `mm/dd/yyyy`. */
export function toIntacctXmlDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  if (m === null) return iso;
  return `${m[2]}/${m[3]}/${m[1]}`;
}

export function xmlPaymentMethod(restOrXml: string): string {
  const key = restOrXml.trim();
  if (key === 'creditCard') return 'Credit Card';
  if (key === 'printedCheck') return 'Printed Check';
  if (key === 'cash') return 'Cash';
  if (key === 'eft') return 'EFT';
  return key;
}

export function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function toXmlArPaymentFunction(input: ArPaymentInput, controlId: string): string {
  const amount = formatCents(input.amountCents);
  const receiptDate = toIntacctXmlDate(input.receivedDate);
  const method = xmlPaymentMethod(input.paymentMethod);
  return [
    `<function controlid="${escapeXml(controlId)}">`,
    '<create>',
    '<ARPYMT>',
    `<CUSTOMERID>${escapeXml(input.customerId)}</CUSTOMERID>`,
    `<PAYMENTMETHOD>${escapeXml(method)}</PAYMENTMETHOD>`,
    `<RECEIPTDATE>${escapeXml(receiptDate)}</RECEIPTDATE>`,
    `<PAYMENTDATE>${escapeXml(receiptDate)}</PAYMENTDATE>`,
    `<UNDEPOSITEDACCOUNTNO>${escapeXml(input.cashGlAccount)}</UNDEPOSITEDACCOUNTNO>`,
    `<DOCNUMBER>${escapeXml(input.documentNumber)}</DOCNUMBER>`,
    `<DESCRIPTION>${escapeXml(input.description)}</DESCRIPTION>`,
    '<ARPYMTDETAILS>',
    '<ARPYMTDETAIL>',
    `<RECORDKEY>${escapeXml(input.sageInvoiceKey)}</RECORDKEY>`,
    `<TRX_PAYMENTAMOUNT>${escapeXml(amount)}</TRX_PAYMENTAMOUNT>`,
    '</ARPYMTDETAIL>',
    '</ARPYMTDETAILS>',
    '</ARPYMT>',
    '</create>',
    '</function>',
  ].join('');
}

export function wrapXmlRequest(auth: XmlGatewayAuth, functionXml: string, controlId: string): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<request>',
    '<control>',
    `<senderid>${escapeXml(auth.senderId)}</senderid>`,
    `<password>${escapeXml(auth.senderPassword)}</password>`,
    `<controlid>${escapeXml(controlId)}</controlid>`,
    '<uniqueid>false</uniqueid>',
    '<dtdversion>3.0</dtdversion>',
    '</control>',
    '<operation>',
    '<authentication>',
    '<login>',
    `<userid>${escapeXml(auth.userId)}</userid>`,
    `<companyid>${escapeXml(auth.companyId)}</companyid>`,
    `<password>${escapeXml(auth.userPassword)}</password>`,
    '</login>',
    '</authentication>',
    '<content>',
    functionXml,
    '</content>',
    '</operation>',
    '</request>',
  ].join('');
}

export interface XmlArPaymentResult {
  readonly ok: boolean;
  readonly recordNo?: string;
  readonly error?: string;
}

export function parseXmlArPaymentResponse(xml: string): XmlArPaymentResult {
  const authBlock = /<authentication>([\s\S]*?)<\/authentication>/i.exec(xml)?.[1];
  if (authBlock !== undefined && firstTag(authBlock, 'status')?.toLowerCase() === 'failure') {
    return { ok: false, error: xmlErrorText(xml) };
  }
  const resultXml = /<result>([\s\S]*?)<\/result>/i.exec(xml)?.[1];
  if (resultXml === undefined) {
    return { ok: false, error: xmlErrorText(xml) || 'XML response had no function result' };
  }
  const status = firstTag(resultXml, 'status');
  const recordNo = firstTag(resultXml, 'RECORDNO') ?? firstTag(resultXml, 'recordno');
  if (status?.toLowerCase() === 'success') {
    return recordNo !== undefined ? { ok: true, recordNo } : { ok: true };
  }
  return { ok: false, error: xmlErrorText(xml) };
}

function xmlErrorText(xml: string): string {
  const errorno = firstTag(xml, 'errorno');
  const description = firstTag(xml, 'description');
  const description2 = firstTag(xml, 'description2');
  const bits = [errorno, description, description2].filter((part) => part !== undefined && part !== '');
  return bits.length > 0 ? bits.join(' ') : xml.slice(0, 1500);
}

/** Build XML gateway auth from the app secret. Missing sender id/password → REST fallback. */
export function xmlGatewayAuthFromMap(
  bag: Readonly<Record<string, string | undefined>>,
  restBaseUrl: string,
): XmlGatewayAuth | undefined {
  const senderId = bag['INTACCT_SENDER_ID']?.trim();
  const senderPassword = bag['INTACCT_SENDER_PASSWORD']?.trim();
  if (senderId === undefined || senderId === '' || senderPassword === undefined || senderPassword === '') {
    return undefined;
  }
  const parsed = companyLoginFromUsername(bag['INTACCT_USERNAME'] ?? '');
  const companyId = (bag['INTACCT_COMPANY_ID'] ?? parsed.companyId).trim();
  const userId = (bag['INTACCT_XML_USERID'] ?? parsed.userId).trim();
  const userPassword = (bag['INTACCT_USER_PASSWORD'] ?? senderPassword).trim();
  if (companyId === '' || userId === '' || userPassword === '') return undefined;
  const customGw = bag['INTACCT_XML_GATEWAY_URL']?.trim();
  return {
    senderId,
    senderPassword,
    companyId,
    userId,
    userPassword,
    gatewayUrl: customGw !== undefined && customGw !== '' ? customGw : xmlGatewayUrlFromRestBase(restBaseUrl),
  };
}

function firstTag(xml: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}>([^<]*)</${tag}>`, 'i');
  const m = re.exec(xml);
  return m?.[1];
}
