/** What the smeLab account service needs from the outside world, so its core runs the same on Workers and in tests. */
import type { GoogleVerifier, ToyyibClient } from '../../core/ports';
import type { MetaConversions } from './meta';

export type AppId = 'untunglab' | 'jualanlab';
export const APPS: readonly AppId[] = ['untunglab', 'jualanlab'];
export type Product = AppId;
export type Item = Product | 'combo';
export type PriceKind = 'normal' | 'early' | 'second' | 'combo';

export interface Account {
  id: string;
  email: string;
  name: string | null;
  googleSub: string | null;
  createdAt: string;
}

export interface Entitlement {
  id: string;
  accountId: string;
  product: Product;
  source: 'purchase' | 'untunglab_licence' | 'subscription';
  orderId: string | null;
  ulCode: string | null;
  createdAt: string;
  revokedAt: string | null;
  /** NULL = for life (one-time buyers, early-access buyers, comp accounts). Set = paid-through date (jualanlab subscription). */
  expiresAt: string | null;
  /** The expiresAt value a "renew soon" email was last sent for, so it is sent once per renewal cycle. */
  remindedFor: string | null;
}

export type ClaimPeriod = 'year' | 'quarter';

/** A seller's claim to have paid JualanLab's subscription by bank transfer; Mamu approves or rejects it in admin. */
export interface RenewalClaim {
  id: string;
  accountId: string;
  period: ClaimPeriod;
  amountSen: number;
  status: 'pending' | 'approved' | 'rejected';
  createdAt: string;
  resolvedAt: string | null;
}

export interface Order {
  id: string;
  accountId: string;
  item: Item;
  priceKind: PriceKind;
  amountSen: number;
  name: string;
  phone: string;
  email: string;
  status: 'pending' | 'paid';
  billCode: string;
  ulCode: string | null;
  createdAt: string;
  paidAt: string | null;
  receiptSentAt: string | null;
  /** The `?src=` tag the buyer arrived with (a-z, 0-9, _ or -, up to 20); null when none. */
  source?: string | null;
  /** A-17: the buyer's Meta cookies, browser and address at checkout (JSON), only while the Pixel is on; null otherwise. */
  adContext?: string | null;
}

export interface LoginCode {
  email: string;
  codeHash: string;
  expiresAt: string;
  attempts: number;
  sentAt: string;
}

export interface HubStore {
  getAccount(id: string): Promise<Account | null>;
  getAccountByEmail(email: string): Promise<Account | null>;
  getAccountByGoogleSub(sub: string): Promise<Account | null>;
  createAccount(a: Account): Promise<void>;
  linkGoogle(id: string, sub: string, name: string | null): Promise<void>;

  createSession(tokenHash: string, accountId: string, createdAt: string, expiresAt: string): Promise<void>;
  getSession(tokenHash: string): Promise<{ accountId: string; expiresAt: string } | null>;
  extendSession(tokenHash: string, expiresAt: string): Promise<void>;
  deleteSession(tokenHash: string): Promise<void>;

  putLoginCode(c: LoginCode): Promise<void>;
  getLoginCode(email: string): Promise<LoginCode | null>;
  countLoginAttempt(email: string): Promise<void>;
  deleteLoginCode(email: string): Promise<void>;

  recordHit(key: string, at: string): Promise<void>;
  countHits(key: string, since: string): Promise<number>;
  pruneHits(before: string): Promise<void>;

  putAppCode(c: { codeHash: string; accountId: string; app: AppId; redirectUri: string; expiresAt: string }): Promise<void>;
  /** Marks the code used and returns it, once; null when unknown or already used. */
  takeAppCode(codeHash: string, usedAt: string): Promise<{ accountId: string; app: string; redirectUri: string; expiresAt: string } | null>;

  listEntitlements(accountId: string): Promise<Entitlement[]>;
  /** The live UntungLab entitlement holding this licence code, if any account has claimed it. */
  entitlementByUlCode(ulCode: string): Promise<Entitlement | null>;
  /** Adds an entitlement unless the account already owns that product. True when added. */
  addEntitlement(e: Entitlement): Promise<boolean>;
  setEntitlementUlCode(id: string, ulCode: string): Promise<void>;
  setEntitlementExpiry(id: string, expiresAt: string | null): Promise<void>;
  setEntitlementReminded(id: string, expiresAt: string): Promise<void>;
  /** Live jualanlab subscriptions (expiresAt set, not for life), for the renewal-reminder cron. */
  listExpiringSubscriptions(): Promise<Entitlement[]>;

  createClaim(c: RenewalClaim): Promise<void>;
  getClaim(id: string): Promise<RenewalClaim | null>;
  listClaimsForAccount(accountId: string): Promise<RenewalClaim[]>;
  listPendingClaims(limit: number): Promise<RenewalClaim[]>;
  /** True only for the call that changed it (already resolved: false). */
  resolveClaim(id: string, status: 'approved' | 'rejected', at: string): Promise<boolean>;

  createOrder(o: Order): Promise<void>;
  getOrder(id: string): Promise<Order | null>;
  listOrders(accountId: string): Promise<Order[]>;
  /** Marks paid once; true only for the call that changed it. */
  markOrderPaid(id: string, paidAt: string): Promise<boolean>;
  updateOrder(id: string, patch: Partial<Pick<Order, 'ulCode' | 'receiptSentAt'>>): Promise<void>;
  /** Paid early-bird orders that included this product. */
  countEarly(product: Product): Promise<number>;

