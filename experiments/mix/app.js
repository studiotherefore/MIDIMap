// Experiment 5: 360° + flat photos. Quick tests of ways to mix them (a third,
// "alone": a flat run by itself through its own camera, was dropped 2026-11-27):
//   A anchored: flat photos taken near the 360° camera appear inside the
//     panorama, each where its camera pointed (direction, tilt, roll), at its
//     lens's field of view: "perspective collisions".
//   B layer b:  full frame over the 360° view, through the blend modes: at each
//     step the nearest flat photo (within reach) facing the way you look.
// The 360° side is the editor's (a Mapillary run playing like a film); the flat
// side comes from the Graph API around the current position.

/* global maplibregl */
import { readToken, makeGraph, distance, bearing, Run, TILES, imagesNearFromTiles } from '../lib/mapillary.js';
import { SLOTS, MixRenderer, camera, BLEND_MODES } from './renderer.js';

const $ = (s) => document.querySelector(s);
const status = (t, err = false) => { $('#status').textContent = t; $('#status').classList.toggle('error', err); };

// The editor's demo places (project "demo"), pinned to their runs.
const PLACES = [
  { name: 'Times Square, New York', sequence: 'jeTS0LE4MpwbY2RvGz6uc3', image: '1768082183622578' },
  { name: 'Shibuya Crossing, Tokyo', sequence: '4JiKSyt5e1xZxdt2o_7JuA', image: '516928632656409' },
  { name: 'Piazza San Marco, Venice', sequence: 'KBY6an1mzGsVDMlU7P0xeT', image: '964009875598920' },
  { name: 'Badwater Road, Death Valley', sequence: 'tUm84JCwc2vklEQZ169yrz', image: '1674249717356348' },
  { name: 'Karl-Marx-Allee, Berlin', sequence: 'S0vTMWYCXF2pVfKDcy1Zle', image: '2143499762857915' },
  { name: 'Champs-Élysées, Paris', sequence: 'lXVN27GeJs_uIFZ4KlLP6Q', image: null },
  { name: 'Damrak, Amsterdam', sequence: '5PdzocTZRWKYgIOiCISkqw', image: '138034695007273' },
  { name: 'Esplanadi, Helsinki', sequence: '9Ky2wUuBxCiUXwOyDKAcj6', image: '586951882181992' },
];
const FLAT_FIELDS = 'id,sequence,geometry,computed_geometry,computed_rotation,computed_compass_angle,compass_angle,camera_type,camera_parameters,width,height,captured_at,make,model,thumb_1024_url';

const token = await readToken();
if (!token) status('No Mapillary token: start the local server (npm start) so config.local.json is found.', true);
const graph = makeGraph(token);
const renderer = new MixRenderer($('#view'));

// The map finds "what's here": the Graph API's search returns a different random
// sample each time (158, 86, 74, then 7 photos for one spot), the coverage tiles
// list every photo. Green: 360° runs; amber: flat photos; red: the 360° camera.
const map = new maplibregl.Map({
  container: 'map',
  style: {
    version: 8,
    sources: { osm: { type: 'raster', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], tileSize: 256, maxzoom: 19, attribution: '© OpenStreetMap' } },
    layers: [{ id: 'osm', type: 'raster', source: 'osm', paint: { 'raster-saturation': -1, 'raster-brightness-min': 0.62, 'raster-brightness-max': 0.02, 'raster-contrast': 0.15 } }],
  },
  center: [0, 0], zoom: 16, attributionControl: { compact: true },
});
const mapReady = new Promise((r) => map.on('load', () => {
  map.addSource('mly', { type: 'vector', tiles: [`${TILES}?access_token=${encodeURIComponent(token)}`], minzoom: 0, maxzoom: 14 });
  map.addLayer({ id: 'pano-runs', type: 'line', source: 'mly', 'source-layer': 'sequence', filter: ['==', ['get', 'is_pano'], true], paint: { 'line-color': '#35d07f', 'line-width': 2 } });
  map.addLayer({ id: 'flats', type: 'circle', source: 'mly', 'source-layer': 'image', filter: ['!=', ['get', 'is_pano'], true], paint: { 'circle-color': '#e8a84c', 'circle-radius': 2.5, 'circle-opacity': 0.8 } });
  r();
}));
const marker = new maplibregl.Marker({ element: Object.assign(document.createElement('div'), { style: 'width:10px;height:10px;background:#ff5a45;border-radius:50%' }) });

