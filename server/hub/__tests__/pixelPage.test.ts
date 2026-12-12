// @vitest-environment node
import { describe, expect, it } from 'vitest';
// @ts-ignore jsdom ships no type declarations here
import { JSDOM } from 'jsdom';
import { makeHub } from './world';

async function run(html: string, js: string, url: string, fetchImpl?: any) {
  const dom = new JSDOM(html, { url, runScripts: 'outside-only' });
  const w = dom.window as any;
  const calls: any[] = [];
  w.fbq = (...a: any[]) => { if (a[0] !== 'init' && a[1] !== 'PageView') calls.push(a); };
  if (fetchImpl) w.fetch = fetchImpl;
  w.eval(js);
  await new Promise((r) => setTimeout(r, 10)); // jsdom fires DOMContentLoaded by itself
  return { w, calls };
}

/** A-17: the page script's Pixel events, run in a browser DOM with Meta's fbq recorded. */
describe('page script with a Pixel', () => {
  it('fires the events', async () => {
    const h = await makeHub({ metaPixelId: '123456789012345' });
    const js = (await h.call('GET', '/hub.js')).body as string;
    const sales = await run((await h.call('GET', '/')).body, js, 'https://smelab.untunglab.space/');
    expect(sales.calls[0]).toEqual(['track', 'ViewContent', { content_name: 'smeLab', content_category: 'sales_page' }]);
    sales.w.document.querySelector('a[data-try="untunglab"]').dispatchEvent(new sales.w.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    expect(sales.calls[1]).toEqual(['trackCustom', 'MulaPercuma', { app: 'untunglab' }]);

    await h.signIn();
    const co = await run((await h.call('GET', '/beli?item=untunglab')).body, js, 'https://smelab.untunglab.space/beli?item=untunglab');
    expect(co.calls[0]).toEqual(['track', 'InitiateCheckout', { value: 39, currency: 'MYR', content_ids: ['untunglab'], content_type: 'product' }]);

    const id = 'b'.repeat(32);
    const f = async () => ({ json: async () => ({ status: 'paid', item: 'untunglab', amountSen: 3900, ulCode: 'UL-X' }) });
    const done = await run((await h.call('GET', `/beli/selesai?order=${id}`)).body, js, `https://smelab.untunglab.space/beli/selesai?order=${id}`, f);
    await new Promise((r) => setTimeout(r, 20));
    expect(done.calls).toEqual([['track', 'Purchase', { value: 39, currency: 'MYR', content_ids: ['untunglab'], content_type: 'product' }, { eventID: id }]]);
    expect(done.w.document.getElementById('dh').textContent).toContain('Terima kasih');
    // reload: no second Purchase
    done.calls.length = 0;
    done.w.document.dispatchEvent(new done.w.Event('DOMContentLoaded'));
    await new Promise((r) => setTimeout(r, 20));
    expect(done.calls).toEqual([]);
  });
});
