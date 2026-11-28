import { fileURLToPath } from 'node:url';
// Square menus (editor/menu.js) in place of the system's pop-up menus, and the window width:
// everything in the top bar fits on a laptop screen (the app opens at 1440 wide).
import { createRequire } from 'node:module';
const require = createRequire(new URL('../../package.json', import.meta.url));
const { chromium } = require('playwright');
const OUT = fileURLToPath(new URL('./output/', import.meta.url)); // git-ignored

const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: !process.env.HEADED, args: ['--mute-audio'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
// Never the real online stores.
await ctx.route(/\/api\/(projects|midi)/, (r) => r.fulfill({ json: { projects: {}, profiles: {}, updated: {} } }));
await ctx.route('**/api/presets**', (r) => r.fulfill({ json: r.request().method() === 'GET' ? { presets: {} } : { ok: true } }));
await ctx.addInitScript(() => {
  const inp = { id: 'm', name: 'Fake MiniLab', state: 'connected', onmidimessage: null };
  navigator.requestMIDIAccess = async () => ({ inputs: new Map([['m', inp]]), onstatechange: null });
  try { localStorage.setItem('midimap.editor.perform.v1', ''); } catch {}
});
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${detail !== '' ? `  (${detail})` : ''}`); };
const ev = (f, a) => page.evaluate(f, a);
const wait = (ms) => page.waitForTimeout(ms);
const btnOf = (id) => `${id} + button.sq-menu`;
const label = (id) => page.textContent(`${btnOf(id)} .sq-label`);

await page.goto('http://localhost:8000/editor/');
await page.waitForFunction(() => window.blend?.clock && document.querySelector('#slots .slot'));
await wait(1500);

// 1. No system pop-up menus left in the editor.
const native = await ev(() => [...document.querySelectorAll('select')].filter((s) => !s.classList.contains('sq-source')).map((s) => s.id));
check('no system pop-up menus left in the editor', native.length === 0, native.join(', ') || 'all four are square menus');
const looks = await ev(() => {
  const b = document.querySelector('#place-slot + button.sq-menu');
  const cs = getComputedStyle(b);
  return { radius: cs.borderRadius, bg: cs.backgroundColor };
});
check('the menu button is square and dark', looks.radius === '0px' && looks.bg !== 'rgb(255, 255, 255)', `${looks.radius}, ${looks.bg}`);

// 2. this place → pad (info tab): mouse.
await page.click('#insp-tabs [data-tab="info"]').catch(() => {});
await wait(300);
const before = await label('#place-slot');
await page.click(btnOf('#place-slot'));
const list = await ev(() => { const l = document.querySelector('.sq-list'); if (!l) return null; const cs = getComputedStyle(l); return { rows: l.children.length, radius: cs.borderRadius, bg: cs.backgroundColor, on: l.querySelector('.on')?.textContent }; });
check('click: a dark square list opens, the current one marked', !!list && list.rows === 8 && list.radius === '0px' && !!list.on, list ? `${list.rows} rows, ${list.bg}, marked "${list.on}"` : 'no list');
await page.screenshot({ path: `${OUT}menus-place.png` });
let changes = 0;
await ev(() => { window.__changes = 0; document.querySelector('#place-slot').addEventListener('change', () => window.__changes++); });
await page.click('.sq-list li:nth-child(6)');
const after = { value: await ev(() => document.querySelector('#place-slot').value), label: await label('#place-slot'), open: await ev(() => !!document.querySelector('.sq-list')) };
changes = await ev(() => window.__changes);
check('click a row: the value changes, the button says so, the list closes', after.value === '6' && after.label.startsWith('6 ·') && !after.open && changes === 1, `"${before}" → "${after.label}"`);

// 3. Keys: Enter opens, ↓ moves, Enter chooses; then the keys belong to the editor again.
await page.focus(btnOf('#place-slot'));
await page.keyboard.press('Enter');
await page.keyboard.press('ArrowDown');
await page.keyboard.press('Enter');
const k = await ev(() => ({ value: document.querySelector('#place-slot').value, focus: document.activeElement.tagName, open: !!document.querySelector('.sq-list') }));
check('keys: Enter, ↓, Enter chooses the next one', k.value === '7' && !k.open, `now ${k.value}`);
check('after choosing, the keys go back to the editor', k.focus === 'BODY', `focus on ${k.focus}`);
await page.click(btnOf('#place-slot'));
await page.keyboard.press('ArrowDown');
await page.keyboard.press('Escape');
check('Esc closes without changing', (await ev(() => document.querySelector('#place-slot').value)) === '7' && !(await ev(() => !!document.querySelector('.sq-list'))));

// 4. Space on a focused menu button still plays (it doesn't open the menu).
await page.focus(btnOf('#place-slot'));
const p0 = await ev(() => window.blend.S.playing);
await page.keyboard.press('Space'); await wait(200);
const p1 = await ev(() => window.blend.S.playing);
await page.keyboard.press('Space');
check('Space still plays and pauses', p1 !== p0 && !(await ev(() => !!document.querySelector('.sq-list'))));

// 5. Code that sets the value directly: the button follows.
await ev(() => { document.querySelector('#place-slot').value = '2'; });
check('the button follows a value set by the editor', (await label('#place-slot')).startsWith('2 ·'));

// 6. Inside a panel: the MIDI panel stays open while its profile menu is used.
await page.click('#midi-btn');
await wait(300);
await page.click(btnOf('#midi-profile'));
const prof = await ev(() => [...document.querySelectorAll('.sq-list li')].map((li) => li.textContent));
await page.click('.sq-list li:nth-child(1)');
check('midi panel: the profile menu works and the panel stays open', prof.length >= 1 && !(await page.isHidden('#midi-panel')), prof.join(', '));
await page.keyboard.press('Escape');

// 7. take ▾ → put on pad: the take menu stays open while the pad is chosen.
await page.click('#take-menu-btn');
await wait(200);
const tp = btnOf('#take-pad');
if (await page.isEnabled(tp)) {
  await page.click(tp);
  await page.click('.sq-list li:nth-child(3)');
  check('take menu: choosing a pad keeps the take menu open', !(await page.isHidden('#take-menu')) && (await ev(() => document.querySelector('#take-pad').value)) === '3');
} else check('take menu: the pad menu is there (no takes yet, so it waits)', true);
await page.keyboard.press('Escape');

// 8. The width: the top bar fits the window on a laptop (the app's 1440, the screen's 1470) and wider.
for (const w of [1440, 1470, 1512, 1728]) {
  await page.setViewportSize({ width: w, height: 900 });
  await wait(300);
  const f = await ev(() => {
    const t = document.querySelector('.topbar');
    const live = document.querySelector('#live').getBoundingClientRect();
    return { over: t.scrollWidth - t.clientWidth, page: document.documentElement.scrollWidth - innerWidth, live: Math.round(innerWidth - live.right) };
  });
  check(`${w} wide: the top bar fits, live fully on screen`, f.over <= 0 && f.page <= 0 && f.live >= 0, `${f.live} px to spare after live`);
}
await page.setViewportSize({ width: 1440, height: 900 });
await wait(300);
await page.screenshot({ path: `${OUT}menus-1440.png`, clip: { x: 0, y: 0, width: 1440, height: 50 } });

check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close();
const failed = results.filter((r) => !r).length;
console.log(failed ? `\n${failed} of ${results.length} menu checks failed` : `\nall ${results.length} menu checks passed`);
process.exit(failed ? 1 : 0);
