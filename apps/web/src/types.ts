export interface WindowInfo {
  id: string;
  start: string;
  end: string;
  postingDate: string;
  description: string;
  invoiceCount?: number;
}

export interface TenantInfo {
  name: string;
  journal: string;
  arAccount: string;
  deferredRevenueAccount: string;
  locationId: string;
}

export interface Overview {
  generatedAt: string;
  dryRun: boolean;
  currentWindow: WindowInfo;
  monthWindows: WindowInfo[];
  eventCount: number;
  ledgerPosted: number;
  ledgerPending: number;
  tenant: TenantInfo;
  amountDerivation?: string;
  invoiceStatusRule?: string;
  demoDefaultItemCode: string;
  batchScheduleEnabled: boolean;
  queues: { queue: number; dlq: number };
}

export interface EventRow {
  windowId: string;
  invoiceId: string;
  eventId: string;
  receivedAt?: string;
  skipped?: boolean;
  customer?: string;
  status?: string;
  currency?: string;
  total?: number;
  lineCount?: number;
}

export interface LedgerRow {
  postingKey: string;
  state: string;
  windowId: string;
  intacctRef?: string;
  claimedAt?: string;
  postedAt?: string;
}

export interface EventDetail extends EventRow {
  invoice: unknown;
  ledger: LedgerRow[];
}

export interface Mappings {
  itemMap: Record<string, string>;
  customerMap: Record<string, string>;
  itemMapSource: string;
  customerMapSource: string;
  skipped: string[];
}