const S = {
  mode: 0, blend: 0, mix: 0.7, count: 3, reach: 30, feather: 0.08,
  fade: 0.8,          // seconds for a flat photo to fade in or out (a)
  scale: 1.5,         // flat photos drawn this many times their real size, around their centre (a) (Z)
  face: false,        // face the photos (F): the view eases onto one of them (a)
  faceAt: 0,          // which: 0 = the nearest (G steps through them)
  order: 'nearest',   // which flat photos A shows first: nearest, newest, oldest (O)
  year: 0,            // only photos from this year (0: any) (Y)
  kind: 'any',        // only this kind of camera: phone, action, fisheye, camera, unknown (K)
  look: null,         // the flat photos' own look, as a group (the editor's names and units; L resets)
  age: 'off',         // older photos: off, fainter, sepia, both (R)
  ageSpan: 10,        // ...reaching full effect this many years older than the 360° photo (Shift+R)
  run: null, index: 0, playing: false, fps: 2, place: 0,
  yaw: 0, pitch: 0, fov: 110, yawOffset: 0, follow: true, // wider than most phone photos, so their edges show
  flats: [],          // flat photos near here, nearest first: { d, cam, m }
  flatRuns: [],       // nearby flat runs, most photos first: { sequence, n } (counted for the facts)
};
const fades = new Map(); // a: photo id -> { f, a (0..1), on }
const MAX_SHOWN = 6; // flat photos at once in A (the renderer has SLOTS, so fading ones keep theirs)
const slots = Array(SLOTS).fill(null); // a: which photo id each renderer slot holds
window.mix = { S, renderer, PLACES, fades, slots, travel: () => travelHeading(S.index), cache: () => flatCache,
  choose: (w) => choose(w), kindOf: (d) => kindOf(d), here: () => here(), where: (d) => where(d), distance }; // for tests and the console

// ---- photos ------------------------------------------------------------------

const images = new Map(); // url -> { ready, img }
function photo(url) {
  let e = images.get(url);
  if (!e) {
    e = { ready: false, img: null };
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => img.decode().catch(() => {}).then(() => { e.ready = true; e.img = img; });
    img.onerror = () => images.delete(url);
    img.src = url;
    images.set(url, e);
    if (images.size > 300) images.delete(images.keys().next().value);
  }
  return e;
}

// ---- the 360° run ------------------------------------------------------------------

let nav = 0;
async function goPlace(n) {
  const p = PLACES[n - 1];
  if (!p) return;
  const ticket = ++nav;
  S.place = n;
  // The old place's flat photos go at once (they'd be wrong here).
  Object.assign(S, { flats: [], flatRuns: [], areaFlats: undefined, bNow: null });
  for (const id of [...flatCache.keys()]) flatCache.delete(id);
  clearAnchored();
  renderPlaces();
  status(`Going to ${p.name}…`);
  try {
    const run = await new Run(graph, p.sequence).load();
    const index = p.image ? Math.max(0, run.ids.indexOf(p.image)) : 0;
    await run.ensure(index - 10, index + 60);
    if (ticket !== nav) return;
    Object.assign(S, { run, index, yawOffset: 0, flats: [], flatRuns: [] });
    shownPano = null;
    lastQuery = null;
    status('');
    await nearby(true);
  } catch (err) {
    status(`Could not load that run: ${err.message}`, true);
  }
}

const here = () => S.run?.at(S.index);
function travelHeading(i) {
  const a = S.run.at(i);
  const b = S.run.at(Math.min(S.run.length - 1, i + 1)) || a;
  const c = S.run.at(Math.max(0, i - 1)) || a;
  if (b && a && b !== a && distance(a, b) > 0.5) return bearing(a, b);
  if (c && a && c !== a && distance(c, a) > 0.5) return bearing(c, a);
  return a?.compass || 0;
}

function step(d = 1) {
  if (!S.run) return;
  S.index = (S.index + d + S.run.length) % S.run.length;
  S.run.ensure(S.index - 10, S.index + 40).catch(() => {});
  nearby();
}

// ---- flat photos near here ------------------------------------------------------------

