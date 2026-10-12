// Keys come from the seeded `role` table in admin-api (0001_init.sql).
const LABELS: Record<string, string> = {
  owner: 'Vlasnik',
  sales: 'Prodaja',
  support: 'Podrška',
  finance: 'Finansije',
  readonly: 'Samo pregled',
};

/** Serbian label for a role key; a key this UI does not know is shown as-is rather than hidden. */
export function roleLabel(key: string): string {
  return LABELS[key] ?? key;
}

/** Every role key admin-api seeds, in the order the forms offer them. */
export const ROLE_KEYS = Object.keys(LABELS);
