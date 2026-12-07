import { Injectable } from '@nestjs/common';
import type { Actor } from '../operators/operators.service';
import type { Currency, EmailStatus, InvoiceStatus, Page, PdfStatus, SefStatus } from './billing-state';
import { notImplemented } from './billing-state';

// Wire contract (plan, "Wire contract"). Money is integer minor units, dates YYYY-MM-DD, timestamps ISO strings.
export interface InvoiceListItem {
  id: string;
  number: string;
  reference: string;
  clientId: string;
  clientName: string;
  subscriptionId: string;
  productKey: string;
  periodStart: string;
  periodEnd: string;
  issueDate: string;
  dueDate: string;
  currency: Currency;
  netMinor: number;
  vatMinor: number;
  totalMinor: number;
  paidMinor: number;
  status: InvoiceStatus;
  overdue: boolean;
  sefStatus: SefStatus;
  sefError: string | null;
  pdfStatus: PdfStatus;
  emailStatus: EmailStatus;
  createdAt: string;
}

export interface InvoiceDetail extends InvoiceListItem {
  vatRateBp: number;
  vatNote: string | null;
  buyer: Record<string, unknown>;
  seller: Record<string, unknown>;
  sefId: string | null;
  pdfError: string | null;
  emailError: string | null;
  voidedAt: string | null;
  voidReason: string | null;
  paidAt: string | null;
  lines: Array<{ position: number; description: string; quantity: number; unitPriceMinor: number; netMinor: number }>;
  allocations: Array<{ paymentId: string; amountMinor: number; receivedOn: string; paymentStatus: string }>;
  notices: Array<{ kind: string; day: string; error: string | null; createdAt: string }>;
}

// Task 1 (lane invoices) fills these in.
@Injectable()
export class InvoicesService {
  async list(_query: Record<string, unknown>): Promise<Page<InvoiceListItem>> {
    throw notImplemented();
  }

  async get(_id: string): Promise<InvoiceDetail> {
    throw notImplemented();
  }

  async create(_body: unknown, _actor: Actor): Promise<InvoiceDetail> {
    throw notImplemented();
  }

  async void(_id: string, _body: unknown, _actor: Actor): Promise<InvoiceDetail> {
    throw notImplemented();
  }
}
