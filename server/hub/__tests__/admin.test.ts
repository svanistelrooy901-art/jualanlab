/** smeLab admin API: read the numbers and act on one buyer, from the UntungLab admin page (its own token, its own data). */
import { describe, expect, it } from 'vitest';
import { makeHub } from './world';

const TOKEN = 'a-long-random-admin-token-for-tests-0123456789';
const ORIGIN = 'https://beli.untunglab.space';

async function world() {
  const w = await makeHub({ adminToken: TOKEN, adminOrigins: [ORIGIN] });
  const admin = async (action: string, body: unknown = {}, token: string | null = TOKEN, origin: string | null = ORIGIN) => {
    const res = await w.hub.fetch(new Request(`https://smelab.untunglab.space/api/admin/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(origin ? { origin } : {}), 'cf-connecting-ip': '1.2.3.4' },
      body: JSON.stringify(body),
    }));
    return { status: res.status, body: (await res.json()) as any, headers: res.headers };
  };
  /** A buyer who pays for UntungLab (the only item checkout sells now); returns the order id. */
  const buy = async (email: string, item: 'untunglab' = 'untunglab', pay = true) => {
    await w.signIn(email);
    const c = await w.call('POST', '/api/checkout', { item, name: 'Kak Ros', phone: '0123456789' });
    if (pay) {
      w.pay(c.body.orderId);
      await w.call('GET', `/api/orders/${c.body.orderId}`);
    }
    w.cookie = '';
    return c.body.orderId as string;
  };
  /** Gives an account a JualanLab subscription directly, bypassing a claim (admin 'grant'); returns the paid-through date. */
  const grantJualanlab = async (email: string, period: 'year' | 'quarter' = 'year') => (await admin('grant', { email, period })).body.until as string;
  return Object.assign(w, { admin, buy, grantJualanlab });
}

describe('admin access', () => {
  it('refuses a missing or wrong token, and every call that is not POST', async () => {
    const w = await world();
    expect((await w.admin('stats', {}, null)).status).toBe(401);
    expect((await w.admin('stats', {}, 'wrong')).status).toBe(401);
    const get = await w.hub.fetch(new Request('https://smelab.untunglab.space/api/admin/stats', { headers: { authorization: `Bearer ${TOKEN}` } }));
    expect(get.status).toBe(404);
  });

  it('is switched off when no admin token is set', async () => {
    const w = await makeHub();
    const res = await w.hub.fetch(new Request('https://smelab.untunglab.space/api/admin/stats', { method: 'POST', headers: { authorization: 'Bearer anything', 'content-type': 'application/json' }, body: '{}' }));
    expect(res.status).toBe(404);
  });

  it('locks an address out after repeated wrong tokens', async () => {
    const w = await world();
    for (let i = 0; i < 20; i++) expect((await w.admin('stats', {}, `bad${i}`)).status).toBe(401);
    expect((await w.admin('stats', {}, 'bad-again')).status).toBe(429);
    expect((await w.admin('stats')).status).toBe(429);
  });

  it('answers the browser pre-flight for the UntungLab admin page only', async () => {
    const w = await world();
    const ok = await w.hub.fetch(new Request('https://smelab.untunglab.space/api/admin/stats', { method: 'OPTIONS', headers: { origin: ORIGIN, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type' } }));
    expect(ok.status).toBe(204);
    expect(ok.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(ok.headers.get('access-control-allow-headers')!.toLowerCase()).toContain('authorization');
    const other = await w.hub.fetch(new Request('https://smelab.untunglab.space/api/admin/stats', { method: 'OPTIONS', headers: { origin: 'https://evil.example' } }));
    expect(other.headers.get('access-control-allow-origin')).toBeNull();
    // Real answers carry the header for the allowed page, never for another.
    expect((await w.admin('stats')).headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect((await w.admin('stats', {}, TOKEN, 'https://evil.example')).headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('admin numbers', () => {
  it('all zero on an empty service, with early-bird places and the waiting list', async () => {
    const w = await world();
    const r = await w.admin('stats');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      accounts: 0, orders: { total: 0, paid: 0, pending: 0 }, revenueSen: 0, byItem: { untunglab: 0, jualanlab: 0, combo: 0 },
      active: { untunglab: 0, jualanlab: 0 }, revoked: 0, earlyLeft: { untunglab: 1 }, waitlist: { promolab: 0, kiralab: 0, jualanlab: 0 }, pendingClaims: [], recent: [],
    });
  });

  it('counts paid and pending orders, revenue and who owns what; recent orders carry no phone number', async () => {
    const w = await world();
    const o1 = await w.buy('a@example.com', 'untunglab'); // first buyer: the early-bird price
    await w.grantJualanlab('a@example.com');
    await w.buy('b@example.com', 'untunglab', false);
    const r = (await w.admin('stats')).body;
    expect(r.accounts).toBe(2);
    expect(r.orders).toEqual({ total: 2, paid: 1, pending: 1 });
    expect(r.revenueSen).toBe(3900);
    expect(r.byItem.untunglab).toBe(1);
    expect(r.active).toEqual({ untunglab: 1, jualanlab: 1 });
    expect(r.recent).toHaveLength(2);
    expect(r.recent[0].email).toBe('b@example.com');
    expect(JSON.stringify(r)).not.toContain('0123456789');
    expect(r.recent.find((x: any) => x.id === o1)).toMatchObject({ item: 'untunglab', status: 'paid', amountSen: 3900, ulCode: 'UL-NEW0-AAAA-BBBB' });
  });

  it('counts the waiting list per app', async () => {
    const w = await world();
    for (const [email, app] of [['a@x.com', 'promolab'], ['b@x.com', 'promolab'], ['a@x.com', 'kiralab']]) await w.call('POST', '/api/waitlist', { email, app });
    expect((await w.admin('stats')).body.waitlist).toEqual({ promolab: 2, kiralab: 1, jualanlab: 0 });
    const list = (await w.admin('waitlist', { app: 'promolab' })).body.entries;
    expect(list.map((x: any) => x.email).sort()).toEqual(['a@x.com', 'b@x.com']);
    expect((await w.admin('waitlist', { app: 'nope' })).status).toBe(400);
  });
});

describe('admin lookup and actions', () => {
  it('finds a buyer by email or order id: account, orders and what they own', async () => {
    const w = await world();
    const id = await w.buy('a@example.com', 'untunglab');
    await w.grantJualanlab('a@example.com');
    const byEmail = (await w.admin('lookup', { email: 'A@Example.com ' })).body;
    expect(byEmail.account.email).toBe('a@example.com');
    expect(byEmail.orders.map((o: any) => o.id)).toEqual([id]);
    expect(byEmail.entitlements.map((e: any) => e.product).sort()).toEqual(['jualanlab', 'untunglab']);
    expect((await w.admin('lookup', { orderId: id })).body.account.email).toBe('a@example.com');
    expect((await w.admin('lookup', { email: 'nobody@example.com' })).status).toBe(404);
    expect((await w.admin('lookup', {})).status).toBe(400);
    expect(JSON.stringify(byEmail)).not.toContain('0123456789');
  });

  it('revokes and restores one entitlement; the app (and the bundled online store) stop and then start again', async () => {
    const w = await world();
    await w.buy('a@example.com', 'untunglab');
    const until = await w.grantJualanlab('a@example.com');
    const found = (await w.admin('lookup', { email: 'a@example.com' })).body;
    const accountId = found.account.id;
    const jl = found.entitlements.find((e: any) => e.product === 'jualanlab').id;
    expect((await w.admin('revoke', { entitlementId: jl })).body).toEqual({ ok: true });
    expect(await w.hub.productsOf(accountId)).toEqual(['untunglab']);
    expect((await w.admin('stats')).body.revoked).toBe(1);
    expect((await w.admin('revoke', { entitlementId: jl })).status).toBe(409);
    expect((await w.admin('restore', { entitlementId: jl })).body).toEqual({ ok: true });
    // Kedai Online is bundled into the JualanLab subscription (SUB-01): restoring it reopens the store too.
    expect((await w.hub.productsOf(accountId))!.sort()).toEqual(['jualanlab', `kedai:${until}`, 'untunglab']);
    expect((await w.admin('restore', { entitlementId: jl })).status).toBe(409);
    expect((await w.admin('revoke', { entitlementId: 'nope' })).status).toBe(404);
  });

  it('will not restore when the buyer already owns that app again', async () => {
    const w = await world();
    await w.buy('a@example.com', 'untunglab');
    const f = (await w.admin('lookup', { email: 'a@example.com' })).body;
    const ul = f.entitlements[0].id;
    await w.admin('revoke', { entitlementId: ul });
    await w.store.addEntitlement({ id: 'again', accountId: f.account.id, product: 'untunglab', source: 'untunglab_licence', orderId: null, ulCode: null, createdAt: '2026-10-21T00:00:00.000Z', revokedAt: null, expiresAt: null, remindedFor: null });
    expect((await w.admin('restore', { entitlementId: ul })).status).toBe(409);
  });

  it('sends the receipt again for a paid order, not for an unpaid one', async () => {
    const w = await world();
    const paid = await w.buy('a@example.com', 'untunglab');
    const pending = await w.buy('b@example.com', 'untunglab', false);
    expect(w.receipts).toHaveLength(1);
    expect((await w.admin('resend', { orderId: paid })).body).toEqual({ ok: true });
    expect(w.receipts).toHaveLength(2);
    expect(w.receipts[1]).toMatchObject({ to: 'a@example.com', item: 'untunglab', ulCode: 'UL-NEW0-AAAA-BBBB' });
    expect((await w.admin('resend', { orderId: pending })).status).toBe(409);
    expect((await w.admin('resend', { orderId: 'f'.repeat(32) })).status).toBe(404);
  });
});

describe('JualanLab subscription claims (SUB-01, SUB-10): list, approve, reject, direct grant', () => {
  it('lists pending claims, approves one (granting the subscription) and leaves a rejected one with no access', async () => {
    const w = await world();
    await w.signIn('a@example.com');
    expect((await w.call('POST', '/api/subscribe/claim', { period: 'year' })).status).toBe(200);
    await w.signIn('b@example.com');
    expect((await w.call('POST', '/api/subscribe/claim', { period: 'quarter' })).status).toBe(200);
    const pending = (await w.admin('claims')).body.claims;
    expect(pending.map((c: any) => c.period).sort()).toEqual(['quarter', 'year']);
    expect(pending.map((c: any) => c.email).sort()).toEqual(['a@example.com', 'b@example.com']);
    expect(pending.every((c: any) => /^JL-[0-9A-Z]{8}$/.test(c.reference))).toBe(true);
    expect((await w.admin('stats')).body.pendingClaims).toHaveLength(2);

    const aClaim = pending.find((c: any) => c.period === 'year');
    expect((await w.admin('resolveClaim', { claimId: aClaim.id, approve: true })).body).toEqual({ ok: true });
    const aId = (await w.store.getAccountByEmail('a@example.com'))!.id;
    expect((await w.hub.productsOf(aId))!.some((p) => p === 'jualanlab')).toBe(true);
    expect((await w.admin('resolveClaim', { claimId: aClaim.id, approve: true })).status).toBe(409); // already resolved

    const bClaim = pending.find((c: any) => c.period === 'quarter');
    expect((await w.admin('resolveClaim', { claimId: bClaim.id, approve: false })).body).toEqual({ ok: true });
    const bId = (await w.store.getAccountByEmail('b@example.com'))!.id;
    expect(await w.hub.productsOf(bId)).toEqual([]); // rejected: no subscription granted

    expect((await w.admin('claims')).body.claims).toEqual([]); // both resolved, none pending
    expect((await w.admin('resolveClaim', { claimId: 'nope' })).status).toBe(404);
  });

  it('two concurrent approvals of the same claim grant the subscription only once (no double-extend race)', async () => {
    const w = await world();
    await w.signIn('a@example.com');
    expect((await w.call('POST', '/api/subscribe/claim', { period: 'year' })).status).toBe(200);
    const claim = (await w.admin('claims')).body.claims[0];

    const [r1, r2] = await Promise.all([
      w.admin('resolveClaim', { claimId: claim.id, approve: true }),
      w.admin('resolveClaim', { claimId: claim.id, approve: true }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]); // exactly one of the two actually approves it

    // The subscription was granted exactly once: its paid-through date is one year out, not two.
    const id = (await w.store.getAccountByEmail('a@example.com'))!.id;
    const jl = (await w.store.listEntitlements(id)).find((e) => e.product === 'jualanlab' && !e.revokedAt)!;
    const oneYearOut = new Date(Date.parse('2026-10-20T02:00:00.000Z') + 365 * 86400_000).toISOString();
    expect(jl.expiresAt).toBe(oneYearOut);
  });

  it('grants a subscription from now, and a second grant extends it from its own paid-through date, not from now', async () => {
    const w = await world();
    await w.signIn('a@example.com');
    w.cookie = '';
    const now = Date.parse('2026-10-20T02:00:00.000Z');
    const g1 = await w.admin('grant', { email: 'a@example.com', period: 'year' });
    expect(g1.status).toBe(200);
    const until1 = new Date(now + 365 * 86400_000).toISOString();
    expect(g1.body).toEqual({ ok: true, until: until1 });
    const id = (await w.store.getAccountByEmail('a@example.com'))!.id;
    expect((await w.hub.productsOf(id))!.sort()).toEqual(['jualanlab', `kedai:${until1}`]);
    // Renewing early (SUB-01): extends from the existing paid-through date, so no time is lost.
    const g2 = await w.admin('grant', { email: 'a@example.com', period: 'quarter' });
    expect(g2.body).toEqual({ ok: true, until: new Date(Date.parse(until1) + 91 * 86400_000).toISOString() });
    expect((await w.admin('grant', { email: 'nobody@example.com', period: 'year' })).status).toBe(404);
    expect((await w.admin('grant', { email: 'a@example.com', period: 'nope' })).status).toBe(400);
  });

  it('refuses to grant a subscription to a complimentary or already for-life account', async () => {
    const w = await world();
    await w.signIn('mamu@example.com'); // complimentary; must exist as an account to be looked up by email
    w.cookie = '';
    expect((await w.admin('grant', { email: 'mamu@example.com', period: 'year' })).status).toBe(409);
    await w.signIn('lama@example.com');
    w.cookie = '';
    const id = (await w.store.getAccountByEmail('lama@example.com'))!.id;
    await w.store.addEntitlement({ id: 'life', accountId: id, product: 'jualanlab', source: 'purchase', orderId: null, ulCode: null, createdAt: '2026-10-01T00:00:00.000Z', revokedAt: null, expiresAt: null, remindedFor: null });
    expect((await w.admin('grant', { email: 'lama@example.com', period: 'year' })).status).toBe(409);
  });
});

describe('where buyers came from (?src=)', () => {
  const sourceCookie = (res: { headers: Headers }) => /sm_src=([a-z0-9_-]+);/.exec(res.headers.get('set-cookie') ?? '')?.[1] ?? null;

  it('the sales page remembers a valid ?src= for 30 days, in lower case; anything else is ignored', async () => {
    const w = await world();
    const ok = await w.call('GET', '/?src=FB');
    expect(sourceCookie(ok)).toBe('fb');
    expect(ok.headers.get('set-cookie')).toMatch(/Max-Age=2592000/);
    expect(ok.headers.get('set-cookie')).toMatch(/Secure/);
    expect(ok.headers.get('set-cookie')).toMatch(/SameSite=Lax/);
    for (const bad of ['', 'a b', '<script>', 'x'.repeat(21), '../x']) {
      expect((await w.call('GET', `/?src=${encodeURIComponent(bad)}`)).headers.get('set-cookie')).toBeNull();
    }
    expect((await w.call('GET', '/')).headers.get('set-cookie')).toBeNull();
  });

  it('an order keeps the source the buyer arrived with; the admin sees it per order and per source', async () => {
    const w = await world();
    const buyWith = async (email: string, src: string | null, pay = true) => {
      await w.signIn(email);
      const c = await w.call('POST', '/api/checkout', { item: 'untunglab', name: 'Kak Ros', phone: '0123456789' }, src ? { cookie: `${w.cookie}; sm_src=${src}` } : {});
      if (pay) { w.pay(c.body.orderId); await w.call('GET', `/api/orders/${c.body.orderId}`); }
      w.cookie = '';
      return c.body.orderId as string;
    };
    const o1 = await buyWith('a@example.com', 'fb');
    await buyWith('b@example.com', 'fb', false);
    await buyWith('c@example.com', 'wa');
    await buyWith('d@example.com', null);
    const s = (await w.admin('stats')).body;
    expect(s.bySource).toEqual([
      { source: 'fb', orders: 2, paid: 1 },
      { source: 'wa', orders: 1, paid: 1 },
      { source: null, orders: 1, paid: 1 },
    ].sort((a, b) => b.orders - a.orders || String(a.source).localeCompare(String(b.source))));
    expect((await w.admin('lookup', { orderId: o1 })).body.orders[0].source).toBe('fb');
    expect(s.recent.find((x: any) => x.id === o1).source).toBe('fb');
  });

  it('a tampered cookie is not stored', async () => {
    const w = await world();
    await w.signIn('a@example.com');
    const c = await w.call('POST', '/api/checkout', { item: 'untunglab', name: 'Kak Ros', phone: '0123456789' }, { cookie: `${w.cookie}; sm_src=<b>evil</b>` });
    const o = (await w.admin('lookup', { orderId: c.body.orderId })).body.orders[0];
    expect(o.source).toBeNull();
  });
});