let lastQuery = null;   // where the last search was
let querying = false;
const flatCache = new Map(); // id -> details

// Search the flat photos within ~60 m (the Graph API returns a sample; fine for a test).
async function nearby(force = false) {
  const a = here();
  if (!a || querying) return pickFlats();
  if (!force && lastQuery && distance(lastQuery, a) < 20) return pickFlats();
  querying = true;
  lastQuery = { lng: a.lng, lat: a.lat };
  try {
    await mapReady;
    map.jumpTo({ center: [a.lng, a.lat], zoom: 16 });
    await Promise.race([new Promise((r) => map.once('idle', r)), new Promise((r) => setTimeout(r, 15000))]);
    let near = [];
    for (let attempt = 0; attempt < 5 && !near.length; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 1500)); // tiles still arriving
      near = imagesNearFromTiles(map, a, 60, (p) => !p.is_pano);
    }
    S.areaFlats = near.length;
    const runs = new Map();
    for (const i of near) runs.set(i.sequence, (runs.get(i.sequence) || 0) + 1);
    S.flatRuns = [...runs.entries()].map(([sequence, n]) => ({ sequence, n })).filter((r) => r.n >= 3).sort((x, y) => y.n - x.n);
    // Details (camera, lens, date, photo) for the nearest 200, 50 at a time (the year and
    // camera choices count these).
    const ids = near.slice(0, 200).map((i) => i.id).filter((id) => !flatCache.has(id));
    for (let k = 0; k < ids.length; k += 50) {
      const { data } = await graph('images', { image_ids: ids.slice(k, k + 50).join(','), fields: FLAT_FIELDS });
      for (const d of data) if (d.computed_rotation && d.thumb_1024_url) flatCache.set(d.id, d);
    }
  } catch (err) {
    status(`Flat photos: ${err.message}`, true);
  } finally {
    querying = false;
  }
  pickFlats();
}

const where = (d) => {
  const g = d.computed_geometry || d.geometry;
  return { lng: g.coordinates[0], lat: g.coordinates[1] };
};

// Which flat photos: a year, a kind of camera (from Mapillary's make, model and lens).
// Fisheye goes by the lens whatever the make (GoPros and dashcams often are).
const PHONE = /apple|samsung|onepl|xiaomi|redmi|huawei|honor|oppo|vivo|realme|google|lge|motorola|nokia|hmd|fairphone|htc|asus|zte|meizu|sony mobile/;
const ACTION = /gopro|xiaoyi|yi tech|blackvue|garmin|nextbase|viofo|thinkware|insta360|dji|sjcam|akaso|transcend|lytx|nexar|mobileye|cobra|rexing|vantrue/;
function kindOf(d) {
  if (d._kind) return d._kind;
  const mk = (d.make || '').trim().toLowerCase();
  const md = (d.model || '').trim();
  let k = 'camera';
  if (/fisheye/.test(d.camera_type || '')) k = 'fisheye';
  else if (!mk || mk === 'none') k = 'unknown';
  else if (ACTION.test(mk)) k = 'action';
  else if (PHONE.test(mk) || /xperia|^[A-Z]\d{4}$/.test(md)) k = 'phone'; // Sony phones: D6603 etc.
  return (d._kind = k);
}
const KINDS = { any: 'any camera', phone: 'phone', action: 'action / dash cam', fisheye: 'fisheye', camera: 'camera', unknown: 'unknown' };
const SCALES = [0.1, 0.5, 1, 1.5, 2, 3, 4];
const LOOK0 = { brightness: 1, contrast: 1, saturation: 1, hue: 0, tint: 0, tint_r: 1, tint_g: 0.55, tint_b: 0.2 };
S.look = { ...LOOK0 };
const AGE_RULES = ['off', 'fainter', 'sepia', 'both'];
const AGE_SPANS = [5, 10, 20];
// How old a flat photo is for the age rule: 0 (the 360° photo's age or newer) to 1 (ageSpan
// years older, or more).
const YEAR_MS = 365.25 * 864e5;
function ageOf(d) {
  const a = here();
  if (S.age === 'off' || !a) return 0;
  const older = new Date(a.captured_at).getTime() - new Date(d.captured_at).getTime();
  return Math.max(0, Math.min(1, older / (S.ageSpan * YEAR_MS)));
}
const ORDERS = { nearest: 'nearest', newest: 'newest', oldest: 'oldest' };
const chosen = (d) => (!S.year || year(d.captured_at) === S.year) && (S.kind === 'any' || kindOf(d) === S.kind);

