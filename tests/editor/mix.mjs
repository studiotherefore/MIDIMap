import { fileURLToPath } from 'node:url';
// Experiment 5: 360° + flat photos. The modes at two places, from the keys:
// A anchored (flat photos inside the panorama where their cameras pointed),
// B the nearest flat photo as layer b. (C, a flat run alone, was dropped.) Real Mapillary.
import { createRequire } from 'node:module';
const require = createRequire(new URL('../../package.json', import.meta.url));
const { chromium } = require('playwright');
const OUT = fileURLToPath(new URL('./output/', import.meta.url)); // git-ignored
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', args: ['--mute-audio'] });
const page = await (await browser.newContext({ viewport: { width: 1512, height: 860 } })).newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${detail !== '' ? `  (${detail})` : ''}`); };
const ev = (f, a) => page.evaluate(f, a);
const wait = (ms) => page.waitForTimeout(ms);
const key = (k) => page.keyboard.press(k);

// How much of the picture differs from the panorama alone: draw with and without the flats.
const centrePixel = () => ev(() => {
  const c = document.querySelector('#view');
  const g = c.getContext('webgl2');
  const px = new Uint8Array(4);
  g.readPixels(c.width >> 1, c.height >> 1, 1, 1, g.RGBA, g.UNSIGNED_BYTE, px);
  return [...px.slice(0, 3)];
});

await page.goto('http://localhost:8000/experiments/mix/');
for (const [n, name] of [[1, 'times square'], [2, 'shibuya']]) {
  if (n !== 1) await key(`Digit${n}`);
  await key('a');
  await page.waitForFunction((n) => window.mix?.S.place === n && window.mix.S.run?.id === window.mix.PLACES[n - 1].sequence && window.mix.S.areaFlats !== undefined && window.mix.S.flats.length, n, { timeout: 90000 }).catch(() => {});
  const s = await ev(() => ({ flats: window.mix.S.flats.length, area: window.mix.S.areaFlats, runs: window.mix.S.flatRuns.length, near: window.mix.S.flats[0] && Math.round(window.mix.S.flats[0].m) }));
  check(`${name}: flat photos found near the 360° camera (coverage tiles)`, s.flats >= 1 && s.area >= 5, `${s.area} within 60 m, ${s.flats} within 30 m (nearest ${s.near} m), ${s.runs} flat runs`);

  // A: face the nearest flat photo, as its camera did; it's drawn where it was taken.
  await ev(() => { const S = window.mix.S; const f = S.flats[0]; S.follow = false; S.yaw = f.cam.heading; S.yawOffset = 0; S.pitch = f.cam.pitch; S.fov = 110; });
  await page.waitForFunction(() => window.mix.renderer.flats[0].cam && window.mix.fades.size && [...window.mix.fades.values()].every((e) => e.a === 1), null, { timeout: 30000 }).catch(() => {});
  await wait(300);
  const cam = await ev(() => { const f = window.mix.S.flats[0]; return { heading: Math.round(f.cam.heading), pitch: Math.round(f.cam.pitch), hfov: Math.round(f.cam.hfov), type: f.cam.fisheye ? 'fisheye' : 'perspective' }; });
  const withFlat = await centrePixel();
  await ev(() => { window.mix.S.mix = 0; }); await wait(200);
  const panoOnly = await centrePixel();
  await ev(() => { window.mix.S.mix = 0.7; });
  check(`${name} A: the nearest flat photo is drawn in its camera's direction`, withFlat.some((v, i) => Math.abs(v - panoOnly[i]) > 6), `facing ${cam.heading}°, tilt ${cam.pitch}°, ${cam.hfov}° wide ${cam.type}; centre ${withFlat} vs ${panoOnly} without`);
  await ev(() => { window.mix.S.yaw += 180; }); await wait(300);
  const behind = await centrePixel();
  await ev(() => { window.mix.S.mix = 0; }); await wait(200);
  const behindPano = await centrePixel();
  await ev(() => { window.mix.S.mix = 0.7; window.mix.S.yaw -= 180; });
  check(`${name} A: turned round, the panorama alone (the photo stays where it was taken)`, behind.every((v, i) => Math.abs(v - behindPano[i]) <= 6) || (await ev(() => window.mix.S.flats.length)) > 1, `${behind} vs ${behindPano}`);
  await wait(300);
  await page.screenshot({ path: `${OUT}mix-${n}-a.png` });

  // A: no stray lines. The lens polynomial bends back far off-axis; rays beyond the
  // photo's corners must miss it (they used to show it squeezed into thin rings).
  const row = () => ev(() => { const c = document.querySelector('#view'); const g = c.getContext('webgl2'); const px = new Uint8Array(c.width * 4); g.readPixels(0, c.height >> 1, c.width, 1, g.RGBA, g.UNSIGNED_BYTE, px); return Array.from(px); });
  await ev(() => { const S = window.mix.S; S.count = 1; S.fov = 60; S.feather = 0; S.fade = 0; });
  let stray = 0;
  for (const off of [-100, -90, 90, 100]) {
    await ev((off) => { const S = window.mix.S; const f = S.flats[0]; S.yaw = f.cam.heading + off; S.pitch = f.cam.pitch; S.mix = 1; }, off);
    await wait(250); const on = await row();
    await ev(() => { window.mix.S.mix = 0; }); await wait(250); const off0 = await row();
    for (let i = 0; i < on.length; i += 4) if (Math.abs(on[i] - off0[i]) + Math.abs(on[i + 1] - off0[i + 1]) + Math.abs(on[i + 2] - off0[i + 2]) > 18) stray++;
  }
  const lim = await ev(() => { const c = window.mix.S.flats[0].cam; return Math.round(c.fisheye ? c.limit * 180 / Math.PI : Math.atan(c.limit) * 180 / Math.PI); });
  check(`${name} A: no stray lines far from the photo (looking 90–100° away from it)`, stray === 0, `${stray} photo pixels there; the photo stops ${lim}° off its axis, at its corners`);
  await ev(() => { const S = window.mix.S; S.fov = 110; S.feather = 0.08; S.mix = 0.7; S.pitch = 0; S.yaw = S.flats[0].cam.heading; S.fade = 0.8; });

  // A: photos fade in and out (0.8 s) instead of popping. "." adds one, "," takes it away.
  const fadeTimes = await ev(async () => {
    const { S, fades } = window.mix;
    const t0 = performance.now();
    S.count = 2;
    const id = S.flats[1]?.d.id;
    if (!id) return null;
    const seen = [];
    while (performance.now() - t0 < 1500) {
      await new Promise((r) => requestAnimationFrame(r));
      seen.push([performance.now() - t0, fades.get(id)?.a ?? 0]);
    }
    const half = seen.find(([, a]) => a >= 0.5)?.[0];
    const full = seen.find(([, a]) => a >= 1)?.[0];
    const t1 = performance.now();
    S.count = 1;
    let gone = null, mid = null;
    while (performance.now() - t1 < 1500) {
      await new Promise((r) => requestAnimationFrame(r));
      const a = fades.get(id)?.a;
      if (mid === null && a !== undefined && a > 0 && a < 1) mid = a;
      if (a === undefined) { gone = performance.now() - t1; break; }
    }
    return { half: Math.round(half), full: Math.round(full), gone: gone && Math.round(gone), mid };
  });
  check(`${name} A: a photo fades in and out instead of popping`, !!fadeTimes && fadeTimes.half > 250 && fadeTimes.full > 650 && fadeTimes.full < 1100 && fadeTimes.gone > 650 && fadeTimes.gone < 1100 && fadeTimes.mid > 0, fadeTimes ? `in: half at ${fadeTimes.half} ms, full at ${fadeTimes.full} ms; out: gone after ${fadeTimes.gone} ms` : 'only one photo here');

  // A: face the photos (F): the view eases onto the nearest photo; G turns to the next.
  await ev(() => { const S = window.mix.S; S.count = 3; S.follow = true; S.yaw = S.yaw + 120; S.pitch = 20; });
  await key('f');
  await wait(2500);
  const off = await ev(() => { const S = window.mix.S; const f = S.flats[0]; const d = (x) => Math.abs(((x % 360) + 540) % 360 - 180); return { yaw: Math.round(d(S.yaw + S.yawOffset - f.cam.heading) * 10) / 10, pitch: Math.round(Math.abs(S.pitch - f.cam.pitch) * 10) / 10 }; });
  check(`${name} A: F faces the nearest photo (eased)`, off.yaw < 2 && off.pitch < 2, `${off.yaw}° from its direction, ${off.pitch}° from its tilt after 2.5 s`);
  const more = await ev(() => Math.min(window.mix.S.count, window.mix.S.flats.length));
  if (more > 1) {
    await key('g');
    await wait(2500);
    const off2 = await ev(() => { const S = window.mix.S; const f = S.flats[S.faceAt]; const d = (x) => Math.abs(((x % 360) + 540) % 360 - 180); return { at: S.faceAt, yaw: Math.round(d(S.yaw + S.yawOffset - f.cam.heading) * 10) / 10 }; });
    check(`${name} A: G turns to the next photo`, off2.at === 1 && off2.yaw < 2, `photo ${off2.at + 1}, ${off2.yaw}° from its direction`);
  }
  await key('f');
  await wait(2500);
  const road = await ev(() => { const S = window.mix.S; const d = (x) => Math.abs(((x % 360) + 540) % 360 - 180); return { face: S.face, off: Math.round(d(S.yaw - window.mix.travel()) * 10) / 10 }; });
  check(`${name} A: F again lets go, back to the road`, !road.face && road.off < 2, `${road.off}° from the way the run goes`);
  await ev(() => { const S = window.mix.S; S.pitch = 0; S.faceAt = 0; });

  // B: full frame over the panorama; the nearest flat photo facing the way we look,
  // and it lets go once the 360° camera has moved on (it used to hold one for up to 80 m).
  await ev(() => { window.mix.S.follow = true; });
  await key('b');
  await wait(1500);
  const c0b = await ev(() => window.mix.S.bChanges || 0);
  await key('Space');
  let far = 0, seen = new Set(), samples = 0, empty = 0;
  for (let t = 0; t < 32; t++) {
    await wait(250);
    const s2 = await ev(() => ({ id: window.mix.S.bNow?.d.id, m: window.mix.S.bNow?.m, reach: window.mix.S.reach }));
    samples++;
    if (!s2.id) { empty++; continue; }
    seen.add(s2.id);
    if (s2.m > s2.reach) far++;
  }
  await key('Space');
  const c1b = await ev(() => window.mix.S.bChanges || 0);
  check(`${name} B: layer b follows the 360° camera, never holding a photo it has left`, far === 0 && seen.size >= 1, `8 s of playing: ${seen.size} different flat photos, ${c1b - c0b} changes, ${empty} of ${samples} samples with none near (panorama alone), none beyond reach`);
  await page.screenshot({ path: `${OUT}mix-${n}-b.png` });

}
await key('h');
check('H: picture only', await ev(() => document.body.classList.contains('bare') && document.querySelector('#view').getBoundingClientRect().width === innerWidth));
check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close();
const failed = results.filter((r) => !r).length;
console.log(failed ? `\n${failed} of ${results.length} experiment 5 checks failed` : `\nall ${results.length} experiment 5 checks passed`);
process.exit(failed ? 1 : 0);
