/**
 * Cloudflare Worker for the smeLab account service (smelab.untunglab.space, later smelab.my): the sales page,
 * sign-in, account and checkout over HTTP, and — through `SmeLabAccounts` — the private calls the apps make over
 * a service binding (never reachable from the internet). Images in ../public are served by Workers Assets.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import type { D1Database } from '../../core/d1';
import { createGoogleVerifier } from '../../core/google';
import { createToyyibClient } from '../../core/toyyibpay';
import { createHub, type Hub } from '../core/api';
import { createHubMailer } from '../core/mail';
import { createMetaConversions, PIXEL_ID_RE } from '../core/meta';
import type { AppId, HubConfig } from '../core/ports';
import { SqlHubStore } from '../core/store';
import { createUntungLabAdmin } from '../core/untunglab';

export interface Env {
  DB: D1Database;
  PUBLIC_BASE_URL: string;
  GOOGLE_CLIENT_ID: string;
  BREVO_SENDER_EMAIL: string;
  BREVO_SENDER_NAME: string;
  JUALANLAB_URL: string;
  JUALANLAB_REDIRECTS: string;
  UNTUNGLAB_URL: string;
  UNTUNGLAB_REDIRECTS: string;
  UNTUNGLAB_TRY_URL?: string;
  UNTUNGLAB_PRICE_SEN: string;
  UNTUNGLAB_EARLY_PRICE_SEN: string;
  UNTUNGLAB_EARLY_SLOTS: string;
  /** JualanLab's subscription prices, in sen (Mamu, 17 Dec 2026: RM99/year or RM29.70/quarter, no monthly). */
  JUALANLAB_SUB_YEAR_SEN: string;
  JUALANLAB_SUB_QUARTER_SEN: string;
  /** Where a seller sends the bank transfer, and how Mamu is told about a new claim (Mamu's own vars, not secrets). */
  SUB_BANK_NAME: string;
  SUB_BANK_ACCOUNT_NO: string;
  SUB_BANK_ACCOUNT_NAME: string;
  /** Digits only (country code, no +), for a wa.me link. */
  SUB_WHATSAPP: string;
  SUB_CLAIM_NOTIFY_EMAIL: string;
  TOYYIB_BASE_URL: string;
  TOYYIB_CATEGORY: string;
  UNTUNGLAB_API: string;
  // secrets
  BREVO_API_KEY: string;
  CODE_PEPPER: string;
  TOYYIB_SECRET?: string;
  UNTUNGLAB_ADMIN_TOKEN?: string;
  /** The admin API's own token (UntungLab admin page). Unset: the admin API is off. */
  ADMIN_TOKEN?: string;
  ADMIN_ORIGINS?: string;
  COMP_EMAILS?: string;
  /** A-17: Meta Pixel ID (public var) and Conversions API token (secret). */
  META_PIXEL_ID?: string;
  META_CAPI_TOKEN?: string;
}

const int = (v: string | undefined, fallback: number) => (v && /^\d+$/.test(v) ? Number(v) : fallback);
const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

let google: ReturnType<typeof createGoogleVerifier> | null = null;

function config(env: Env): HubConfig {
  return {
    publicBaseUrl: env.PUBLIC_BASE_URL,
    codePepper: env.CODE_PEPPER,
    secureCookies: true,
    devMode: false,
    googleClientId: env.GOOGLE_CLIENT_ID,
    apps: {
      jualanlab: { url: env.JUALANLAB_URL, redirectUris: list(env.JUALANLAB_REDIRECTS) },
      untunglab: { url: env.UNTUNGLAB_URL, redirectUris: list(env.UNTUNGLAB_REDIRECTS), tryUrl: env.UNTUNGLAB_TRY_URL?.trim() || undefined },
    } satisfies Record<AppId, unknown>,
    complimentaryEmails: list(env.COMP_EMAILS).map((s) => s.toLowerCase()),
    prices: {
      untunglab: { normalSen: int(env.UNTUNGLAB_PRICE_SEN, 4900), earlySen: int(env.UNTUNGLAB_EARLY_PRICE_SEN, 3900), earlySlots: int(env.UNTUNGLAB_EARLY_SLOTS, 0) },
      jualanlab: { yearSen: int(env.JUALANLAB_SUB_YEAR_SEN, 9900), quarterSen: int(env.JUALANLAB_SUB_QUARTER_SEN, 2970) },
    },
    onSale: { untunglab: true },
    toyyibSecret: env.TOYYIB_SECRET ?? '',
    subscription: {
      bankName: env.SUB_BANK_NAME,
      bankAccountNo: env.SUB_BANK_ACCOUNT_NO,
      bankAccountName: env.SUB_BANK_ACCOUNT_NAME,
      whatsapp: env.SUB_WHATSAPP,
      claimNotifyEmail: env.SUB_CLAIM_NOTIFY_EMAIL,
    },
    adminToken: env.ADMIN_TOKEN || undefined,
    adminOrigins: list(env.ADMIN_ORIGINS),
    metaPixelId: env.META_PIXEL_ID?.trim() || undefined,
  };
}

function hubFor(env: Env): Hub {
  google ??= createGoogleVerifier({ clientId: env.GOOGLE_CLIENT_ID });
  return createHub({
    store: new SqlHubStore(env.DB),
    mailer: createHubMailer({ apiKey: env.BREVO_API_KEY, senderEmail: env.BREVO_SENDER_EMAIL, senderName: env.BREVO_SENDER_NAME }),
    google,
    toyyib: env.TOYYIB_SECRET && env.TOYYIB_CATEGORY ? createToyyibClient({ baseUrl: env.TOYYIB_BASE_URL, secretKey: env.TOYYIB_SECRET, categoryCode: env.TOYYIB_CATEGORY }) : null,
    untungLab: env.UNTUNGLAB_ADMIN_TOKEN ? createUntungLabAdmin({ baseUrl: env.UNTUNGLAB_API, adminToken: env.UNTUNGLAB_ADMIN_TOKEN }) : null,
    meta: env.META_PIXEL_ID && PIXEL_ID_RE.test(env.META_PIXEL_ID.trim()) && env.META_CAPI_TOKEN
      ? createMetaConversions({ pixelId: env.META_PIXEL_ID.trim(), accessToken: env.META_CAPI_TOKEN })
      : null,
    config: config(env),
    now: () => new Date(),
    randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
    newId: () => crypto.randomUUID().replace(/-/g, ''),
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!env.CODE_PEPPER || !env.BREVO_API_KEY) return new Response('smeLab is not configured yet', { status: 503 });
    return hubFor(env).fetch(request);
  },
  /** Daily cron (see [triggers] in wrangler.toml): emails sellers whose JualanLab subscription is due soon. */
  async scheduled(_event: { cron: string; scheduledTime: number }, env: Env): Promise<void> {
    await hubFor(env).sendRenewalReminders();
  },
};

/** Private calls for the smeLab apps, reached only through a service binding. */
export class SmeLabAccounts extends WorkerEntrypoint<Env> {
  redeem(code: string, app: AppId, redirectUri: string) {
    return hubFor(this.env).redeem(code, app, redirectUri);
  }
  productsOf(accountId: string) {
    return hubFor(this.env).productsOf(accountId);
  }
  untungLabCodeOf(accountId: string) {
    return hubFor(this.env).untungLabCodeOf(accountId);
  }
  startEmailCode(email: string, lang: 'ms' | 'en', ip: string) {
    return hubFor(this.env).startEmailCode(email, lang, ip);
  }
  verifyEmailCode(email: string, code: string) {
    return hubFor(this.env).verifyEmailCode(email, code);
  }
}
