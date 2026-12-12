/**
 * Meta (Facebook) ads measurement for the smeLab sales page (A-17). Both parts are off until a Pixel ID is set.
 *  - The browser Pixel: loaded from /hub.js, never inline (the page CSP allows only Meta's fbevents.js).
 *  - The Conversions API: one server-side Purchase per paid order, sent by the call that marked it paid, with the
 *    order id as event_id so Meta counts it once together with the browser's Purchase. Needs the META_CAPI_TOKEN secret.
 */
import type { Order } from './ports';

export const PIXEL_ID_RE = /^\d{8,20}$/;
const GRAPH = 'https://graph.facebook.com/v21.0';

/** What the buyer's browser sent at checkout, kept on the order for the Conversions API. */
export interface AdContext {
  fbp?: string;
  fbc?: string;
  ua?: string;
  ip?: string;
}

const COOKIE_RE = /^fb\.\d\.\d{10,13}\.[A-Za-z0-9_.-]{1,200}$/;

export function adContextFrom(cookie: (name: string) => string | null, ua: string | null, ip: string | null): AdContext {
  const out: AdContext = {};
  const fbp = cookie('_fbp');
  const fbc = cookie('_fbc');
  if (fbp && COOKIE_RE.test(fbp)) out.fbp = fbp;
  if (fbc && COOKIE_RE.test(fbc)) out.fbc = fbc;
  if (ua) out.ua = ua.slice(0, 400);
  if (ip && /^[0-9a-fA-F:.]{3,45}$/.test(ip)) out.ip = ip;
  return out;
}

export function parseAdContext(raw: string | null | undefined): AdContext {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    const s = (k: string) => (typeof v[k] === 'string' ? (v[k] as string) : undefined);
    return { fbp: s('fbp'), fbc: s('fbc'), ua: s('ua'), ip: s('ip') };
  } catch {
    return {};
  }
}

/** The Pixel's standard loader, the PageView, and nothing else; page events live in HUB_JS. */
export function pixelLoader(pixelId: string): string {
  if (!PIXEL_ID_RE.test(pixelId)) return '';
  return `!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');
fbq('init','${pixelId}');fbq('track','PageView');
`;
}

async function sha256(s: string): Promise<string> {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(h)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** Malaysian numbers as Meta wants them: digits only, with the 60 country code. */
export function normalisePhone(phone: string): string {
  const d = phone.replace(/\D/g, '');
  return d.startsWith('60') ? d : d.startsWith('0') ? `6${d}` : `60${d}`;
}

export interface MetaConversions {
  purchase(order: Order, sourceUrl: string): Promise<void>;
}

export function createMetaConversions(o: { pixelId: string; accessToken: string; fetch?: typeof fetch }): MetaConversions {
  const doFetch = o.fetch ?? fetch;
  return {
    async purchase(order, sourceUrl) {
      const ctx = parseAdContext(order.adContext);
      const user_data: Record<string, unknown> = {
        em: [await sha256(order.email.trim().toLowerCase())],
        ph: [await sha256(normalisePhone(order.phone))],
        external_id: [await sha256(order.accountId)],
        country: [await sha256('my')],
      };
      if (ctx.fbp) user_data.fbp = ctx.fbp;
      if (ctx.fbc) user_data.fbc = ctx.fbc;
      if (ctx.ua) user_data.client_user_agent = ctx.ua;
      if (ctx.ip) user_data.client_ip_address = ctx.ip;
      const event = {
        event_name: 'Purchase',
        event_time: Math.floor(Date.parse(order.paidAt ?? order.createdAt) / 1000),
        event_id: order.id,
        action_source: 'website',
        event_source_url: sourceUrl,
        user_data,
        custom_data: { currency: 'MYR', value: order.amountSen / 100, content_ids: [order.item], content_type: 'product' },
      };
      const r = await doFetch(`${GRAPH}/${o.pixelId}/events?access_token=${encodeURIComponent(o.accessToken)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: [event] }),
      });
      if (!r.ok) throw new Error(`Meta Conversions API ${r.status}: ${(await r.text()).slice(0, 300)}`);
    },
  };
}
