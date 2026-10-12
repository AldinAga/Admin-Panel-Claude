import { roleLabel } from '@/lib/role-labels';

describe('roleLabel', () => {
  it('translates the known role keys', () => {
    expect(roleLabel('owner')).toBe('Vlasnik');
    expect(roleLabel('sales')).toBe('Prodaja');
    expect(roleLabel('support')).toBe('Podrška');
    expect(roleLabel('finance')).toBe('Finansije');
    expect(roleLabel('readonly')).toBe('Samo pregled');
  });

  it('shows an unknown role as its raw key', () => {
    expect(roleLabel('auditor')).toBe('auditor');
  });
});