// A: up to 4 flat photos within reach that match the choice, nearest (or newest, or oldest) first.
function pickFlats() {
  const a = here();
  if (!a) return;
  const t = (f) => new Date(f.d.captured_at).getTime() || 0; // Mapillary gives ms since 1970
  const by = { nearest: (x, y) => x.m - y.m, newest: (x, y) => t(y) - t(x) || x.m - y.m, oldest: (x, y) => t(x) - t(y) || x.m - y.m }[S.order];
  S.flats = [...flatCache.values()]
    .filter(chosen)
    .map((d) => ({ d, m: distance(a, where(d)) }))
    .filter((f) => f.m <= S.reach)
    .sort(by)
    .slice(0, MAX_SHOWN)
    .map((f) => ({ ...f, cam: camera(f.d) }));
  for (const f of S.flats) photo(f.d.thumb_1024_url);
  renderChoices();
}

// The year and camera buttons offer what's around here (the flat photos within 60 m),
// with how many; a choice that has none here stays on screen (at 0) so you can see it.
let choicesKey = '';
function renderChoices() {
  const a = here();
  if (!a) return;
  const area = [...flatCache.values()].filter((d) => distance(a, where(d)) <= 60);
  const years = new Map();
  const kinds = new Map();
  for (const d of area) {
    const y = year(d.captured_at);
    if (S.kind === 'any' || kindOf(d) === S.kind) years.set(y, (years.get(y) || 0) + 1);
    if (!S.year || y === S.year) kinds.set(kindOf(d), (kinds.get(kindOf(d)) || 0) + 1);
  }
  if (S.year && !years.has(S.year)) years.set(S.year, 0);
  if (S.kind !== 'any' && !kinds.has(S.kind)) kinds.set(S.kind, 0);
  const ys = [0, ...[...years.keys()].sort((x, y) => x - y)];
  const ks = Object.keys(KINDS).filter((k) => k === 'any' || kinds.has(k));
  const key = JSON.stringify([ys, [...years], ks, [...kinds], S.year, S.kind, S.order]);
  if (key === choicesKey) return;
  choicesKey = key;
  S.years = ys;
  S.kinds = ks;
  $('#year').innerHTML = ys.map((y) => `<button data-y="${y}" title="${y ? `${years.get(y)} flat photo${years.get(y) === 1 ? '' : 's'} from ${y} within 60 m` : 'any year'}">${y ? `${y}<small>${years.get(y)}</small>` : 'any'}</button>`).join('');
  $('#kind').innerHTML = ks.map((k) => `<button data-k="${k}" title="${k === 'any' ? 'any kind of camera' : `${kinds.get(k)} ${KINDS[k]} photo${kinds.get(k) === 1 ? '' : 's'} within 60 m`}">${k === 'any' ? 'any' : `${KINDS[k]}<small>${kinds.get(k)}</small>`}</button>`).join('');
  setSeg('#year', 'y', S.year);
  setSeg('#kind', 'k', S.kind);
  setSeg('#order', 'o', S.order);
}
function choose(what) {
  Object.assign(S, what);
  S.faceAt = 0;
  pickFlats();
}

// B: a flat photo near the 360° camera that faces the way we're looking, from any run
// nearby. It stays with the same flat run while that run has one close (so a run plays
// as a run), and lets go as soon as nothing qualifies, rather than holding a photo the
// 360° camera has left behind (it used to keep one run's nearest photo for up to 80 m).
const camOf = (d) => d._cam || (d._cam = camera(d));
const angleOff = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
function flatForB() {
  const a = here();
  if (!a) return null;
  const look = S.yaw + S.yawOffset;
  const prev = S.bNow?.d.sequence;
  let best = null;
  for (const d of flatCache.values()) {
    const m = distance(a, where(d));
    if (m > S.reach || !chosen(d) || angleOff(camOf(d).heading, look) > 60) continue;
    const score = m - (d.sequence === prev ? 5 : 0); // the same run wins within 5 m
    if (!best || score < best.score) best = { d, m, score };
  }
  return best;
}

