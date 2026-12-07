import { ProviderError } from '../billing-state';

export interface Mailer {
  send(m: { to: string; subject: string; text: string; attachmentRef?: string }): Promise<void>;
}

// Fails closed: no mail library ships in phase 4, so nothing is ever reported as sent.
export class NoopMailer implements Mailer {
  async send(_m: { to: string; subject: string; text: string; attachmentRef?: string }): Promise<void> {
    throw new ProviderError('email_not_configured');
  }
}
