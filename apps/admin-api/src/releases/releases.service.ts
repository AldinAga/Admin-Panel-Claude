import { Injectable } from '@nestjs/common';
import { DomainError } from '../common/errors';
import type { InstallationRow } from '../installation-api/installation-auth.guard';
import type { Actor } from '../operators/operators.service';

// Wire contract of phase 3 (plan, "Wire contract"). Task 4 fills in the bodies.
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface ReleaseArtifact {
  name: string;
  ref: string;
  digest: string;
}

export interface TargetView {
  version: string;
  channel: string;
  artifacts: ReleaseArtifact[];
  protocolMin: number;
  protocolMax: number;
  notes: string;
}

export interface ReleaseItem {
  id: string;
  productId: string;
  productKey: string;
  version: string;
  channel: string;
  artifacts: ReleaseArtifact[];
  protocolMin: number;
  protocolMax: number;
  notes: string;
  publishedAt: string;
}

export interface ReleaseTargetItem {
  id: string;
  productId: string;
  productKey: string;
  installationId: string | null;
  installationName: string | null;
  channel: string | null;
  releaseId: string;
  version: string;
  windowStart: string | null;
  windowEnd: string | null;
  windowTz: string;
  updatedAt: string;
}

export interface SetTargetResult {
  target: ReleaseTargetItem;
  protocolUnknown: number;
}

export interface PublishedRelease {
  id: string;
  version: string;
  channel: string;
  publishedAt: string;
}

export interface ChannelResult {
  id: string;
  releaseChannel: string;
}

export interface InstallationTargetResponse {
  releaseChannel: string;
  target: TargetView | null;
}

const notImplemented = () => new DomainError('not_implemented', 'Ova funkcija još nije dovršena.', 501);

@Injectable()
export class ReleasesService {
  async listReleases(_query: Record<string, unknown>): Promise<Page<ReleaseItem>> {
    throw notImplemented();
  }

  async listTargets(_query: Record<string, unknown>): Promise<{ items: ReleaseTargetItem[] }> {
    throw notImplemented();
  }

  async setTarget(_body: unknown, _actor: Actor): Promise<SetTargetResult> {
    throw notImplemented();
  }

  async clearTarget(_id: string, _actor: Actor): Promise<void> {
    throw notImplemented();
  }

  async setChannel(_installationId: string, _body: unknown, _actor: Actor): Promise<ChannelResult> {
    throw notImplemented();
  }

  async publish(_productKey: string, _body: unknown, _tokenId: string): Promise<PublishedRelease> {
    throw notImplemented();
  }

  async targetFor(_installation: InstallationRow): Promise<InstallationTargetResponse> {
    throw notImplemented();
  }
}
