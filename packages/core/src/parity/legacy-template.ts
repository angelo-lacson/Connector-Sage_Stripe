/**
 * Parser for the legacy Intacct upload template — the CSV the finance team
 * builds by hand today and imports into Intacct.
 *
 * Column order, from `Upload JE template Dec Week 5.csv`:
 *
 *   JOURNAL, DATE, REVERSEDATE, DESCRIPTION, MEMO, GLENTRY_ITEMID,
 *   REFERENCE_NO, LINE_NO, DOCUMENT, ACCT_NO, DEBIT, CREDIT, LOCATION_ID,
 *   GLENTRY_CUSTOMERID, SERVICE_PROVIDER
 *
 * `REVERSEDATE`, `REFERENCE_NO` and `DOCUMENT` are empty on every row of the
 * reference file. The connector posts via REST rather than CSV, so this parser
 * exists purely so generated output can be diffed against the legacy artifact.
 */

import { parseAmountToCents } from '../money.js';

export interface LegacyTemplateRow {
  readonly journal: string;
  readonly postingDate: string;
  readonly description: string;
  readonly memo: string;
  readonly itemCode: string;
  readonly lineNo: number;
  readonly accountNo: string;
  readonly debitCents: number | null;
  readonly creditCents: number | null;
  readonly locationId: string;
  readonly customerId: string;
  readonly serviceProvider: string;
}

export class LegacyTemplateParseError extends Error {
  override readonly name = 'LegacyTemplateParseError';
  constructor(
    readonly lineNumber: number,
    message: string,
  ) {
    super(`line ${lineNumber}: ${message}`);
  }
}

const EXPECTED_HEADER = [
  'JOURNAL',
  'DATE',
  'REVERSEDATE',
  'DESCRIPTION',
  'MEMO',
  'GLENTRY_ITEMID',
  'REFERENCE_NO',
  'LINE_NO',
  'DOCUMENT',
  'ACCT_NO',
  'DEBIT',
  'CREDIT',
  'LOCATION_ID',
  'GLENTRY_CUSTOMERID',
  'SERVICE_PROVIDER',
] as const;

export function parseLegacyTemplate(csv: string): LegacyTemplateRow[] {
  const physicalLines = csv.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (physicalLines.length === 0) throw new LegacyTemplateParseError(0, 'empty file');

  const header = splitCsvLine(physicalLines[0]!);
  for (const [i, expected] of EXPECTED_HEADER.entries()) {
    if (header[i] !== expected) {
      throw new LegacyTemplateParseError(1, `expected column ${i + 1} to be ${expected}, got ${header[i]}`);
    }
  }

  return physicalLines.slice(1).map((raw, i) => {
    const lineNumber = i + 2;
    const f = splitCsvLine(raw);
    if (f.length !== EXPECTED_HEADER.length) {
      throw new LegacyTemplateParseError(
        lineNumber,
        `expected ${EXPECTED_HEADER.length} fields, got ${f.length}`,
      );
    }
    const debit = f[10]!.trim();
    const credit = f[11]!.trim();
    if (debit === '' && credit === '') {
      throw new LegacyTemplateParseError(lineNumber, 'row has neither a debit nor a credit');
    }
    if (debit !== '' && credit !== '') {
      throw new LegacyTemplateParseError(lineNumber, 'row has both a debit and a credit');
    }
    return {
      journal: f[0]!.trim(),
      postingDate: normalizeUsDate(f[1]!.trim(), lineNumber),
      description: f[3]!.trim(),
      memo: normalizeUsDate(f[4]!.trim(), lineNumber),
      itemCode: f[5]!.trim(),
      lineNo: Number(f[7]!.trim()),
      accountNo: f[9]!.trim(),
      debitCents: debit === '' ? null : parseAmountToCents(debit),
      creditCents: credit === '' ? null : parseAmountToCents(credit),
      locationId: f[12]!.trim(),
      customerId: f[13]!.trim(),
      // NOT trimmed: `SERVICE_PROVIDER` carries a trailing space on the
      // "Apple Ford White Bear Lake " rows in the reference file. Until we know
      // whether Intacct treats this as a validated dimension or free text, keep
      // the bytes exactly as the finance team sends them.
      serviceProvider: f[14]!,
    };
  });
}

/** `12/31/2025` -> `2025-12-31`. */
function normalizeUsDate(raw: string, lineNumber: number): string {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw);
  if (!m) throw new LegacyTemplateParseError(lineNumber, `unrecognized date: ${JSON.stringify(raw)}`);
  const [, mm, dd, yyyy] = m;
  return `${yyyy}-${mm!.padStart(2, '0')}-${dd!.padStart(2, '0')}`;
}

/** Minimal RFC-4180 field splitter. Dealership names may contain commas. */
function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let field = '';
  let quoted = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      out.push(field);
      field = '';
    } else {
      field += ch;
    }
  }
  out.push(field);
  return out;
}
