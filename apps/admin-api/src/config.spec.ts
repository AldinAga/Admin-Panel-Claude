import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, parseBillingConfig, parseSilentAfterMinutes } from './config';
import { generateSigningKeyPair } from '@platform/licensing';

const KEYS = join(tmpdir(), 'admin-panel-keys');
const base = { DATABASE_URL: 'postgres://x', SIGNING_KEYS_DIR: KEYS };

describe('loadConfig', () => {
  it('applies defaults for optional values', () => {
    expect(loadConfig({ ...base })).toEqual({
      port: 4100,
      databaseUrl: 'postgres://x',
      signingKeysDir: KEYS,
      trustProxy: false,
      trustCfConnectingIp: false,
      throttleMultiplier: 1,
      silentAfterMinutes: 30,
    });
  });

  it('reads overrides from the environment', () => {
    expect(loadConfig({ ...base, ADMIN_API_PORT: '5000' }).port).toBe(5000);
  });

  it('reads TRUST_CF_CONNECTING_IP, only with TRUST_PROXY, and only true or false', () => {
    expect(loadConfig({ ...base, TRUST_PROXY: '10.0.0.5', TRUST_CF_CONNECTING_IP: 'true' }).trustCfConnectingIp).toBe(true);
    expect(loadConfig({ ...base, TRUST_CF_CONNECTING_IP: 'false' }).trustCfConnectingIp).toBe(false);
    expect(() => loadConfig({ ...base, TRUST_CF_CONNECTING_IP: 'true' })).toThrow(/TRUST_PROXY/);
    expect(loadConfig({ ...base, TRUST_PROXY: '172.30.98.10,172.30.98.11/32', TRUST_CF_CONNECTING_IP: 'true' }).trustProxy).toEqual([
      '172.30.98.10',
      '172.30.98.11/32',
    ]);
    // A hop count or a network lets any container on it send the header, so they are refused.
    for (const wide of ['1', '10.0.0.0/8', '172.30.98.0/24', '172.30.98.10,fd00::/8', '::/0']) {
      expect(() => loadConfig({ ...base, TRUST_PROXY: wide, TRUST_CF_CONNECTING_IP: 'true' })).toThrow(/exact addresses/);
    }
    expect(() => loadConfig({ ...base, TRUST_PROXY: '1', TRUST_CF_CONNECTING_IP: 'yes' })).toThrow(/TRUST_CF_CONNECTING_IP/);
  });

  it('no longer reads lease or grace from the environment (they are per product)', () => {
    const cfg = loadConfig({ ...base, LICENSE_LEASE_DAYS: '14', GRACE_DAYS: '3' });
    expect(cfg).not.toHaveProperty('licenseLeaseDays');
    expect(cfg).not.toHaveProperty('graceDays');
  });

  it('reads TRUST_PROXY, off by default, and refuses an invalid value naming it', () => {
    expect(loadConfig({ ...base, TRUST_PROXY: '1' }).trustProxy).toBe(1);
    expect(loadConfig({ ...base, TRUST_PROXY: '10.0.0.0/8' }).trustProxy).toEqual(['10.0.0.0/8']);
    expect(() => loadConfig({ ...base, TRUST_PROXY: 'yes' })).toThrow(/TRUST_PROXY/);
  });

  it('reads THROTTLE_MULTIPLIER (1 to 1000, default 1) and refuses anything else naming it', () => {
    expect(loadConfig({ ...base, THROTTLE_MULTIPLIER: '2' }).throttleMultiplier).toBe(2);
    expect(loadConfig({ ...base, THROTTLE_MULTIPLIER: '1000' }).throttleMultiplier).toBe(1000);
    for (const bad of ['0', '1001', '-1', '1.5', 'abc', '', '2x']) {
      expect(() => loadConfig({ ...base, THROTTLE_MULTIPLIER: bad })).toThrow(/THROTTLE_MULTIPLIER/);
    }
  });

  it('throws naming DATABASE_URL when it is missing', () => {
    expect(() => loadConfig({ SIGNING_KEYS_DIR: KEYS })).toThrow(/DATABASE_URL/);
  });

  it('throws naming SIGNING_KEYS_DIR when it is missing', () => {
    expect(() => loadConfig({ DATABASE_URL: 'postgres://x' })).toThrow(/SIGNING_KEYS_DIR/);
  });

  // The API and the worker are started from different working directories; a
  // relative path would resolve to two different directories and the worker
  // could never find the key the API generated (Ruling R15).
  it.each(['./.keys', '.keys', '../keys', 'keys/dir'])(
    'rejects the relative SIGNING_KEYS_DIR %p with a Serbian message naming the variable',
    (bad) => {
      expect(() => loadConfig({ ...base, SIGNING_KEYS_DIR: bad })).toThrow(/SIGNING_KEYS_DIR.*apsolutn/);
    },
  );

  it('accepts an absolute SIGNING_KEYS_DIR', () => {
    expect(loadConfig({ ...base, SIGNING_KEYS_DIR: KEYS }).signingKeysDir).toBe(KEYS);
  });

  it.each(['abc', '0', '65536', '-1', '1.5', '12abc', ''])(
    'throws naming ADMIN_API_PORT for %p',
    (bad) => {
      expect(() => loadConfig({ ...base, ADMIN_API_PORT: bad })).toThrow(/ADMIN_API_PORT/);
    },
  );

  it('accepts the port bounds 1 and 65535', () => {
    expect(loadConfig({ ...base, ADMIN_API_PORT: '1' }).port).toBe(1);
    expect(loadConfig({ ...base, ADMIN_API_PORT: '65535' }).port).toBe(65535);
  });
});

