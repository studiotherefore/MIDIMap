import { fileURLToPath } from 'node:url';
// The flat photos layer in the editor (experiment 5's "anchored"): found near layer A's
// 360° photo, drawn inside the picture, the keys, MIDI, the output window, takes and projects.
// Real Mapillary, fake MiniLab, fake sync service.
import { createRequire } from 'node:module';
const require = createRequire(new URL('../../package.json', import.meta.url));
const { chromium } = require('playwright');
const OUT = fileURLToPath(new URL('./output/', import.meta.url)); // git-ignored
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', args: ['--mute-audio'] });
const ctx = await browser.newContext({ viewport: { width: 1512, height: 900 } });
// Never the real online stores.
await ctx.route(/\/api\/(projects|presets|midi)/, (r) => r.fulfill({ json: { presets: {}, projects: {}, profiles: {}, updated: {} } }));
await ctx.addInitScript(() => {
  const inp = { id: 'm', name: 'Minilab3 MIDI', state: 'connected', onmidimessage: null };
  navigator.requestMIDIAccess = async () => ({ inputs: new Map([['m', inp]]), onstatechange: null });
  window.__midi = (...b) => inp.onmidimessage({ data: new Uint8Array(b), timeStamp: performance.now() });
  try { localStorage.setItem('midimap.editor.perform.v1', ''); } catch {}
});
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${detail !== '' ? `  (${detail})` : ''}`); };
const ev = (f, a) => page.evaluate(f, a);
const key = (k) => page.keyboard.press(k);
const wait = (ms) => page.waitForTimeout(ms);
const F = () => ev(() => window.blend.S.flat);
// The picture's middle, from a screenshot (the editor's canvas isn't kept for reading back).
const shot = () => page.screenshot({ clip: { x: 560, y: 120, width: 400, height: 260 } });

await page.goto('http://localhost:8000/editor/');
await page.waitForFunction(() => window.blend?.S.runA?.length && window.blend.renderer.layers.a.has, null, { timeout: 90000 });
await page.waitForFunction(() => /buffered (\d+)/.test(document.querySelector('#hud-buffer')?.textContent) && +RegExp.$1 >= 10, null, { timeout: 90000 }).catch(() => {});
await page.click('#view', { position: { x: 300, y: 200 } });
check('off at first: the section says what it is and that N turns it on', !(await F()).on && await page.isVisible('#flat-off-note') && await page.isHidden('#flat-body'));

// 1. N: on. Flat photos found around here, the first few faded in and drawn.
await key('n');
await page.waitForFunction(() => window.blend.flats.wanted.length && window.blend.flats.showing && [...window.blend.flats.fades.values()].some((e) => e.a === 1), null, { timeout: 60000 }).catch(() => {});
const on = await ev(() => ({ on: window.blend.S.flat.on, area: window.blend.flats.area, wanted: window.blend.flats.wanted.length, showing: window.blend.flats.showing, drawn: window.blend.renderer.flats.filter((f) => f.cam && f.weight > 0).length, facts: document.querySelector('#flat-facts').textContent }));
check('N: on; flat photos found near the 360° photo and drawn', on.on && on.area > 0 && on.drawn >= 1 && on.drawn <= 3, `${on.area} within 60 m; ${on.drawn} drawn; "${on.facts}"`);

// They change the picture: mix 1 against mix 0 (paused, so nothing else moves).
await ev(() => { window.blend.S.flat.fade = 0; window.blend.S.flat.feather = 0; });
await page.click('#flat-scale [data-x="2"]');
await ev(() => { window.blend.S.flat.mix = 1; }); await wait(400); const withF = await shot();
await ev(() => { window.blend.S.flat.mix = 0; }); await wait(400); const without = await shot();
await wait(300); const without2 = await shot();
check('they change the picture (and nothing else does, paused)', !withF.equals(without) && without.equals(without2));
await ev(() => { Object.assign(window.blend.S.flat, { mix: 0.7, fade: 0.8, feather: 0.08 }); });
await page.screenshot({ path: `${OUT}flats-on.png` });

// 2. The keys.
await key('j'); await key('j');
let f = await F();
check('J: more at once (3 → 5)', f.count === 5 && (await page.getAttribute('#flat-count [data-n="5"]', 'class'))?.includes('on'));
for (let i = 0; i < 6; i++) await key('j');
check('J stops at 6', (await F()).count === 6);
await key('Shift+J'); await key('Shift+J'); await key('Shift+J');
check('Shift+J: fewer', (await F()).count === 3);
await key('e');
check('E: bigger (2× → 3×)', (await F()).scale === 3);
await key('Shift+E'); await key('Shift+E'); await key('Shift+E');
check('Shift+E: smaller (→ real size)', (await F()).scale === 1);
await key('Shift+N'); await wait(300);
const newest = await ev(() => { const w = window.blend.flats.wanted.map((d) => new Date(d.captured_at).getTime()); return { order: window.blend.S.flat.order, sorted: w.every((t, i) => !i || t <= w[i - 1]), years: w.map((t) => new Date(t).getFullYear()) }; });
check('Shift+N: newest first', newest.order === 'newest' && newest.sorted, newest.years.join(' '));
await key('Shift+N'); await key('Shift+N');
check('Shift+N round to nearest', (await F()).order === 'nearest');
await key('y'); await wait(300);
const yr = await ev(() => ({ year: window.blend.S.flat.year, ys: window.blend.flats.wanted.map((d) => new Date(d.captured_at).getFullYear()) }));
check('Y: one year; every photo chosen is from it', yr.year > 2000 && yr.ys.every((y) => y === yr.year) && (await page.getAttribute(`#flat-year [data-y="${yr.year}"]`, 'class'))?.includes('on'), `${yr.year}: ${yr.ys.join(' ')}`);
await key('Shift+Y'); await wait(200);
check('Shift+Y: back to any year', (await F()).year === 0);
await key('x'); await wait(300);
const kd = await ev(() => ({ kind: window.blend.S.flat.kind, n: window.blend.flats.wanted.length }));
check('X: one kind of camera', kd.kind !== 'any', `${kd.kind}: ${kd.n} chosen`);
await key('Shift+X');
check('Shift+X: back to any camera', (await F()).kind === 'any');
await key('a'); await key('a');
check('A: older photos → sepia', (await F()).age === 'sepia');
await key('Shift+A');
check('Shift+A: fully at 20 years', (await F()).ageSpan === 20);
await key('a'); await key('a');
check('A round to as is', (await F()).age === 'off');

