import { Injectable } from '@nestjs/common';
import { DomainError } from '../common/errors';

// Wire contract of phase 3 (plan, "Wire contract"). Task 3 fills in the bodies.
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface FleetItem {
  installationId: string;
  name: string;
  clientId: string;
  clientName: string;
  productId: string;
  productKey: string;
  kind: string;
  status: string;
  version: string | null;
  releaseChannel: string;
  protocolVersion: number | null;
  lastHeartbeatAt: string | null;
  silentSince: string | null;
  lastBackupAt: string | null;
  lastUpdateResult: Record<string, unknown> | null;
  latestValidUntil: string | null;
  targetVersion: string | null;
  warnings: string[];
}

export interface HeartbeatItem {
  id: number;
  receivedAt: string;
  version: string;
  protocolVersion: number | null;
  uptimeSec: number | null;
  services: Record<string, unknown> | null;
  lastBackupAt: string | null;
  errorCount: number | null;
  updateResult: Record<string, unknown> | null;
  metrics: Record<string, unknown>;
  metricsDropped: number;
}

export interface HeartbeatDailyPoint {
  day: string;
  beats: number;
  uptimeShare: number;
  errorCount: number;
  lastVersion: string;
  lastBackupAt: string | null;
}

export interface HeartbeatDaily {
  days: number;
  points: HeartbeatDailyPoint[];
}

export interface SilentEventItem {
  id: string;
  installationId: string;
  installationName: string;
  clientName: string;
  kind: 'silent' | 'recovered';
  lastHeartbeatAt: string | null;
  notifyError: string | null;
  createdAt: string;
}

const notImplemented = () => new DomainError('not_implemented', 'Ova funkcija još nije dovršena.', 501);

@Injectable()
export class FleetService {
  async list(_query: Record<string, unknown>): Promise<Page<FleetItem>> {
    throw notImplemented();
  }

  async get(_installationId: string): Promise<FleetItem> {
    throw notImplemented();
  }

  async heartbeats(_installationId: string, _query: Record<string, unknown>): Promise<Page<HeartbeatItem>> {
    throw notImplemented();
  }

  async heartbeatsDaily(_installationId: string, _query: Record<string, unknown>): Promise<HeartbeatDaily> {
    throw notImplemented();
  }

  async silentEvents(_query: Record<string, unknown>): Promise<Page<SilentEventItem>> {
    throw notImplemented();
  }
}
