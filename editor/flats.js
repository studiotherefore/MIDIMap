// The flat photos layer (experiment 5's "anchored", in the editor): which flat photos are
// around layer A's 360° photo (from the map's coverage tiles), which of them to show (how
// many, within how far, nearest / newest / oldest first, a year, a kind of camera), and
// fading them in and out of the renderer's slots. The renderer draws them (renderer.js).
//
// The editor chooses; the output window and the app's Syphon output are sent the chosen
// photos (mirroring) and only fade them, so they show the same photos.

import { FLAT_FIELDS, camera, kindOf, ageOf, timeOf, yearOf, whereOf, LOOK0 } from '../experiments/lib/flat-photos.js';
import { imagesNearFromTiles, distance } from '../experiments/lib/mapillary.js';
import { SLOTS } from './renderer.js';

export const MAX_SHOWN = 6;
export const REACHES = [15, 30, 60];
export const FADES = [0, 0.8, 2];
export const FEATHERS = [0, 0.08, 0.25];

// The layer's settings (in projects, takes, the mirror and MIDI).
export const FLAT_DEFAULTS = () => ({
  on: false, count: 3, reach: 30, scale: 1.5, fade: 0.8, mix: 0.7, blend: 0, feather: 0.08,
  order: 'nearest', year: 0, kind: 'any', age: 'off', ageSpan: 10, look: { ...LOOK0 },
});

// What the output needs of each chosen photo (the details, without our cached extras).
const KEEP = FLAT_FIELDS.split(',');
export const slim = (d) => Object.fromEntries(KEEP.filter((k) => d[k] !== undefined).map((k) => [k, d[k]]));

export class FlatLayer {
  // graph: the Graph API; map: the editor's map (coverage tiles); photo(url): { ready, img }.
  constructor({ graph, map, photo }) {
    this.graph = graph;
    this.map = map;
    this.photo = photo;
    this.cache = new Map();   // id -> details (the flat photos found so far)
    this.wanted = [];         // details of the photos to show, first first
    this.fades = new Map();   // id -> { d, a (0..1), on }
    this.slots = Array(SLOTS).fill(null); // which photo id each renderer slot holds
    this.area = null;         // flat photos within 60 m of the last search (from the tiles)
    this.lastQuery = null;
    this.querying = false;
    this.pickKey = '';
  }

  // Look for flat photos around `here` (a run photo: lng, lat) once it has moved 20 m from
  // the last search: the coverage tiles say what's there, the Graph API gives the
  // details (camera, lens, date) of the nearest 200, 50 at a time.
  async nearby(here) {
    if (this.querying || !here) return false;
    if (this.lastQuery && distance(this.lastQuery, here) < 20) return false;
    if (!this.map.getSource?.('mly')) return false;
    this.querying = true;
    try {
      const near = imagesNearFromTiles(this.map, here, 60, (p) => !p.is_pano);
      if (!near.length) return false; // tiles still arriving: look again next time
      this.lastQuery = { lng: here.lng, lat: here.lat };
      this.area = near.length;
      const ids = near.slice(0, 200).map((i) => i.id).filter((id) => !this.cache.has(id));
      for (let k = 0; k < ids.length; k += 50) {
        const { data } = await this.graph('images', { image_ids: ids.slice(k, k + 50).join(','), fields: FLAT_FIELDS });
        for (const d of data) if (d.computed_rotation && d.thumb_1024_url) this.cache.set(d.id, d);
      }
      if (this.cache.size > 3000) for (const id of [...this.cache.keys()].slice(0, 1000)) this.cache.delete(id);
      this.pickKey = ''; // pick again with what's new
      return true;
    } finally {
      this.querying = false;
    }
  }

  matches(d, F) {
    return (!F.year || yearOf(d) === F.year) && (F.kind === 'any' || kindOf(d) === F.kind);
  }