// A: up to S.count photos, nearest first, each fading in when it comes within reach
// and out when it leaves (or when "flat photos" goes down), instead of popping.
function drawAnchored(dt) {
  const want = S.flats.slice(0, S.count).filter((f) => photo(f.d.thumb_1024_url).ready);
  for (const e of fades.values()) e.on = false;
  for (const f of want) {
    const e = fades.get(f.d.id) || { a: 0 };
    Object.assign(e, { f, on: true });
    fades.set(f.d.id, e);
  }
  const step = S.fade > 0 ? dt / S.fade : 1;
  for (const [id, e] of fades) {
    e.a = Math.max(0, Math.min(1, e.a + (e.on ? step : -step)));
    if (!e.on && e.a === 0) fades.delete(id);
  }
  // At most SLOTS at once: the wanted ones, then the brightest of those fading out.
  const show = [...fades.entries()].sort((x, y) => (y[1].on - x[1].on) || (y[1].a - x[1].a)).slice(0, SLOTS);
  const ids = new Set(show.map(([id]) => id));
  for (let i = 0; i < SLOTS; i++) if (!ids.has(slots[i])) slots[i] = null;
  for (const [id] of show) if (!slots.includes(id)) slots[slots.indexOf(null)] = id;
  for (let i = 0; i < SLOTS; i++) {
    const e = slots[i] && fades.get(slots[i]);
    const p = e && photo(e.f.d.thumb_1024_url);
    renderer.setFlat(i, p?.ready ? { img: p.img, cam: e.f.cam, weight: e.a * e.a * (3 - 2 * e.a), age: ageOf(e.f.d) } : null);
  }
}
function clearAnchored() {
  fades.clear();
  slots.fill(null);
}

// Face the photos: the one chosen (G steps), among those showing, nearest first.
const turn = (d) => ((d % 360) + 540) % 360 - 180;
function facing() {
  const list = S.flats.slice(0, S.count);
  if (!list.length) return null;
  return list[Math.min(S.faceAt, list.length - 1)];
}
function setFace(on) {
  S.face = on;
  $('#face').classList.toggle('on', on);
  if (on && S.mode !== 0) status('Face the photos works in anchored (A).');
}

// ---- frame loop ----------------------------------------------------------------------

let shownPano = null;
let last = performance.now();
let lastStep = 0;
function tick(now) {
  const dt = (now - last) / 1000;
  last = now;
  if (S.playing && now - lastStep >= 1000 / S.fps) {
    // Step only when the next photo is ready, so playback never shows a gap.
    const next = S.run?.at((S.index + 1) % S.run.length);
    if (next && photo(next.url1024).ready) { step(1); lastStep = now; }
  }
  // Prefetch ahead.
  if (S.run) for (let k = 0; k < 20; k++) { const d = S.run.at((S.index + k) % S.run.length); if (d) photo(d.url1024); }

  // The panorama.
  const a = here();
  if (a && marker._lngLat?.lng !== a.lng) marker.setLngLat(a).addTo(map);
  if (a && shownPano !== a) {
    const p = photo(a.url1024);
    if (p.ready) { renderer.setPano(p.img, a.compass); shownPano = a; }
  }
  // The flat photos for this mode.
  const blend = { mode: S.blend, mix: S.mix };
  if (S.mode === 0) {
    drawAnchored(dt);
  } else if (S.mode === 1) {
    const f = flatForB();
    const p = f && photo(f.d.thumb_1024_url);
    for (let i = 1; i < SLOTS; i++) renderer.setFlat(i, null);
    renderer.setFlat(0, p?.ready ? { img: p.img, cam: camOf(f.d), age: ageOf(f.d) } : null);
    if (f?.d !== S.bNow?.d) S.bChanges = (S.bChanges || 0) + 1;
    S.bNow = f;
  }
  {
    const target = S.mode === 0 && S.face ? facing() : null;
    if (target) {
      // Face the photos: ease onto the chosen photo's direction and tilt (as hold the sun).
      const k = 1 - Math.exp(-dt * 2.5);
      S.yawOffset += -S.yawOffset * k;
      S.yaw += turn(target.cam.heading - S.yaw) * k;
      S.pitch += (target.cam.pitch - S.pitch) * k;
    } else if (S.follow && S.run) {
      // Eased, so leaving "face the photos" turns back to the road instead of jumping.
      S.yaw += turn(travelHeading(S.index) - S.yaw) * (1 - Math.exp(-dt * 4));
    }
  }
  const view = { yaw: S.yaw + S.yawOffset, pitch: S.pitch, fov: S.fov };
  renderer.setLook(S.look, { fainter: S.age === 'fainter' || S.age === 'both', sepia: S.age === 'sepia' || S.age === 'both' });
  renderer.render(view, S.mode, blend, S.feather, S.mode === 0 ? S.scale : 1);
  hud();
  requestAnimationFrame(tick);
}