// Review M2: the API and the worker both start through loadConfig, so a bad value stops them at boot
// instead of answering 500 on every dashboard call and failing the silent sweep every minute.
describe('loadConfig SILENT_AFTER_MINUTES', () => {
  it('reads an override', () => {
    expect(loadConfig({ ...base, SILENT_AFTER_MINUTES: '45' }).silentAfterMinutes).toBe(45);
  });
  it.each(['3', '10081', 'abc', ''])('fails at start naming the variable for %p', (bad) => {
    expect(() => loadConfig({ ...base, SILENT_AFTER_MINUTES: bad })).toThrow(/SILENT_AFTER_MINUTES/);
  });
});

describe('parseSilentAfterMinutes', () => {
  it('defaults to 30 and reads an override', () => {
    expect(parseSilentAfterMinutes({})).toBe(30);
    expect(parseSilentAfterMinutes({ SILENT_AFTER_MINUTES: '45' })).toBe(45);
  });

  it.each(['', '4', '10081', '3x'])('throws naming SILENT_AFTER_MINUTES for %p', (bad) => {
    expect(() => parseSilentAfterMinutes({ SILENT_AFTER_MINUTES: bad })).toThrow(/SILENT_AFTER_MINUTES/);
  });
});

const SELLER_ENV = {
  BILLING_SELLER_NAME: 'Firma doo',
  BILLING_SELLER_PIB: '123456789',
  BILLING_SELLER_MB: '12345678',
  BILLING_SELLER_ADDRESS: 'Ulica 1, Beograd',
  BILLING_SELLER_ACCOUNT: '160-0000000000000-00',
};

