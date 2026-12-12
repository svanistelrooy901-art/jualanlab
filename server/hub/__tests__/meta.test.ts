/** A-17: Meta Pixel and Conversions API on the smeLab sales page. Off until a Pixel ID is set. */
import { describe, expect, it } from 'vitest';
import { createMetaConversions, normalisePhone, parseAdContext, pixelLoader } from '../core/meta';
import type { Order } from '../core/ports';
import { makeHub } from './world';

const PIXEL = '123456789012345';

describe('Meta Pixel (A-17)', () => {
  it('off by default: no Pixel in the script and no Meta address in the page CSP', async () => {
    const w = await makeHub();
    const js = (await w.call('GET', '/hub.js')).body as string;
    expect(js).not.toContain('fbevents.js');
    const csp = (await w.call('GET', '/')).headers.get('content-security-policy')!;
    expect(csp).not.toContain('facebook');
  });

  it('a malformed Pixel ID is ignored', async () => {
    const w = await makeHub({ metaPixelId: "12345');alert(1);//" });
    expect((await w.call('GET', '/hub.js')).body).not.toContain('fbevents.js');
    expect((await w.call('GET', '/')).headers.get('content-security-policy')).not.toContain('facebook');
  });

  it('on: the script loads the Pixel with a PageView, and every page allows only Meta’s script and endpoint', async () => {
    const w = await makeHub({ metaPixelId: PIXEL });
    const js = (await w.call('GET', '/hub.js')).body as string;
    expect(js.startsWith('!function(f,b,e,v,n,t,s)')).toBe(true);
    expect(js).toContain(`fbq('init','${PIXEL}');fbq('track','PageView');`);
    for (const path of ['/', '/masuk', '/privasi', '/beli/selesai?order=x']) {
      const csp = (await w.call('GET', path)).headers.get('content-security-policy')!;
      expect(csp).toContain("script-src 'self' https://accounts.google.com/gsi/client https://connect.facebook.net;");
      expect(csp).toContain('connect-src \'self\' https://accounts.google.com/gsi/ https://www.facebook.com https://connect.facebook.net;');
    }
    // Events live in the page script: ViewContent, MulaPercuma, InitiateCheckout, Purchase (once, with the order id).
    for (const e of ["'ViewContent'", "'MulaPercuma'", "'InitiateCheckout'", "'Purchase'", 'eventID:b.dataset.order']) expect(js).toContain(e);
  });

  it('the pages carry what the events need: the sales page, the free links, and the checkout amount', async () => {
    const w = await makeHub({ metaPixelId: PIXEL });
    const sales = (await w.call('GET', '/')).body as string;
    expect(sales).toContain('data-page="sales"');
    expect(sales).toContain('data-try="untunglab"');
    await w.signIn();
    expect((await w.call('GET', '/beli?item=untunglab')).body).toContain('data-value="39.00"');
  });

  it('checkout keeps the buyer’s Meta cookies and browser on the order only while the Pixel is on', async () => {
    const off = await makeHub();
    await off.signIn();
    const o1 = await off.call('POST', '/api/checkout', { item: 'untunglab', name: 'Kak Ros', phone: '012-345 6789' });
    expect((await off.store.getOrder(o1.body.orderId))!.adContext).toBeNull();

    const sent: Order[] = [];
    const w = await makeHub({ metaPixelId: PIXEL }, { meta: { purchase: async (o) => void sent.push(o) } });
    await w.signIn();
    const c = await w.call('POST', '/api/checkout', { item: 'untunglab', name: 'Kak Ros', phone: '012-345 6789' }, {
      cookie: `${w.cookie}; _fbp=fb.1.1765500000000.123456789; _fbc=fb.1.1765500000000.IwAR0abc; _fbx=evil`,
      'user-agent': 'Mozilla/5.0 Test', 'cf-connecting-ip': '203.0.113.7',
    });
    expect(c.status).toBe(200);
    expect(parseAdContext((await w.store.getOrder(c.body.orderId))!.adContext)).toEqual({
      fbp: 'fb.1.1765500000000.123456789', fbc: 'fb.1.1765500000000.IwAR0abc', ua: 'Mozilla/5.0 Test', ip: '203.0.113.7',
    });
    // Paid: exactly one server-side Purchase, however many times the order is checked.
    w.pay(c.body.orderId);
    await w.call('GET', `/api/orders/${c.body.orderId}`);
    await w.call('GET', `/api/orders/${c.body.orderId}`);
    w.advance(120_000);
    await w.call('GET', `/api/orders/${c.body.orderId}`);
    expect(sent.map((o) => [o.id, o.amountSen, o.status])).toEqual([[c.body.orderId, 3900, 'paid']]);
  });

  it('Meta down: the buyer still gets the app and the receipt', async () => {
    const w = await makeHub({ metaPixelId: PIXEL }, { meta: { purchase: async () => { throw new Error('down'); } } });
    await w.signIn();
    const c = await w.call('POST', '/api/checkout', { item: 'untunglab', name: 'Kak Ros', phone: '012-345 6789' });
    w.pay(c.body.orderId);
    expect((await w.call('GET', `/api/orders/${c.body.orderId}`)).body).toMatchObject({ status: 'paid', ulCode: 'UL-NEW0-AAAA-BBBB' });
    expect(w.receipts).toHaveLength(1);
  });
});