// ---- panel -----------------------------------------------------------------------------

const year = (t) => new Date(t).getFullYear();
const camName = (d) => [d.make, d.model].filter(Boolean).join(' ').replace(/^(\w+) \1/, '$1') || d.camera_type || 'camera';
let hudKey = '';
function hud() {
  const a = here();
  let h = '';
  if (a) h += `360° ${year(a.captured_at)} · photo ${S.index + 1}/${S.run.length}`;
  const which = [S.mode === 0 && S.order !== 'nearest' && S.order, S.year, S.kind !== 'any' && KINDS[S.kind]].filter(Boolean).join(', ');
  const shown = Math.min(S.count, S.flats.length);
  if (S.mode === 0) h += shown ? ` · <span class="g">${shown} flat photo${shown === 1 ? '' : 's'}${which ? ` (${which})` : ''} within ${S.reach} m</span>` : ` · no flat photos${which ? ` (${which})` : ''} within ${S.reach} m`;
  if (S.mode === 0) h += `${S.face && facing() ? ` · facing photo ${Math.min(S.faceAt, S.flats.slice(0, S.count).length - 1) + 1}, ${Math.round(facing().m)} m away, ${year(facing().d.captured_at)}` : ''}`;
  if (S.mode === 1) h += S.bNow ? ` · <span class="g">flat ${year(S.bNow.d.captured_at)}, ${Math.round(S.bNow.m)} m away</span>` : ` · no flat photo${which ? ` (${which})` : ''} within ${S.reach} m facing this way`;
  if (S.playing) h = `▶ ${h}`;
  if (h !== hudKey) { $('#hud').innerHTML = h; hudKey = h; }
  renderFacts();
}

let factsKey = '';
function renderFacts() {
  let list = [];
  if (S.mode === 1 && S.bNow) list = [`<div><b>${Math.round(S.bNow.m)} m</b> from the 360° camera · ${year(S.bNow.d.captured_at)} · ${camName(S.bNow.d)}</div>`];
  if (S.mode === 0) list = S.flats.slice(0, S.count).map((f, i) => `<div><span class="n">${i + 1}</span><b>${Math.round(f.m)} m</b> · ${year(f.d.captured_at)} · ${camName(f.d)} (${KINDS[kindOf(f.d)]})${S.age !== 'off' ? ` · age ${Math.round(ageOf(f.d) * 100)}%` : ''} · facing ${Math.round(f.cam.heading)}°, tilt ${Math.round(f.cam.pitch)}°, ${Math.round(f.cam.hfov)}° wide</div>`);
  list.push(`<div>${S.areaFlats ?? '…'} flat photos found within 60 m · ${S.flatRuns.length} flat runs</div>`);
  const k = list.join('');
  if (k !== factsKey) { $('#facts').innerHTML = k; factsKey = k; }
}