describe('parseBillingConfig', () => {
  it('has safe defaults: invoicing off, issue day 15, VAT payer at 20 %, SEF off, payment code 221, no seller, Noop providers', () => {
    const c = parseBillingConfig({});
    expect(c).toEqual({
      autoInvoice: false,
      issueDay: 15,
      sellerVatStatus: 'payer',
      sefMode: 'off',
      paymentCode: '221',
      vatRateBp: 2000,
      vatNote: null,
      seller: null,
      providers: { sef: 'noop', pdf: 'noop', mail: 'noop' },
    });
    expect(Object.isFrozen(c)).toBe(true);
  });

  it('accepts 1 and 28 for BILLING_ISSUE_DAY', () => {
    expect(parseBillingConfig({ BILLING_ISSUE_DAY: '1' }).issueDay).toBe(1);
    expect(parseBillingConfig({ BILLING_ISSUE_DAY: '28' }).issueDay).toBe(28);
  });

  it.each(['0', '29', '-1', 'x', ''])('rejects BILLING_ISSUE_DAY=%p', (bad) => {
    expect(() => parseBillingConfig({ BILLING_ISSUE_DAY: bad })).toThrow(/BILLING_ISSUE_DAY/);
  });

  it('BILLING_LEAD_DAYS was replaced by BILLING_ISSUE_DAY and a leftover value stops the process', () => {
    expect(() => parseBillingConfig({ BILLING_LEAD_DAYS: '10' })).toThrow(/BILLING_LEAD_DAYS.*BILLING_ISSUE_DAY/);
  });

  it('BILLING_SELLER_VAT_STATUS is payer or non_payer', () => {
    expect(parseBillingConfig({ BILLING_SELLER_VAT_STATUS: 'payer' }).sellerVatStatus).toBe('payer');
    for (const bad of ['Payer', 'yes', '']) {
      expect(() => parseBillingConfig({ BILLING_SELLER_VAT_STATUS: bad })).toThrow(/BILLING_SELLER_VAT_STATUS/);
    }
  });

  it('a non-payer charges no VAT and must say why', () => {
    expect(() => parseBillingConfig({ BILLING_SELLER_VAT_STATUS: 'non_payer' })).toThrow(/BILLING_VAT_NOTE/);
    const c = parseBillingConfig({ BILLING_SELLER_VAT_STATUS: 'non_payer', BILLING_VAT_NOTE: 'PDV nije obračunat' });
    expect(c).toMatchObject({ sellerVatStatus: 'non_payer', vatRateBp: 0, vatNote: 'PDV nije obračunat' });
    // An explicit rate of 0 agrees; any other rate is a contradiction and is refused, not overridden.
    expect(parseBillingConfig({ BILLING_SELLER_VAT_STATUS: 'non_payer', BILLING_VAT_NOTE: 'n', BILLING_VAT_RATE_BP: '0' }).vatRateBp).toBe(0);
    expect(() => parseBillingConfig({ BILLING_SELLER_VAT_STATUS: 'non_payer', BILLING_VAT_NOTE: 'n', BILLING_VAT_RATE_BP: '2000' })).toThrow(
      /BILLING_VAT_RATE_BP.*non_payer/,
    );
  });

  it('BILLING_SEF_MODE is off or on', () => {
    expect(parseBillingConfig({ BILLING_SEF_MODE: 'on' }).sefMode).toBe('on');
    expect(parseBillingConfig({ BILLING_SEF_MODE: 'off' }).sefMode).toBe('off');
    for (const bad of ['true', 'ON', '']) expect(() => parseBillingConfig({ BILLING_SEF_MODE: bad })).toThrow(/BILLING_SEF_MODE/);
  });

  it('BILLING_PAYMENT_CODE is three digits', () => {
    expect(parseBillingConfig({ BILLING_PAYMENT_CODE: '121' }).paymentCode).toBe('121');
    for (const bad of ['22', '2210', 'abc', '']) expect(() => parseBillingConfig({ BILLING_PAYMENT_CODE: bad })).toThrow(/BILLING_PAYMENT_CODE/);
  });

  it.each(['10001', '-1', 'x'])('rejects BILLING_VAT_RATE_BP=%p', (bad) => {
    expect(() => parseBillingConfig({ BILLING_VAT_RATE_BP: bad })).toThrow(/BILLING_VAT_RATE_BP/);
  });

  it('VAT 0 needs the exemption text', () => {
    expect(() => parseBillingConfig({ BILLING_VAT_RATE_BP: '0' })).toThrow(/BILLING_VAT_NOTE/);
    const ok = parseBillingConfig({ BILLING_VAT_RATE_BP: '0', BILLING_VAT_NOTE: 'Nije u sistemu PDV-a' });
    expect(ok.vatRateBp).toBe(0);
    expect(ok.vatNote).toBe('Nije u sistemu PDV-a');
  });

  it('BILLING_AUTO_INVOICE accepts only true and false', () => {
    expect(parseBillingConfig({ BILLING_AUTO_INVOICE: 'true' }).autoInvoice).toBe(true);
    expect(parseBillingConfig({ BILLING_AUTO_INVOICE: 'false' }).autoInvoice).toBe(false);
    for (const bad of ['1', 'TRUE', 'yes', '']) {
      expect(() => parseBillingConfig({ BILLING_AUTO_INVOICE: bad })).toThrow(/BILLING_AUTO_INVOICE/);
    }
  });

  it('the seller is all five variables or none', () => {
    expect(parseBillingConfig({ ...SELLER_ENV }).seller).toEqual({
      name: 'Firma doo',
      pib: '123456789',
      mb: '12345678',
      address: 'Ulica 1, Beograd',
      account: '160-0000000000000-00',
    });
    for (const key of Object.keys(SELLER_ENV)) {
      const { [key]: _omitted, ...four } = SELLER_ENV as Record<string, string>;
      expect(() => parseBillingConfig(four)).toThrow(/BILLING_SELLER/);
    }
  });

  it.each(['SEF_PROVIDER', 'INVOICE_PDF_PROVIDER', 'MAIL_PROVIDER'])('%s accepts only noop', (name) => {
    expect(() => parseBillingConfig({ [name]: 'efaktura' })).toThrow(/unknown provider/);
    expect(parseBillingConfig({ [name]: 'noop' }).providers).toEqual({ sef: 'noop', pdf: 'noop', mail: 'noop' });
  });

  it('loadConfig refuses a bad billing setting at boot', () => {
    expect(() => loadConfig({ ...base, SEF_PROVIDER: 'efaktura' })).toThrow(/unknown provider/);
    expect(() => loadConfig({ ...base, BILLING_ISSUE_DAY: '99' })).toThrow(/BILLING_ISSUE_DAY/);
  });
});

describe('@platform/licensing', () => {
  it('resolves from the registry and generates a 43-char base64url public key', () => {
    const pair = generateSigningKeyPair();
    expect(pair.publicKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});
