import { Injectable } from '@nestjs/common';
import { DomainError } from '../common/errors';
import type { InstallationRow } from '../installation-api/installation-auth.guard';

// Wire contract of phase 3 (plan, "Wire contract"). Task 5 fills in the bodies.
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface CrashReportItem {
  id: string;
  installationId: string;
  installationName: string;
  clientName: string;
  product: string;
  version: string;
  occurredAt: string;
  receivedAt: string;
  message: string;
}

export interface CrashReportDetail extends CrashReportItem {
  stack: string | null;
  context: Record<string, unknown>;
}

const notImplemented = () => new DomainError('not_implemented', 'Ova funkcija još nije dovršena.', 501);

@Injectable()
export class CrashReportsService {
  // `rawBodyBytes` is the length of the raw body, checked against the 64 KiB cap (D12).
  async intake(_installation: InstallationRow, _body: unknown, _rawBodyBytes: number): Promise<{ id: string }> {
    throw notImplemented();
  }

  async list(_query: Record<string, unknown>): Promise<Page<CrashReportItem>> {
    throw notImplemented();
  }

  async get(_id: string): Promise<CrashReportDetail> {
    throw notImplemented();
  }
}
