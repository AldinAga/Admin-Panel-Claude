import { Injectable } from '@nestjs/common';
import type { Actor } from '../operators/operators.service';
import type { Currency, Page, PaymentSource, PaymentStatus } from './billing-state';
import { notImplemented } from './billing-state';

export interface Payment {
  id: string;
  clientId: string;
  clientName: string;
  amountMinor: number;
  allocatedMinor: number;
  currency: Currency;
  receivedOn: string;
  source: PaymentSource;
  bankLineId: string | null;
  reference: string;
  note: string;
  status: PaymentStatus;
  reversedAt: string | null;
  reverseReason: string | null;
  allocations: Array<{ invoiceId: string; invoiceNumber: string; amountMinor: number }>;
  createdAt: string;
}

// POST payments also tells the operator when the paid period is already over (B28).
export interface PaymentCreated extends Payment {
  periodElapsed: boolean;
}

export interface PostExactResult {
  posted: number;
  failed: Array<{ lineId: string; code: string }>;
}

export interface BillingSummary {
  currencies: Array<{ currency: Currency; openMinor: number; overdueMinor: number; creditMinor: number }>;
  openInvoices: number;
  overdueInvoices: number;
  lastPaymentOn: string | null;
}

// Task 2 (lane payments) fills these in. It serves the payment routes, the bank line posting
// routes and the client billing summary.
@Injectable()
export class PaymentsService {
  async list(_query: Record<string, unknown>): Promise<Page<Payment>> {
    throw notImplemented();
  }

  async get(_id: string): Promise<Payment> {
    throw notImplemented();
  }

  async create(_body: unknown, _actor: Actor): Promise<PaymentCreated> {
    throw notImplemented();
  }

  async reverse(_id: string, _body: unknown, _actor: Actor): Promise<Payment> {
    throw notImplemented();
  }

  async postBankLine(_importId: string, _lineId: string, _body: unknown, _actor: Actor): Promise<PaymentCreated> {
    throw notImplemented();
  }

  async postExact(_importId: string, _actor: Actor): Promise<PostExactResult> {
    throw notImplemented();
  }

  async billingSummary(_clientId: string): Promise<BillingSummary> {
    throw notImplemented();
  }
}