const NOTES = [
  'flat photos taken near the 360° camera, placed where their cameras pointed, fading in and out as you pass. turn round to find them, or F to face them (G: the next one).',
  'full frame over the 360° view: at each step, the nearest flat photo facing the way you look (within reach). turn round for others.',
];
function setMode(m) {
  if (m === 0 && S.mode !== 0) clearAnchored(); // b used the slots
  S.mode = m;
  for (const b of document.querySelectorAll('#modes button')) b.classList.toggle('on', +b.dataset.mode === m);
  $('#mode-note').textContent = NOTES[m];
  $('#count-row').hidden = m !== 0;
  $('#order-row').hidden = m !== 0;
  $('#fade-row').hidden = m !== 0;
  $('#scale-row').hidden = m !== 0;
  $('#face-row').hidden = m !== 0;
  S.yawOffset = 0;
  S.pitch = 0;
}
function setSeg(sel, attr, value) {
  for (const b of document.querySelectorAll(`${sel} button`)) b.classList.toggle('on', b.dataset[attr] === String(value));
}
function renderPlaces() {
  $('#places').replaceChildren(...PLACES.map((p, i) => {
    const b = document.createElement('button');
    b.innerHTML = `<b>${i + 1}</b>`;
    b.append(p.name.split(',')[0]);
    b.title = `${p.name} (${i + 1})`;
    b.classList.toggle('on', S.place === i + 1);
    b.addEventListener('click', () => { goPlace(i + 1); b.blur(); });
    return b;
  }));
}
$('#blend').innerHTML = BLEND_MODES.map((m, i) => `<button data-b="${i}">${m}</button>`).join('');
const sync = () => {
  setSeg('#blend', 'b', S.blend);
  setSeg('#count', 'n', S.count);
  setSeg('#reach', 'm', S.reach);
  setSeg('#feather', 'f', S.feather);
  setSeg('#fade', 's', S.fade);
  setSeg('#scale', 'x', S.scale);
  setSeg('#age', 'a', S.age);
  setSeg('#age-span', 'y', S.ageSpan);
  for (const k of ['brightness', 'contrast', 'saturation', 'hue', 'tint']) {
    const el = $(`#look-${k}`);
    if (document.activeElement !== el) el.value = S.look[k];
    $(`#look-${k}-val`).textContent = k === 'hue' ? `${Math.round(S.look.hue)}°` : S.look[k].toFixed(2);
  }
  $('#look-colour').value = '#' + ['tint_r', 'tint_g', 'tint_b'].map((c) => Math.round(S.look[c] * 255).toString(16).padStart(2, '0')).join('');
  $('#mix').value = S.mix;
  $('#mix-val').textContent = S.mix.toFixed(2);
};
for (const b of document.querySelectorAll('#modes button')) b.addEventListener('click', () => { setMode(+b.dataset.mode); b.blur(); });
$('#blend').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { S.blend = +b.dataset.b; sync(); b.blur(); } });
$('#count').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { S.count = +b.dataset.n; sync(); b.blur(); } });
$('#reach').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { S.reach = +b.dataset.m; pickFlats(); sync(); b.blur(); } });
$('#feather').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { S.feather = +b.dataset.f; sync(); b.blur(); } });
$('#fade').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { S.fade = +b.dataset.s; sync(); b.blur(); } });
$('#order').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { choose({ order: b.dataset.o }); b.blur(); } });
$('#year').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { choose({ year: +b.dataset.y }); b.blur(); } });
$('#kind').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { choose({ kind: b.dataset.k }); b.blur(); } });
$('#scale').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { S.scale = +b.dataset.x; sync(); b.blur(); } });
// The flat photos' look. Sliders work from the keys too: Tab to one, ← →; Esc or Enter gives
// the keys back to the page (a mouse release does that by itself).
for (const k of ['brightness', 'contrast', 'saturation', 'hue', 'tint']) {
  const el = $(`#look-${k}`);
  el.addEventListener('input', () => { S.look[k] = +el.value; sync(); });
  el.addEventListener('pointerup', () => el.blur());
  el.addEventListener('keydown', (e) => { if (e.key === 'Escape' || e.key === 'Enter') el.blur(); });
}
$('#look-colour').addEventListener('input', (e) => {
  const v = e.target.value;
  [S.look.tint_r, S.look.tint_g, S.look.tint_b] = [1, 3, 5].map((i) => parseInt(v.slice(i, i + 2), 16) / 255);
  if (!S.look.tint) S.look.tint = 0.5; // choosing a colour with no tint would show nothing
  sync();
});
$('#look-colour').addEventListener('change', (e) => e.target.blur());
$('#look-reset').addEventListener('click', () => { S.look = { ...LOOK0 }; sync(); $('#look-reset').blur(); });
$('#age').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { S.age = b.dataset.a; sync(); b.blur(); } });
$('#age-span').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { S.ageSpan = +b.dataset.y; sync(); b.blur(); } });
$('#face').addEventListener('click', () => { setFace(!S.face); $('#face').blur(); });
$('#face-next').addEventListener('click', () => { document.body.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyG', bubbles: true })); $('#face-next').blur(); });
$('#mix').addEventListener('input', () => { S.mix = +$('#mix').value; sync(); });
$('#mix').addEventListener('change', () => $('#mix').blur());

// ---- keys and mouse ---------------------------------------------------------------------

window.addEventListener('keydown', (e) => {
  if (e.target.closest('input, select')) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.code;
  if (k === 'KeyA') setMode(0);
  else if (k === 'KeyB') setMode(1);
  else if (/^Digit[1-8]$/.test(k)) goPlace(+k.slice(5));
  else if (k === 'Space') { e.preventDefault(); S.playing = !S.playing; }
  else if (k === 'ArrowRight') step(1);
  else if (k === 'ArrowLeft') step(-1);
  else if (k === 'ArrowUp') { e.preventDefault(); setFace(false); S.pitch = 90; }
  else if (k === 'ArrowDown') { e.preventDefault(); setFace(false); S.pitch = 0; }
  else if (k === 'BracketLeft' || k === 'BracketRight') { S.blend = (S.blend + (k === 'BracketRight' ? 1 : -1) + BLEND_MODES.length) % BLEND_MODES.length; sync(); }
  else if (k === 'Minus' || k === 'Equal') { S.mix = Math.max(0, Math.min(1, S.mix + (k === 'Equal' ? 0.1 : -0.1))); sync(); }
  else if (k === 'Comma' || k === 'Period') { S.count = Math.max(1, Math.min(MAX_SHOWN, S.count + (k === 'Period' ? 1 : -1))); sync(); }
  else if (k === 'KeyE') { const f = [0, 0.08, 0.25]; S.feather = f[(f.indexOf(S.feather) + 1) % f.length]; sync(); }
  else if (k === 'KeyH') document.body.classList.toggle('bare');
  else if (k === 'KeyF') setFace(!S.face);
  else if (k === 'KeyL') { S.look = { ...LOOK0 }; sync(); }
  else if (k === 'KeyR' && !e.shiftKey) { S.age = AGE_RULES[(AGE_RULES.indexOf(S.age) + 1) % AGE_RULES.length]; sync(); }
  else if (k === 'KeyR') { S.ageSpan = AGE_SPANS[(AGE_SPANS.indexOf(S.ageSpan) + 1) % AGE_SPANS.length]; sync(); }
  else if (k === 'KeyZ') { const x = SCALES; S.scale = x[Math.max(0, Math.min(x.length - 1, x.indexOf(S.scale) + (e.shiftKey ? -1 : 1)))]; sync(); }
  else if (k === 'KeyO') { const o = Object.keys(ORDERS); choose({ order: o[(o.indexOf(S.order) + 1) % o.length] }); }
  else if (k === 'KeyY' || k === 'KeyK') {
    const list = k === 'KeyY' ? (S.years || [0]) : (S.kinds || ['any']);
    const now = k === 'KeyY' ? S.year : S.kind;
    const next = list[(list.indexOf(now) + (e.shiftKey ? -1 : 1) + list.length) % list.length];
    choose(k === 'KeyY' ? { year: next } : { kind: next });
  }
  else if (k === 'KeyG') { const n = Math.max(1, Math.min(S.count, S.flats.length)); S.faceAt = (S.faceAt + (e.shiftKey ? -1 : 1) + n) % n; setFace(true); }
});
let drag = null;
$('#view').addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY }; $('#view').setPointerCapture(e.pointerId); });
$('#view').addEventListener('pointermove', (e) => {
  if (!drag) return;
  if (S.face) setFace(false); // looking around by hand lets go of the photos
  const k = S.fov / $('#view').clientHeight;
  S.yawOffset -= (e.clientX - drag.x) * k;
  S.pitch = Math.max(-90, Math.min(90, S.pitch + (e.clientY - drag.y) * k));
  drag = { x: e.clientX, y: e.clientY };
});
$('#view').addEventListener('pointerup', () => { drag = null; });
$('#view').addEventListener('wheel', (e) => { e.preventDefault(); S.fov = Math.max(20, Math.min(130, S.fov + e.deltaY * 0.05)); }, { passive: false });

renderPlaces();
sync();
setMode(0);
requestAnimationFrame(tick);
goPlace(1);
