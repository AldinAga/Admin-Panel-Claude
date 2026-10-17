import { Pool } from 'pg';

/**
 * A small, believable fleet for SCREENSHOTS only (admin-web/e2e/shell-screenshots.spec.ts): two products, clients and
 * subscriptions created over the last 25 days, installations with fresh, silent and revoked heartbeats. It lives
 * here because this package owns the `pg` dependency and the "only a *_test database" rule; it writes straight to
 * the tables so the dashboard has real rows to read, never fixtures baked into the UI.
 */
export async function seedSampleFleet(connectionString: string): Promise<void> {
  const url = new URL(connectionString);
  if (!decodeURIComponent(url.pathname.slice(1)).endsWith('_test')) {
    throw new Error('seedSampleFleet refuses a database whose name does not end in _test');
  }
  const pool = new Pool({ connectionString, max: 1 });
  const day = (n: number) => new Date(Date.now() - n * 86_400_000);
  try {
    const product = async (key: string, name: string) =>
      (await pool.query<{ id: string }>('INSERT INTO product (key, name) VALUES ($1, $2) RETURNING id', [key, name])).rows[0].id;
    const plan = async (productId: string) =>
      (
        await pool.query<{ id: string }>(
          `INSERT INTO plan (product_id, name, modules, limits, price_minor, currency, period)
           VALUES ($1, 'Standard', '{}', '{}', 1000, 'RSD', 'month') RETURNING id`,
          [productId],
        )
      ).rows[0].id;
    const pos = await product('pos', 'Ugostiteljski POS');
    const hotel = await product('hotel', 'Hotelski sistem');
    const plans = { pos: await plan(pos), hotel: await plan(hotel) };

    const clients: Array<[string, number]> = [
      ['Restoran Terazije', 24],
      ['Kafana Stari grad', 20],
      ['Bistro Dunav', 17],
      ['Hotel Centar', 13],
      ['Pizzeria Vračar', 8],
      ['Hotel Fontana', 5],
      ['Picerija Dorćol', 2],
    ];
    const subs: string[] = [];
    for (const [i, [name, age]] of clients.entries()) {
      const client = (await pool.query<{ id: string }>('INSERT INTO client (name, created_at) VALUES ($1, $2) RETURNING id', [name, day(age)])).rows[0].id;
      const isHotel = name.startsWith('Hotel');
      const status = i === 4 ? 'trial' : i === 2 ? 'past_due' : 'active';
      subs.push(
        (
          await pool.query<{ id: string }>(
            `INSERT INTO subscription (client_id, product_id, plan_id, status, current_period_start, current_period_end, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $5) RETURNING id`,
            [client, isHotel ? hotel : pos, isHotel ? plans.hotel : plans.pos, status, day(age), day(age - 30)],
          )
        ).rows[0].id,
      );
    }

    // [subscription index, name, status, age in days, hours since last heartbeat (null = never)]
    const installs: Array<[number, string, string, number, number | null]> = [
      [0, 'Kasa 1', 'active', 23, 0.03],
      [1, 'Kasa 1', 'active', 19, 3],
      [2, 'Kasa glavna', 'active', 16, 52],
      [3, 'Recepcija', 'active', 12, 0.07],
      [4, 'Kasa 2', 'active', 7, 0.5],
      [5, 'Recepcija', 'active', 4, 1],
      [6, 'Kasa 1', 'pending', 1, null],
      [0, 'Kasa 2', 'revoked', 21, 300],
    ];
    for (const [s, name, status, age, hours] of installs) {
      await pool.query(
        `INSERT INTO installation (subscription_id, kind, name, status, last_heartbeat_at, created_at)
         VALUES ($1, 'on_prem', $2, $3, $4, $5)`,
        [subs[s], name, status, hours === null ? null : new Date(Date.now() - hours * 3_600_000), day(age)],
      );
    }
  } finally {
    await pool.end();
  }
}
