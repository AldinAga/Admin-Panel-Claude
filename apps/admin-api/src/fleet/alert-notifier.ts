export interface AlertNotifier {
  notify(e: { installationId: string; kind: 'silent' | 'recovered' }): Promise<void>;
}

// Ruling 5 / D11: in-app alerts only until the phase 4 provider layer. This
// fails honestly so every silent_event row records that nobody was notified.
export class NoopAlertNotifier implements AlertNotifier {
  async notify(): Promise<void> {
    throw new Error('channel_not_configured');
  }
}
