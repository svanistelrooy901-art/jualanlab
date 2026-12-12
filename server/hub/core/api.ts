/**
 * smeLab account service: one account for every smeLab app (DECISIONS A-01, A-05), the suite's sales page and checkout.
 * Platform-neutral like JualanLab's core: takes a Request, returns a Response; the apps reach `redeem` and
 * `productsOf` through a Cloudflare service binding (server/hub/worker), never over the public internet.
 */
import { base64url, safeEqual, sha256Hex, sixDigitCode } from '../../core/crypto';
import { md5 } from '../../core/md5';
import { normaliseUlCode } from '../../core/untunglab';
import { adContextFrom, pixelLoader, PIXEL_ID_RE } from './meta';
import { offerFor, ITEMS, productsOf, type Offer } from './offers';
import { accountPage, checkoutPage, donePage, legalPage, salesPage, signInPage, HUB_JS, type Lang } from './pages';
import { APPS, type Account, type AppId, type ClaimPeriod, type Entitlement, type HubDeps, type Item, type Order, type Product, type RenewalClaim } from './ports';

export const HUB_SESSION_COOKIE = 'sm_session';
const SESSION_DAYS = 90;
const CODE_MINUTES = 10;
const APP_CODE_SECONDS = 120;
const MAX_CODE_ATTEMPTS = 5;
const EMAIL_SENDS_PER_HOUR = 5;
const IP_SENDS_PER_HOUR = 20;
const HITS_KEEP_MS = 2 * 86400_000;
/** A paid order's licence and receipt are retried by a later check only after this long (see deliver). */
const RETRY_AFTER_MS = 60_000;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const STATE_RE = /^[A-Za-z0-9_-]{8,200}$/;
/** Where a buyer came from: the `?src=` tag on the link (a-z, 0-9, _ or -, up to 20), kept in a small cookie for 30 days. */
const SRC_RE = /^[a-z0-9_-]{1,20}$/;
const SRC_COOKIE = 'sm_src';
const SRC_DAYS = 30;
/** JualanLab subscription (Mamu, 17 Dec 2026): the online store closes exactly at expiry; the counter (POS) gets
 * this much longer, as a cushion for a bank transfer that is sent but not yet checked, before it drops to Free. */
const JL_GRACE_MS = 3 * 86400_000;
/** A renewal reminder email goes out once a subscription is within this many days of its paid-through date. */
const JL_REMINDER_DAYS = 7;

/** What an app gets for a signed-in person. */
export interface AppAccount {
  account: { id: string; email: string; name: string | null };
  /** What the account owns, plus 'kedai' while it may run an online store beyond the free month (KS-01). */
  products: string[];
}

class HttpError extends Error {
  constructor(public status: number, public code: string, public extra: Record<string, unknown> = {}) {
    super(code);
  }
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });

/**
 * Pages: scripts only from this origin; Google's sign-in button when it is on; Meta's Pixel script and its
 * endpoint only while a Pixel ID is set (A-17).
 */
const pageCsp = (pixel: boolean) =>
  `default-src 'self'; script-src 'self' https://accounts.google.com/gsi/client${pixel ? ' https://connect.facebook.net' : ''}; style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style; ` +
  `img-src 'self' data: https:; connect-src 'self' https://accounts.google.com/gsi/${pixel ? ' https://www.facebook.com https://connect.facebook.net' : ''}; frame-src https://accounts.google.com/gsi/; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'`;
const PAGE_CSP = pageCsp(false);

const html = (body: string, headers: Record<string, string> = {}) =>
  new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': PAGE_CSP,
      'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin', 'strict-transport-security': 'max-age=31536000', ...headers,
    },
  });

const redirect = (to: string, headers: Record<string, string> = {}) => new Response(null, { status: 302, headers: { location: to, 'cache-control': 'no-store', ...headers } });

