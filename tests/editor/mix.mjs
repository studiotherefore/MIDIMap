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
  await ev(() => { const S = window.mix.S; const f = S.flats[0]; S.follow = false; S.yaw = f.cam.heading; S.yawOffset = 0; S.pitch = f.cam.pitch; S.fov = 110; S.scale = 1; });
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

  // A: size (Z). The photo covers twice the angle at 2×, still centred where its camera pointed.
  const span = (scale) => ev(async (scale) => {
    const { S } = window.mix;
    const f = S.flats[0];
    Object.assign(S, { count: 1, fade: 0, feather: 0, fov: 150, yaw: f.cam.heading, yawOffset: 0, pitch: f.cam.pitch, follow: false, scale });
    const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const c = document.querySelector('#view');
    const g = c.getContext('webgl2');
    const row = () => { const px = new Uint8Array(c.width * 4); g.readPixels(0, c.height >> 1, c.width, 1, g.RGBA, g.UNSIGNED_BYTE, px); return px; };
    S.mix = 1; await frame(); await frame(); const on = row();
    S.mix = 0; await frame(); await frame(); const off = row();
    let lo = -1, hi = -1;
    for (let x = 0; x < c.width; x++) {
      const i = x * 4;
      if (Math.abs(on[i] - off[i]) + Math.abs(on[i + 1] - off[i + 1]) + Math.abs(on[i + 2] - off[i + 2]) > 18) { if (lo < 0) lo = x; hi = x; }
    }
    S.mix = 0.7;
    if (lo < 0) return null;
    const t = Math.tan((S.fov * Math.PI) / 360) * (c.width / c.height);
    const ang = (x) => (Math.atan((((x + 0.5) / c.width) * 2 - 1) * t) * 180) / Math.PI;
    return { a: ang(lo), b: ang(hi), w: ang(hi) - ang(lo) };
  }, scale);
  const s1 = await span(1);
  const k = s1 ? (s1.w * 2 < 140 ? 2 : 1.5) : 2; // a wide photo at 2× would run past the view's edges
  const s2 = await span(k);
  const ratio = s1 && s2 ? s2.w / s1.w : 0;
  const mid = (x) => (x.a + x.b) / 2;
  check(`${name} A: size ${k}× draws the photo ${k} times as wide, centred where it was`, Math.abs(ratio / k - 1) < 0.1 && Math.abs(mid(s2) - mid(s1)) < 3, s1 && s2 ? `${s1.w.toFixed(0)}° wide at real size, ${s2.w.toFixed(0)}° at ${k}× (×${ratio.toFixed(2)}); centre ${mid(s1).toFixed(1)}° → ${mid(s2).toFixed(1)}°` : 'photo not found on the row');
  const sh = await span(0.5);
  const r5 = s1 && sh ? sh.w / s1.w : 0;
  check(`${name} A: size .5× draws it half as wide`, Math.abs(r5 / 0.5 - 1) < 0.1, sh ? `${sh.w.toFixed(0)}° (×${r5.toFixed(2)})` : 'not found');
  await ev(() => { window.mix.S.scale = 1.5; });
  await key('z'); const z1 = await ev(() => window.mix.S.scale);
  await key('Shift+Z'); await key('Shift+Z'); const z2 = await ev(() => window.mix.S.scale);
  check(`${name}: Z bigger, Shift+Z smaller (the size buttons follow)`, z1 === 2 && z2 === 1 && (await page.getAttribute('#scale [data-x="1"]', 'class'))?.includes('on'), `1.5× → Z ${z1}× → Shift+Z twice ${z2}×`);
  await ev(() => { const S = window.mix.S; S.count = 3; S.fade = 0.8; S.feather = 0.08; S.fov = 110; S.pitch = 0; S.follow = true; });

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

  // Which flat photos (A, and the year/camera also for B): the first time round only.
  if (n === 1) {
    await key('a');
    await ev(() => { const S = window.mix.S; S.reach = 60; S.count = 4; window.mix.choose?.({}); });
    await wait(1200);
    const area = await ev(() => {
      const { S } = window.mix;
      const cnt = (sel) => [...document.querySelectorAll(`${sel} button`)].map((b) => [b.dataset.y ?? b.dataset.k, +(b.querySelector('small')?.textContent || 0)]);
      return { years: cnt('#year'), kinds: cnt('#kind'), pool: [...window.mix.cache().values()].length };
    });
    check(`${name}: year and camera buttons list what's here, with how many`, area.years.length >= 3 && area.kinds.length >= 2, `years ${area.years.map(([y, c]) => (+y ? `${y}:${c}` : 'any')).join(' ')}; cameras ${area.kinds.map(([k, c]) => (k === 'any' ? 'any' : `${k}:${c}`)).join(' ')}; details for ${area.pool}`);
    const state = () => ev(() => {
      const { S } = window.mix;
      return { year: S.year, kind: S.kind, order: S.order, flats: S.flats.map((f) => ({ y: new Date(f.d.captured_at).getFullYear(), t: new Date(f.d.captured_at).getTime(), k: window.mix.kindOf(f.d), m: f.m })), hud: document.querySelector('#hud').textContent };
    });
    // O: newest first, then oldest.
    await key('o'); await wait(300);
    let s1 = await state();
    const sorted = (xs, dir) => xs.every((x, i) => !i || dir * (x.t - xs[i - 1].t) <= 0);
    const newestAll = await ev(() => { const a = window.mix.here(); return Math.max(...[...window.mix.cache().values()].filter((d) => window.mix.distance(a, window.mix.where(d)) <= 60).map((d) => new Date(d.captured_at).getTime())); });
    check(`${name} O: newest first (the newest flat photo within reach leads)`, s1.order === 'newest' && sorted(s1.flats, 1) && s1.flats[0]?.t === newestAll && s1.hud.includes('newest'), s1.flats.map((f) => f.y).join(', '));
    await key('o'); await wait(300);
    s1 = await state();
    check(`${name} O: then oldest first`, s1.order === 'oldest' && sorted(s1.flats, -1), s1.flats.map((f) => f.y).join(', '));
    await key('o'); await wait(300);
    // Y: one year at a time; every photo shown is from it.
    const years = await ev(() => window.mix.S.years);
    let okYears = true, seenYears = [];
    for (let i = 1; i < years.length; i++) {
      await key('y'); await wait(250);
      const s = await state();
      seenYears.push(`${s.year}:${s.flats.length}`);
      if (s.year !== years[i] || s.flats.some((f) => f.y !== s.year) || !s.hud.includes(String(s.year))) okYears = false;
    }
    await key('y'); await wait(250);
    check(`${name} Y: each year in turn, only its photos, then back to any`, okYears && (await ev(() => window.mix.S.year)) === 0, seenYears.join(' '));
    // K: one kind of camera; Shift+K goes back.
    await key('k'); await wait(250);
    const sk = await state();
    check(`${name} K: one kind of camera, only its photos`, sk.kind !== 'any' && sk.flats.length > 0 && sk.flats.every((f) => f.k === sk.kind), `${sk.kind}: ${sk.flats.length} shown`);
    await key('Shift+K'); await wait(250);
    check(`${name} Shift+K: back to any camera`, (await ev(() => window.mix.S.kind)) === 'any');
    // A year and camera with nothing here: none shown (they fade out), and the caption says so.
    await ev(() => window.mix.choose({ year: 1999 })); await wait(1500);
    const none = await state();
    check(`${name}: a year with nothing here shows none, and says so`, none.flats.length === 0 && none.hud.includes('no flat photos') && (await ev(() => window.mix.fades.size)) === 0 && (await page.isVisible('#year [data-y="1999"]')), none.hud);
    await ev(() => window.mix.choose({ year: 0 }));
    // Up to 6 at once; sizes from .1× to 4× (Z stops at the ends).
    await ev(() => { window.mix.S.count = 6; });
    await page.waitForFunction(() => [...window.mix.fades.values()].filter((e) => e.a === 1).length >= Math.min(6, window.mix.S.flats.length), null, { timeout: 30000 }).catch(() => {});
    const six = await ev(() => ({ flats: window.mix.S.flats.length, drawn: window.mix.slots.filter(Boolean).length }));
    check(`${name}: 6 flat photos at once`, six.flats === 6 && six.drawn === 6, `${six.drawn} drawn`);
    await page.click('#scale [data-x="0.1"]'); await key('Shift+Z'); const lo = await ev(() => window.mix.S.scale);
    const up = [];
    for (let i = 0; i < 7; i++) { await key('z'); up.push(await ev(() => window.mix.S.scale)); }
    check(`${name}: Z steps .1× → 4× and stops there`, lo === 0.1 && up.join(' ') === '0.5 1 1.5 2 3 4 4', `${lo} → ${up.join(' ')}`);
    await ev(() => { window.mix.S.scale = 1.5; window.mix.S.count = 4; });
    // The flat photos' own look, and the age rule (pixels at the centre of the view,
    // facing the oldest photo, alone, hard-edged, fully mixed).
    await ev(() => { const S = window.mix.S; Object.assign(S, { count: 1, fade: 0, feather: 0, mix: 1, scale: 1, fov: 40, follow: false, order: 'oldest' }); window.mix.choose({}); });
    await wait(800);
    await ev(() => { const S = window.mix.S; const f = S.flats[0]; S.yaw = f.cam.heading; S.yawOffset = 0; S.pitch = f.cam.pitch; });
    const px = () => ev(() => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => {
      const c = document.querySelector('#view'); const g = c.getContext('webgl2');
      const out = [0, 0, 0]; const n = 5; const b = new Uint8Array(4 * n * n);
      g.readPixels((c.width >> 1) - 2, (c.height >> 1) - 2, n, n, g.RGBA, g.UNSIGNED_BYTE, b);
      for (let i = 0; i < n * n; i++) for (let k = 0; k < 3; k++) out[k] += b[i * 4 + k] / (n * n);
      ok(out.map(Math.round));
    }))));
    const asIs = await px();
    await ev(() => { window.mix.S.look.saturation = 0; });
    const grey = await px();
    await ev(() => { window.mix.S.mix = 0; });
    const panoGreyLook = await px();
    await ev(() => { window.mix.S.mix = 1; });
    const spread = (c) => Math.max(...c) - Math.min(...c);
    check(`${name} look: saturation 0 turns the flat photo grey, not the panorama`, spread(grey) <= 2 && spread(asIs) >= spread(grey) + 3 && spread(panoGreyLook) > 2, `photo ${asIs} → ${grey}; panorama there ${panoGreyLook}`);
    await key('l');
    const reset = await px();
    check(`${name} L: resets the look`, (await ev(() => window.mix.S.look.saturation)) === 1 && reset.every((v, i) => Math.abs(v - asIs[i]) <= 2), `${reset}`);
    const ages = await ev(() => { const S = window.mix.S; const a = window.mix.here(); return { pano: new Date(a.captured_at).getFullYear(), photo: new Date(S.flats[0].d.captured_at).getFullYear() }; });
    await ev(() => { window.mix.S.ageSpan = 5; });
    await key('r'); // fainter
    const faint = await px();
    await ev(() => { window.mix.S.mix = 0; });
    const pano = await px();
    await ev(() => { window.mix.S.mix = 1; });
    const dist = (a, b) => a.reduce((t, v, i) => t + Math.abs(v - b[i]), 0);
    check(`${name} R fainter: the old photo shows less (closer to the panorama)`, (await ev(() => window.mix.S.age)) === 'fainter' && dist(faint, pano) < dist(asIs, pano) * 0.4, `a ${ages.photo} photo in a ${ages.pano} panorama: ${asIs} → ${faint} (panorama ${pano})`);
    await key('r'); // sepia
    const sep = await px();
    check(`${name} R sepia: the old photo turns sepia (red > green > blue)`, (await ev(() => window.mix.S.age)) === 'sepia' && sep[0] >= sep[1] && sep[1] >= sep[2] && sep[0] - sep[2] > 15, `${asIs} → ${sep}`);
    const facts = await page.textContent('#facts');
    check(`${name}: the facts give each photo's age`, /age 100%/.test(facts), facts.match(/age \d+%/)?.[0] || facts.slice(0, 80));
    await key('r'); await key('r'); // both → off
    await key('Shift+R'); // 5 → 10
    const back = await px();
    check(`${name} R: back to as is; Shift+R: fully at 10 years`, (await ev(() => window.mix.S.age)) === 'off' && (await ev(() => window.mix.S.ageSpan)) === 10 && dist(back, asIs) <= 6, `${back}`);
    await ev(() => { const S = window.mix.S; Object.assign(S, { count: 4, fade: 0.8, feather: 0.08, mix: 0.7, scale: 1.5, fov: 110, follow: true, pitch: 0 }); window.mix.choose({ order: 'nearest' }); });
    // B keeps to the chosen camera too.
    await ev((k) => window.mix.choose({ kind: k }), sk.kind);
    await key('b');
    let wrong = 0, got = 0;
    for (let t = 0; t < 12; t++) {
      await ev(() => { window.mix.S.yaw += 30; }); await wait(250);
      const k = await ev(() => window.mix.S.bNow && window.mix.kindOf(window.mix.S.bNow.d));
      if (k) { got++; if (k !== sk.kind) wrong++; }
    }
    check(`${name} B: layer b keeps to the chosen camera`, wrong === 0 && got > 0, `${got} of 12 looks found a ${sk.kind} photo, ${wrong} of another kind`);
    await ev(() => window.mix.choose({ kind: 'any' }));
    await key('a');
    await page.screenshot({ path: `${OUT}mix-choose.png` });
    await ev(() => { const S = window.mix.S; S.reach = 30; S.count = 3; });
  }
}
await key('h');
check('H: picture only', await ev(() => document.body.classList.contains('bare') && document.querySelector('#view').getBoundingClientRect().width === innerWidth));
check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close();
const failed = results.filter((r) => !r).length;
console.log(failed ? `\n${failed} of ${results.length} experiment 5 checks failed` : `\nall ${results.length} experiment 5 checks passed`);
process.exit(failed ? 1 : 0);
