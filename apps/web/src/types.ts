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
  stripeBalanceAccount?: string;
  feeAccount?: string;
  balanceContraAccount?: string;
  bankAccount?: string;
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
  jeTiming?: string;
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
  exception?: string;
}

export interface ReadOnlyRule {
  label: string;
  value: string;
}

export interface OperatorSetting {
  name: string;
  /** What the worker will use — the override if there is one, else the deploy value. */
  value: string;
  /** What the stack was deployed with, shown so an override is obvious. */
  deployed: string;
  source: 'deploy' | 'dashboard';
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
  jePreview?: JePreview;
}

export interface JePreviewLine {
  lineNo: number;
  accountNo: string;
  debitCents: number | null;
  creditCents: number | null;
  itemCode: string;
  customerId: string;
  memo: string;
  leg: string;
}

export interface JePreview {
  ok: boolean;
  skipped?: boolean;
  error?: string;
  window?: WindowInfo;
  lines?: JePreviewLine[];
}

export interface Mappings {
  itemMap: Record<string, string>;
  customerMap: Record<string, string>;
  itemMapSource: string;
  customerMapSource: string;
  skipped: string[];
}

export interface LedgerCounts {
  posted: number;
  pending: number;
  total: number;
}

export interface Reconciliation {
  generatedAt: string;
  windowId: string;
  window: WindowInfo;
  dryRun: boolean;
  tenant: TenantInfo;
  queues: { queue: number; dlq: number };
  ledger: {
    glAr: LedgerCounts;
    glActivity: LedgerCounts;
    glBank: LedgerCounts;
    glBalance: LedgerCounts;
    sageCash: LedgerCounts;
    sageStripe: LedgerCounts;
    /** Stripe invoices replicated into the Intacct AR sub-ledger. */
    sageArInvoice: LedgerCounts;
  };
  events: { invoices: number; skippedInWindow: number };
  exceptions: { invoiceId: string; kind?: string }[];
  allExceptions: { invoiceId: string; kind: string }[];
  balanceControl: {
    receivedAt?: string;
    residualCents?: number;
    reason?: string;
    posted?: boolean;
    summary?: {
      startingBalanceCents: number;
      activityCents: number;
      payoutsCents: number;
      endingBalanceCents: number;
    };
  } | null;
  payoutMatch: {
    receivedAt?: string;
    matched: unknown[];
    pendingMatch: unknown[];
  } | null;
}

export interface PayoutRow {
  payoutId: string;
  amountCents: number;
  arrivalDate: string;
  status: 'posted' | 'pending' | 'matched' | 'pending_match';
  depositId?: string;
  ledger: LedgerRow[];
}

export interface DepositRow {
  depositId: string;
  amountCents: number;
  postedDate: string;
  counterparty: string;
  matchedTo?: string;
  used: boolean;
}

export interface PayoutMatches {
  windowId: string;
  window: WindowInfo;
  counterpartyNeedle: string;
  dateSlackDays: number;
  bankAccount: string;
  payouts: PayoutRow[];
  deposits: DepositRow[];
  matched: {
    payoutId: string;
    depositId: string;
    amountCents: number;
    arrivalDate: string;
    postedDate: string;
  }[];
  pendingMatch: { payoutId: string; amountCents: number; arrivalDate: string }[];
  lastRun: { receivedAt?: string; matched: unknown[]; pendingMatch: unknown[] } | null;
  ledger: LedgerRow[];
}
