import { fileURLToPath } from 'node:url';
// Demo prep in the Mac app (by hand: quit the running app first, one instance only).
// Opens the "demo" project, the perform view (D), warms up the places (W) in the
// app's own storage, then blocks Mapillary and goes through all 8 pads, checking
// the editor and the Syphon output both play them. Leaves the app's storage
// ready for the demo (project open, perform view, places warmed).
import { createRequire } from 'node:module';
const require = createRequire(new URL('../../package.json', import.meta.url));
const { _electron: electron } = require('playwright');
const APPDIR = fileURLToPath(new URL('../../app', import.meta.url)).replace(/\/$/, '');
const OUT = fileURLToPath(new URL('./output/', import.meta.url));
const app = await electron.launch({ executablePath: `${APPDIR}/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron`, args: [APPDIR], cwd: APPDIR });
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${detail !== '' ? `  (${detail})` : ''}`); };
const findEditor = async () => { for (let i = 0; i < 60; i++) { const w = app.windows().find((x) => x.url().endsWith('/editor/')); if (w) return w; await new Promise((r) => setTimeout(r, 500)); } throw new Error('no editor window'); };
const page = await findEditor();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.waitForFunction(() => window.blend?.S.runA, null, { timeout: 90000 });
const ev = (f, a) => page.evaluate(f, a);
const output = () => app.windows().find((w) => w.url().includes('?output&app'));

// The demo project.
await page.click('#project-btn');
await page.waitForFunction(() => [...document.querySelectorAll('#project-list li .n')].some((n) => n.textContent === 'demo'), null, { timeout: 30000 });
// Unsaved changes in the app are kept (saved as "before demo"), never discarded.
if ((await page.textContent('#project-state')).includes('not saved') && (await page.textContent('#project-name')) !== 'demo') {
  console.log(`      the app had unsaved changes to "${await page.textContent('#project-name')}": saving them as "before demo"`);
  await page.fill('#project-name-input', 'before demo');
  await page.click('#project-save-as');
  await page.waitForFunction(() => document.querySelector('#project-name').textContent === 'before demo', null, { timeout: 30000 });
  if (await ev(() => document.querySelector('#project-menu').hidden)) await page.click('#project-btn');
}
page.on('dialog', (d) => { console.log(`      dialog: ${d.message()} (dismissed)`); d.dismiss(); });
await ev(() => [...document.querySelectorAll('#project-list li .n')].find((n) => n.textContent === 'demo').closest('li').click());
await page.waitForFunction(() => document.querySelector('#project-name').textContent === 'demo', null, { timeout: 30000 });
await page.keyboard.press('Escape');
const slots = await ev(() => JSON.parse(localStorage.getItem('midimap.fx.slots.v1')));
check('the demo project is open, 8 pinned places', slots.length === 8 && slots.every((s) => s.sequence), slots.map((s) => s.name.split(',')[0]).join(' · '));
await page.click('#view', { position: { x: 300, y: 200 } });
if (!(await ev(() => document.body.classList.contains('perform')))) await page.keyboard.press('d');
check('perform view', await ev(() => document.body.classList.contains('perform')));

// Warm up in the app's own storage.
const t0 = Date.now();
await page.keyboard.press('u'); // warm up (U since phase 8)
await page.waitForTimeout(500);
await page.waitForFunction(() => !document.querySelector('#warm').classList.contains('on'), null, { timeout: 1200000 });
check('warm-up in the app', (await page.textContent('#status')).includes('All 8 places'), `${Math.round((Date.now() - t0) / 1000)} s · ${await page.textContent('#status')}`);
check('all 8 pads ready offline', (await page.textContent('#warm-state')) === '8 of 8 ready offline');

// Mapillary blocked for the whole app: every pad still plays, in the editor and the Syphon output.
await app.evaluate(({ session }) => session.defaultSession.webRequest.onBeforeRequest({ urls: ['*://*.mapillary.com/*', '*://*.fbcdn.net/*', '*://*.fbsbx.com/*'] }, (d, cb) => cb({ cancel: true })));
for (let n = 1; n <= 8; n++) {
  const t = Date.now();
  await page.keyboard.press(String(n));
  const ok = await page.waitForFunction((seq) => window.blend.S.runA?.id === seq && /buffered (\d+)/.test(document.querySelector('#hud-buffer')?.textContent) && +RegExp.$1 >= 20, slots[n - 1].sequence, { timeout: 20000 }).then(() => true).catch(() => false);
  const ms = Date.now() - t;
  const out = output();
  const follows = out ? await out.waitForFunction((seq) => window.blend.S.runA?.id === seq, slots[n - 1].sequence, { timeout: 20000 }).then(() => true).catch(() => false) : false;
  check(`offline: pad ${n} (${slots[n - 1].name.split(',')[0]}) plays at once, Syphon output follows`, ok && follows, `${ms} ms`);
}
await app.evaluate(({ session }) => session.defaultSession.webRequest.onBeforeRequest(null));
await page.keyboard.press('1');
await page.waitForTimeout(3000);
await page.screenshot({ path: `${OUT}appdemo.png` });
check('no page errors', errors.length === 0, errors.join(' | '));
await app.close();
const failed = results.filter((r) => !r).length;
console.log(failed ? `\n${failed} of ${results.length} app demo checks failed` : `\nall ${results.length} app demo checks passed`);
process.exit(failed ? 1 : 0);
