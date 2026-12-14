import { describe, expect, it } from 'vitest';
import {
  bankImportPageSchema,
  bankLinePageSchema,
  billingSummarySchema,
  invoiceDetailSchema,
  invoicePageSchema,
  paymentPageSchema,
  postExactResultSchema,
  retryDeliveryBodySchema,
} from '@/lib/schemas';
import { statusLabel } from '@/lib/status-labels';

const item = {
  id: 'i1',
  number: '2026-00001',
  reference: '97123452026',
  clientId: 'c1',
  clientName: 'Klijent',
  subscriptionId: 's1',
  productKey: 'pos',
  periodStart: '2026-12-01T00:00:00.000Z',
  periodEnd: '2027-01-01T00:00:00.000Z',
  issueDate: '2026-11-20',
  dueDate: '2026-12-01',
  currency: 'RSD',
  netMinor: 100000,
  vatMinor: 20000,
  totalMinor: 120000,
  paidMinor: 0,
  status: 'issued',
  overdue: false,
  sefStatus: 'failed',
  sefError: 'sef_not_configured',
  pdfStatus: 'failed',
  emailStatus: 'not_applicable',
  createdAt: '2026-11-20T08:00:00.000Z',
};

describe('billing wire contract schemas', () => {
  it('parses an invoice page and its detail', () => {
    expect(invoicePageSchema.parse({ items: [item], nextCursor: null }).items).toHaveLength(1);
    const detail = invoiceDetailSchema.parse({
      ...item,
      vatRateBp: 2000,
      vatNote: null,
      buyer: { name: 'Klijent' },
      seller: { name: 'Mi' },
      sefId: null,
      pdfError: 'pdf_not_configured',
      emailError: null,
      voidedAt: null,
      voidReason: null,
      paidAt: null,
      lines: [{ position: 1, description: 'Plan', quantity: 1, unitPriceMinor: 100000, netMinor: 100000 }],
      allocations: [],
      notices: [],
    });
    expect(detail.lines[0].netMinor).toBe(100000);
  });

  it('rejects an unknown invoice status instead of guessing', () => {
    expect(() => invoicePageSchema.parse({ items: [{ ...item, status: 'partial' }], nextCursor: null })).toThrow();
  });

  it('parses payments, bank imports, bank lines, the post-exact result and the summary', () => {
    const payment = {
      id: 'p1',
      clientId: 'c1',
      clientName: 'Klijent',
      amountMinor: 120000,
      allocatedMinor: 120000,
      currency: 'RSD',
      receivedOn: '2026-12-01',
      source: 'bank_import',
      bankLineId: 'l1',
      reference: '',
      note: '',
      status: 'posted',
      reversedAt: null,
      reverseReason: null,
      allocations: [{ invoiceId: 'i1', invoiceNumber: '2026-00001', amountMinor: 120000 }],
      createdAt: '2026-12-01T08:00:00.000Z',
    };
    expect(paymentPageSchema.parse({ items: [payment], nextCursor: null }).items[0].source).toBe('bank_import');
    expect(
      bankImportPageSchema.parse({
        items: [{ id: 'b1', filename: 'izvod.csv', createdAt: 'x', lineCount: 3, creditCount: 2, skippedDebits: 1, duplicates: 0, posted: 0, suggested: 1, unmatched: 1, ignored: 0 }],
        nextCursor: null,
      }).items,
    ).toHaveLength(1);
    expect(
      bankLinePageSchema.parse({
        items: [
          {
            id: 'l1', lineNo: 1, bookedOn: '2026-12-01', amountMinor: 120000, currency: 'RSD', payerName: 'A', payerAccount: '1', reference: '97',
            purpose: 'x', bankTxId: null, status: 'suggested',
            suggestedInvoice: { id: 'i1', number: '2026-00001', clientId: 'c1', clientName: 'Klijent', openMinor: 120000 },
            matchExact: true, paymentId: null,
          },
        ],
        nextCursor: 'n',
      }).nextCursor,
    ).toBe('n');
    expect(postExactResultSchema.parse({ posted: 2, failed: [{ lineId: 'l', code: 'invoice_not_open' }] }).posted).toBe(2);
    expect(
      billingSummarySchema.parse({ currencies: [{ currency: 'EUR', openMinor: 1, overdueMinor: 0, creditMinor: 0 }], openInvoices: 1, overdueInvoices: 0, lastPaymentOn: null })
        .currencies,
    ).toHaveLength(1);
  });

  it('labels every billing status and delivery error in Serbian', () => {
    const codes = [
      ['issued', 'Izdata'], ['paid', 'Plaćena'], ['void', 'Stornirana'], ['overdue', 'Dospela'], ['not_applicable', 'Ne primenjuje se'],
      ['pending', 'Na čekanju'], ['sending', 'Šalje se'], ['sent', 'Poslata'], ['ready', 'Spremna'], ['failed', 'Neuspelo'],
      ['posted', 'Proknjižena'], ['reversed', 'Poništena'], ['unmatched', 'Nepovezana'], ['suggested', 'Predlog'], ['ignored', 'Zanemarena'],
      ['duplicate', 'Duplikat'], ['manual', 'Ručno'], ['bank_import', 'Izvod'], ['sef_not_configured', 'SEF nije konfigurisan'],
      ['pdf_not_configured', 'PDF nije podešen'], ['email_not_configured', 'E-pošta nije podešena'],
      ['outcome_unknown', 'Ishod nepoznat'], ['pdf_unavailable', 'PDF nije dostupan'], ['provider_error', 'Greška dobavljača'],
      ['invoice_void', 'Faktura je stornirana'], ['invoice_not_issued', 'Faktura nije izdata'],
      ['sent_after_void', 'Poslato nakon storniranja'],
    ];
    expect(codes.length).toBeGreaterThanOrEqual(23);
    for (const [code, label] of codes) expect([code, statusLabel(code)]).toEqual([code, label]);
  });
});

describe('retryDeliveryBodySchema', () => {
  it('accepts a channel alone and a channel with the duplicate-risk confirmation', () => {
    expect(retryDeliveryBodySchema.parse({ channel: 'sef' })).toEqual({ channel: 'sef' });
    expect(retryDeliveryBodySchema.parse({ channel: 'sef', confirmDuplicateRisk: true })).toEqual({ channel: 'sef', confirmDuplicateRisk: true });
  });

  it('refuses an unknown channel and a confirmation that is not exactly true', () => {
    expect(retryDeliveryBodySchema.safeParse({ channel: 'sms' }).success).toBe(false);
    expect(retryDeliveryBodySchema.safeParse({ channel: 'sef', confirmDuplicateRisk: false }).success).toBe(false);
    expect(retryDeliveryBodySchema.safeParse({ channel: 'sef', confirmDuplicateRisk: 'yes' }).success).toBe(false);
  });
});
