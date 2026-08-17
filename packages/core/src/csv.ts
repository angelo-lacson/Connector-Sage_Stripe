/**
 * Minimal RFC-4180 CSV helpers. Report parsers need header-keyed rows;
 * the legacy JE template parser keeps its own copy so the 343-line parity
 * gate cannot drift if this module changes.
 */

export function splitCsvLine(line: string): string[] {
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

export interface CsvTable {
  readonly headers: readonly string[];
  readonly rows: readonly Readonly<Record<string, string>>[];
}

export function parseCsvTable(csv: string): CsvTable {
  const physicalLines = csv.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (physicalLines.length === 0) return { headers: [], rows: [] };

  const headers = splitCsvLine(physicalLines[0]!).map((h) => h.trim());
  const rows = physicalLines.slice(1).map((raw) => {
    const fields = splitCsvLine(raw);
    const row: Record<string, string> = {};
    for (const [i, header] of headers.entries()) {
      if (header === '') continue;
      row[header] = (fields[i] ?? '').trim();
    }
    return row;
  });
  return { headers, rows };
}

export function csvField(row: Readonly<Record<string, string>>, ...names: readonly string[]): string {
  for (const name of names) {
    const value = row[name];
    if (value !== undefined && value !== '') return value;
  }
  return '';
}