// 3. Their look (the panorama untouched) and the mouse.
await page.click('#flat-modes button:nth-child(2)');
await ev(() => { const el = document.querySelector('#flat-saturation'); el.value = 0; el.dispatchEvent(new Event('input')); });
await wait(200); // the renderer takes it on the next frame
const lk = await ev(() => ({ blend: window.blend.S.flat.blend, sat: window.blend.S.flat.look.saturation, drawn: window.blend.renderer.flatLook?.look.saturation, fx: window.blend.look.saturation }));
check('their look: blend screen, saturation 0, given to the renderer; the effects untouched', lk.blend === 1 && lk.sat === 0 && lk.drawn === 0 && lk.fx === 1, JSON.stringify(lk));
await page.click('#flat-look-reset');
check('reset look', (await F()).look.saturation === 1);
await page.click('#flat-modes button:nth-child(1)');

// 4. MIDI: every setting is learnable; a learned knob moves the mix.
const ids = await ev(() => [...window.blend.controls.keys()].filter((k) => k.startsWith('flat.')));
check('MIDI: the flat photos controls are learnable', ['flat.on', 'flat.mix', 'flat.count', 'flat.scale', 'flat.age', 'flat.look.tint'].every((k) => ids.includes(k)), `${ids.length} controls`);
await key('m');
await page.click('#flat-mix');
await ev(() => window.__midi(0xb0, 99, 0));
await key('m');
await ev(() => window.__midi(0xb0, 99, 127));
await wait(200);
check('learn a knob on the mix, turn it: mix 1', (await F()).mix === 1, `mix ${(await F()).mix}`);
await ev(() => window.__midi(0xb0, 99, 89));
await ev(() => { window.blend.S.flat.mix = 0.7; });