describe('Conversions API request', () => {
  it('sends one Purchase in MYR with the order id, hashed email and phone, and the browser’s cookies', async () => {
    const calls: { url: string; body: any }[] = [];
    const meta = createMetaConversions({
      pixelId: PIXEL, accessToken: 'tok en',
      fetch: (async (url: string, init: RequestInit) => { calls.push({ url, body: JSON.parse(init.body as string) }); return new Response('{}'); }) as unknown as typeof fetch,
    });
    const order: Order = {
      id: 'a'.repeat(32), accountId: 'acc1', item: 'combo', priceKind: 'combo', amountSen: 7500, name: 'Kak Ros', phone: '012-3456789',
      email: ' Kak.Ros@Example.com ', status: 'paid', billCode: 'b', ulCode: null, createdAt: '2026-12-12T01:00:00.000Z', paidAt: '2026-12-12T01:02:03.000Z',
      receiptSentAt: null, adContext: JSON.stringify({ fbp: 'fb.1.1.2', fbc: 'fb.1.1.IwAR', ua: 'UA', ip: '203.0.113.7' }),
    };
    await meta.purchase(order, 'https://smelab.untunglab.space/beli/selesai');
    expect(calls[0]!.url).toBe(`https://graph.facebook.com/v21.0/${PIXEL}/events?access_token=tok%20en`);
    const e = calls[0]!.body.data[0];
    expect(e).toMatchObject({
      event_name: 'Purchase', event_id: order.id, event_time: Date.parse(order.paidAt!) / 1000, action_source: 'website',
      custom_data: { currency: 'MYR', value: 75, content_ids: ['combo'] },
    });
    // sha256('kak.ros@example.com') and sha256('60123456789')
    expect(e.user_data.em[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(e.user_data.ph[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(e)).not.toContain('Kak.Ros');
    expect(JSON.stringify(e)).not.toContain('3456789"');
    expect(e.user_data).toMatchObject({ fbp: 'fb.1.1.2', fbc: 'fb.1.1.IwAR', client_user_agent: 'UA', client_ip_address: '203.0.113.7' });
  });

  it('phone numbers get the 60 country code', () => {
    expect(normalisePhone('012-345 6789')).toBe('60123456789');
    expect(normalisePhone('+60123456789')).toBe('60123456789');
    expect(normalisePhone('60123456789')).toBe('60123456789');
  });

  it('the loader is empty for anything but digits', () => {
    expect(pixelLoader('')).toBe('');
    expect(pixelLoader('abc')).toBe('');
  });
});