export function createHub(d: HubDeps) {
  const cfg = d.config;
  const base = cfg.publicBaseUrl.replace(/\/+$/, '');
  const iso = (msFromNow = 0) => new Date(d.now().getTime() + msFromNow).toISOString();
  /** A-17: the Meta Pixel, only with a well-formed ID. */
  const pixelId = cfg.metaPixelId && PIXEL_ID_RE.test(cfg.metaPixelId) ? cfg.metaPixelId : '';
  const htmlPage = (body: string, headers: Record<string, string> = {}) => html(body, { 'content-security-policy': pageCsp(!!pixelId), ...headers });

  // ---------- sessions ----------

  function cookie(token: string, maxAgeS: number): string {
    return `${HUB_SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}${cfg.secureCookies ? '; Secure' : ''}`;
  }
  function readCookie(req: Request, name: string): string | null {
    for (const part of (req.headers.get('cookie') ?? '').split(';')) {
      const [k, ...v] = part.trim().split('=');
      if (k === name) return v.join('=') || null;
    }
    return null;
  }
  async function startSession(accountId: string): Promise<string> {
    const token = base64url(d.randomBytes(32));
    await d.store.createSession(await sha256Hex(token), accountId, iso(), iso(SESSION_DAYS * 86400_000));
    return cookie(token, SESSION_DAYS * 86400);
  }
  async function current(req: Request): Promise<{ account: Account; tokenHash: string; refreshCookie?: string } | null> {
    const token = readCookie(req, HUB_SESSION_COOKIE);
    if (!token) return null;
    const tokenHash = await sha256Hex(token);
    const s = await d.store.getSession(tokenHash);
    if (!s || s.expiresAt <= iso()) return null;
    const account = await d.store.getAccount(s.accountId);
    if (!account) return null;
    if (Date.parse(s.expiresAt) - d.now().getTime() < (SESSION_DAYS / 2) * 86400_000) {
      await d.store.extendSession(tokenHash, iso(SESSION_DAYS * 86400_000));
      return { account, tokenHash, refreshCookie: cookie(token, SESSION_DAYS * 86400) };
    }
    return { account, tokenHash };
  }
  async function requireAccount(req: Request) {
    const c = await current(req);
    if (!c) throw new HttpError(401, 'signed_out');
    return c;
  }

  async function body<T = Record<string, unknown>>(req: Request): Promise<T> {
    if (!(req.headers.get('content-type') ?? '').includes('application/json')) throw new HttpError(415, 'json_required');
    const text = await req.text();
    if (text.length > 20_000) throw new HttpError(413, 'too_large');
    try {
      const v = JSON.parse(text) as unknown;
      if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error();
      return v as T;
    } catch {
      throw new HttpError(400, 'bad_json');
    }
  }

  async function rateLimit(key: string, max: number, windowMs: number) {
    if ((await d.store.countHits(key, iso(-windowMs))) >= max) throw new HttpError(429, 'too_many_requests');
    await d.store.recordHit(key, iso());
    await d.store.pruneHits(iso(-HITS_KEEP_MS));
  }

  // ---------- accounts and what they own ----------

  async function findOrCreate(email: string, name: string | null): Promise<Account> {
    const found = await d.store.getAccountByEmail(email);
    if (found) return found;
    const a: Account = { id: d.newId(), email, name, googleSub: null, createdAt: iso() };
    try {
      await d.store.createAccount(a);
      return a;
    } catch {
      // Two sign-ins for a new email at once: the other one created it.
      const again = await d.store.getAccountByEmail(email);
      if (again) return again;
      throw new HttpError(500, 'server_error');
    }
  }

  /** An UntungLab licence bought with this email (before smeLab) belongs to the account (DECISIONS A-03). */
  async function pickUpUntungLabLicence(a: Account): Promise<void> {
    if (!d.untungLab) return;
    const owned = await d.store.listEntitlements(a.id);
    if (owned.some((e) => e.product === 'untunglab' && !e.revokedAt)) return;
    let codes: string[];
    try {
      codes = await d.untungLab.activeCodes(a.email);
    } catch (e) {
      console.error('UntungLab lookup failed', e);
      return;
    }
    // A code another account already claimed (A-13) stays with that account.
    for (const code of codes) {
      const taken = await d.store.entitlementByUlCode(code);
      if (taken && taken.accountId !== a.id) continue;
      await d.store.addEntitlement({ id: d.newId(), accountId: a.id, product: 'untunglab', source: 'untunglab_licence', orderId: null, ulCode: code, createdAt: iso(), revokedAt: null, expiresAt: null, remindedFor: null });
      return;
    }
  }

  const complimentary = (a: Account) => cfg.complimentaryEmails.includes(a.email);

  /** A live entitlement: never revoked, and (for a jualanlab subscription) not past its grace window. */
  function isLive(e: Entitlement): boolean {
    if (e.revokedAt) return false;
    if (e.expiresAt === null) return true;
    const grace = e.product === 'jualanlab' ? JL_GRACE_MS : 0;
    return Date.parse(e.expiresAt) + grace > d.now().getTime();
  }

  async function owned(a: Account): Promise<Set<Product>> {
    if (complimentary(a)) return new Set(APPS);
    return new Set((await d.store.listEntitlements(a.id)).filter(isLive).map((e) => e.product));
  }

  /** The seller's stable reference for a bank transfer, so Mamu can match it without a receipt upload. */
  function referenceCodeFor(accountId: string): string {
    return `JL-${accountId.replace(/[^0-9a-z]/gi, '').slice(0, 8).toUpperCase()}`;
  }

  async function signedIn(a: Account): Promise<string> {
    await pickUpUntungLabLicence(a);
    return startSession(a.id);
  }

  // ---------- handing a signed-in account to an app ----------

  function appFor(app: unknown, redirectUri: unknown): { app: AppId; redirectUri: string } | null {
    if (typeof app !== 'string' || !(APPS as readonly string[]).includes(app)) return null;
    if (typeof redirectUri !== 'string' || !cfg.apps[app as AppId].redirectUris.includes(redirectUri)) return null;
    return { app: app as AppId, redirectUri };
  }

  /** The address to send the person back to, carrying a one-time code for the app's server. */
  async function backToApp(accountId: string, target: { app: AppId; redirectUri: string }, state: string): Promise<string> {
    const code = base64url(d.randomBytes(32));
    await d.store.putAppCode({ codeHash: await sha256Hex(code), accountId, app: target.app, redirectUri: target.redirectUri, expiresAt: iso(APP_CODE_SECONDS * 1000) });
    const url = new URL(target.redirectUri);
    url.searchParams.set('code', code);
    url.searchParams.set('state', state);
    return url.toString();
  }

  /** For apps (service binding): the account behind a one-time code, once. */
  async function redeem(code: string, app: AppId, redirectUri: string): Promise<AppAccount | null> {
    if (typeof code !== 'string' || code.length < 20 || code.length > 100) return null;
    const rec = await d.store.takeAppCode(await sha256Hex(code), iso());
    if (!rec || rec.app !== app || rec.redirectUri !== redirectUri || rec.expiresAt <= iso()) return null;
    const a = await d.store.getAccount(rec.accountId);
    if (!a) return null;
    return { account: { id: a.id, email: a.email, name: a.name }, products: await appProducts(a) };
  }

  /** For apps (service binding): what the account owns now. */
  async function productsOfAccount(accountId: string): Promise<string[] | null> {
    const a = await d.store.getAccount(accountId);
    return a ? appProducts(a) : null;
  }

  /**
   * Kedai Online is folded into the JualanLab subscription (Mamu, 17 Dec 2026): owner accounts and whoever owns
   * jualanlab may run the online store, exactly as long as that entitlement says (no grace here — the store closes
   * at the paid-through date; only the counter gets JL_GRACE_MS, in owned()/isLive()).
   * 'kedai' for life, 'kedai:<ISO>' paid up to then, null for none.
   */
  async function kedaiProduct(a: Account): Promise<string | null> {
    if (complimentary(a)) return 'kedai';
    const jl = (await d.store.listEntitlements(a.id)).find((e) => e.product === 'jualanlab' && !e.revokedAt);
    if (!jl) return null;
    if (jl.expiresAt === null) return 'kedai';
    return jl.expiresAt > iso() ? `kedai:${jl.expiresAt}` : null;
  }
  async function appProducts(a: Account): Promise<string[]> {
    const k = await kedaiProduct(a);
    return [...(await owned(a)), ...(k ? [k] : [])];
  }

  /** For UntungLab's licence server (service binding): the licence code behind the account's UntungLab, if any. */
  async function untungLabCodeOf(accountId: string): Promise<string | null> {
    const a = await d.store.getAccount(accountId);
    if (!a) return null;
    await pickUpUntungLabLicence(a);
    const e = (await d.store.listEntitlements(a.id)).find((x) => x.product === 'untunglab' && !x.revokedAt);
    return e?.ulCode ?? null;
  }

  // ---------- email codes (used by smeLab's own page, and by apps signing in inside themselves) ----------

  type CodeResult = { ok: true; devCode?: string } | { ok: false; error: string };
  type VerifyResult = { ok: true; account: Account } | { ok: false; error: string; attemptsLeft?: number };

  async function startEmailCode(rawEmail: unknown, lang: unknown, ip: string): Promise<CodeResult> {
    const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
    if (!EMAIL_RE.test(email) || email.length > 254) return { ok: false, error: 'bad_email' };
    try {
      await rateLimit(`code:email:${email}`, EMAIL_SENDS_PER_HOUR, 3600_000);
      await rateLimit(`code:ip:${ip}`, IP_SENDS_PER_HOUR, 3600_000);
    } catch (e) {
      // Only the limit itself is "too many"; anything else (the database, say) is a real error, not hidden as one.
      if (e instanceof HttpError && e.code === 'too_many_requests') return { ok: false, error: 'too_many_requests' };
      throw e;
    }
    const code = sixDigitCode(d.randomBytes);
    await d.store.putLoginCode({ email, codeHash: await sha256Hex(`${cfg.codePepper}:${email}:${code}`), expiresAt: iso(CODE_MINUTES * 60_000), attempts: 0, sentAt: iso() });
    if (cfg.devMode) return { ok: true, devCode: code };
    try {
      await d.mailer.sendLoginCode(email, code, lang === 'en' ? 'en' : 'ms');
    } catch {
      return { ok: false, error: 'email_failed' };
    }
    return { ok: true };
  }

  async function verifyEmailCode(rawEmail: unknown, rawCode: unknown): Promise<VerifyResult> {
    const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
    const code = typeof rawCode === 'string' ? rawCode.replace(/\s/g, '') : '';
    const rec = await d.store.getLoginCode(email);
    if (!rec || rec.expiresAt <= iso()) return { ok: false, error: 'code_expired' };
    if (rec.attempts >= MAX_CODE_ATTEMPTS) return { ok: false, error: 'too_many_attempts' };
    if (!/^\d{6}$/.test(code) || !safeEqual(await sha256Hex(`${cfg.codePepper}:${email}:${code}`), rec.codeHash)) {
      await d.store.countLoginAttempt(email);
      return { ok: false, error: 'wrong_code', attemptsLeft: Math.max(0, MAX_CODE_ATTEMPTS - rec.attempts - 1) };
    }
    await d.store.deleteLoginCode(email);
    const a = await findOrCreate(email, null);
    await pickUpUntungLabLicence(a);
    return { ok: true, account: a };
  }

  const STATUS: Record<string, number> = { bad_email: 400, too_many_requests: 429, email_failed: 502, code_expired: 400, too_many_attempts: 429, wrong_code: 400 };

  /** For apps (service binding): sign-in inside the app with a smeLab email code. */
  async function appStartEmailCode(email: string, lang: 'ms' | 'en', ip: string) {
    return startEmailCode(email, lang, ip);
  }
  async function appVerifyEmailCode(email: string, code: string): Promise<{ ok: true; app: AppAccount } | { ok: false; error: string; attemptsLeft?: number }> {
    const r = await verifyEmailCode(email, code);
    if (!r.ok) return r;
    return { ok: true, app: { account: { id: r.account.id, email: r.account.email, name: r.account.name }, products: await appProducts(r.account) } };
  }

  // ---------- buying ----------

  async function offersFor(a: Account | null): Promise<Record<Item, Offer | string>> {
    const own = a ? await owned(a) : new Set<Product>();
    const used = await d.store.countEarly('untunglab');
    const out = {} as Record<Item, Offer | string>;
    for (const item of ITEMS) out[item] = offerFor(item, own, used, cfg);
    return out;
  }

  /** Asks ToyyibPay whether the bill is paid in full; only then does the account get the apps (never on the callback alone). */
  async function confirmOrder(order: Order): Promise<Order> {
    let first = false;
    if (order.status === 'pending' && d.toyyib) {
      let tx;
      try {
        tx = await d.toyyib.getTransactions(order.billCode);
      } catch (e) {
        console.error('getTransactions failed', e);
        return order;
      }
      const ok = tx.some((t) => (t.orderId === '' || t.orderId === order.id) && t.status === '1' && t.amountSen === order.amountSen);
      if (!ok) return order;
      first = await d.store.markOrderPaid(order.id, iso());
    }
    const now = (await d.store.getOrder(order.id)) ?? order;
    if (now.status === 'paid') await deliver(now, first);
    return (await d.store.getOrder(order.id)) ?? now;
  }

  /**
   * Gives a paid order's apps to the account, issues the UntungLab licence, emails the receipt. Safe to repeat. The
   * licence and the receipt come from the call that marked the order paid; another call (the callback and the
   * buyer's page often check at the same moment) retries them only after a minute, so nothing is issued twice.
   */
  async function deliver(order: Order, first: boolean): Promise<void> {
    const settled = first || (order.paidAt !== null && d.now().getTime() - Date.parse(order.paidAt) > RETRY_AFTER_MS);
    for (const product of productsOf(order.item)) {
      await d.store.addEntitlement({ id: d.newId(), accountId: order.accountId, product, source: 'purchase', orderId: order.id, ulCode: null, createdAt: iso(), revokedAt: null, expiresAt: null, remindedFor: null });
    }
    let ulCode = order.ulCode;
    if (productsOf(order.item).includes('untunglab') && !ulCode && d.untungLab && settled) {
      try {
        ulCode = await d.untungLab.issue(order.name, order.email, `smeLab ${order.id} RM${(order.amountSen / 100).toFixed(2)}`);
        await d.store.updateOrder(order.id, { ulCode });
      } catch (e) {
        console.error('UntungLab issue failed; retried on the next check', e);
      }
    }
    if (ulCode) {
      const e = (await d.store.listEntitlements(order.accountId)).find((x) => x.product === 'untunglab' && !x.revokedAt);
      if (e && !e.ulCode) await d.store.setEntitlementUlCode(e.id, ulCode);
    }
    // A-17: one server-side Purchase for Meta, from the call that marked the order paid (never repeated).
    if (first && d.meta) {
      try {
        await d.meta.purchase(order, `${base}/beli/selesai`);
      } catch (e) {
        console.error('Meta Conversions API failed', e);
      }
    }
    if (!order.receiptSentAt && settled) {
      try {
        await d.mailer.sendReceipt(order.email, { name: order.name, item: order.item, amountSen: order.amountSen, orderId: order.id, ulCode, baseUrl: base, jualanLabOpen: true });
        await d.store.updateOrder(order.id, { receiptSentAt: iso() });
      } catch (e) {
        console.error('receipt email failed', e);
      }
    }
  }

  // ---------- JualanLab subscription (Mamu, 17 Dec 2026): bank transfer, claimed by the seller, granted by Mamu ----------

  const PERIOD_DAYS: Record<ClaimPeriod, number> = { year: 365, quarter: 91 };
  const periodSen = (period: ClaimPeriod) => (period === 'year' ? cfg.prices.jualanlab.yearSen : cfg.prices.jualanlab.quarterSen);

  /**
   * Extends the account's jualanlab subscription by a period, from whichever is later: now, or its current
   * paid-through date (so renewing early never loses time). A for-life entitlement (one-time or early-access
   * buyer, or an account later made complimentary) is never shortened by this. Returns the new paid-through date.
   */
  async function grantSubscription(accountId: string, period: ClaimPeriod): Promise<string> {
    const account = await d.store.getAccount(accountId);
    if (account && complimentary(account)) throw new HttpError(409, 'already_permanent');
    const existing = (await d.store.listEntitlements(accountId)).find((e) => e.product === 'jualanlab' && !e.revokedAt);
    if (existing && existing.expiresAt === null) throw new HttpError(409, 'already_permanent');
    const now = d.now().getTime();
    const from = existing?.expiresAt && Date.parse(existing.expiresAt) > now ? Date.parse(existing.expiresAt) : now;
    const until = new Date(from + PERIOD_DAYS[period] * 86400_000).toISOString();
    if (existing) await d.store.setEntitlementExpiry(existing.id, until);
    else await d.store.addEntitlement({ id: d.newId(), accountId, product: 'jualanlab', source: 'subscription', orderId: null, ulCode: null, createdAt: iso(), revokedAt: null, expiresAt: until, remindedFor: null });
    return until;
  }

  /** Renewal-reminder emails, run on a daily schedule (worker/index.ts `scheduled`). */
  async function sendRenewalReminders(): Promise<void> {
    const now = d.now().getTime();
    for (const e of await d.store.listExpiringSubscriptions()) {
      if (e.expiresAt === e.remindedFor) continue;
      const daysLeft = (Date.parse(e.expiresAt!) - now) / 86400_000;
      if (daysLeft > JL_REMINDER_DAYS || daysLeft < -JL_GRACE_MS / 86400_000) continue;
      const a = await d.store.getAccount(e.accountId);
      if (!a) continue;
      try {
        await d.mailer.sendRenewalReminder(a.email, { until: e.expiresAt!, baseUrl: base });
        await d.store.setEntitlementReminded(e.id, e.expiresAt!);
      } catch (err) {
        console.error('renewal reminder failed', err);
      }
    }
  }

  // ---------- admin (the UntungLab admin page, own token; DECISIONS A-xx) ----------

  const ADMIN_FAILS_PER_HOUR = 20;
  const ADMIN_APPS = ['promolab', 'kiralab', 'jualanlab'];

  /** A buyer's order as the admin sees it: everything but the phone number. */
  const adminOrder = (o: Order) => ({
    id: o.id, name: o.name, email: o.email, item: o.item, priceKind: o.priceKind, amountSen: o.amountSen, status: o.status, billCode: o.billCode,
    ulCode: o.ulCode, createdAt: o.createdAt, paidAt: o.paidAt, receiptSentAt: o.receiptSentAt, source: o.source ?? null,
  });

  async function adminRoute(req: Request, path: string): Promise<Response> {
    const origin = req.headers.get('origin') ?? '';
    const cors: Record<string, string> = (cfg.adminOrigins ?? []).includes(origin) ? { 'access-control-allow-origin': origin, vary: 'Origin' } : {};
    const reply = (status: number, b: unknown) => json(status, b, cors);
    try {
      if (!cfg.adminToken) throw new HttpError(404, 'not_found');
      if (req.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: { ...cors, 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'authorization, content-type', 'access-control-max-age': '600', 'cache-control': 'no-store' } });
      }
      if (req.method !== 'POST') throw new HttpError(404, 'not_found');
      const ip = req.headers.get('cf-connecting-ip') ?? 'local';
      if ((await d.store.countHits(`adminfail:${ip}`, iso(-3600_000))) >= ADMIN_FAILS_PER_HOUR) throw new HttpError(429, 'too_many_requests');
      const auth = req.headers.get('authorization') ?? '';
      const given = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      if (!given || !safeEqual(await sha256Hex(given), await sha256Hex(cfg.adminToken))) {
        await d.store.recordHit(`adminfail:${ip}`, iso());
        await d.store.pruneHits(iso(-HITS_KEEP_MS));
        throw new HttpError(401, 'unauthorized');
      }
      const b = await body(req);
      const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
      switch (path.slice('/api/admin/'.length)) {
        case 'stats': {
          const st = await d.store.adminStats(15, iso());
          const used = await d.store.countEarly('untunglab');
          return reply(200, { ...st, earlyLeft: { untunglab: Math.max(0, cfg.prices.untunglab.earlySlots - used) } });
        }
        case 'lookup': {
          const email = str(b.email).toLowerCase();
          const orderId = str(b.orderId);
          if (!email && !orderId) throw new HttpError(400, 'email_or_order_required');
          let account: Account | null = null;
          if (email) account = await d.store.getAccountByEmail(email);
          else {
            const o = /^[0-9a-f]{32}$/.test(orderId) ? await d.store.getOrder(orderId) : null;
            account = o ? await d.store.getAccount(o.accountId) : null;
          }
          if (!account) throw new HttpError(404, 'not_found');
          return reply(200, {
            account: { id: account.id, email: account.email, name: account.name, createdAt: account.createdAt, google: !!account.googleSub, complimentary: complimentary(account) },
            orders: (await d.store.listOrders(account.id)).map(adminOrder),
            entitlements: await d.store.listEntitlements(account.id),
          });
        }
        case 'revoke':
        case 'restore': {
          const e = await d.store.getEntitlement(str(b.entitlementId));
          if (!e) throw new HttpError(404, 'not_found');
          const done = path.endsWith('revoke') ? await d.store.revokeEntitlement(e.id, iso()) : await d.store.restoreEntitlement(e.id);
          if (!done) throw new HttpError(409, path.endsWith('revoke') ? 'already_revoked' : 'cannot_restore');
          return reply(200, { ok: true });
        }
        case 'resend': {
          const id = str(b.orderId);
          const o = /^[0-9a-f]{32}$/.test(id) ? await d.store.getOrder(id) : null;
          if (!o) throw new HttpError(404, 'not_found');
          if (o.status !== 'paid') throw new HttpError(409, 'not_paid');
          await d.mailer.sendReceipt(o.email, { name: o.name, item: o.item, amountSen: o.amountSen, orderId: o.id, ulCode: o.ulCode, baseUrl: base, jualanLabOpen: true });
          await d.store.updateOrder(o.id, { receiptSentAt: iso() });
          return reply(200, { ok: true });
        }
        case 'waitlist': {
          const app = str(b.app);
          if (!ADMIN_APPS.includes(app)) throw new HttpError(400, 'bad_app');
          return reply(200, { entries: await d.store.listWaitlist(app, 200) });
        }
        case 'claims': {
          return reply(200, { claims: await d.store.listPendingClaims(50) });
        }
        case 'resolveClaim': {
          const claim = await d.store.getClaim(str(b.claimId));
          if (!claim) throw new HttpError(404, 'not_found');
          const approve = b.approve === true;
          if (approve) await grantSubscription(claim.accountId, claim.period);
          if (!(await d.store.resolveClaim(claim.id, approve ? 'approved' : 'rejected', iso()))) throw new HttpError(409, 'already_resolved');
          return reply(200, { ok: true });
        }
        case 'grant': {
          // A direct grant (Mamu pays himself no attention to a claim, or extends by hand).
          const email = str(b.email).toLowerCase();
          const account = email ? await d.store.getAccountByEmail(email) : null;
          if (!account) throw new HttpError(404, 'not_found');
          const period = b.period === 'quarter' ? 'quarter' : b.period === 'year' ? 'year' : null;
          if (!period) throw new HttpError(400, 'bad_period');
          const until = await grantSubscription(account.id, period);
          return reply(200, { ok: true, until });
        }
        default:
          throw new HttpError(404, 'not_found');
      }
    } catch (e) {
      if (e instanceof HttpError) return reply(e.status, { error: e.code, ...e.extra });
      console.error('admin unhandled', e);
      return reply(500, { error: 'server_error' });
    }
  }

  // ---------- pages ----------

  function langOf(req: Request): Lang {
    const url = new URL(req.url);
    const q = url.searchParams.get('lang');
    if (q === 'en' || q === 'ms') return q;
    const c = readCookie(req, 'sm_lang');
    return c === 'en' ? 'en' : 'ms';
  }

  function safeNext(v: string | null): string {
    return v && v.startsWith('/') && !v.startsWith('//') && v.length < 300 ? v : '/akaun';
  }

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (path.startsWith('/api/admin/')) return adminRoute(req, path);
    try {
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (path === '/hub.js') return new Response(pixelLoader(pixelId) + HUB_JS, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=300' } });
        if (path === '/') {
          const c = await current(req);
          const src = (url.searchParams.get('src') ?? '').trim().toLowerCase();
          const keep: Record<string, string> = SRC_RE.test(src) ? { 'set-cookie': `${SRC_COOKIE}=${src}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SRC_DAYS * 86400}${cfg.secureCookies ? '; Secure' : ''}` } : {};
          return htmlPage(salesPage({ lang: langOf(req), account: c?.account ?? null, offer: (await offersFor(c?.account ?? null)).untunglab, cfg }), keep);
        }
        if (path === '/masuk') return await signInRoute(req, url);
        if (path === '/akaun') {
          const c = await current(req);
          if (!c) return redirect(`/masuk?next=${encodeURIComponent('/akaun')}`);
          await pickUpUntungLabLicence(c.account);
          const entitlements = await d.store.listEntitlements(c.account.id);
          const claims = await d.store.listClaimsForAccount(c.account.id);
          return htmlPage(accountPage({
            lang: langOf(req), account: c.account, products: [...(await owned(c.account))], complimentary: complimentary(c.account),
            entitlements, orders: await d.store.listOrders(c.account.id), cfg,
            jlEntitlement: entitlements.find((e) => e.product === 'jualanlab' && !e.revokedAt) ?? null,
            pendingClaim: claims.find((x) => x.status === 'pending') ?? null,
            reference: referenceCodeFor(c.account.id),
          }));
        }
        if (path === '/beli') {
          const item = url.searchParams.get('item') as Item | null;
          if (!item || !ITEMS.includes(item)) return redirect('/#harga');
          const c = await current(req);
          if (!c) return redirect(`/masuk?next=${encodeURIComponent(`/beli?item=${item}`)}`);
          return htmlPage(checkoutPage({ lang: langOf(req), account: c.account, item, offer: (await offersFor(c.account))[item], buyingOpen: !!d.toyyib }));
        }
        if (path === '/beli/selesai') return htmlPage(donePage({ lang: langOf(req), orderId: url.searchParams.get('order') ?? '', cfg }));
        if (path === '/privasi') return htmlPage(legalPage({ lang: langOf(req), doc: 'privacy' }));
        if (path === '/terma') return htmlPage(legalPage({ lang: langOf(req), doc: 'terms' }));
        if (path === '/api/config') return json(200, { googleClientId: cfg.googleClientId || null, devMode: cfg.devMode });
        if (path === '/api/me') {
          const c = await requireAccount(req);
          return json(200, { account: { email: c.account.email, name: c.account.name }, products: [...(await owned(c.account))] });
        }
        const order = /^\/api\/orders\/([0-9a-f]{32})$/.exec(path);
        if (order) {
          const c = await requireAccount(req);
          const o = await d.store.getOrder(order[1]!);
          if (!o || o.accountId !== c.account.id) throw new HttpError(404, 'not_found');
          const after = await confirmOrder(o);
          return json(200, { status: after.status, item: after.item, amountSen: after.amountSen, ulCode: after.ulCode });
        }
        throw new HttpError(404, 'not_found');
      }

      if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
      if (path === '/api/toyyib/callback') return await callback(req);
      // CSRF guard: changes only from smeLab's own pages.
      if (req.headers.get('origin') !== base) throw new HttpError(403, 'bad_origin');

      switch (path) {
        case '/api/auth/email/start': {
          const b = await body<{ email?: unknown; lang?: unknown }>(req);
          const r = await startEmailCode(b.email, b.lang, req.headers.get('cf-connecting-ip') ?? 'local');
          if (!r.ok) throw new HttpError(STATUS[r.error] ?? 400, r.error);
          return json(200, r);
        }
        case '/api/auth/email/verify': {
          const b = await body<{ email?: unknown; code?: unknown }>(req);
          const r = await verifyEmailCode(b.email, b.code);
          if (!r.ok) throw new HttpError(STATUS[r.error] ?? 400, r.error, r.attemptsLeft !== undefined ? { attemptsLeft: r.attemptsLeft } : {});
          return json(200, { ok: true }, { 'set-cookie': await startSession(r.account.id) });
        }
        case '/api/auth/google': {
          const b = await body<{ credential?: unknown }>(req);
          if (typeof b.credential !== 'string' || b.credential.length > 4096) throw new HttpError(400, 'bad_credential');
          const g = await d.google.verify(b.credential);
          if (!g || !g.emailVerified) throw new HttpError(401, 'google_rejected');
          let a = await d.store.getAccountByGoogleSub(g.sub);
          if (!a) {
            a = await findOrCreate(g.email.toLowerCase(), g.name);
            if (!a.googleSub) await d.store.linkGoogle(a.id, g.sub, g.name);
          }
          return json(200, { ok: true }, { 'set-cookie': await signedIn(a) });
        }
        case '/api/auth/logout': {
          const c = await current(req);
          if (c) await d.store.deleteSession(c.tokenHash);
          return json(200, { ok: true }, { 'set-cookie': cookie('', 0) });
        }
        case '/api/checkout': {
          const c = await requireAccount(req);
          if (!d.toyyib) throw new HttpError(503, 'buying_closed');
          const b = await body<{ item?: unknown; name?: unknown; phone?: unknown }>(req);
          const item = b.item as Item;
          if (!ITEMS.includes(item)) throw new HttpError(400, 'bad_item');
          const name = typeof b.name === 'string' ? b.name.trim().replace(/\s+/g, ' ').slice(0, 80) : '';
          const phone = typeof b.phone === 'string' ? b.phone.replace(/[^0-9+]/g, '') : '';
          if (name.length < 2) throw new HttpError(400, 'bad_name');
          if (!/^\+?6?0\d{8,10}$/.test(phone)) throw new HttpError(400, 'bad_phone');
          await rateLimit(`checkout:${c.account.id}`, 10, 3600_000);
          const offer = (await offersFor(c.account))[item];
          if (typeof offer === 'string') throw new HttpError(409, offer);
          const id = [...d.randomBytes(16)].map((x) => x.toString(16).padStart(2, '0')).join('');
          let bill;
          try {
            bill = await d.toyyib.createBill({
              amountSen: offer.amountSen, orderId: id, name, email: c.account.email, phone,
              billName: 'smeLab UntungLab',
              description: 'Bayaran sekali. Dibuka pada akaun smeLab anda sebaik bayaran disahkan.',
              contentEmail: 'Terima kasih. Aplikasi dibuka pada akaun smeLab anda sebaik bayaran disahkan.',
              callbackUrl: `${base}/api/toyyib/callback`, returnUrl: `${base}/beli/selesai?order=${id}`,
            });
          } catch (e) {
            console.error('createBill failed', e);
            throw new HttpError(502, 'payment_unavailable');
          }
          await d.store.createOrder({
            id, accountId: c.account.id, item, priceKind: offer.kind, amountSen: offer.amountSen, name, phone, email: c.account.email,
            status: 'pending', billCode: bill.billCode, ulCode: null, createdAt: iso(), paidAt: null, receiptSentAt: null,
            source: SRC_RE.test(readCookie(req, SRC_COOKIE) ?? '') ? readCookie(req, SRC_COOKIE) : null,
            adContext: pixelId ? JSON.stringify(adContextFrom((k) => readCookie(req, k), req.headers.get('user-agent'), req.headers.get('cf-connecting-ip'))) : null,
          });
          return json(200, { orderId: id, payUrl: bill.payUrl, amountSen: offer.amountSen });
        }
        case '/api/subscribe/claim': {
          // A seller says they have paid JualanLab's subscription by bank transfer (Mamu, 17 Dec 2026). Mamu checks
          // his bank app and approves or rejects it in admin; this only records the claim and emails him.
          const c = await requireAccount(req);
          await rateLimit(`subclaim:${c.account.id}`, 5, 3600_000);
          const raw = (await body<{ period?: unknown }>(req)).period;
          const period: ClaimPeriod | null = raw === 'year' ? 'year' : raw === 'quarter' ? 'quarter' : null;
          if (!period) throw new HttpError(400, 'bad_period');
          if (complimentary(c.account)) throw new HttpError(409, 'already_permanent');
          const existing = (await d.store.listEntitlements(c.account.id)).find((e) => e.product === 'jualanlab' && !e.revokedAt);
          if (existing && existing.expiresAt === null) throw new HttpError(409, 'already_permanent');
          if ((await d.store.listClaimsForAccount(c.account.id)).some((x) => x.status === 'pending')) throw new HttpError(409, 'claim_pending');
          const claim: RenewalClaim = { id: d.newId(), accountId: c.account.id, period, amountSen: periodSen(period), status: 'pending', createdAt: iso(), resolvedAt: null };
          await d.store.createClaim(claim);
          try {
            await d.mailer.notifyAdminOfClaim(cfg.subscription.claimNotifyEmail, { email: c.account.email, period, amountSen: claim.amountSen, reference: referenceCodeFor(c.account.id), baseUrl: base });
          } catch (e) {
            console.error('claim notice email failed', e);
          }
          return json(200, { ok: true });
        }
        case '/api/untunglab/claim': {
          // A licence bought under another email (DECISIONS A-13): the code proves it; one account per code.
          const c = await requireAccount(req);
          if (!d.untungLab) throw new HttpError(503, 'claim_unavailable');
          await rateLimit(`claim:${c.account.id}`, 10, 3600_000);
          const raw = (await body<{ code?: unknown }>(req)).code;
          const code = typeof raw === 'string' ? normaliseUlCode(raw) : null;
          if (!code) throw new HttpError(400, 'bad_code');
          const mine = (await d.store.listEntitlements(c.account.id)).find((e) => e.product === 'untunglab' && !e.revokedAt);
          if (mine) throw new HttpError(409, mine.ulCode === code ? 'already_yours' : 'already_owned');
          const taken = await d.store.entitlementByUlCode(code);
          if (taken) throw new HttpError(409, 'code_taken');
          let active: boolean;
          try {
            active = await d.untungLab.codeActive(code);
          } catch (e) {
            console.error('UntungLab code check failed', e);
            throw new HttpError(502, 'untunglab_unavailable');
          }
          if (!active) throw new HttpError(404, 'code_not_found');
          if (!(await d.store.addEntitlement({ id: d.newId(), accountId: c.account.id, product: 'untunglab', source: 'untunglab_licence', orderId: null, ulCode: code, createdAt: iso(), revokedAt: null, expiresAt: null, remindedFor: null }))) {
            throw new HttpError(409, 'already_owned');
          }
          return json(200, { ok: true, ulCode: code });
        }
        case '/api/waitlist': {
          const b = await body<{ email?: unknown; app?: unknown }>(req);
          const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : '';
          if (!EMAIL_RE.test(email)) throw new HttpError(400, 'bad_email');
          if (b.app !== 'promolab' && b.app !== 'kiralab' && b.app !== 'jualanlab') throw new HttpError(400, 'bad_app');
          await rateLimit(`waitlist:${req.headers.get('cf-connecting-ip') ?? 'local'}`, 20, 3600_000);
          await d.store.addToWaitlist(email, b.app, iso());
          return json(200, { ok: true });
        }
        default:
          throw new HttpError(404, 'not_found');
      }
    } catch (e) {
      if (e instanceof HttpError) return json(e.status, { error: e.code, ...e.extra });
      console.error('unhandled', e);
      return json(500, { error: 'server_error' });
    }
  }

  /** /masuk: signed in → straight back to the app (or the page asked for); otherwise the sign-in page. */
  async function signInRoute(req: Request, url: URL): Promise<Response> {
    const lang = langOf(req);
    const p = url.searchParams;
    const target = p.has('app') ? appFor(p.get('app'), p.get('redirect_uri')) : null;
    if (p.has('app') && !target) return htmlPage(signInPage({ lang, error: 'bad_app', cfg }));
    const state = p.get('state') ?? '';
    if (target && !STATE_RE.test(state)) return htmlPage(signInPage({ lang, error: 'bad_app', cfg }));
    const c = await current(req);
    const choose = p.get('pilih') === '1';
    if (c && !choose) {
      if (target) return redirect(await backToApp(c.account.id, target, state), c.refreshCookie ? { 'set-cookie': c.refreshCookie } : {});
      return redirect(safeNext(p.get('next')));
    }
    return htmlPage(signInPage({ lang, cfg, app: target?.app ?? null, signedInAs: c?.account.email ?? null }));
  }

  async function callback(req: Request): Promise<Response> {
    if (!d.toyyib) return new Response('closed', { status: 503 });
    const text = await req.text();
    if (text.length > 10_000) return new Response('too large', { status: 413 });
    const f = new URLSearchParams(text);
    const status = f.get('status') ?? '';
    const orderId = f.get('order_id') ?? '';
    const refno = f.get('refno') ?? '';
    const hash = (f.get('hash') ?? '').toLowerCase();
    if (!status || !orderId || !refno || !hash) return new Response('bad request', { status: 400 });
    if (!safeEqual(hash, md5(cfg.toyyibSecret + status + orderId + refno + 'ok'))) return new Response('bad hash', { status: 400 });
    if (status !== '1') return new Response('OK');
    const order = /^[0-9a-f]{32}$/.test(orderId) ? await d.store.getOrder(orderId) : null;
    if (!order) return new Response('OK');
    const after = await confirmOrder(order);
    return after.status === 'paid' ? new Response('OK') : new Response('try again', { status: 500 });
  }

  return { fetch: handle, redeem, productsOf: productsOfAccount, untungLabCodeOf, startEmailCode: appStartEmailCode, verifyEmailCode: appVerifyEmailCode, sendRenewalReminders };
}

export type Hub = ReturnType<typeof createHub>;