// 5. The output window shows the same flat photos.
const out = await ctx.newPage();
out.on('pageerror', (e) => errors.push(`output: ${e.message}`));
await out.goto('http://localhost:8000/editor/?output');
await out.waitForFunction(() => window.blend?.S.runA?.length && window.blend.flats.showing, null, { timeout: 90000 }).catch(() => {});
await wait(1500);
const ed = await ev(() => window.blend.flats.wanted.slice(0, window.blend.S.flat.count).map((d) => d.id).join(','));
const o = await out.evaluate(() => ({ ids: window.blend.flats.wanted.map((d) => d.id).join(','), on: window.blend.S.flat.on, drawn: window.blend.renderer.flats.filter((f) => f.cam && f.weight > 0).length }));
check('output window: the same flat photos, drawn', o.on && o.ids === ed && o.drawn >= 1, `${o.drawn} drawn`);
await key('n'); await wait(1500);
check('N off in the editor: the output lets them go too', (await out.evaluate(() => window.blend.S.flat.on)) === false && (await out.evaluate(() => window.blend.flats.wanted.length)) === 0);
await out.close();
await key('n');

// 6. Takes: a "flat photos" lane; playback puts the layer back as it was.
await key('b'); // lock to the tempo (120)
await key('q');
await wait(1500); await key('n');            // off
await wait(1500); await key('n');            // on again
await wait(1000); await key('e');            // bigger
await wait(1000);
await key('q');
const tk = await ev(() => ({ lanes: [...window.blend.take.prep.lanes.keys()], end: window.blend.take.prep.states.at(-1)['flat.scale'] }));
check('a take has a "flat photos" lane', tk.lanes.includes('flats'), tk.lanes.join(' '));
const lnames = await ev(() => [...document.querySelectorAll('#lanes .lname')].map((e) => e.textContent));
check('the lane label', lnames.includes('flat photos'), lnames.join(', '));
await ev(() => { window.blend.S.flat.scale = 4; window.blend.S.flat.on = true; });
const seen = [];
await key('w');
for (let i = 0; i < 24; i++) { await wait(250); seen.push(await ev(() => `${window.blend.S.flat.on ? 'on' : 'off'}:${window.blend.S.flat.scale}`)); }
await key('w');
check('W: playback turns them off, on, then bigger, as recorded', seen.some((s) => s.startsWith('off')) && seen.at(-1).startsWith('on') && seen.includes(`on:${tk.end}`), [...new Set(seen)].join(' → '));

// 7. Projects keep the layer.
await ev(() => { window.blend.S.flat.count = 2; window.blend.S.flat.age = 'both'; });
const cap = await ev(() => window.blend.captureProject('flat test'));
check('a project keeps the layer', cap.flats?.on === true && cap.flats.count === 2 && cap.flats.age === 'both' && cap.flats.look?.saturation === 1);
await ev((p) => window.blend.applySettings({ ...p, flats: { ...p.flats, on: false, count: 5, look: { saturation: 0.4 } } }), cap);
const ap = await F();
check('opening one puts it back (old projects: the defaults)', !ap.on && ap.count === 5 && ap.look.saturation === 0.4 && ap.look.brightness === 1 && await page.isHidden('#flat-body'));
await ev(() => window.blend.applySettings({ places: null }));
check('a project without flat photos: off, defaults', !(await F()).on && (await F()).count === 3);

// 8. The keys tab lists the new keys.
const keysText = await ev(() => document.querySelector('[data-tab-panel="keys"]').textContent);
check('keys tab: N, J, E, Y · X, A', ['N · Shift+N', 'J · Shift+J', 'E · Shift+E', 'Y · X', 'A · Shift+A'].every((k) => keysText.includes(k)));
check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close();
const failed = results.filter((r) => !r).length;
console.log(failed ? `\n${failed} of ${results.length} flat photos checks failed` : `\nall ${results.length} flat photos checks passed`);
process.exit(failed ? 1 : 0);