  // The photos to show from here: within reach, matching the year and camera, nearest
  // (or newest, or oldest) first, up to MAX_SHOWN (F.count of them are faded in).
  pick(here, F) {
    if (!here) { this.wanted = []; return; }
    const key = `${here.id}:${F.reach}:${F.order}:${F.year}:${F.kind}:${this.cache.size}`;
    if (key === this.pickKey) return;
    this.pickKey = key;
    const by = {
      nearest: (x, y) => x.m - y.m,
      newest: (x, y) => timeOf(y.d) - timeOf(x.d) || x.m - y.m,
      oldest: (x, y) => timeOf(x.d) - timeOf(y.d) || x.m - y.m,
    }[F.order] || ((x, y) => x.m - y.m);
    this.wanted = [...this.cache.values()]
      .filter((d) => this.matches(d, F))
      .map((d) => ({ d, m: distance(here, whereOf(d)) }))
      .filter((f) => f.m <= F.reach)
      .sort(by)
      .slice(0, MAX_SHOWN)
      .map((f) => f.d);
    for (const d of this.wanted) this.photo(d.thumb_1024_url);
  }

  // The years and cameras of the flat photos within 60 m of here, with how many (each
  // counted under the other choice, so the numbers say what you'd get).
  choices(here, F) {
    const years = new Map();
    const kinds = new Map();
    if (here) {
      for (const d of this.cache.values()) {
        if (distance(here, whereOf(d)) > 60) continue;
        const y = yearOf(d);
        if (F.kind === 'any' || kindOf(d) === F.kind) years.set(y, (years.get(y) || 0) + 1);
        if (!F.year || y === F.year) kinds.set(kindOf(d), (kinds.get(kindOf(d)) || 0) + 1);
      }
    }
    if (F.year && !years.has(F.year)) years.set(F.year, 0);
    if (F.kind !== 'any' && !kinds.has(F.kind)) kinds.set(F.kind, 0);
    return { years, kinds };
  }

  // Each frame: fade the wanted ones (the first F.count) in and the rest out, keep each
  // photo in its slot while it shows, and hand the slots to the renderer.
  // panoTime: when layer A's photo was taken (for the age rule).
  update(dt, F, renderer, panoTime) {
    const on = F.on;
    const want = on ? this.wanted.slice(0, F.count) : [];
    const ids = new Set(want.map((d) => d.id));
    for (const d of want) {
      const e = this.fades.get(d.id) || { a: 0 };
      Object.assign(e, { d, on: true });
      this.fades.set(d.id, e);
    }
    const step = F.fade > 0 ? dt / F.fade : 1;
    for (const [id, e] of this.fades) {
      if (!ids.has(id)) e.on = false;
      const ready = this.photo(e.d.thumb_1024_url).ready;
      if (ready || !e.on) e.a = Math.max(0, Math.min(1, e.a + (e.on ? step : -step)));
      if (!e.on && e.a === 0) this.fades.delete(id);
    }
    const show = [...this.fades.entries()].sort((x, y) => (y[1].on - x[1].on) || (y[1].a - x[1].a)).slice(0, SLOTS);
    const keep = new Set(show.map(([id]) => id));
    for (let i = 0; i < SLOTS; i++) if (!keep.has(this.slots[i])) this.slots[i] = null;
    for (const [id] of show) if (!this.slots.includes(id)) this.slots[this.slots.indexOf(null)] = id;
    const rule = { fainter: F.age === 'fainter' || F.age === 'both', sepia: F.age === 'sepia' || F.age === 'both' };
    for (let i = 0; i < SLOTS; i++) {
      const e = this.slots[i] && this.fades.get(this.slots[i]);
      const p = e && this.photo(e.d.thumb_1024_url);
      renderer.setFlat(i, p?.ready && e.a > 0 ? {
        img: p.img, cam: camera(e.d), weight: e.a * e.a * (3 - 2 * e.a),
        age: F.age === 'off' || !panoTime ? 0 : ageOf(e.d, panoTime, F.ageSpan),
      } : null);
    }
    renderer.setFlatLook(on || this.fades.size ? { on: true, mix: F.mix, blend: F.blend, scale: F.scale, feather: F.feather, look: F.look, ...rule } : null);
  }

  // How many are on screen now (fully or fading).
  get showing() {
    return this.slots.filter(Boolean).length;
  }

  clear() {
    this.fades.clear();
    this.slots.fill(null);
    this.wanted = [];
    this.pickKey = '';
  }
}
