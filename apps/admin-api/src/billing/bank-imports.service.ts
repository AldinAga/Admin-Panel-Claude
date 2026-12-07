import { Injectable } from '@nestjs/common';
import type { Actor } from '../operators/operators.service';
import type { BankLineStatus, Currency, Page } from './billing-state';
import { notImplemented } from './billing-state';

export interface BankImport {
  id: string;
  filename: string;
  createdAt: string;
  lineCount: number;
  creditCount: number;
  skippedDebits: number;
  duplicates: number;
  posted: number;
  suggested: number;
  unmatched: number;
  ignored: number;
}

export interface BankLine {
  id: string;
  lineNo: number;
  bookedOn: string;
  amountMinor: number;
  currency: Currency;
  payerName: string;
  payerAccount: string;
  reference: string;
  purpose: string;
  bankTxId: string | null;
  status: BankLineStatus;
  suggestedInvoice: { id: string; number: string; clientId: string; clientName: string; openMinor: number } | null;
  matchExact: boolean;
  paymentId: string | null;
}

// Task 3 (lane bankimport) fills these in.
@Injectable()
export class BankImportsService {
  async list(_query: Record<string, unknown>): Promise<Page<BankImport>> {
    throw notImplemented();
  }

  async create(_body: unknown, _actor: Actor): Promise<BankImport> {
    throw notImplemented();
  }

  async lines(_importId: string, _query: Record<string, unknown>): Promise<Page<BankLine>> {
    throw notImplemented();
  }

  async ignore(_importId: string, _lineId: string, _actor: Actor): Promise<BankLine> {
    throw notImplemented();
  }
}
