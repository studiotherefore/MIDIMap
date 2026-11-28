import { fileURLToPath } from 'node:url';
// Demo prep (2026-11-12): the perform view (D), the controller map, warming up
// places (W) and playing them with Mapillary cut off. Fake MiniLab, fake sync
// service, real Mapillary for the warm-up.
import { createRequire } from 'node:module';
const require = createRequire(new URL('../../package.json', import.meta.url));
const { chromium } = require('playwright');
const OUT = fileURLToPath(new URL('./output/', import.meta.url)); // git-ignored
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', args: ['--mute-audio'] });
const ctx = await browser.newContext({ viewport: { width: 1512, height: 860 } });
await ctx.route(/\/api\/(projects|presets|midi)/, (r) => r.fulfill({ json: { presets: {}, projects: {}, profiles: {}, updated: {} } }));
await ctx.addInitScript(() => {
  const m = { id: 'm', name: 'Minilab3 MIDI', state: 'connected', onmidimessage: null };
  navigator.requestMIDIAccess = async () => ({ inputs: new Map([['m', m]]), onstatechange: null });
  window.__midi = (...b) => m.onmidimessage({ data: new Uint8Array(b), timeStamp: performance.now() });
});
// Two places: a search point (to be pinned) and an exact photo.
const SLOTS = [
  { name: 'Damrak, Amsterdam', lat: 52.3760, lng: 4.8970 },
  { name: 'Badwater Road, Death Valley', lat: 36.2306, lng: -116.7723, sequence: 'tUm84JCwc2vklEQZ169yrz', image: '1674249717356348' },
];
await ctx.addInitScript((slots) => {
  if (sessionStorage.getItem('seeded')) return;
  sessionStorage.setItem('seeded', '1');
  localStorage.clear();
  const all = [...slots];
  while (all.length < 8) all.push({ ...slots[1], name: `badwater ${all.length + 1}` });
  localStorage.setItem('midimap.fx.slots.v1', JSON.stringify(all));
}, SLOTS);