  addToWaitlist(email: string, app: string, at: string): Promise<void>;

  // ---------- admin (read-only numbers and single-buyer actions) ----------
  adminStats(recent: number, now: string): Promise<HubStats>;
  getEntitlement(id: string): Promise<Entitlement | null>;
  /** True only for the call that changed it (already revoked: false). */
  revokeEntitlement(id: string, at: string): Promise<boolean>;
  /** False when it is not revoked, or the account owns that product again meanwhile. */
  restoreEntitlement(id: string): Promise<boolean>;
  listWaitlist(app: string, limit: number): Promise<{ email: string; createdAt: string }[]>;
}

export interface HubStats {
  accounts: number;
  orders: { total: number; paid: number; pending: number };
  revenueSen: number;
  /** Paid orders by what was bought. */
  byItem: Record<Item, number>;
  /** Live (not revoked) entitlements per app. */
  active: Record<Product, number>;
  revoked: number;
  waitlist: Record<'promolab' | 'kiralab' | 'jualanlab', number>;
  /** Orders and paid orders by `?src=` tag, most orders first; null = no tag. */
  bySource: { source: string | null; orders: number; paid: number }[];
  /** JualanLab subscription claims waiting on Mamu, oldest first. */
  pendingClaims: RenewalClaim[];
  /** Newest first, no phone numbers. */
  recent: { id: string; name: string; email: string; item: Item; priceKind: PriceKind; amountSen: number; status: Order['status']; createdAt: string; paidAt: string | null; ulCode: string | null; source: string | null }[];
}

export interface HubMailer {
  sendLoginCode(to: string, code: string, lang: 'ms' | 'en'): Promise<void>;
  sendReceipt(to: string, info: { name: string; item: Item; amountSen: number; orderId: string; ulCode: string | null; baseUrl: string; jualanLabOpen: boolean }): Promise<void>;
  /** To Mamu: a seller says they have paid JualanLab's subscription by bank transfer. */
  notifyAdminOfClaim(to: string, info: { email: string; period: ClaimPeriod; amountSen: number; reference: string; baseUrl: string }): Promise<void>;
  /** To the seller: their JualanLab subscription ends soon. */
  sendRenewalReminder(to: string, info: { until: string; baseUrl: string }): Promise<void>;
}

/** UntungLab's licence server (admin API), to find a buyer's licence by email and to issue one for a purchase. */
export interface UntungLabAdmin {
  /** Active licence codes bought with this email. */
  activeCodes(email: string): Promise<string[]>;
  /** Issues a lifetime licence; UntungLab emails the code to the buyer itself. */
  issue(name: string, email: string, note: string): Promise<string>;
  /** Whether a licence code exists and is active (for claiming a licence bought under another email). */
  codeActive(code: string): Promise<boolean>;
}

export interface HubDeps {
  store: HubStore;
  mailer: HubMailer;
  google: GoogleVerifier;
  toyyib: ToyyibClient | null;
  untungLab: UntungLabAdmin | null;
  /** A-17: server-side Purchase events for Meta ads. Null: off. */
  meta?: MetaConversions | null;
  config: HubConfig;
  now: () => Date;
  randomBytes: (n: number) => Uint8Array;
  newId: () => string;
}

export interface ProductPrice {
  normalSen: number;
  earlySen: number;
  /** Early-bird places for this product (those left when smeLab took over its sales). */
  earlySlots: number;
}

/** JualanLab's subscription (no more one-time price, combo or early bird for it; UntungLab is unchanged). */
export interface JualanLabSubPrice {
  yearSen: number;
  quarterSen: number;
}

/** Where a seller sends the bank transfer, and how Mamu is told about it. All plain Worker vars, never secrets. */
export interface SubscriptionConfig {
  bankName: string;
  bankAccountNo: string;
  bankAccountName: string;
  /** Digits only (country code, no +), for a wa.me link. */
  whatsapp: string;
  /** Where a new renewal claim is emailed. */
  claimNotifyEmail: string;
}

export interface HubConfig {
  /** This service's public address, e.g. https://smelab.untunglab.space */
  publicBaseUrl: string;
  codePepper: string;
  secureCookies: boolean;
  /** Local development: sign-in codes come back in the response. Never on in production. */
  devMode: boolean;
  googleClientId: string;
  /** Where each app lives and the exact addresses smeLab may send a signed-in account back to. */
  /** `tryUrl`: the sales page's "try it free" link, when it should differ from `url` (UntungLab counts those clicks at beli.untunglab.space/mula). */
  apps: Record<AppId, { url: string; redirectUris: string[]; tryUrl?: string }>;
  /** Owner and testers: own every app without paying (lower-case emails). */
  complimentaryEmails: string[];
  prices: { untunglab: ProductPrice; jualanlab: JualanLabSubPrice };
  /** Whether UntungLab can still be bought now (a kill switch; always true in production today). */
  onSale: { untunglab: boolean };
  toyyibSecret: string;
  subscription: SubscriptionConfig;
  /** Bearer token for /api/admin/* (the UntungLab admin page). Unset: the admin API is off. */
  adminToken?: string;
  /** Pages allowed to call the admin API from a browser (CORS), e.g. https://beli.untunglab.space */
  adminOrigins?: string[];
  /** A-17: the Meta Pixel ID (digits) for the sales page. Empty or unset: no Pixel and no Meta address in the page CSP. */
  metaPixelId?: string;
}