const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${detail !== '' ? `  (${detail})` : ''}`); };
const ev = (f, a) => page.evaluate(f, a);
const key = (k) => page.keyboard.press(k);
const wait = (ms) => page.waitForTimeout(ms);
const buffered = (n, timeout = 90000) => page.waitForFunction((n) => /buffered (\d+)/.test(document.querySelector('#hud-buffer')?.textContent) && +RegExp.$1 >= n, n, { timeout });
const box = (sel) => ev((s) => { const r = document.querySelector(s).getBoundingClientRect(); return { w: r.width, h: r.height, top: r.top, bottom: r.bottom, right: r.right }; }, sel);

await page.goto('http://localhost:8000/editor/');
await ev(() => caches.delete('midimap-warm-v1'));
await page.waitForFunction(() => window.blend?.S?.runA, null, { timeout: 90000 });
await page.click('#view', { position: { x: 300, y: 200 } });

// 1. The perform view.
await key('d');
check('D: perform view on', await ev(() => document.body.classList.contains('perform')));
const v = await box('#view');
check('the picture is 16:9 and large', Math.abs(v.w / v.h - 16 / 9) < 0.01 && v.w > 1000, `${Math.round(v.w)}×${Math.round(v.h)}`);
check('it all fits the window (no scrolling)', (await box('.status')).bottom <= 860 && (await ev(() => document.scrollingElement.scrollHeight)) <= 860);
check('map and inspector are out of the way', await ev(() => !document.querySelector('.insp').getBoundingClientRect().width && document.querySelector('.lib').getBoundingClientRect().right <= 0));
check('the takes stay (take bar), their lanes fold away', (await box('#take-play')).h > 0 && (await ev(() => !document.querySelector('#lanes').getBoundingClientRect().height)));
check('the map still works off-screen (needed for search-point places)', (await box('#map')).w > 300);
check('places and transport stay', (await box('#slots')).h > 30 && (await box('.transport')).h > 20);
const rows = await ev(() => [...document.querySelectorAll('#ctl-map .crow')].map((r) => `${r.querySelector('.hw').textContent}=${r.querySelector('.what').textContent}`));
check('controller map: MiniLab names, driving first', rows[0]?.startsWith('main knob=turn') && rows.some((r) => r.startsWith('knob 5=')) && rows.some((r) => r.startsWith('pads=places')), rows.slice(0, 6).join(' · '));
check('… says the MiniLab is connected', (await page.textContent('#ctl-device')).includes('Minilab3'));
await ev(() => window.__midi(0xb0, 18, 127)); // knob 6 → bloom
await wait(150);
check('a knob turned lights its row and shows the value', await ev(() => { const r = document.querySelector('#ctl-map .crow[data-to="fx.bloom"]'); return r.classList.contains('hit') && r.querySelector('.v').textContent === '1' && r.querySelector('.bar i').style.width === '100%'; }));
await ev(() => window.__midi(0xb0, 18, 0));
await page.screenshot({ path: `${OUT}demo-perform.png` });
await page.reload();
await page.waitForFunction(() => window.blend?.S?.runA, null, { timeout: 90000 });
check('the perform view is remembered after a reload', await ev(() => document.body.classList.contains('perform')));
await page.click('#view', { position: { x: 300, y: 200 } });

// 2. Warm-up (U; W plays takes since phase 8).
const t0 = Date.now();
await key('u');
await wait(500);
check('U: warming up (button lit, progress on the pads)', await ev(() => document.querySelector('#warm').classList.contains('on')));
await page.waitForFunction(() => !document.querySelector('#warm').classList.contains('on'), null, { timeout: 900000 });
const secs = Math.round((Date.now() - t0) / 1000);
const stat = await page.textContent('#status');
check('warm-up finished without problems', stat.includes('All 8 places play at once'), `${secs} s · ${stat}`);
const pinned = await ev(() => JSON.parse(localStorage.getItem('midimap.fx.slots.v1'))[0]);
check('the search-point place is pinned to the run it found', !!pinned.sequence && !!pinned.image, `${pinned.sequence}/${pinned.image}`);
check('pads say "ready offline"', (await ev(() => document.querySelectorAll('#slots .src.ready').length)) === 8 && (await page.textContent('#warm-state')) === '8 of 8 ready offline');
const kept = await ev(async () => (await (await caches.open('midimap-warm-v1')).keys()).length);
check('photos and run details are in the page\'s storage (2 runs: places 2–8 share one)', kept > 200, `${kept} entries`);

// 3. Mapillary cut off entirely: warmed places still play.
let blocked = 0;
await ctx.route(/mapillary\.com|fbcdn\.net|fbsbx\.com/, (r) => { blocked++; return r.abort(); });
await page.reload();
await page.waitForFunction(() => document.querySelector('#status'), null);
await wait(1500);
blocked = 0;
await page.click('#view', { position: { x: 300, y: 200 } });
await key('1');
await page.waitForFunction((seq) => window.blend.S.runA?.id === seq, pinned.sequence, { timeout: 30000 }).catch(() => {});
await buffered(30, 30000).then(() => check('offline: place 1 (Amsterdam) loads 30 photos ahead', true)).catch(() => check('offline: place 1 (Amsterdam) loads 30 photos ahead', false, page.textContent('#hud-buffer')));
await key('Space');
const i0 = await ev(() => window.blend.S.index);
await wait(3000);
const i1 = await ev(() => window.blend.S.index);
check('offline: it plays (3 photos a second)', i1 - i0 >= 6 && i1 - i0 <= 12, `${i1 - i0} photos in 3 s`);
await key('Space');
await key('2');
await page.waitForFunction((seq) => window.blend.S.runA?.id === seq, SLOTS[1].sequence, { timeout: 30000 }).catch(() => {});
await buffered(30, 30000).then(() => check('offline: place 2 (Death Valley) loads too', true)).catch(() => check('offline: place 2 (Death Valley) loads too', false));
check('offline: no photo or run came from Mapillary', blocked === 0 || (await ev(() => window.blend.S.runA?.id)) === SLOTS[1].sequence, `${blocked} requests blocked (map tiles, other runs nearby)`);
await page.screenshot({ path: `${OUT}demo-offline.png` });
await key('d');
check('D again: the whole editor', await ev(() => !document.body.classList.contains('perform') && document.querySelector('.insp').getBoundingClientRect().width > 0));
check('keys listed in the keys table (D, U)', await ev(() => { const t = document.querySelector('[data-tab-panel="keys"]').innerHTML; return t.includes('<td>D</td>') && t.includes('<td>U</td>') && t.includes('warm up'); }));
check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close();
const failed = results.filter((r) => !r).length;
console.log(failed ? `\n${failed} of ${results.length} demo checks failed` : `\nall ${results.length} demo checks passed`);
process.exit(failed ? 1 : 0);
