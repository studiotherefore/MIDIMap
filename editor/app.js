// MIDIMap editor (phase 1 of EDITOR-PLAN.md): experiment 3's engine (copied, so
// experiment 3 stays frozen) in the editor layout: map + layers + blend on the
// left, the output monitor in the middle, effects/camera/audio/output/info on the
// right, places as pads along the bottom, tempo in the top bar.
// Phase 8 (2026-11-27): experiment 4's performance recorder moved in: takes on
// the beat, overdub, the timeline under the monitor (recorder.js).

/* global maplibregl */
import { readToken, makeGraph, TILES, imagesNearFromTiles, bearing, distance, Run } from '../experiments/lib/mapillary.js';
import { PanoBlend, BLEND_MODES } from './renderer.js';
import { FlatLayer, FLAT_DEFAULTS, MAX_SHOWN, REACHES, FADES, FEATHERS, slim } from './flats.js';
import { SCALES as FLAT_SCALES, LOOK0 as FLAT_LOOK0, AGE_RULES, AGE_SPANS, ORDERS as FLAT_ORDERS, KINDS as FLAT_KINDS } from '../experiments/lib/flat-photos.js';
import { FxChain, PARAMS, PRESETS, neutralLook } from './fx.js';
import { PresetSync } from '../experiments/lib/presets-sync.js';
import { squareMenu } from './menu.js';
import { Kick, KICKS } from './kick.js';
import { ProjectStore, PROJECT_VERSION, migrate, fingerprint, download } from './project.js';
import { Profiles, parse, srcOf, describe, shortName, hardwareName, MINILAB, PROFILE_VERSION } from './midi.js';
import { StreetViewLayer, SV_EFFECTS } from './streetview.js';
import { VideoRecorder, SIZES, loadVideoSettings, saveVideoSettings, describeVideo } from '../experiments/lib/video-recorder.js';
import { Recorder, prepare, frameAt, laneOf, clearLane, trim, overdub, LANE_LABEL, LANE_TITLE } from './recorder.js';
import { DEFAULT_LOCATIONS } from '../js/locations.js';
import { initWarm, warmIds, warmRunData, hydrate, warmPhotoURL, warmPlace } from './warm.js';

const $ = (s) => document.querySelector(s);
// ?output: a clean picture that mirrors the control window (projector window, or
// the MIDIMap app's off-screen Syphon output). No panel, no HUD, no MIDI of its own.
const OUTPUT = new URLSearchParams(location.search).has('output');
const APP_OUTPUT = new URLSearchParams(location.search).has('app'); // the app's own output windows: no hints
if (OUTPUT) document.body.classList.add('output');
const MAX_B_METRES = 40;   // don't show another run's photo if it's further than this from layer A
const START_SLOT = 5;      // Karl-Marx-Allee: ten 360° runs, winter 2021 to spring 2026
// Mapillary's image server is slow and uneven (1–50 s per photo, measured), so
// buffer well ahead and default to the smaller photos.
const AHEAD = 30;

function status(text, error = false) {
  $('#status').textContent = text;
  $('#status').title = text;
  $('#status').className = error ? 'error' : '';
}

// On/off switches (span.sw): set the look; clicks and Space/Enter call `onToggle`.
const setSw = (sel, on) => $(sel).classList.toggle('on', !!on);
function onSwitch(sel, onToggle) {
  const el = $(sel);
  el.addEventListener('click', onToggle);
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); onToggle(); } // Space stays play/pause everywhere
  });
}
// Segmented buttons: mark the one whose data value matches.
const setSeg = (sel, attr, value) => {
  for (const b of $(sel).querySelectorAll(`[data-${attr}]`)) b.classList.toggle('on', b.dataset[attr] === String(value));
};

const token = await readToken();
if (!token) {
  status('No Mapillary token found (config.local.json locally, MAPILLARY_TOKEN on Cloudflare).', true);
  throw new Error('no token');
}
const graph = makeGraph(token);
const renderer = new PanoBlend($('#view'));
const fx = new FxChain(renderer.gl);
const look = neutralLook();
const kick = new Kick();

// ---- state ----------------------------------------------------------------------

const S = {
  runA: null, runB: null, bMode: 'delay', delay: 8,
  index: 0, playing: false, dir: 1, fps: 3,
  mode: 1, mix: 0.5, smooth: 0, sharp: false,
  tempo: false, bpm: 120, stepsPerBeat: 1,
  pitch: 0, fov: 90, follow: true, yawOffset: 0, glance: 0, travel: 0,
  sun: false, sunSpot: null, lockYaw: 0, lockPitch: 0,
  live: true, // L: the output shows the picture (true) or fades to black (false)
  loop: false, loopIn: null, loopOut: null, // I / O / Shift+I: play round a stretch of the run
  source: 'mapillary', svMotion: 'travel',  // layer A: Mapillary runs or Google Street View (G); travel hops, drift turns
  flat: FLAT_DEFAULTS(), // the flat photos layer (N): see flats.js
};
let shown = { a: null, b: null };  // photo ids currently on each layer
let shownA = null;
let otherRuns = [];                // other 360° runs passing within 20 m (layer B candidates)                 // layer A's photo and compass, for finding the sun on demand
let lastStep = 0;
let stalledSince = 0;
window.blend = { S, renderer, fx, look, kick };
Object.defineProperty(window.blend, 'fade', { get: () => fade }); // for tests and the console // for inspecting from the console

// ---- photos -----------------------------------------------------------------------

const images = new Map(); // url -> { ready, img }
await initWarm(); // which photos are kept on this computer (warm-up, U)

// id: the photo's Mapillary id; a warmed photo comes from this computer instead of the network.
function photo(url, id) {
  let e = images.get(url);
  if (!e) {
    e = { ready: false, img: null };
    const img = new Image();
    img.crossOrigin = 'anonymous';
    // Decode in the background before it's used, so a new photo never stalls a frame.
    img.onload = () => {
      if (img.src.startsWith('blob:')) URL.revokeObjectURL(img.src);
      img.decode().catch(() => {}).then(() => { e.ready = true; e.img = img; });
    };
    img.onerror = () => images.delete(url);
    if (id && warmIds.has(id)) warmPhotoURL(id).then((u) => { img.src = u || url; });
    else img.src = url;
    images.set(url, e);
    if (images.size > 200) images.delete(images.keys().next().value);
  }
  return e;
}

// Which photo each layer should show for layer-A frame i.
function framesFor(i) {
  const A = S.runA;
  const a = { run: A, index: i };
  let b = null;
  if (S.bMode === 'delay') {
    b = { run: A, index: Math.min(A.length - 1, Math.max(0, i - S.delay * S.dir)) };
  } else if (S.bMode === 'run' && S.runB) {
    const at = A.at(i);
    if (at) {
      const near = S.runB.nearestIndex(at);
      if (near.index >= 0 && near.metres <= MAX_B_METRES) b = { run: S.runB, index: near.index, metres: near.metres };
    }
  }
  return { a, b };
}

const detail = (f) => f && f.run.at(f.index);
const urlOf = (d) => (S.sharp ? d.url2048 : d.url1024);
const pic = (d) => photo(urlOf(d), S.sharp ? null : d.id); // warm-up keeps the 1024-px photos
const ready = (f) => !f || (detail(f) && pic(detail(f)).ready);

function show(name, f) {
  if (!f) {
    if (name === 'b' && shown.b) { renderer.clearLayer('b'); shown.b = null; }
    return;
  }
  const id = f.run.ids[f.index];
  const d = f.run.at(f.index);
  if (!d || shown[name] === id) return;
  const p = pic(d);
  if (!p.ready) return;
  renderer.setImage(name, p.img, d.compass);
  shown[name] = id;
  if (name === 'a') {
    // Looking for the sun reads the photo's pixels, so it's done once per photo
    // and only while "hold the sun" is on (see tick).
    shownA = { img: p.img, compass: d.compass, checked: false };
    S.sunSpot = null;
  }
}

// ---- hold the sun -----------------------------------------------------------------
// Finds the brightest compact spot in the upper half of a panorama (possible
// because Mapillary's pixels are readable) and returns its direction.

const sunCanvas = Object.assign(document.createElement('canvas'), { width: 256, height: 128 });
const sunCtx = sunCanvas.getContext('2d', { willReadFrequently: true });

function findSun(img, compass) {
  sunCtx.drawImage(img, 0, 0, 256, 128);
  const { data } = sunCtx.getImageData(0, 0, 256, 64);
  const lum = (i) => 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
  let max = 0;
  for (let i = 0; i < data.length; i += 4) max = Math.max(max, lum(i));
  if (max < 230) return null; // no clear sun (overcast, night)
  let cx = 0; let sy = 0; let ys = 0; let n = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (lum(i) < max - 6) continue;
    const px = (i / 4) % 256;
    const py = Math.floor(i / 4 / 256);
    const ang = ((px + 0.5) / 256) * 2 * Math.PI; // average round the wrap
    cx += Math.cos(ang);
    sy += Math.sin(ang);
    ys += py + 0.5;
    n++;
  }
  if (n > 256 * 64 * 0.04) return null; // a big bright area is sky or cloud, not a sun
  const u = (Math.atan2(sy, cx) / (2 * Math.PI) + 1) % 1;
  const v = ys / n / 128;
  return { yaw: (compass + (u - 0.5) * 360 + 360) % 360, pitch: (0.5 - v) * 180 };
}

// The loop, when it's on and the photo is inside it: [in, out].
const loopSpan = () => (S.loop && S.loopIn !== null && S.loopOut !== null && S.loopOut > S.loopIn ? [S.loopIn, S.loopOut] : null);

// The photo after i in the playing direction: round the loop when inside it,
// otherwise along the run (wrapping at its ends, as before).
function nextIndex(i, d = S.dir) {
  const span = loopSpan();
  if (span && i >= span[0] && i <= span[1]) {
    if (d > 0 && i + 1 > span[1]) return span[0];
    if (d < 0 && i - 1 < span[0]) return span[1];
  }
  return (i + d + S.runA.length) % S.runA.length;
}

function prefetch(i) {
  const A = S.runA;
  A.ensure(i - 20, i + AHEAD + 30).catch((err) => status(err.message, true));
  const span = loopSpan();
  if (span) A.ensure(span[0] - 5, span[0] + AHEAD).then(() => A.ensure(span[1] - AHEAD, span[1] + 5)).catch(() => {});
  let j = i;
  for (let k = 0; k < AHEAD; k++) {
    if (k) {
      const n = nextIndex(j);
      if (!span && Math.abs(n - j) !== 1) break; // the run's end
      j = n;
    }
    const { a, b } = framesFor(j);
    if (detail(a)) pic(detail(a));
    if (detail(b)) pic(detail(b));
  }
}

// Direction the run is travelling at frame i (keeps the last one while stationary).
function travelHeading(i) {
  const A = S.runA;
  const here = A.at(i);
  const next = A.at(i + 1) || here;
  const prev = A.at(i - 1) || here;
  if (!here) return S.travel;
  if (next !== here && distance(here, next) > 0.5) return bearing(here, next);
  if (prev !== here && distance(prev, here) > 0.5) return bearing(prev, here);
  return S.travel;
}

// ---- frame loop ---------------------------------------------------------------------

let lastFrame = performance.now();
const FADE_S = 0.6;
let fade = 1;
let svYaw = 0;        // the turn already passed to Street View
let svState = null;   // the output: the editor's panorama and view
let svWhere = null;   // where Street View is (pano, lat, lng, heading, pitch, description)
let sv = null;        // the Street View layer (made near the end of this file)

// One step along the run, if the next photos (both layers) are ready.
// One step: the next Mapillary photo, or a Street View hop (travel; drift turns instead).
function stepOnce(now) {
  if (S.source === 'sv') { if (S.svMotion === 'travel') sv.hop(S.dir); lastStep = now; return; }
  advance(now);
}

function advance(now) {
  const next = nextIndex(S.index);
  const f = framesFor(next);
  if (ready(f.a) && ready(f.b)) {
    S.index = next;
    lastStep = now;
    stalledSince = 0;
    prefetch(next);
  } else if (!stalledSince) {
    stalledSince = now;
    prefetch(next);
  }
}

// ---- tempo ----------------------------------------------------------------------------
// Internal clock: beats at S.bpm from clock.origin; photos change S.stepsPerBeat
// times per beat when S.tempo is on. Built so an external MIDI clock (24 pulses
// per beat) can later set bpm and origin instead.

const clock = { origin: performance.now(), lastStep: -1, taps: [] };
const STEPS_PER_BEAT = [0.25, 0.5, 1, 2, 4];
const beatMs = () => 60000 / S.bpm;
const stepMs = () => beatMs() / S.stepsPerBeat;
const stepDuration = () => (S.tempo ? stepMs() : 1000 / S.fps);
const followingNote = () => { status('The tempo follows the external MIDI clock. C switches back to the internal clock.'); sync(); };

// Change the tempo without jumping the beat: keep the current position within the beat.
function setBpm(bpm) {
  if (external()) return followingNote();
  const now = performance.now();
  const phase = ((now - clock.origin) / beatMs()) % 1;
  S.bpm = Math.max(20, Math.min(300, Math.round(bpm * 10) / 10));
  clock.origin = now - phase * beatMs();
  clock.lastStep = Math.floor((now - clock.origin) / stepMs());
  sync();
}

function setStepsPerBeat(spb) {
  S.stepsPerBeat = spb;
  clock.lastStep = Math.floor((performance.now() - clock.origin) / stepMs());
  sync();
}

// Tap tempo: average the last few taps; the latest tap becomes the downbeat.
function tap() {
  if (external()) return followingNote();
  const now = performance.now();
  const taps = clock.taps;
  if (taps.length && now - taps[taps.length - 1] > 2000) taps.length = 0;
  taps.push(now);
  if (taps.length > 5) taps.shift();
  if (taps.length >= 2) {
    const avg = (taps[taps.length - 1] - taps[0]) / (taps.length - 1);
    S.bpm = Math.max(20, Math.min(300, Math.round(60000 / avg)));
    S.tempo = true;
  }
  clock.origin = now;
  clock.lastStep = 0;
  sync();
}

function toggleTempo() {
  S.tempo = !S.tempo;
  clock.lastStep = Math.floor((performance.now() - clock.origin) / stepMs());
  sync();
}

// ---- external MIDI clock ----------------------------------------------------------------
// Follows a drum machine, DAW or sequencer sending MIDI clock: 24 pulses (0xF8)
// per beat. The BPM comes from the pulse spacing (averaged over two beats) and
// every 24th pulse is a beat. Locked to the tempo, photo steps land on pulses
// (every 24 / steps-per-beat), so they follow tempo changes at once. Start (0xFA)
// goes to beat 1 and plays, Continue (0xFB) plays on from the song position
// (0xF2), Stop (0xFC) pauses. If the pulses stop, the internal clock carries on
// at the last tempo. Clock source is kept in this browser (it's the rig, not a look).

const CLOCK_KEY = 'midimap.fx.clock.v1';
const PULSES = 24;
const LOST_MS = 500; // no pulse for this long: the clock has gone (at 20 BPM a pulse comes every 125 ms)
Object.assign(clock, { source: 'internal', pulses: 0, times: [], lastPulse: 0, input: null, inputName: '', lost: false, running: true });
try {
  if (localStorage.getItem(CLOCK_KEY) === 'external') clock.source = 'external';
} catch {
  /* internal */
}

// True while pulses are arriving and the external clock is chosen.
const external = (now = performance.now()) => clock.source === 'external' && clock.lastPulse > 0 && now - clock.lastPulse < LOST_MS;

// Back to the internal clock, carrying on from the last beat at the last tempo.
function dropExternal(now) {
  clock.lastPulse = 0;
  clock.times.length = 0;
  clock.pulses = 0;
  clock.input = null;
  clock.lastStep = Math.floor((now - clock.origin) / stepMs());
  sync();
}

function setClockSource(source) {
  const now = performance.now();
  if (clock.source === 'external') dropExternal(now);
  clock.source = source;
  clock.lost = false;
  if (source === 'external') S.tempo = true;
  try {
    localStorage.setItem(CLOCK_KEY, source);
  } catch {
    /* this session only */
  }
  sync();
}

// System real-time and song position messages. t: when the message arrived; src: { id, name } of the input.
function onClock([st, a, b], t, src) {
  if (clock.source !== 'external') return;
  const mine = !external(t) || src.id === clock.input; // one clock at a time: the first input that pulses
  if (!mine) return;
  if (st === 0xf8) {
    const arrived = !external(t);
    if (arrived) {
      // A device that never sends Start/Stop counts as running.
      Object.assign(clock, { input: src.id, inputName: src.name, lost: false, running: true });
      clock.times.length = 0;
    }
    clock.lastPulse = t;
    if (arrived) sync();
    const times = clock.times;
    times.push(t);
    if (times.length > 2 * PULSES + 1) times.shift();
    if (times.length >= 7) {
      const bpm = 60000 / (((t - times[0]) / (times.length - 1)) * PULSES);
      // Only show a change of 0.2 BPM or more, so USB timing jitter doesn't make the number flicker.
      if (Math.abs(bpm - S.bpm) >= 0.2) {
        S.bpm = Math.max(20, Math.min(300, Math.round(bpm * 10) / 10));
        sync();
      }
    }
    // Stopped devices usually keep pulsing; the song position only moves while running.
    if (!clock.running) return;
    if (clock.pulses % PULSES === 0) clock.origin = t;
    if (S.playing && S.tempo && clock.pulses % (PULSES / S.stepsPerBeat) === 0) stepOnce(t);
    clock.pulses++;
  } else if (st === 0xfa) {
    clock.pulses = 0; // the next pulse is beat 1
    clock.running = true;
    S.playing = true;
    sync();
  } else if (st === 0xfb) {
    clock.running = true;
    S.playing = true;
    sync();
  } else if (st === 0xfc) {
    clock.running = false;
    clock.lastStep = Math.floor((t - clock.origin) / stepMs());
    S.playing = false;
    sync();
  } else if (st === 0xf2) {
    clock.pulses = ((b << 7) | a) * 6; // song position counts sixteenth notes
  }
}

// When the next beat falls after time t: from the pulses while an external clock
// runs (so beat 1 after Start is right), otherwise from the internal grid.
function beatAfter(t) {
  const bm = beatMs();
  let b;
  if (external() && clock.running) {
    const next = Math.ceil(clock.pulses / PULSES) * PULSES; // pulse number of the next beat
    b = clock.lastPulse + (next - clock.pulses + 1) * (bm / PULSES);
  } else {
    b = clock.origin + Math.ceil((t - clock.origin) / bm) * bm;
  }
  while (b <= t) b += bm;
  return b;
}

// ---- reference kick ---------------------------------------------------------------------
// A kick on every beat while playing, to hear the photo changes against (kick.js).
// K: off → 808 → 909 → off. Volume and offset are kept in this browser; only the
// control window sounds (outputs stay silent). A worker keeps time, since a page's
// own timers slow to once a second when its window is hidden.

const KICK_KEY = 'midimap.fx.kick.v1';
try {
  const saved = JSON.parse(localStorage.getItem(KICK_KEY)) || {};
  if (typeof saved.volume === 'number') kick.volume = saved.volume;
  if (typeof saved.offset === 'number') kick.offset = saved.offset;
} catch {
  /* defaults */
}
const saveKick = () => {
  try {
    localStorage.setItem(KICK_KEY, JSON.stringify({ volume: kick.volume, offset: kick.offset }));
  } catch {
    /* this session only */
  }
};

function setKick(type) {
  kick.type = type;
  if (type !== 'off') {
    kick.start();
    kick.reset();
    if (!S.tempo) toggleTempo();
  }
  sync();
}

if (!OUTPUT) {
  const ticker = new Worker(URL.createObjectURL(new Blob(['setInterval(() => postMessage(0), 25)'], { type: 'text/javascript' })));
  ticker.onmessage = () => {
    if (S.playing || takePlaying()) kick.schedule(beatAfter, beatMs());
    else kick.reset();
  };
}

function tick(now) {
  const dt = Math.min(0.1, (now - lastFrame) / 1000);
  lastFrame = now;
  if (clock.source === 'external' && clock.lastPulse && now - clock.lastPulse >= LOST_MS) {
    clock.lost = true;
    dropExternal(now);
  }
  if (S.runA && S.runA.length) {
    if (S.playing && S.tempo) {
      // Locked to the tempo: step exactly on the grid. A step whose photos
      // aren't loaded yet is skipped, never delayed, so it stays on the beat.
      // (With an external clock running, the pulses step instead: see onClock.
      // Space while the device is stopped plays on this grid at the device's tempo.)
      const k = Math.floor((now - clock.origin) / stepMs());
      if (!(external(now) && clock.running) && k !== clock.lastStep) {
        clock.lastStep = k;
        stepOnce(now);
      }
    } else if (S.playing && now - lastStep >= 1000 / S.fps) {
      stepOnce(now);
    }
    const f = framesFor(S.index);
    show('a', f.a);
    show('b', f.b);

    // Face the direction of travel, turning smoothly rather than snapping each frame.
    const target = S.follow ? travelHeading(S.index) : 0;
    const diff = ((target - S.travel + 540) % 360) - 180;
    S.travel = (S.travel + diff * (1 - Math.exp(-dt * 3)) + 360) % 360;
  }
  if (S.sun && shownA && !shownA.checked) {
    shownA.checked = true;
    S.sunSpot = findSun(shownA.img, shownA.compass);
  }
  let yaw = S.travel + S.yawOffset + S.glance;
  let pitch = S.pitch;
  if (S.sun && S.sunSpot) {
    // Ease toward the sun so the frame holds it without jerking when it's re-found.
    const k = 1 - Math.exp(-dt * 4);
    S.lockYaw = (S.lockYaw + ((((S.sunSpot.yaw - S.lockYaw + 540) % 360) - 180) * k) + 360) % 360;
    S.lockPitch += (S.sunSpot.pitch - S.lockPitch) * k;
    yaw = S.lockYaw + S.glance;
    pitch = S.lockPitch;
  } else {
    S.lockYaw = yaw;
    S.lockPitch = pitch;
  }
  // Live fades the output to black and back (FADE_S). The editor's monitor keeps
  // showing the picture (dimmed and marked) so you can prepare the next thing,
  // except while recording: a recording is what the audience sees.
  fade = Math.max(0, Math.min(1, fade + (S.live ? dt : -dt) / FADE_S));
  if (S.source === 'sv') {
    // Google draws the picture; we move it and lay the look over it.
    if (OUTPUT) sv.follow(svState || {}, dt);
    else {
      const dragged = sv.drive({ dt, playing: S.playing, motion: S.svMotion, dir: S.dir, degPerSec: S.fps * 3, turn: S.yawOffset - svYaw, pitch: S.pitch, fov: S.fov, glance: S.glance });
      svYaw = S.yawOffset;
      if (dragged !== null) S.pitch = dragged;
    }
    sv.look(look, OUTPUT ? fade : 1, now);
  } else {
    const [w, h] = renderer.fitCanvas();
    fx.resize(w, h);
    updateFlats(dt);
    renderer.render({ yaw, pitch, fov: S.fov }, { mode: S.mode, mix: S.mix }, S.smooth * stepDuration(), fx.sceneTarget);
    fx.render(look, now, OUTPUT || recorder ? fade : 1);
    if (recorder) recorder.frame($('#view'));
  }
  if (!OUTPUT) takeTick(dt * 1000, now);
  hud(now);
  if (!OUTPUT) postIfMoved();
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

let hudAt = 0;
const spbLabel = (spb) => ({ 0.25: '1 step per 4 beats', 0.5: '1 step per 2 beats', 1: '1 step per beat', 2: '2 steps per beat', 4: '4 steps per beat' })[spb];

// The beat light flashes for the first tenth of each beat (checked every frame).
function beatLight(now) {
  const on = ((now - clock.origin) % beatMs() + beatMs()) % beatMs() < Math.min(120, beatMs() * 0.3);
  $('#beat-light').classList.toggle('on', on);
  $('#hud-beat').classList.toggle('on', on && S.tempo);
}

function hud(now) {
  beatLight(now);
  if (now - hudAt < 150) return;
  hudAt = now;
  const A = S.runA;
  const a = A && A.at(S.index);
  $('#hud-a').textContent = a ? `A ${day(a.captured_at)} · frame ${S.index + 1}/${A.length}` : '';
  let b = 'B off';
  if (S.bMode === 'delay') b = `B same run, ${S.delay} frames behind`;
  if (S.bMode === 'run') {
    const f = A && framesFor(S.index).b;
    const d = f && detail(f);
    b = d ? `B ${day(d.captured_at)} · ${Math.round(f.metres)} m away` : 'B other run: no photo within 40 m here';
  }
  $('#hud-b').textContent = b;
  $('#hud-buffer').textContent = A ? `buffered ${buffered()} frames ahead` : '';
  if (S.source === 'sv') {
    $('#hud-a').textContent = `street view · ${svWhere?.description || (sv?.ready ? 'here' : 'loading…')} · ${S.svMotion}`;
    $('#hud-b').textContent = '';
    $('#hud-buffer').textContent = '';
  }
  const ext = external(now);
  const kickLabel = kick.type === 'off' ? '' : ` · ${kick.type} kick`;
  $('#hud-tempo').textContent = S.tempo ? `♩ ${S.bpm}${ext ? ' MIDI clock' : ''} · ${spbLabel(S.stepsPerBeat)}${kickLabel}` : '';
  $('#clock-status').textContent = clockStatus(ext);
  $('#clock-status').classList.toggle('error', clock.source === 'external' && !ext);
  $('#hud-wait').textContent = stalledSince && now - stalledSince > 400 ? 'waiting for photos…' : '';
  syncCamera();
  // The panels under the picture: a problem there must never stop the picture.
  if (!OUTPUT) {
    try { drawStrip(); runFacts(); placeFacts(); } catch (err) { console.warn('panel', err); }
  }
}

const day = (ms) => new Date(ms).toISOString().slice(0, 10);

function clockStatus(ext) {
  if (clock.source === 'internal') return 'Internal clock. C follows an external MIDI clock instead.';
  if (ext) return `Following MIDI clock from ${clock.inputName}: ${S.bpm} BPM${S.playing ? '' : ', stopped (Start on the device plays)'}.`;
  if (clock.lost) return `MIDI clock stopped arriving: carrying on with the internal clock at ${S.bpm} BPM until it's back.`;
  return 'Waiting for MIDI clock: start your drum machine, DAW or sequencer (set to send clock to this Mac). Until then the internal clock runs.';
}

// How many upcoming frames (both layers) are already downloaded.
function buffered() {
  let n = 0;
  let j = S.index;
  for (let k = 1; k <= AHEAD; k++) {
    const next = nextIndex(j);
    if (!loopSpan() && Math.abs(next - j) !== 1) break;
    j = next;
    const f = framesFor(j);
    if (!(ready(f.a) && ready(f.b))) break;
    n++;
  }
  return n;
}

// ---- choosing runs -------------------------------------------------------------------

// Each jump (a place, a project, a map click) takes a ticket; a jump overtaken
// by a newer one while it was loading gives up, so the last one asked for wins.
let nav = 0;

// A warmed run (U) needs no network for its kept part; any other loads from Mapillary.
async function loadRun(sequenceId) {
  const kept = await warmRunData(sequenceId);
  return kept ? hydrate(new Run(graph, sequenceId), kept) : new Run(graph, sequenceId).load();
}

async function startRun(sequenceId, imageId, ticket = ++nav) {
  status('Loading run…');
  try {
    const run = await loadRun(sequenceId);
    const index = Math.max(0, run.ids.indexOf(imageId));
    await run.ensure(index - 20, index + 60);
    if (ticket !== nav) return;
    S.runA = run;
    S.index = index;
    if (!OUTPUT) Object.assign(S, { loop: false, loopIn: null, loopOut: null });
    shown = { a: null, b: null };
    renderer.clearLayer('a');
    renderer.clearLayer('b');
    S.travel = travelHeading(index);
    if (S.bMode === 'run') setBMode('delay');
    S.runB = null;
    const a = run.at(index);
    $('#a-info').textContent = `Run from ${day(a.captured_at)}, ${run.length} photos.`;
    status('');
    listOtherRuns();
    prefetch(index);
  } catch (err) {
    status(`Could not load that run: ${err.message}`, true);
  }
}

async function useRunB(sequenceId, li) {
  status('Loading the other run…');
  try {
    const run = await loadRun(sequenceId);
    await run.ensure(0, run.length);
    S.runB = run;
    shown.b = null;
    for (const el of document.querySelectorAll('#runs li')) el.classList.toggle('on', el === li);
    setBMode('run');
    status('');
  } catch (err) {
    status(`Could not load that run: ${err.message}`, true);
  }
}

// Other 360° runs passing within 20 m of layer A's current photo.
function listOtherRuns() {
  const a = S.runA && S.runA.at(S.index);
  if (!a) return;
  const near = imagesNearFromTiles(map, a, 20, (p) => p.is_pano && p.sequence_id !== S.runA.id);
  const runs = new Map();
  for (const img of near) if (!runs.has(img.sequence)) runs.set(img.sequence, img);
  const list = [...runs.values()].sort((x, y) => x.captured_at - y.captured_at);
  otherRuns = list;
  $('#runs').replaceChildren(...(list.length ? list.map((img) => {
    const li = document.createElement('li');
    li.innerHTML = `<span>${day(img.captured_at)}</span><span class="dim">${Math.round(img.metres)} m</span>`;
    li.addEventListener('click', () => useRunB(img.sequence, li));
    return li;
  }) : [Object.assign(document.createElement('li'), { textContent: 'none within 20 m of here' })]));
}

// ---- map --------------------------------------------------------------------------

const start = DEFAULT_LOCATIONS[START_SLOT];
const map = new maplibregl.Map({
  container: 'map',
  style: {
    version: 8,
    sources: { osm: { type: 'raster', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], tileSize: 256, maxzoom: 19,
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' } },
    // Brightness min > max turns the light OpenStreetMap tiles dark (Drift's dark map look).
    layers: [{ id: 'osm', type: 'raster', source: 'osm', paint: { 'raster-saturation': -1, 'raster-brightness-min': 0.62, 'raster-brightness-max': 0.02, 'raster-contrast': 0.15 } }],
  },
  center: [start.lng, start.lat],
  zoom: 16,
  attributionControl: { compact: true },
});
new ResizeObserver(() => map.resize()).observe($('#map'));
window.blend.map = map;
window.blend.findRun = (...a) => findRun(...a); // for tests and the console
const mapIdle = () => new Promise((r) => (map.loaded() && map.areTilesLoaded() ? r() : map.once('idle', r)));

// ---- the flat photos layer (experiment 5's "anchored"; flats.js chooses, renderer.js draws) --------
// Flat photos taken near layer A's 360° photo, inside the view where their cameras pointed,
// with their own look and the age rule. Mapillary only (Google's picture can't be drawn into).
const flats = new FlatLayer({ graph, map, photo: (url) => photo(url) });
window.blend.flats = flats;
function updateFlats(dt) {
  const F = S.flat;
  const here = S.runA?.at(S.index);
  if (!OUTPUT && F.on && here) {
    flats.nearby(here).then((found) => { if (found) syncFlat(); }).catch((err) => status(`Flat photos: ${err.message}`, true));
    const before = flats.pickKey;
    flats.pick(here, F);
    if (flats.pickKey !== before) syncFlat();
  }
  flats.update(dt, F, renderer, here ? new Date(here.captured_at).getTime() : 0);
}
function setFlat(change) {
  Object.assign(S.flat, change);
  flats.pickKey = '';
  syncFlat();
  if (!OUTPUT) postState();
}
// Round a list (O, Y, X, A): d = 1 next, -1 back. stepFlat stops at the ends (J, E).
function cycleFlat(key, list, d = 1) {
  const i = list.indexOf(S.flat[key]);
  setFlat({ [key]: list[((i < 0 ? 0 : i) + d + list.length) % list.length] });
}
function stepFlat(key, list, d) {
  const i = list.indexOf(S.flat[key]);
  setFlat({ [key]: list[Math.max(0, Math.min(list.length - 1, (i < 0 ? 0 : i) + d))] });
}
// The years and cameras to choose from here (any first), from the flat photos within 60 m.
function flatChoiceLists() {
  const { years, kinds } = flats.choices(S.runA?.at(S.index), S.flat);
  return { years: [0, ...[...years.keys()].sort((x, y) => x - y)], kinds: ['any', ...Object.keys(FLAT_KINDS).filter((k) => k !== 'any' && kinds.has(k))], counts: { years, kinds } };
}

let flatChoicesKey = '';
function syncFlat() {
  if (OUTPUT) return;
  const F = S.flat;
  setSw('#flat-on', F.on);
  $('#flat-body').hidden = !F.on;
  $('#flat-off-note').hidden = F.on;
  [...$('#flat-modes').children].forEach((b, i) => b.classList.toggle('on', i === F.blend));
  $('#flat-mix').value = F.mix;
  $('#flat-mix-val').textContent = F.mix.toFixed(2);
  setSeg('#flat-count', 'n', F.count);
  setSeg('#flat-reach', 'm', F.reach);
  setSeg('#flat-scale', 'x', F.scale);
  setSeg('#flat-fade', 's', F.fade);
  setSeg('#flat-feather', 'f', F.feather);
  setSeg('#flat-order', 'o', F.order);
  setSeg('#flat-age', 'a', F.age);
  setSeg('#flat-span', 'y', F.ageSpan);
  for (const k of ['brightness', 'contrast', 'saturation', 'hue', 'tint']) {
    const el = $(`#flat-${k}`);
    if (document.activeElement !== el) el.value = F.look[k];
    $(`#flat-${k}-val`).textContent = k === 'hue' ? `${Math.round(F.look.hue)}°` : F.look[k].toFixed(2);
  }
  $('#flat-colour').value = '#' + ['tint_r', 'tint_g', 'tint_b'].map((c) => Math.round(F.look[c] * 255).toString(16).padStart(2, '0')).join('');
  // Year and camera buttons: what's here, with how many.
  const { years, kinds, counts } = flatChoiceLists();
  const key = JSON.stringify([years, kinds, [...counts.years], [...counts.kinds]]);
  if (key !== flatChoicesKey) {
    flatChoicesKey = key;
    $('#flat-year').innerHTML = years.map((y) => `<button data-y="${y}" title="${y ? `${counts.years.get(y)} flat photo${counts.years.get(y) === 1 ? '' : 's'} from ${y} within 60 m` : 'any year'}">${y ? `${y}<small>${counts.years.get(y)}</small>` : 'any'}</button>`).join('');
    $('#flat-kind').innerHTML = kinds.map((k) => `<button data-k="${k}" title="${k === 'any' ? 'any kind of camera' : `${counts.kinds.get(k)} ${FLAT_KINDS[k]} photo${counts.kinds.get(k) === 1 ? '' : 's'} within 60 m`}">${k === 'any' ? 'any' : `${FLAT_KINDS[k]}<small>${counts.kinds.get(k)}</small>`}</button>`).join('');
  }
  setSeg('#flat-year', 'y', F.year);
  setSeg('#flat-kind', 'k', F.kind);
  const n = Math.min(F.count, flats.wanted.length);
  const which = [F.order !== 'nearest' && F.order, F.year, F.kind !== 'any' && FLAT_KINDS[F.kind]].filter(Boolean).join(', ');
  $('#flat-facts').textContent = !F.on ? '' : S.source === 'sv' ? 'not with street view' : flats.area === null ? 'looking…'
    : n ? `${n} within ${F.reach} m${which ? ` (${which})` : ''} · ${flats.area} here` : `none${which ? ` (${which})` : ''} within ${F.reach} m`;
}

if (!OUTPUT) {
  $('#flat-modes').replaceChildren(...BLEND_MODES.map((name, i) => {
    const b = document.createElement('button');
    b.textContent = name;
    b.addEventListener('click', () => { setFlat({ blend: i }); b.blur(); });
    return b;
  }));
  onSwitch('#flat-on', () => setFlat({ on: !S.flat.on }));
  const segClick = (sel, fn) => $(sel).addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { fn(b.dataset); b.blur(); } });
  segClick('#flat-count', (d) => setFlat({ count: +d.n }));
  segClick('#flat-reach', (d) => setFlat({ reach: +d.m }));
  segClick('#flat-scale', (d) => setFlat({ scale: +d.x }));
  segClick('#flat-fade', (d) => setFlat({ fade: +d.s }));
  segClick('#flat-feather', (d) => setFlat({ feather: +d.f }));
  segClick('#flat-order', (d) => setFlat({ order: d.o }));
  segClick('#flat-year', (d) => setFlat({ year: +d.y }));
  segClick('#flat-kind', (d) => setFlat({ kind: d.k }));
  segClick('#flat-age', (d) => setFlat({ age: d.a }));
  segClick('#flat-span', (d) => setFlat({ ageSpan: +d.y }));
  // Sliders: the mouse lets go of them by itself; from the keys, Tab to one, ← →, then Esc or Enter.
  const slider = (sel, fn) => {
    const el = $(sel);
    el.addEventListener('input', () => fn(+el.value));
    el.addEventListener('pointerup', () => el.blur());
    el.addEventListener('keydown', (e) => { if (e.key === 'Escape' || e.key === 'Enter') el.blur(); });
  };
  slider('#flat-mix', (v) => setFlat({ mix: v }));
  for (const k of ['brightness', 'contrast', 'saturation', 'hue', 'tint']) slider(`#flat-${k}`, (v) => setFlat({ look: { ...S.flat.look, [k]: v } }));
  $('#flat-colour').addEventListener('input', (e) => {
    const v = e.target.value;
    const [tint_r, tint_g, tint_b] = [1, 3, 5].map((i) => parseInt(v.slice(i, i + 2), 16) / 255);
    setFlat({ look: { ...S.flat.look, tint_r, tint_g, tint_b, tint: S.flat.look.tint || 0.5 } }); // a colour with no tint would show nothing
  });
  $('#flat-colour').addEventListener('change', (e) => e.target.blur());
  $('#flat-look-reset').addEventListener('click', () => { setFlat({ look: { ...FLAT_LOOK0 } }); $('#flat-look-reset').blur(); });
  setInterval(() => { if (S.flat.on) syncFlat(); }, 1000); // the counts follow as you move
}

map.on('load', () => {
  map.addSource('mly', { type: 'vector', tiles: [`${TILES}?access_token=${encodeURIComponent(token)}`], minzoom: 0, maxzoom: 14 });
  map.addLayer({ id: 'pano-runs', type: 'line', source: 'mly', 'source-layer': 'sequence', filter: ['==', ['get', 'is_pano'], true],
    paint: { 'line-color': '#35d07f', 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1, 17, 3] } });
  if (!OUTPUT) startingPlace();
});

const here = Object.assign(document.createElement('div'), { style: 'width:0;height:0;border-left:6px solid transparent;border-right:6px solid transparent;border-bottom:14px solid #ff5a36' });
const marker = new maplibregl.Marker({ element: here, rotationAlignment: 'map' });
let listedAt = null;
let followedId = null;
var searching = 0; // findRun in progress: the map stays where the search is
setInterval(() => {
  if (S.source === 'sv') {
    const w = sv.where();
    if (w?.lat !== undefined) {
      marker.setLngLat({ lat: w.lat, lng: w.lng }).setRotation(w.heading).addTo(map);
      if (w.pano !== followedId) { followedId = w.pano; if (!map.getBounds().contains([w.lng, w.lat])) map.easeTo({ center: [w.lng, w.lat] }); }
    }
    return;
  }
  const a = S.runA && S.runA.at(S.index);
  if (!a) return;
  marker.setLngLat(a).setRotation(S.travel + S.yawOffset + S.glance).addTo(map);
  // Follow the playing photo only when it changes, so the map can be panned
  // freely and a jump elsewhere isn't pulled back to the current run.
  const id = S.runA.ids[S.index];
  if (id !== followedId && !searching) {
    followedId = id;
    if (!map.getBounds().contains(a)) map.easeTo({ center: a });
  }
  if (!listedAt || distance(listedAt, a) > 40) {
    listedAt = a;
    listOtherRuns();
  }
}, 400);

// moved: the map was just moved, so wait for the new area's coverage before searching.
async function openNear(lngLat, metres, label, moved = false) {
  const ticket = ++nav;
  const img = await findRun(lngLat, metres, moved);
  if (!img) return status(`No 360° photo within ${metres} m of ${label || 'that spot'}. Try a green line on the map.`);
  listedAt = null;
  if (ticket !== nav) return;
  await startRun(img.sequence, img.id, ticket);
}

// The 360° photo to start from near a point, from the map's coverage tiles (null if none).
// longest: pick the longest run passing within reach (warm-up), not the nearest photo's.
async function findRun(lngLat, metres, moved = false, longest = false) {
  // While the search waits for the map, the playing photo mustn't pull the map back to it.
  searching++;
  try { return await findRunHere(lngLat, metres, moved, longest); } finally { searching--; }
}
async function findRunHere(lngLat, metres, moved, longest) {
  const limit = new Promise((r) => setTimeout(r, 15000)); // a map that never settles mustn't hang a jump
  await Promise.race([moved ? new Promise((r) => map.once('idle', r)) : mapIdle(), limit]);
  // The coverage tiles can still be arriving when the map first says it's idle: look again a few times.
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 1500));
    const near = imagesNearFromTiles(map, lngLat, metres, (p) => p.is_pano);
    if (!near.length) continue;
    // Prefer a proper run (20+ photos loaded in the map tiles) over a lone 360° photo, which can't play.
    const counts = new Map();
    for (const f of map.querySourceFeatures('mly', { sourceLayer: 'image', filter: ['==', ['get', 'is_pano'], true] })) {
      counts.set(f.properties.sequence_id, (counts.get(f.properties.sequence_id) || 0) + 1);
    }
    if (longest) return near.reduce((best, i) => ((counts.get(i.sequence) || 0) > (counts.get(best.sequence) || 0) ? i : best), near[0]);
    return near.find((i) => (counts.get(i.sequence) || 0) >= 20) || near[0];
  }
  return null;
}

map.on('click', (e) => {
  if (map.getZoom() < 14) return map.easeTo({ center: e.lngLat, zoom: 16 });
  if (S.source === 'sv') return svGo({ lat: e.lngLat.lat, lng: e.lngLat.lng, name: 'the map' });
  return openNear(e.lngLat, 30);
});

// ---- place slots -------------------------------------------------------------------------
// Eight slots (one bank; more banks can come later). A slot is a 360° place:
// a search point { name, lat, lng } that finds the nearest run, or an exact
// photo { name, lat, lng, sequence, image } stored from what's playing.
// Kept in this browser and saved with presets.

const SLOT_COUNT = 8;
const SLOTS_KEY = 'midimap.fx.slots.v1';
const DEFAULT_SLOTS = [
  { name: 'Times Square, New York', lat: 40.7580, lng: -73.9855 },
  { name: 'Shibuya Crossing, Tokyo', lat: 35.6595, lng: 139.7005 },
  { name: 'Piazza San Marco, Venice', lat: 45.4341, lng: 12.3388 },
  { name: 'Badwater Road, Death Valley', lat: 36.2306, lng: -116.7723, sequence: 'tUm84JCwc2vklEQZ169yrz', image: '1674249717356348' },
  { name: 'Karl-Marx-Allee, Berlin', lat: 52.5178, lng: 13.4350 },
  { name: 'Champs-Élysées, Paris', lat: 48.8698, lng: 2.3078 },
  { name: 'Damrak, Amsterdam', lat: 52.3760, lng: 4.8970 },
  { name: 'Esplanadi, Helsinki', lat: 60.1675, lng: 24.9480 },
];
let slots = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem(SLOTS_KEY));
    if (Array.isArray(saved) && saved.length === SLOT_COUNT) return saved;
  } catch {
    /* defaults */
  }
  return DEFAULT_SLOTS.map((x) => ({ ...x }));
})();
let currentSlot = null;

function saveSlots() {
  try {
    localStorage.setItem(SLOTS_KEY, JSON.stringify(slots));
  } catch {
    /* this session only */
  }
  renderSlots();
}

function goSlot(n) {
  const slot = slots[n - 1];
  if (!slot) return;
  if (slot.take) { currentSlot = n; markSlots(); return launchTake(slot.take); }
  currentSlot = n;
  markSlots();
  map.jumpTo({ center: [slot.lng, slot.lat], zoom: 16 });
  status(`Going to ${slot.name}…`);
  if (slot.source === 'sv') return setSource('sv', slot);
  if (S.source === 'sv') setSource('mapillary', null);
  if (slot.sequence) startRun(slot.sequence, slot.image);
  else openNear(slot, 400, slot.name, true);
}

// A short name for a stored place: the nearest known place within 3 km, else coordinates.
function placeName(at) {
  const known = [...DEFAULT_SLOTS, ...Object.values(DEFAULT_LOCATIONS), ...slots];
  const near = known.map((k) => ({ k, m: distance(at, k) })).sort((x, y) => x.m - y.m)[0];
  const base = near && near.m < 3000 ? near.k.name.split(' · ')[0] : `${at.lat.toFixed(3)}, ${at.lng.toFixed(3)}`;
  return `${base} · ${day(at.captured_at)}`;
}

function storeSlot(n) {
  if (S.source === 'sv') {
    const w = sv.where();
    if (!w || w.lat === undefined) return status('Street View has nothing to store yet.');
    slots[n - 1] = { source: 'sv', name: w.description || `${w.lat.toFixed(3)}, ${w.lng.toFixed(3)}`, lat: w.lat, lng: w.lng, pano: w.pano, heading: w.heading, pitch: w.pitch };
    currentSlot = n;
    saveSlots();
    return status(`Stored this Street View in place ${n}. Press ${n} to come back to it.`);
  }
  const a = S.runA && S.runA.at(S.index);
  if (!a) return status('Nothing playing to store yet.');
  slots[n - 1] = { name: placeName(a), lat: a.lat, lng: a.lng, sequence: S.runA.id, image: S.runA.ids[S.index] };
  currentSlot = n;
  saveSlots();
  status(`Stored this photo in slot ${n}. Press ${n} to come back to it.`);
}

// A take's length, read from storage (the pads are drawn before the takes are loaded).
function storedTakeBeats(name) {
  try { return JSON.parse(localStorage.getItem('midimap.record.takes.v1'))?.[name]?.beats || 0; } catch { return 0; }
}

// The places row: one pad per slot. Click = go; double-click the name to rename;
// the ⤓ button (or Option+number) stores the playing photo there.
function renderSlots() {
  $('#slots').replaceChildren(...slots.map((slot, i) => {
    const n = i + 1;
    const pad = document.createElement('div');
    pad.className = `slot${n === currentSlot ? ' on' : ''}`;
    pad.dataset.learn = `place.${n}`;
    pad.title = `Key ${n}`;
    pad.innerHTML = `<span class="n"><b>${n}</b><span class="name" spellcheck="false" title="Double-click to rename"></span></span>` +
      `<span class="src${slot.take ? ' tk' : slot.source === 'sv' ? ' sv' : ''}">${slot.take ? `take · ${storedTakeBeats(slot.take) ? `${storedTakeBeats(slot.take)} beats` : 'missing'}` : slot.source === 'sv' ? 'street view · exact view' : slot.sequence ? 'mapillary · exact photo' : 'mapillary · nearest run'}</span>` +
      `<button class="store" title="Store the playing photo here (Option+${n})">⤓</button><span class="warm"></span>`;
    const name = pad.querySelector('.name');
    name.textContent = slot.name;
    name.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      name.contentEditable = 'true';
      name.focus();
      document.getSelection().selectAllChildren(name);
    });
    name.addEventListener('click', (e) => { if (name.isContentEditable) e.stopPropagation(); });
    name.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); name.blur(); }
      if (e.key === 'Escape') { name.textContent = slot.name; name.blur(); }
    });
    name.addEventListener('blur', () => {
      name.contentEditable = 'false';
      const v = name.textContent.trim();
      if (v && v !== slot.name) { slot.name = v; saveSlots(); } else renderSlots();
    });
    pad.addEventListener('click', () => goSlot(n));
    pad.querySelector('.store').addEventListener('click', (e) => { e.stopPropagation(); storeSlot(n); });
    return pad;
  }));
  markSlots();
  setTimeout(() => { renderLearn(); markWarm(); }, 0); // after the first render, once the MIDI and warm-up code has loaded
}

// Mark the playing place without rebuilding the pads (a rebuild would swallow a double-click).
function markSlots() {
  [...$('#slots').children].forEach((pad, i) => pad.classList.toggle('on', i + 1 === currentSlot));
  const now = slots[currentSlot - 1];
  $('#pads-now').textContent = now ? `${currentSlot} ${now.name}` : '';
}
renderSlots();

function setSlots(list) {
  if (!Array.isArray(list) || list.length !== SLOT_COUNT) return;
  slots = list.map((x) => ({ ...x }));
  saveSlots();
}

// ---- controls ------------------------------------------------------------------------

$('#modes').replaceChildren(...BLEND_MODES.map((name, i) => {
  const b = document.createElement('button');
  b.textContent = name;
  b.title = `${i + 1} ${name} ([ ])`;
  b.addEventListener('click', () => { S.mode = i; sync(); });
  return b;
}));

function setBMode(mode) {
  S.bMode = mode;
  shown.b = null;
  if (mode !== 'run') for (const el of document.querySelectorAll('#runs li')) el.classList.remove('on');
  sync();
}

// Reflect the state in the controls (after MIDI or keyboard changes).
function sync() {
  setSw('#tempo', S.tempo);
  if (document.activeElement !== $('#bpm')) $('#bpm').value = S.bpm;
  setSeg('#spb', 'spb', S.stepsPerBeat);
  setSeg('#clock-source', 'clock', clock.source);
  setSeg('#kick-type', 'kick', kick.type);
  $('#bpm').disabled = $('#tap').disabled = $('#bpm-down').disabled = $('#bpm-up').disabled = external();
  $('#speed').hidden = S.tempo;
  $('#speed-locked').hidden = !S.tempo;
  $('#mix').value = S.mix;
  $('#mix-val').textContent = S.mix.toFixed(2);
  $('#smooth').value = S.smooth;
  $('#smooth-val').textContent = S.smooth.toFixed(2);
  $('#delay').value = S.delay;
  $('#delay-val').textContent = S.delay;
  $('#fps').value = S.fps;
  $('#fps-val').textContent = S.fps;
  setSw('#follow', S.follow);
  setSw('#sun', S.sun);
  setSw('#sharp', S.sharp);
  $('#play').textContent = S.playing ? '❚❚ pause' : '▶ play';
  $('#play').classList.toggle('on', S.playing);
  setSeg('#direction', 'dir', S.dir);
  setSeg('#bmode', 'b', S.bMode);
  [...$('#modes').children].forEach((b, i) => b.classList.toggle('on', i === S.mode));
  syncCamera();
  if (!OUTPUT) {
    syncFlat();
    renderLive();
    if (sv) { renderSource(); setSeg('#sv-motion', 'motion', S.svMotion); }
    setSw('#loop', S.loop);
    $('#loop-in').classList.toggle('on', S.loopIn !== null);
    $('#loop-out').classList.toggle('on', S.loopOut !== null);
    markLoopButtons();
  }
}

// Camera values also change by dragging the picture, the wheel and MIDI, so
// the frame loop refreshes these too.
function syncCamera() {
  if (document.activeElement !== $('#fov')) $('#fov').value = S.fov;
  if (document.activeElement !== $('#pitch')) $('#pitch').value = S.pitch;
  $('#fov-val').textContent = `${Math.round(S.fov)}°`;
  $('#pitch-val').textContent = `${Math.round(S.pitch)}°`;
}
sync();

$('#mix').addEventListener('input', (e) => { S.mix = +e.target.value; sync(); });
$('#smooth').addEventListener('input', (e) => { S.smooth = +e.target.value; sync(); });
$('#delay').addEventListener('input', (e) => { S.delay = +e.target.value; shown.b = null; sync(); });
$('#fps').addEventListener('input', (e) => { S.fps = +e.target.value; sync(); });
$('#fov').addEventListener('input', (e) => { S.fov = +e.target.value; syncCamera(); });
$('#pitch').addEventListener('input', (e) => { S.pitch = +e.target.value; syncCamera(); });
onSwitch('#sharp', () => { S.sharp = !S.sharp; shown = { a: null, b: null }; if (S.runA) prefetch(S.index); sync(); });
onSwitch('#follow', () => {
  S.follow = !S.follow;
  S.yawOffset = S.follow ? 0 : S.travel + S.yawOffset;
  if (!S.follow) S.travel = 0;
  sync();
});
for (const b of $('#bmode').querySelectorAll('[data-b]')) {
  b.addEventListener('click', () => {
    if (b.dataset.b === 'run' && !S.runB) {
      status('Pick one of the other runs in the list under layer b first.');
      return;
    }
    setBMode(b.dataset.b);
  });
}

// Playing starts on the next step of the tempo grid, not with an off-beat step straight away.
const togglePlay = () => {
  S.playing = !S.playing;
  lastStep = 0;
  clock.lastStep = Math.floor((performance.now() - clock.origin) / stepMs());
  sync();
};
const step = (d) => { if (S.runA) { S.index = (S.index + d + S.runA.length) % S.runA.length; prefetch(S.index); } };
$('#play').addEventListener('click', togglePlay);
$('#step-back').addEventListener('click', () => step(-1));
$('#step-fwd').addEventListener('click', () => step(1));
for (const b of $('#direction').querySelectorAll('[data-dir]')) b.addEventListener('click', () => { S.dir = +b.dataset.dir; shown.b = null; sync(); });
$('#sky').addEventListener('click', () => { S.pitch = 90; syncCamera(); });
$('#horizon').addEventListener('click', () => { S.pitch = 0; syncCamera(); });

// Tabs: the inspector (right) and the panel under the monitor. Buttons carry
// data-<attr>; panels carry data-<attr>-panel with the same value.
function tabs(bar, attr) {
  const buttons = [...$(bar).querySelectorAll(`[data-${attr}]`)];
  for (const b of buttons) {
    b.addEventListener('click', () => {
      for (const x of buttons) x.classList.toggle('on', x === b);
      for (const p of document.querySelectorAll(`[data-${attr}-panel]`)) p.hidden = p.getAttribute(`data-${attr}-panel`) !== b.dataset[attr];
    });
  }
}
tabs('#insp-tabs', 'tab');

// The places row folds away (P).
const togglePads = () => $('#pads').classList.toggle('closed');
$('#pads-head').addEventListener('click', togglePads);

// H: the picture only.
const toggleBare = () => document.body.classList.toggle('bare');

$('#midi-btn').addEventListener('click', () => { $('#midi-panel').hidden = !$('#midi-panel').hidden; });

window.addEventListener('keydown', (e) => {
  // ⌘S saves the project (⇧⌘S: save as), from anywhere, even while typing.
  if ((e.metaKey || e.ctrlKey) && e.code === 'KeyS' && !OUTPUT) {
    e.preventDefault();
    if (e.shiftKey) openProjectMenu(true); else saveProject();
    return;
  }
  if (e.target.closest('input, select, [contenteditable]')) return;
  // ⌘Z: undo (again: redo) the last overdub. In a text field it stays the field's own undo.
  if ((e.metaKey || e.ctrlKey) && e.code === 'KeyZ' && !OUTPUT) { e.preventDefault(); undoOverdub(); return; }
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  else if (e.code === 'ArrowRight') step(1);
  else if (e.code === 'ArrowLeft') step(-1);
  else if (e.code === 'ArrowUp') { e.preventDefault(); S.pitch = 90; }
  else if (e.code === 'ArrowDown') { e.preventDefault(); S.pitch = 0; }
  else if (e.code === 'KeyR') { S.dir = -S.dir; shown.b = null; sync(); }
  else if (e.code === 'KeyH') toggleBare();
  else if (e.code === 'KeyP') togglePads();
  else if (e.code === 'KeyF') { if (OUTPUT) { if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen(); } else fullscreen(); }
  else if (e.code === 'KeyL' && !OUTPUT) setLive(!S.live);
  else if (e.code === 'KeyS') toggleSun();
  else if (e.code === 'KeyG' && !OUTPUT) setSource(S.source === 'sv' ? 'mapillary' : 'sv');
  else if (e.code === 'KeyV') toggleRecord();
  else if (e.code === 'Escape') { cancelLearn(); $('#midi-panel').hidden = true; $('#site-menu').hidden = true; closeProjectMenu(); $('#take-menu').hidden = true; $('#take-menu-btn').classList.remove('on'); }
  else if (e.code === 'KeyM' && !OUTPUT) setLearnMode(!learnMode);
  else if (e.code === 'KeyQ' && e.shiftKey && !OUTPUT) toggleOverdub();
  else if (e.code === 'KeyQ' && !OUTPUT) toggleTakeRecord();
  else if (e.code === 'KeyW' && e.shiftKey && !OUTPUT) { take.loop = !take.loop; renderTake(); }
  else if (e.code === 'KeyW' && !OUTPUT) toggleTakePlay();
  else if (e.code === 'KeyI' && e.shiftKey && !OUTPUT) toggleLoop();
  else if (e.code === 'KeyI' && !OUTPUT) setLoopPoint('in');
  else if (e.code === 'KeyO' && !OUTPUT) setLoopPoint('out');
  else if (e.shiftKey && /^Digit[1-9]$/.test(e.code)) applyPreset(Object.keys(allPresets())[+e.code.slice(5) - 1]);
  else if (e.altKey && /^Digit[1-8]$/.test(e.code)) { e.preventDefault(); storeSlot(+e.code.slice(5)); }
  else if (/^Digit[1-8]$/.test(e.code)) goSlot(+e.code.slice(5));
  else if (e.code === 'KeyT') tap();
  else if (e.code === 'KeyB') toggleTempo();
  else if (e.code === 'KeyC') setClockSource(clock.source === 'external' ? 'internal' : 'external');
  else if (e.code === 'KeyK') setKick(KICKS[(KICKS.indexOf(kick.type) + 1) % KICKS.length]);
  else if (e.code === 'Minus' || e.code === 'Equal') setBpm(S.bpm + (e.code === 'Equal' ? 1 : -1) * (e.shiftKey ? 5 : 1));
  else if (e.code === 'Comma' || e.code === 'Period') {
    const i = STEPS_PER_BEAT.indexOf(S.stepsPerBeat) + (e.code === 'Period' ? 1 : -1);
    setStepsPerBeat(STEPS_PER_BEAT[Math.max(0, Math.min(STEPS_PER_BEAT.length - 1, i))]);
  }
  else if (e.code === 'BracketLeft' || e.code === 'BracketRight') {
    S.mode = (S.mode + (e.code === 'BracketRight' ? 1 : -1) + BLEND_MODES.length) % BLEND_MODES.length;
    sync();
  }
  // The flat photos layer.
  else if (e.code === 'KeyN' && e.shiftKey) cycleFlat('order', FLAT_ORDERS);
  else if (e.code === 'KeyN') setFlat({ on: !S.flat.on });
  else if (e.code === 'KeyJ') stepFlat('count', [1, 2, 3, 4, 5, 6], e.shiftKey ? -1 : 1);
  else if (e.code === 'KeyE') stepFlat('scale', FLAT_SCALES, e.shiftKey ? -1 : 1);
  else if (e.code === 'KeyY') cycleFlat('year', flatChoiceLists().years, e.shiftKey ? -1 : 1);
  else if (e.code === 'KeyX') cycleFlat('kind', flatChoiceLists().kinds, e.shiftKey ? -1 : 1);
  else if (e.code === 'KeyA' && e.shiftKey) cycleFlat('ageSpan', AGE_SPANS);
  else if (e.code === 'KeyA') cycleFlat('age', AGE_RULES);
});

// Drag to look around; the wheel zooms.
let drag = null;
$('#view').addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY }; $('#view').setPointerCapture(e.pointerId); });
$('#view').addEventListener('pointermove', (e) => {
  if (!drag) return;
  const k = S.fov / innerHeight;
  S.yawOffset -= (e.clientX - drag.x) * k;
  S.pitch = Math.max(-90, Math.min(90, S.pitch + (e.clientY - drag.y) * k));
  drag = { x: e.clientX, y: e.clientY };
});
$('#view').addEventListener('pointerup', () => { drag = null; });
$('#view').addEventListener('wheel', (e) => { e.preventDefault(); S.fov = Math.max(30, Math.min(130, S.fov + e.deltaY * 0.05)); sync(); }, { passive: false });

// ---- MIDI: controller profiles, learn mode (phase 4; profiles in midi.js) ----------------
// Every control MIDI can reach is in `controls` (built at the end of this file).
// A message goes to the bindings of the current profile that match it; the most
// specific win (a learned key beats "any key"). Learn mode (M): click a control,
// move a knob, pad or key. Clock messages go to onClock.

const profiles = new Profiles();
const controls = new Map();   // id → { id, label, kind: range|toggle|trigger|choice|turn|glance, … }
const lastCC = new Map();     // last value per CC source, to see a button's press (rising past 64)
let armed = null;             // the control waiting for a knob in learn
let learnMode = false;        // M: every mappable control is outlined; click one to arm it
let justLearned = null;       // { src, to, values, at }: watch a few more values to spot an endless knob
const devices = new Map();    // input id → { name, hit }
let lastMessage = '';

const wild = (src) => src.split('*').length - 1;

function onMidi(data, t = performance.now(), src = { id: '', name: 'MIDI' }) {
  if (data[0] >= 0xf0) return onClock(data, t, src);
  const m = parse(data);
  if (!m) return;
  const d = devices.get(src.id);
  if (d) d.hit = performance.now();
  lastMessage = `${describe(srcOf(m))} = ${m.type === 'pb' ? m.v14 : m.v} · ${src.name}`;
  if (m.type === 'off') return;
  if (armed) return learnFrom(m);
  watchLearned(m);
  const found = profiles.find(m);
  const fewest = Math.min(...found.map((b) => wild(b.src)));
  for (const b of found) {
    if (wild(b.src) !== fewest) continue;
    const c = controls.get(b.to);
    if (c) { applyBinding(c, b, m); ctlHit(b.to); }
  }
  if (m.type === 'cc') lastCC.set(srcOf(m), m.v);
}

function applyBinding(c, b, m) {
  const v01 = m.type === 'pb' ? m.v14 / 16383 : m.v / 127;
  const rising = m.type === 'cc' && m.v >= 64 && (lastCC.get(srcOf(m)) ?? 0) < 64;
  const pressed = m.type === 'note' || m.type === 'pc' || rising;
  const asButton = m.type !== 'cc' && m.type !== 'pb' ? true : b.mode === 'press';
  const clamp = (v, lo, hi) => Math.max(Math.min(lo, hi), Math.min(Math.max(lo, hi), v));
  switch (c.kind) {
    case 'range': {
      const [lo, hi] = b.range || [c.min, c.max];
      if (asButton) { if (pressed) c.set(c.get() > (lo + hi) / 2 ? lo : hi); } // a pad on a slider: jump end to end
      else if (b.mode === 'rel') c.set(clamp(c.get() + ((m.v - 64) * (hi - lo)) / 100, lo, hi));
      else c.set(lo + v01 * (hi - lo));
      break;
    }
    case 'toggle':
      if (asButton || b.mode !== 'abs') { if (pressed) c.flip(); } else if ((v01 >= 0.5) !== !!c.get()) c.flip();
      break;
    case 'trigger':
      if (pressed) c.run();
      break;
    case 'choice': {
      const o = c.options;
      if (asButton) { if (pressed) c.set(o[(o.indexOf(c.get()) + 1) % o.length]); } else c.set(o[Math.min(o.length - 1, Math.floor(v01 * o.length))]);
      break;
    }
    case 'turn':
      if (b.mode === 'abs') S.yawOffset = v01 * 360 - 180; else S.yawOffset += (m.v - 64) * 3;
      break;
    case 'glance':
      S.glance = (v01 - 0.5) * 180;
      break;
  }
}

// ---- learn ----

function arm(id) {
  armed = armed === id ? null : id;
  const c = controls.get(armed);
  if (c) status(`Learning "${c.label}": move a knob, fader, pad or key. Esc cancels.`);
  renderLearn();
}

function learnFrom(m) {
  const c = controls.get(armed);
  const src = srcOf(m);
  let mode;
  if (m.type === 'cc') mode = c.kind === 'trigger' || c.kind === 'toggle' ? 'press' : c.kind === 'turn' ? 'rel' : 'abs';
  if (m.type === 'pb') mode = 'abs';
  profiles.bind(armed, src, mode);
  justLearned = { src, to: armed, values: [m.v], at: performance.now() };
  if (m.type === 'cc') lastCC.set(src, m.v);
  status(`Learned: ${describe(src)} → ${c.label}.${learnMode ? ' Click another control, or M to finish.' : ''}`);
  armed = null;
  renderLearn();
}

// An endless knob sends 64 ± a few steps; a normal one sweeps 0–127. Turning a
// knob just after learning it tells them apart.
function watchLearned(m) {
  const j = justLearned;
  if (!j || m.type !== 'cc' || srcOf(m) !== j.src) return;
  if (performance.now() - j.at > 1500) { justLearned = null; return; }
  j.values.push(m.v);
  const c = controls.get(j.to);
  if (j.values.length >= 4 && j.values.every((v) => v >= 58 && v <= 70) && c && (c.kind === 'range' || c.kind === 'turn')) {
    const b = profiles.profile.bindings.find((x) => x.src === j.src && x.to === j.to);
    if (b && b.mode !== 'rel') {
      b.mode = 'rel';
      profiles.push();
      status(`"${c.label}": that's an endless knob (∞), so turning it nudges the value.`);
      renderMidiPanel();
    }
    justLearned = null;
  }
}

function setLearnMode(on) {
  learnMode = on;
  if (!on) armed = null;
  document.body.classList.toggle('midi-learn', on);
  status(on ? 'MIDI learn: click any outlined control, then move a knob, fader, pad or key. M or Esc to finish.' : 'MIDI learn finished.');
  renderLearn();
}

function cancelLearn() {
  if (armed) { armed = null; renderLearn(); status('Learn cancelled.'); } else if (learnMode) setLearnMode(false);
}

if (!OUTPUT) {
  // In learn mode a click arms the control instead of using it.
  const learnTarget = (e) => ((learnMode || armed) && !e.target.closest('#midi-panel') ? e.target.closest('[data-learn]') : null);
  document.addEventListener('click', (e) => {
    const el = learnMode && learnTarget(e);
    if (!el) return;
    e.preventDefault();
    e.stopPropagation();
    arm(el.dataset.learn);
  }, true);
  for (const type of ['pointerdown', 'mousedown', 'input', 'change']) {
    document.addEventListener(type, (e) => { if (learnMode && learnTarget(e)) { e.preventDefault(); e.stopPropagation(); } }, true);
  }
}

// Outline, mark and label every mappable control (data-learn) with its bindings.
function renderLearn() {
  for (const el of document.querySelectorAll('[data-learn]')) {
    const bs = profiles.bindingsFor(el.dataset.learn);
    if (bs.length) el.dataset.bound = bs.map((b) => shortName(b.src)).join(' '); else delete el.dataset.bound;
    el.classList.toggle('armed', el.dataset.learn === armed);
  }
  $('#midi-learn')?.classList.toggle('on', learnMode);
  if (rows.size) refreshEffects();
  placeBadges();
  renderMidiPanel();
}

// In learn mode, small labels show what each control is mapped to.
function placeBadges() {
  const layer = $('#learn-layer');
  if (!layer) return;
  if (!learnMode) { layer.replaceChildren(); return; }
  const seen = new Set();
  // Effect and kick rows show their mapping in the row itself, so they get no badge.
  layer.replaceChildren(...[...document.querySelectorAll('[data-learn][data-bound]:not(.fx-row)')].filter((el) => {
    const r = el.getBoundingClientRect();
    if (!r.width || seen.has(el.dataset.learn + r.top)) return false;
    seen.add(el.dataset.learn + r.top);
    return true;
  }).map((el) => {
    const r = el.getBoundingClientRect();
    return Object.assign(document.createElement('span'), { className: 'badge', textContent: el.dataset.bound, style: `left:${r.right - 2}px;top:${r.top - 7}px` });
  }));
}

// ---- devices ----

function attachMidi(access) {
  const known = new Set();
  const attach = () => {
    const names = [];
    for (const input of access.inputs.values()) {
      if (input.state === 'disconnected') { devices.delete(input.id); continue; }
      input.onmidimessage = (m) => onMidi(m.data, m.timeStamp || performance.now(), input);
      if (!devices.has(input.id)) devices.set(input.id, { name: input.name, hit: 0 });
      names.push(input.name);
    }
    // A controller with its own profile brings it in (the one just plugged in first).
    const fresh = names.filter((n) => !known.has(n));
    known.clear();
    for (const n of names) known.add(n); // only what's connected now, so a replugged controller counts as new
    const p = fresh.length ? profiles.forDevices(fresh) : null;
    if (p && p.name !== profiles.current) {
      profiles.use(p.name);
      status(`MIDI: using the "${p.name}" profile for ${names.join(', ')}.`);
    }
    $('#status-midi').textContent = names.length ? `midi: ${names.join(', ')} · ${profiles.current}` : 'midi: none';
    $('#midi-dot').classList.toggle('ok', names.length > 0);
    renderLearn();
  };
  access.onstatechange = attach;
  attach();
}

if (OUTPUT) {
  // The control window handles MIDI; the output only mirrors it.
} else if (navigator.requestMIDIAccess) {
  navigator.requestMIDIAccess().then(attachMidi).catch(() => { $('#midi-devices').textContent = 'MIDI permission not given (keyboard and mouse still work).'; });
} else {
  $('#midi-devices').textContent = 'MIDI is not available in this browser (use Chrome).';
}

// ---- effects panel, presets and MIDI learn ------------------------------------------------

const rows = new Map(); // param id -> { row, input, val, bound }
const extras = new Map(); // learnable controls outside the look (kick): id -> { row, input, val, bound, p, get, set }
const fmt = (p, v) => (p.step >= 1 ? String(Math.round(v)) : v.toFixed(2));

function buildEffects() {
  const box = $('#fx-params');
  let group = null;
  let section = null;
  for (const p of PARAMS) {
    if (p.group !== group) {
      group = p.group;
      section = Object.assign(document.createElement('div'), { className: 'fx-section' });
      section.append(Object.assign(document.createElement('div'), { className: 'fx-group', textContent: group.toLowerCase() }));
      box.append(section);
    }
    const row = document.createElement('div');
    row.className = 'fx-row';
    row.dataset.learn = `fx.${p.id}`;
    // A 0/1 parameter is a choice between two things, so it gets two buttons, not a slider.
    const choice = p.step >= 1 && p.max === 1 && p.min === 0;
    const [nameText, a, b] = choice ? p.label.split(/: | ↔ /) : [p.label.replace(/ \(.*\)$/, '')];
    row.innerHTML = `<div class="name"><span title="${p.label}">${nameText}</span><span class="bound"></span></div>` +
      (choice ? `<span class="seg"><button data-v="0">${a}</button><button data-v="1">${b}</button></span>`
        : `<input type="range" min="${p.min}" max="${p.max}" step="${p.step}"><span class="val"></span>`) +
      `<button class="learn">learn</button>`;
    const input = row.querySelector('input');
    if (input) {
      input.value = look[p.id];
      input.addEventListener('input', () => setParam(p.id, +input.value));
      input.addEventListener('dblclick', () => setParam(p.id, p.neutral));
    } else {
      for (const btn of row.querySelectorAll('[data-v]')) btn.addEventListener('click', () => setParam(p.id, +btn.dataset.v));
    }
    row.querySelector('.learn').addEventListener('click', () => arm(`fx.${p.id}`));
    section.append(row);
    rows.set(p.id, { row, input, seg: row.querySelector('.seg'), val: row.querySelector('.val'), bound: row.querySelector('.bound'), p });
    if (p.id === 'tint') {
      const c = document.createElement('div');
      c.className = 'fx-row';
      c.innerHTML = '<div class="name"><span>tint colour</span></div><span><input type="color" id="tint-colour" value="#ff8c33"></span>';
      section.append(c);
    }
  }
  const kickRow = (id, label, p, get, set, unit = '') => {
    const row = document.createElement('div');
    row.className = 'fx-row';
    row.dataset.learn = id;
    row.innerHTML = `<div class="name"><span>${label}</span><span class="bound"></span></div>` +
      `<input type="range" min="${p.min}" max="${p.max}" step="${p.step}"><span class="val"></span><button class="learn">learn</button>`;
    const input = row.querySelector('input');
    input.addEventListener('input', () => { set(+input.value); refreshEffects(); });
    input.addEventListener('dblclick', () => { set(p.neutral); refreshEffects(); });
    row.querySelector('.learn').addEventListener('click', () => arm(id));
    $('#kick-params').append(row);
    extras.set(id, { row, input, val: row.querySelector('.val'), bound: row.querySelector('.bound'), p: { ...p, unit }, get, set });
  };
  kickRow('kick.volume', 'volume', { min: 0, max: 1, step: 0.01, neutral: 0.5 }, () => kick.volume, (v) => { kick.setVolume(v); saveKick(); });
  kickRow('kick.offset', 'offset (+ = later)', { min: -250, max: 250, step: 5, neutral: 0 }, () => kick.offset, (v) => { kick.offset = v; saveKick(); }, ' ms');
  renderPresets();
  $('#tint-colour').addEventListener('input', (e) => {
    const hex = e.target.value;
    [look.tint_r, look.tint_g, look.tint_b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  });
  refreshEffects();
}

function setParam(id, v) {
  look[id] = v;
  refreshEffects();
}

function refreshEffects() {
  const boundTo = (id) => (armed === id ? 'move a control…' : profiles.bindingsFor(id).map((b) => shortName(b.src)).join(' '));
  for (const [id, r] of rows) {
    if (r.input) {
      r.input.value = look[id];
      r.val.textContent = fmt(r.p, look[id]);
    } else {
      for (const btn of r.seg.children) btn.classList.toggle('on', +btn.dataset.v === Math.round(look[id]));
    }
    r.row.classList.toggle('changed', look[id] !== r.p.neutral);
    r.row.classList.toggle('learning', armed === `fx.${id}`);
    r.bound.textContent = boundTo(`fx.${id}`);
  }
  for (const [id, r] of extras) {
    r.input.value = r.get();
    r.val.textContent = fmt(r.p, r.get()) + r.p.unit;
    r.row.classList.toggle('changed', r.get() !== r.p.neutral);
    r.row.classList.toggle('learning', armed === id);
    r.bound.textContent = boundTo(id);
  }
  const hex = (x) => Math.round(x * 255).toString(16).padStart(2, '0');
  $('#tint-colour').value = `#${hex(look.tint_r)}${hex(look.tint_g)}${hex(look.tint_b)}`;
}

let currentPreset = null;

function applyPreset(name) {
  const preset = allPresets()[name];
  if (!preset) return;
  const { scene, slots: presetSlots, ...values } = preset;
  Object.assign(look, neutralLook(), values);
  if (presetSlots) setSlots(presetSlots);
  if (scene) applyScene(scene);
  currentPreset = name;
  renderPresets();
  refreshEffects();
}

// A scene preset also sets blend, camera and playback, and goes to its photo
// (and to its second run, if layer B was another run).
async function applyScene({ settings = {}, photo, runB }) {
  for (const [k, v] of Object.entries(settings)) S[k] = v;
  shown.b = null;
  sync();
  if (photo && S.runA?.ids[S.index] !== photo.image) await startRun(photo.sequence, photo.image);
  if (runB && settings.bMode === 'run' && S.runB?.id !== runB) await useRunB(runB, null);
}

// ---- saved presets (synced through Cloudflare) ---------------------------------------------
// `remote` is the shared list (Cloudflare D1, cached in this browser for when
// offline). `local` holds presets saved where there's no sync key yet; they're
// uploaded as soon as there is one. Export/Import still move presets as a file.

const REMOTE_CACHE = 'midimap.fx.presets.remote.v1';
const LOCAL_ONLY = 'midimap.fx.presets.v1';
const SCENE_KEYS = ['mode', 'mix', 'bMode', 'delay', 'smooth', 'fps', 'dir', 'fov', 'pitch', 'sun', 'follow', 'sharp', 'tempo', 'bpm', 'stepsPerBeat'];
const presetSync = new PresetSync();
const readStore = (k) => { try { return JSON.parse(localStorage.getItem(k)) || {}; } catch { return {}; } };
const writeStore = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage blocked */ } };
let remote = readStore(REMOTE_CACHE);
let local = readStore(LOCAL_ONLY);
let offline = false;

const userPresets = () => ({ ...remote, ...local });
const allPresets = () => ({ ...PRESETS, ...userPresets() });

async function refreshPresets() {
  try {
    remote = (await presetSync.list()).presets;
    writeStore(REMOTE_CACHE, remote);
    offline = false;
    if (presetSync.canWrite && Object.keys(local).length) await uploadLocal();
  } catch {
    offline = true; // keep showing the last synced list
  }
  renderPresets();
  renderSync();
}

async function uploadLocal() {
  const names = Object.keys(local);
  for (const n of names) {
    await presetSync.save(n, local[n]);
    remote[n] = local[n];
    delete local[n];
  }
  writeStore(LOCAL_ONLY, local);
  writeStore(REMOTE_CACHE, remote);
  status(`Uploaded ${names.length} preset${names.length === 1 ? '' : 's'} saved in this browser, so they're shared now.`);
}

async function storePreset(name, preset) {
  if (presetSync.canWrite) {
    await presetSync.save(name, preset);
    remote[name] = preset;
    delete local[name];
    writeStore(REMOTE_CACHE, remote);
    writeStore(LOCAL_ONLY, local);
    return 'shared';
  }
  local[name] = preset;
  writeStore(LOCAL_ONLY, local);
  return 'this browser only';
}

async function deletePreset(name) {
  if (name in local) {
    delete local[name];
    writeStore(LOCAL_ONLY, local);
  } else {
    if (!presetSync.canWrite) throw new Error('Deleting a shared preset needs the sync key in this browser.');
    await presetSync.remove(name);
    delete remote[name];
    writeStore(REMOTE_CACHE, remote);
  }
}

function renderPresets() {
  const mine = userPresets();
  $('#presets').replaceChildren(...Object.keys(allPresets()).map((name, i) => {
    const b = document.createElement('button');
    b.className = name === currentPreset ? 'on' : '';
    b.textContent = `${i + 1} ${name}`;
    b.title = (i < 9 ? `Shift+${i + 1}` : '') + (name in local ? ' · saved in this browser only' : '');
    if (name in local) b.classList.add('local');
    if (i < 9) b.dataset.learn = `look.${i + 1}`;
    b.addEventListener('click', () => applyPreset(name));
    if (name in mine) {
      const x = document.createElement('span');
      x.className = 'x';
      x.textContent = '×';
      x.title = 'Delete this preset';
      x.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!confirm(`Delete the preset "${name}"?`)) return;
        try {
          await deletePreset(name);
          if (currentPreset === name) currentPreset = null;
          renderPresets();
          renderSync();
          status(`Deleted "${name}".`);
        } catch (err) {
          status(err.message, true);
        }
      });
      b.append(x);
    }
    return b;
  }));
}

function renderSync() {
  const shared = Object.keys(remote).length;
  let text;
  if (presetSync.canWrite) text = `Presets sync: on. ${shared} shared preset${shared === 1 ? '' : 's'}; saving here updates everywhere.`;
  else text = `Presets sync: read-only in this browser (${shared} shared). Paste the sync key to save and delete here.`;
  if (offline) text = 'Presets sync: offline, showing the last synced list. Saving works again once connected.';
  if (Object.keys(local).length) text += ` ${Object.keys(local).length} saved in this browser only (dashed).`;
  $('#sync-status').textContent = text;
  $('#copy-key').hidden = presetSync.keySource !== 'file';
  $('#key-form').hidden = presetSync.canWrite;
  $('#forget-key').hidden = presetSync.keySource !== 'browser';
}

// Everything needed to come back to this moment: effects, blend/camera/playback, photo.
function captureScene() {
  const preset = Object.fromEntries(Object.keys(neutralLook()).map((k) => [k, look[k]]));
  preset.scene = { settings: Object.fromEntries(SCENE_KEYS.map((k) => [k, S[k]])) };
  if (S.runA) preset.scene.photo = { sequence: S.runA.id, image: S.runA.ids[S.index] };
  if (S.bMode === 'run' && S.runB) preset.scene.runB = S.runB.id;
  preset.slots = slots.map((x) => ({ ...x }));
  return preset;
}

function openSaveForm() {
  $('#save-form').hidden = false;
  $('#save-preset').hidden = true;
  const n = Object.keys(userPresets()).length + 1;
  $('#preset-name').value = currentPreset && currentPreset in userPresets() ? currentPreset : `preset ${n}`;
  $('#preset-name').select();
  $('#preset-name').focus();
}

function closeSaveForm() {
  $('#save-form').hidden = true;
  $('#save-preset').hidden = false;
}

async function savePreset() {
  const name = $('#preset-name').value.trim();
  if (!name) return;
  if (name in PRESETS) {
    status(`"${name}" is a built-in preset; choose another name.`, true);
    return;
  }
  const existed = name in userPresets();
  try {
    const where = await storePreset(name, captureScene());
    currentPreset = name;
    closeSaveForm();
    renderPresets();
    renderSync();
    status(`${existed ? 'Updated' : 'Saved'} preset "${name}" (${where}).`);
  } catch (err) {
    status(`Could not save: ${err.message}`, true);
  }
}

$('#save-preset').addEventListener('click', openSaveForm);
$('#save-confirm').addEventListener('click', savePreset);
$('#save-cancel').addEventListener('click', closeSaveForm);
$('#preset-name').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') savePreset();
  if (e.key === 'Escape') closeSaveForm();
});

$('#export-presets').addEventListener('click', () => {
  const mine = userPresets();
  if (!Object.keys(mine).length) return status('No saved presets to export yet.');
  const blob = new Blob([JSON.stringify(mine, null, 2)], { type: 'application/json' });
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: 'midimap-presets.json' });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
});

$('#import-presets').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const incoming = JSON.parse(await file.text());
    const names = Object.keys(incoming).filter((n) => !(n in PRESETS) && incoming[n] && typeof incoming[n] === 'object');
    for (const n of names) await storePreset(n, incoming[n]);
    renderPresets();
    renderSync();
    status(`Imported ${names.length} preset${names.length === 1 ? '' : 's'}.`);
  } catch (err) {
    status(`Could not import that file: ${err.message}`, true);
  }
});

// The sync key: copy it on this Mac, paste it once in each other browser.
$('#copy-key').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(presetSync.key);
    status('Sync key copied. In another browser, paste it into the sync key box under Effects.');
  } catch {
    status('Could not copy to the clipboard.', true);
  }
});
async function useKey() {
  try {
    await presetSync.useKey($('#sync-key').value);
    $('#sync-key').value = '';
    status('Sync key accepted: saving here now updates everywhere.');
    await refreshPresets();
  } catch (err) {
    status(err.wrongKey ? 'That sync key is wrong.' : `Could not check the key: ${err.message}`, true);
  }
}
$('#use-key').addEventListener('click', useKey);
$('#sync-key').addEventListener('keydown', (e) => { if (e.key === 'Enter') useKey(); });
$('#forget-key').addEventListener('click', () => {
  presetSync.forgetKey();
  renderSync();
  status('This browser no longer has the sync key (presets stay shared; it just can’t change them).');
});

// Presets saved elsewhere show up within 30 s, or straight away on returning to this window.
if (!OUTPUT) {
  presetSync.init().then(refreshPresets);
  setInterval(refreshPresets, 30000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshPresets(); });
}

buildEffects();

// ---- hold the sun ------------------------------------------------------------------------

function toggleSun() {
  if (S.source === 'sv') return status("Hold the sun needs Mapillary: Google's pictures can't be read.");
  S.sun = !S.sun;
  if (!S.sun) {
    // Stay looking where the sun was, then carry on from there.
    S.yawOffset = S.lockYaw - S.travel;
    S.pitch = S.lockPitch;
  }
  sync();
  if (S.sun && !S.sunSpot) status('No clear sun in this photo (overcast, shade or night). It locks on when one appears.');
}
onSwitch('#sun', toggleSun);

// ---- recording ---------------------------------------------------------------------------
// The canvas alone, straight to a video file: no panel, no cursor, no screen-capture UI.

let recorder = null; // a VideoRecorder while recording
let recordStart = 0;
let videoSaving = false;
const video = loadVideoSettings();

function showVideoSettings() {
  setSeg('#video-size', 'size', video.size);
  setSeg('#video-fps', 'fps', video.fps);
  setSeg('#video-quality', 'quality', video.quality);
  $('#video-desc').textContent = describeVideo(video);
  for (const b of document.querySelectorAll('#video-size button, #video-fps button, #video-quality button')) b.disabled = !!recorder;
}
for (const [sel, attr] of [['#video-size', 'size'], ['#video-fps', 'fps'], ['#video-quality', 'quality']]) {
  for (const b of $(sel).querySelectorAll(`[data-${attr}]`)) {
    b.addEventListener('click', () => {
      video[attr] = attr === 'quality' ? b.dataset[attr] : +b.dataset[attr];
      saveVideoSettings(video);
      showVideoSettings();
      b.blur();
    });
  }
}
showVideoSettings();

function recordButtons(on) {
  for (const b of [$('#record'), $('#record-2')]) b.classList.toggle('on', on);
  $('#record').innerHTML = on ? 'stop <kbd>V</kbd>' : 'video <kbd>V</kbd>';
  $('#record-2').textContent = on ? 'stop video' : 'record video';
}

async function toggleRecord() {
  if (videoSaving) return;
  if (S.source === 'sv' && !recorder) return status("Street View can't be recorded here (Google's picture can't be captured by the page). In the MIDIMap app, record its Syphon output with Syphon Recorder or OBS.", true);
  if (recorder) {
    const rec = recorder;
    recorder = null;
    renderer.fixedSize = null;
    $('#view').classList.remove('recording');
    videoSaving = true;
    recordButtons(false);
    $('#hud-rec').textContent = '';
    status('Preparing the video…');
    const { blob, fixed, error } = await rec.stop();
    videoSaving = false;
    showVideoSettings();
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `midimap-${stamp}.mp4` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    if (fixed) status(`Saved the video (${Math.round(blob.size / 1e6)} MB, ${SIZES[rec.s.size].join('×')}, ${rec.s.fps} fps) to your Downloads folder.`);
    else status(`Saved a ${Math.round(blob.size / 1e6)} MB video, but it couldn't be made editable (${error}): QuickTime will play it but not trim it.`, true);
    return;
  }
  // The picture is drawn at the video's own size while recording (the monitor
  // shows it scaled), so nothing is enlarged or squeezed.
  const rec = new VideoRecorder(video);
  if (!rec.start(kick.start().stream.getAudioTracks())) return status("This browser can't record MP4 video: use Chrome or Edge.", true);
  recorder = rec;
  renderer.fixedSize = SIZES[video.size];
  $('#view').classList.add('recording');
  recordStart = performance.now();
  recordButtons(true);
  showVideoSettings();
}
$('#record').addEventListener('click', toggleRecord);
$('#record-2').addEventListener('click', toggleRecord);
setInterval(() => {
  if (!recorder) return;
  const s = Math.floor((performance.now() - recordStart) / 1000);
  $('#hud-rec').textContent = `● REC ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}, 250);

// ---- mirroring to the output ------------------------------------------------------------------
// The editor broadcasts its state 20 times a second, and at once whenever the
// photo, the run or live changes (so a photo change reaches the output on the
// same beat, not up to 50 ms later). An ?output page (the output window, or the
// MIDIMap app's output and Syphon windows) follows it. Each loads its own
// photos, so the output never waits on the editor's screen. Its own channel name,
// so experiment 3 open in another tab doesn't interfere.

const MIRROR_KEYS = ['bMode', 'delay', 'dir', 'fps', 'mode', 'mix', 'smooth', 'sharp', 'pitch', 'fov', 'follow', 'yawOffset', 'glance', 'sun', 'tempo', 'bpm', 'stepsPerBeat', 'live', 'loop', 'loopIn', 'loopOut', 'source', 'svMotion', 'flat'];
// The flat photos the editor chose (their details), so the output shows the same ones.
const flatsShown = () => (S.flat.on ? flats.wanted.slice(0, S.flat.count) : []);
const flatsKey = () => `${S.flat.on}:${flatsShown().map((d) => d.id).join(',')}`;
const channel = new BroadcastChannel('midimap-editor');
let posted = '';
function postState() {
  posted = `${S.runA?.id}:${S.index}:${S.live}:${S.bMode}:${S.runB?.id}:${S.source}:${sv?.ready ? sv.engine.pano.getPano() : ''}:${flatsKey()}`;
  channel.postMessage({
    S: Object.fromEntries(MIRROR_KEYS.map((k) => [k, S[k]])),
    look: { ...look },
    runA: S.runA?.id || null,
    imageA: S.runA?.ids[S.index] || null,
    runB: S.bMode === 'run' ? S.runB?.id || null : null,
    index: S.index,
    sv: S.source === 'sv' && sv?.ready ? { pano: sv.engine.pano.getPano(), heading: (sv.engine.heading + sv.glance + 360) % 360, pitch: sv.engine.pitch } : null,
    flats: flatsShown().map(slim),
  });
}
function postIfMoved() {
  if (posted !== `${S.runA?.id}:${S.index}:${S.live}:${S.bMode}:${S.runB?.id}:${S.source}:${sv?.ready ? sv.engine.pano.getPano() : ''}:${flatsKey()}`) postState();
}

if (OUTPUT) {
  let loadingA = null;
  let loadingB = null;
  channel.onmessage = async ({ data }) => {
    for (const k of MIRROR_KEYS) if (data.S[k] !== undefined) S[k] = data.S[k];
    Object.assign(look, data.look);
    // Same objects for the same photos, so each keeps its camera (worked out once).
    flats.wanted = (data.flats || []).map((d) => flats.cache.get(d.id) || (flats.cache.set(d.id, d), d));
    svState = data.sv;
    sv.show(S.source === 'sv');
    if (S.source === 'sv' && !sv.engine) sv.start().catch((err) => status(err.message, true));
    if (data.runA && data.runA !== S.runA?.id && data.runA !== loadingA) {
      loadingA = data.runA;
      await startRun(data.runA, data.imageA);
      loadingA = null;
    }
    if (data.runB && data.runB !== S.runB?.id && data.runB !== loadingB) {
      loadingB = data.runB;
      await useRunB(data.runB, null);
      loadingB = null;
    }
    if (S.runA && S.runA.id === data.runA && S.index !== data.index) {
      S.index = data.index;
      prefetch(S.index);
    }
  };
} else {
  setInterval(postState, 50);
}

// ---- live and the output window ------------------------------------------------------------
// L: live on/off. The output window shows the picture alone on a chosen display.
// In Chrome the displays come from the Window Management API (it asks once);
// in the MIDIMap app, from the app itself (window.midimapApp), which opens a
// real full-screen window there (Syphon carries on regardless).

const APP = window.midimapApp || null;
let outWin = null;      // the output window (Chrome)
let screenDetails = null;
let displays = [];      // [{ id, label, width, height, primary, current, left, top, aw, ah }]
let outFull = true;     // open full screen (true) or as a window

function setLive(on) {
  S.live = on;
  sync();
  postState();
  status(on ? 'Live: the output shows the picture.' : 'Not live: the output fades to black. L goes live again.');
}

function renderLive() {
  setSw('#live-sw', S.live);
  $('#live').classList.toggle('on', S.live);
  $('#monitor').classList.toggle('offair', !S.live);
  $('#live-badge').textContent = S.live ? '● live' : 'not live · output faded to black · L';
  $('#live-badge').classList.toggle('on', S.live);
}

async function findDisplays(ask = false) {
  if (APP) {
    displays = await APP.displays();
  } else if ('getScreenDetails' in window) {
    try {
      // Without asking, only read them if permission was already given.
      const perm = await navigator.permissions.query({ name: 'window-management' }).catch(() => null);
      if (!ask && perm?.state !== 'granted') return renderDisplays();
      screenDetails = await window.getScreenDetails();
      screenDetails.onscreenschange = () => findDisplays();
      displays = screenDetails.screens.map((s, i) => ({
        id: i, label: s.label || `display ${i + 1}`, width: s.width, height: s.height,
        primary: s.isPrimary, current: s === screenDetails.currentScreen,
        left: s.availLeft, top: s.availTop, aw: s.availWidth, ah: s.availHeight,
      }));
    } catch {
      status('The browser did not allow listing displays; the output opens as a window you can drag.', true);
    }
  }
  renderDisplays();
}

function renderDisplays() {
  const sel = $('#out-display');
  const keep = sel.value;
  sel.replaceChildren(...(displays.length ? displays.map((d) => Object.assign(document.createElement('option'), {
    value: String(d.id),
    textContent: `${d.label} · ${d.width}×${d.height}${d.current ? ' · this screen' : ''}`,
  })) : [Object.assign(document.createElement('option'), { value: '', textContent: 'this screen' })]));
  // Default to a display other than the editor's, if there is one.
  const other = displays.find((d) => !d.current);
  sel.value = displays.some((d) => String(d.id) === keep) ? keep : String((other || displays[0])?.id ?? '');
  $('#find-displays').hidden = !!APP || displays.length > 0 || !('getScreenDetails' in window);
}

const outputOpen = () => (APP ? appOutputOpen : !!(outWin && !outWin.closed));
let appOutputOpen = false;

async function openOutput() {
  const d = displays.find((x) => String(x.id) === $('#out-display').value);
  if (APP) {
    await APP.openOutput({ display: d?.id ?? null, fullscreen: outFull });
    appOutputOpen = true;
    renderOutput();
    return;
  }
  const where = d ? `left=${d.left},top=${d.top},width=${d.aw},height=${d.ah}` : 'width=960,height=540';
  outWin = window.open('./?output', 'midimap-output', `popup,${where}`);
  if (!outWin) return status('The browser blocked the output window. Allow pop-ups for this site, then try again.', true);
  if (d && !outFull) outWin.moveTo(d.left, d.top);
  if (outFull) {
    const go = () => outWin.document.documentElement.requestFullscreen(d && screenDetails ? { screen: screenDetails.screens[d.id] } : {})
      .then(() => status(`Output: full screen on ${d ? d.label : 'this screen'}.`))
      .catch(() => status('Output window open. To make it full screen, double-click it or press F in it.'));
    if (outWin.document.readyState === 'complete') go(); else outWin.addEventListener('load', go, { once: true });
  }
  renderOutput();
}

function closeOutput() {
  if (APP) { APP.closeOutput(); appOutputOpen = false; } else if (outWin && !outWin.closed) outWin.close();
  renderOutput();
}

function renderOutput() {
  const open = outputOpen();
  $('#output-window').textContent = open ? 'move here' : 'open output';
  $('#out-state').textContent = open ? (S.live ? '● open · live' : '● open · black') : 'closed';
  $('#out-state').style.color = open ? (S.live ? 'var(--run)' : 'var(--txt-2)') : '';
  $('#output-close').hidden = !open;
  setSeg('#out-mode', 'full', outFull ? '1' : '0');
  const where = displays.find((x) => String(x.id) === $('#out-display').value);
  $('#status-output').textContent = open ? `output: ${where ? where.label : 'window'}${S.live ? ' · live' : ' · black'}` : 'output: closed';
  $('#status-output').classList.toggle('ok', open && S.live);
}

// F: full screen for the output if it's open, otherwise for the editor.
function fullscreen() {
  if (APP && appOutputOpen) return APP.toggleOutputFullscreen();
  if (outWin && !outWin.closed) {
    const doc = outWin.document;
    if (doc.fullscreenElement) return doc.exitFullscreen();
    return doc.documentElement.requestFullscreen().catch(() => status('Double-click the output window (or press F in it) to make it full screen.'));
  }
  if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen();
}

if (OUTPUT) {
  // The output itself: double-click or F toggles full screen; a hint says so briefly.
  const hint = () => {
    $('#out-hint').hidden = !!document.fullscreenElement || APP_OUTPUT;
    clearTimeout(hint.t);
    hint.t = setTimeout(() => { $('#out-hint').hidden = true; }, 3000);
  };
  $('#view').addEventListener('dblclick', () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()));
  document.addEventListener('fullscreenchange', hint);
  hint();
} else {
  $('#live').addEventListener('click', () => setLive(!S.live));
  onSwitch('#live-sw', () => setLive(!S.live));
  $('#output-window').addEventListener('click', openOutput);
  $('#output-close').addEventListener('click', closeOutput);
  $('#find-displays').addEventListener('click', () => findDisplays(true));
  $('#out-display').addEventListener('change', (e) => { e.target.blur(); renderOutput(); });
  for (const b of $('#out-mode').querySelectorAll('[data-full]')) b.addEventListener('click', () => { outFull = b.dataset.full === '1'; renderOutput(); });
  if (APP) {
    APP.onOutputClosed?.(() => { appOutputOpen = false; renderOutput(); });
    $('#syphon').hidden = false;
    for (const b of $('#syphon-fps').querySelectorAll('[data-fps]')) b.addEventListener('click', () => APP.setSyphonFps(+b.dataset.fps));
    setInterval(async () => {
      const sy = await APP.syphon();
      setSeg('#syphon-fps', 'fps', sy.fps);
      $('#syphon-info').textContent = `Sending "MIDIMap" ${sy.size || '(starting)'} at ${sy.measured.toFixed(1)} fps (target ${sy.fps}).`;
      $('#status-syphon').textContent = `syphon ${sy.measured.toFixed(0)} fps`;
      lastSyphonFps = sy.fps;
    }, 2000);
  }
  setInterval(renderOutput, 1000);
  findDisplays();
}

// ---- tempo controls -----------------------------------------------------------------------
// Steps per beat as segmented buttons (¼ = one step every 4 beats); each says it in full on hover.
const spbShort = (spb) => ({ 0.25: '¼', 0.5: '½', 1: '1', 2: '2', 4: '4' })[spb];
$('#spb').replaceChildren(...STEPS_PER_BEAT.map((v) => {
  const b = Object.assign(document.createElement('button'), { textContent: spbShort(v), title: `${spbLabel(v)} (, .)` });
  b.dataset.spb = String(v);
  return b;
}));
onSwitch('#tempo', toggleTempo);
$('#bpm-down').addEventListener('click', (e) => setBpm(S.bpm - (e.shiftKey ? 5 : 1)));
$('#bpm-up').addEventListener('click', (e) => setBpm(S.bpm + (e.shiftKey ? 5 : 1)));
// After typing a BPM, Enter (or leaving the box) applies it and gives the keys back to the editor.
$('#bpm').addEventListener('change', (e) => { setBpm(+e.target.value || S.bpm); e.target.blur(); });
$('#bpm').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === 'Escape') e.target.blur(); });
$('#tap').addEventListener('click', tap);
for (const b of $('#spb').querySelectorAll('[data-spb]')) b.addEventListener('click', () => setStepsPerBeat(+b.dataset.spb));
for (const b of $('#clock-source').querySelectorAll('[data-clock]')) b.addEventListener('click', () => setClockSource(b.dataset.clock));
for (const b of $('#kick-type').querySelectorAll('[data-kick]')) b.addEventListener('click', () => setKick(b.dataset.kick));
// The remaining choose-from-a-list controls get the editor's own square menu.
if (!OUTPUT) for (const id of ['#midi-profile', '#take-pad', '#out-display', '#place-slot']) if ($(id)) squareMenu($(id));
window.blend.clock = clock;
window.blend.onMidi = onMidi; // lets a page feed in a fake clock for testing
sync();

// ---- projects (phase 3; storage in project.js) -------------------------------------------
// The open project's name, and a fingerprint of how it was when saved, so the
// top bar can say saved / unsaved. Unsaved changes are kept as a draft across
// reloads. Looks stay global: a project keeps the effect values that were on.

const projects = new ProjectStore();
const project = { name: null, savedFp: null };
let pendingPhoto = null;   // where to start once the map is ready
let lastSyphonFps = null;

const DEFAULT_PROJECT = () => ({
  version: PROJECT_VERSION, name: null,
  places: DEFAULT_SLOTS.map((x) => ({ ...x })),
  layers: { mode: 1, mix: 0.5, smooth: 0, bMode: 'delay', delay: 8, runB: null },
  effects: neutralLook(),
  camera: { fov: 90, pitch: 0, follow: true, sun: false, sharp: false },
  playback: { dir: 1, fps: 3, photo: null, slot: START_SLOT },
  tempo: { bpm: 120, stepsPerBeat: 1, lock: false, clock: 'internal' },
  audio: { kick: 'off', volume: 0.5, offset: 0 },
  output: { fullscreen: true, display: null, syphonFps: 30 },
  midi: { profile: null },
  flats: FLAT_DEFAULTS(),
});

function captureProject(name = project.name) {
  const display = displays.find((d) => String(d.id) === $('#out-display').value);
  return {
    version: PROJECT_VERSION,
    name,
    savedAt: Date.now(),
    places: slots.map((x) => ({ ...x })),
    layers: { source: S.source, mode: S.mode, mix: S.mix, smooth: S.smooth, bMode: S.bMode, delay: S.delay, runB: S.bMode === 'run' ? S.runB?.id || null : null },
    streetview: S.source === 'sv' || svWhere ? { ...(sv.where() || svWhere), motion: S.svMotion } : null,
    effects: Object.fromEntries(Object.keys(neutralLook()).map((k) => [k, look[k]])),
    camera: { fov: S.fov, pitch: S.pitch, follow: S.follow, sun: S.sun, sharp: S.sharp },
    playback: { dir: S.dir, fps: S.fps, photo: S.runA ? { sequence: S.runA.id, image: S.runA.ids[S.index] } : null, slot: currentSlot,
      loop: S.loopIn !== null ? { on: S.loop, in: S.runA.ids[S.loopIn], out: S.loopOut !== null ? S.runA.ids[S.loopOut] : null } : null },
    tempo: { bpm: S.bpm, stepsPerBeat: S.stepsPerBeat, lock: S.tempo, clock: clock.source },
    audio: { kick: kick.type, volume: kick.volume, offset: kick.offset },
    output: { fullscreen: outFull, display: display?.label || null, syphonFps: lastSyphonFps },
    midi: { profile: profiles.current },
    flats: JSON.parse(JSON.stringify(S.flat)),
  };
}

// Everything but the photo (which needs the map and the network).
function applySettings(p) {
  const d = DEFAULT_PROJECT();
  const L = { ...d.layers, ...p.layers };
  const C = { ...d.camera, ...p.camera };
  const P = { ...d.playback, ...p.playback };
  const T = { ...d.tempo, ...p.tempo };
  const A = { ...d.audio, ...p.audio };
  const O = { ...d.output, ...p.output };
  setSlots(Array.isArray(p.places) && p.places.length === SLOT_COUNT ? p.places : d.places);
  S.flat = { ...FLAT_DEFAULTS(), ...p.flats, look: { ...FLAT_LOOK0, ...p.flats?.look } };
  flats.pickKey = '';
  syncFlat();
  Object.assign(S, { mode: L.mode, mix: L.mix, smooth: L.smooth, delay: L.delay });
  if (L.bMode !== 'run') setBMode(L.bMode);
  Object.assign(look, neutralLook(), p.effects);
  currentPreset = null;
  if (C.sharp !== S.sharp) shown = { a: null, b: null };
  Object.assign(S, { fov: C.fov, pitch: C.pitch, follow: C.follow, sun: C.sun, sharp: C.sharp });
  Object.assign(S, { dir: P.dir, fps: P.fps });
  currentSlot = P.slot ?? null;
  Object.assign(S, { bpm: T.bpm, stepsPerBeat: T.stepsPerBeat, tempo: T.lock });
  if (T.clock !== clock.source) setClockSource(T.clock);
  kick.setVolume(A.volume);
  kick.offset = A.offset;
  saveKick();
  setKick(A.kick); // the kick is heard from the next click or key (browsers' rule)
  if (A.kick === 'off') S.tempo = T.lock;
  outFull = O.fullscreen;
  const match = displays.find((x) => x.label === O.display);
  if (match) $('#out-display').value = String(match.id);
  if (APP && O.syphonFps && O.syphonFps !== lastSyphonFps) APP.setSyphonFps(O.syphonFps);
  if (p.midi?.profile && p.midi.profile !== profiles.current && profiles.use(p.midi.profile)) status(`MIDI profile: ${p.midi.profile}.`);
  renderSlots();
  renderPresets();
  refreshEffects();
  renderOutput();
  sync();
}

async function goToProjectPhoto(p) {
  if (p.layers?.source === 'sv' && p.streetview?.pano) {
    S.svMotion = p.streetview.motion || 'travel';
    return setSource('sv', p.streetview);
  }
  if (S.source === 'sv') setSource('mapillary', null);
  const photo = p.playback?.photo;
  if (!photo) return goSlot(p.playback?.slot || START_SLOT);
  await startRun(photo.sequence, photo.image);
  const loop = p.playback?.loop;
  if (loop && S.runA?.id === photo.sequence) {
    // Stored as photo ids, so a loop survives a run that Mapillary has added photos to.
    const at = (id) => (id ? S.runA.ids.indexOf(id) : -1);
    if (at(loop.in) >= 0) S.loopIn = at(loop.in);
    if (at(loop.out) >= 0) S.loopOut = at(loop.out);
    S.loop = !!loop.on && loopSpanAny();
    prefetch(S.index);
    sync();
  }
  if (p.layers?.bMode === 'run' && p.layers.runB) await useRunB(p.layers.runB, null);
}

// Called when the map is ready: the open project's photo, or the default place.
function startingPlace() {
  if (pendingPhoto) goToProjectPhoto(pendingPhoto); else goSlot(START_SLOT);
  pendingPhoto = null;
}

function loadProject(p, name) {
  p = migrate(p);
  applySettings(p);
  project.name = name;
  project.savedFp = name ? fingerprint(p) : fingerprint(captureProject(null));
  ProjectStore.setCurrent(name, null);
  renderProjectState();
  return p;
}

async function openProject(name) {
  if (isDirty() && !confirm(`Discard the unsaved changes to "${project.name || 'untitled'}"?`)) return;
  try {
    const p = loadProject(projects.all[name], name);
    closeProjectMenu();
    status(`Opened project "${name}".`);
    await goToProjectPhoto(p);
  } catch (err) {
    status(`Could not open "${name}": ${err.message}`, true);
  }
}

function newProject() {
  if (isDirty() && !confirm(`Discard the unsaved changes to "${project.name || 'untitled'}"?`)) return;
  loadProject(DEFAULT_PROJECT(), null);
  closeProjectMenu();
  goSlot(START_SLOT);
  status('New project (untitled). ⌘S saves it.');
}

async function saveProject(name = project.name) {
  if (!name) return openProjectMenu(true);
  try {
    const p = captureProject(name);
    const where = await projects.save(name, p);
    project.name = name;
    project.savedFp = fingerprint(p);
    ProjectStore.setCurrent(name, null);
    closeProjectMenu();
    renderProjects();
    renderProjectState();
    status(`Saved project "${name}" (${where}).`);
  } catch (err) {
    status(`Could not save: ${err.message}`, true);
  }
}

async function deleteProject(name) {
  if (!confirm(`Delete the project "${name}"? This can't be undone.`)) return;
  try {
    await projects.remove(name);
    if (project.name === name) { project.name = null; project.savedFp = fingerprint(captureProject(null)); ProjectStore.setCurrent(null, null); }
    renderProjects();
    renderProjectState();
    status(`Deleted project "${name}".`);
  } catch (err) {
    status(err.message, true);
  }
}

const isDirty = () => project.savedFp !== null && fingerprint(captureProject()) !== project.savedFp;

// ---- the project menu ----

function openProjectMenu(saveAs = false) {
  $('#project-menu').hidden = false;
  $('#midi-panel').hidden = true;
  renderProjects();
  if (saveAs) {
    $('#project-name-input').value = project.name ? `${project.name} copy` : 'my project';
    $('#project-name-input').focus();
    $('#project-name-input').select();
  }
}
function closeProjectMenu() { $('#project-menu').hidden = true; }

const when = (ms) => {
  if (!ms) return '';
  const d = new Date(ms);
  return d.toDateString() === new Date().toDateString() ? `today ${d.toTimeString().slice(0, 5)}` : d.toISOString().slice(0, 10);
};

function renderProjects() {
  const all = projects.all;
  const names = Object.keys(all).sort((a, b) => (all[b].savedAt || 0) - (all[a].savedAt || 0));
  $('#project-list').replaceChildren(...(names.length ? names.map((n) => {
    const li = document.createElement('li');
    li.className = n === project.name ? 'on' : '';
    li.innerHTML = '<span class="n"></span><span class="dim w"></span><button class="x" title="Delete">×</button>';
    li.querySelector('.n').textContent = n;
    li.querySelector('.w').textContent = `${when(all[n].savedAt)} · ${projects.isLocal(n) ? 'this browser only' : 'synced'}`;
    li.addEventListener('click', () => openProject(n));
    li.querySelector('.x').addEventListener('click', (e) => { e.stopPropagation(); deleteProject(n); });
    return li;
  }) : [Object.assign(document.createElement('li'), { className: 'dim', textContent: 'No saved projects yet.' })]));
  let sync = projects.sync.canWrite ? 'Projects sync: on (shared with your other browsers and the app).' : 'Projects sync: read-only here; projects you save stay in this browser until the sync key is added (effects tab → looks).';
  if (projects.offline) sync = 'Projects sync: offline, showing the last synced list. Saving works again once connected.';
  $('#project-sync').textContent = sync;
}

function renderProjectState() {
  const dirty = isDirty();
  $('#project-name').textContent = project.name || 'untitled';
  $('#project-state').textContent = !project.name ? '● not saved' : dirty ? '● unsaved' : '● saved';
  $('#project-state').className = !project.name || dirty ? 'unsaved' : 'saved';
}

if (!OUTPUT) {
  $('#project-btn').addEventListener('click', () => ($('#project-menu').hidden ? openProjectMenu() : closeProjectMenu()));
  $('#project-save').addEventListener('click', () => saveProject());
  $('#project-new').addEventListener('click', newProject);
  $('#project-save-as').addEventListener('click', () => saveProject($('#project-name-input').value.trim()));
  $('#project-name-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') saveProject(e.target.value.trim());
    if (e.key === 'Escape') { e.target.blur(); closeProjectMenu(); }
  });
  $('#project-rename').addEventListener('click', async () => {
    const to = $('#project-name-input').value.trim();
    const from = project.name;
    if (!from) return status('Save the project first, then rename it.');
    if (!to || to === from) return status('Type the new name in the box, then click rename.');
    await saveProject(to);
    if (project.name === to) { await projects.remove(from).catch(() => {}); renderProjects(); status(`Renamed "${from}" to "${to}".`); }
  });
  $('#project-export').addEventListener('click', () => download(captureProject(project.name || 'untitled')));
  $('#project-import').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const p = migrate(JSON.parse(await file.text()));
      let name = (p.name || file.name.replace(/\.midimap\.json$|\.json$/, '')).slice(0, 60);
      while (name in projects.all) name = `${name} (imported)`.slice(0, 60);
      await projects.save(name, { ...p, name });
      renderProjects();
      await openProject(name);
    } catch (err) {
      status(`Could not import that file: ${err.message}`, true);
    }
  });

  // Start where you left off: the open project, with any unsaved changes.
  const cur = ProjectStore.current();
  const saved = cur.name ? projects.all[cur.name] : null;
  try {
    const start = cur.draft || saved;
    if (start) {
      applySettings(migrate(start));
      pendingPhoto = start;
    }
  } catch {
    /* a broken draft: start fresh */
  }
  project.name = saved ? cur.name : null;
  project.savedFp = saved ? fingerprint(saved) : fingerprint(captureProject(null));

  // Keep unsaved changes across reloads (every second, and as the page closes,
  // so the last second isn't lost); refresh the saved/unsaved mark.
  const keepDraft = () => ProjectStore.setCurrent(project.name, isDirty() || !project.name ? captureProject() : null);
  setInterval(() => { renderProjectState(); keepDraft(); }, 1000);
  addEventListener('pagehide', keepDraft);
  renderProjectState();
  projects.init().then(() => projects.refresh()).then(renderProjects);
  setInterval(() => projects.refresh().then(renderProjects), 30000);
}

// A project can open with the kick on, but browsers only allow sound after a
// click or key press: the first one starts it.
if (!OUTPUT) for (const type of ['pointerdown', 'keydown']) addEventListener(type, () => { if (kick.ctx?.state === 'suspended') kick.ctx.resume(); }, { capture: true });
if (!OUTPUT) Object.assign(window.blend, { project, captureProject, fingerprint, applySettings }); // for tests and the console

// ---- the controls MIDI can reach (phase 4) ------------------------------------------------
// id → what it is and how to set it. The ids are what profiles store, and what
// [data-learn] marks on screen.

function buildControls() {
  const range = (id, label, min, max, get, set) => controls.set(id, { id, label, kind: 'range', min, max, get, set });
  const toggle = (id, label, get, flip) => controls.set(id, { id, label, kind: 'toggle', get, flip });
  const trigger = (id, label, run) => controls.set(id, { id, label, kind: 'trigger', run });
  const choice = (id, label, options, get, set) => controls.set(id, { id, label, kind: 'choice', options, get, set });

  // layers & blend
  range('mix', 'blend mix', 0, 1, () => S.mix, (v) => { S.mix = v; sync(); });
  range('smooth', 'cut ↔ dissolve', 0, 1, () => S.smooth, (v) => { S.smooth = v; sync(); });
  range('delay', 'layer b delay', 0, 40, () => S.delay, (v) => { S.delay = Math.round(v); shown.b = null; sync(); });
  choice('bmode', 'layer b', ['delay', 'run', 'off'], () => S.bMode, (v) => { if (v !== 'run' || S.runB) setBMode(v); });
  choice('blend', 'blend mode', BLEND_MODES.map((_, i) => i), () => S.mode, (v) => { S.mode = v; sync(); });
  trigger('blend.next', 'next blend mode', () => { S.mode = (S.mode + 1) % BLEND_MODES.length; sync(); });
  trigger('blend.prev', 'previous blend mode', () => { S.mode = (S.mode + BLEND_MODES.length - 1) % BLEND_MODES.length; sync(); });
  // the flat photos layer
  toggle('flat.on', 'flat photos on / off', () => S.flat.on, () => setFlat({ on: !S.flat.on }));
  range('flat.mix', 'flat photos mix', 0, 1, () => S.flat.mix, (v) => setFlat({ mix: v }));
  choice('flat.blend', 'flat photos blend mode', BLEND_MODES.map((_, i) => i), () => S.flat.blend, (v) => setFlat({ blend: v }));
  choice('flat.count', 'flat photos at once', [1, 2, 3, 4, 5, 6], () => S.flat.count, (v) => setFlat({ count: v }));
  choice('flat.scale', 'flat photos size', FLAT_SCALES, () => S.flat.scale, (v) => setFlat({ scale: v }));
  choice('flat.reach', 'flat photos within', REACHES, () => S.flat.reach, (v) => setFlat({ reach: v }));
  choice('flat.order', 'flat photos first', FLAT_ORDERS, () => S.flat.order, (v) => setFlat({ order: v }));
  choice('flat.age', 'older flat photos', AGE_RULES, () => S.flat.age, (v) => setFlat({ age: v }));
  trigger('flat.year.next', 'flat photos: next year', () => cycleFlat('year', flatChoiceLists().years));
  trigger('flat.kind.next', 'flat photos: next camera', () => cycleFlat('kind', flatChoiceLists().kinds));
  for (const [k, lab, min, max] of [['brightness', 'brightness', 0, 3], ['contrast', 'contrast', 0, 3], ['saturation', 'saturation', 0, 3], ['hue', 'hue', 0, 360], ['tint', 'tint', 0, 1]]) {
    range(`flat.look.${k}`, `flat photos ${lab}`, min, max, () => S.flat.look[k], (v) => setFlat({ look: { ...S.flat.look, [k]: v } }));
  }
  // playback
  trigger('play', 'play / pause', togglePlay);
  trigger('step.fwd', 'step forward', () => step(1));
  trigger('step.back', 'step back', () => step(-1));
  trigger('step.paused', 'step (while paused)', () => { if (!S.playing) step(S.dir); });
  choice('dir', 'direction', [1, -1], () => S.dir, (v) => { S.dir = v; shown.b = null; sync(); });
  range('speed', 'speed (BPM when locked)', 0, 1, () => (S.tempo ? (S.bpm - 40) / 160 : S.fps / 12),
    (v) => { if (S.tempo) setBpm(40 + v * 160); else { S.fps = Math.max(0.5, Math.round(v * 24) / 2); sync(); } });
  // tempo
  range('bpm', 'BPM', 40, 200, () => S.bpm, (v) => setBpm(Math.round(v)));
  toggle('tempo', 'lock to tempo', () => S.tempo, toggleTempo);
  trigger('tap', 'tap tempo', tap);
  choice('spb', 'steps per beat', STEPS_PER_BEAT, () => S.stepsPerBeat, setStepsPerBeat);
  choice('clock', 'clock source', ['internal', 'external'], () => clock.source, setClockSource);
  // camera
  range('fov', 'field of view', 30, 130, () => S.fov, (v) => { S.fov = v; syncCamera(); });
  range('pitch', 'look up', -90, 90, () => S.pitch, (v) => { S.pitch = v; syncCamera(); });
  controls.set('turn', { id: 'turn', label: 'turn (endless knob)', kind: 'turn' });
  controls.set('glance', { id: 'glance', label: 'glance (springs back)', kind: 'glance' });
  trigger('sky', 'look up (sky)', () => { S.pitch = 90; syncCamera(); });
  trigger('horizon', 'back to the horizon', () => { S.pitch = 0; syncCamera(); });
  toggle('follow', 'face the direction of travel', () => S.follow, () => $('#follow').click());
  toggle('sun', 'hold the sun', () => S.sun, toggleSun);
  toggle('sharp', 'sharper photos', () => S.sharp, () => $('#sharp').click());
  // effects
  for (const p of PARAMS) {
    const label = p.label.replace(/ \(.*\)$/, '');
    if (p.step >= 1 && p.max === 1 && p.min === 0) choice(`fx.${p.id}`, label, [0, 1], () => Math.round(look[p.id]), (v) => setParam(p.id, v));
    else range(`fx.${p.id}`, label, p.min, p.max, () => look[p.id], (v) => setParam(p.id, p.step >= 1 ? Math.round(v / p.step) * p.step : v));
  }
  for (let i = 1; i <= 9; i++) trigger(`look.${i}`, `look ${i}`, () => applyPreset(Object.keys(allPresets())[i - 1]));
  // audio
  choice('kick', 'kick (off / 808 / 909)', KICKS, () => kick.type, setKick);
  range('kick.volume', 'kick volume', 0, 1, () => kick.volume, (v) => { kick.setVolume(v); saveKick(); refreshEffects(); });
  range('kick.offset', 'kick offset', -250, 250, () => kick.offset, (v) => { kick.offset = Math.round(v / 5) * 5; saveKick(); refreshEffects(); });
  // places, output
  for (let i = 1; i <= SLOT_COUNT; i++) trigger(`place.${i}`, `place ${i}`, () => goSlot(i));
  toggle('live', 'live', () => S.live, () => setLive(!S.live));
  trigger('record', 'record', toggleRecord);

  // What's on screen for each (the rest are learnable from the MIDI panel).
  const tag = { '#mix': 'mix', '#smooth': 'smooth', '#delay': 'delay', '#bmode': 'bmode', '#modes': 'blend', '#play': 'play',
    '#step-fwd': 'step.fwd', '#step-back': 'step.back', '#direction': 'dir', '#fps': 'speed', '#bpm': 'bpm', '#tempo': 'tempo',
    '#tap': 'tap', '#spb': 'spb', '#clock-source': 'clock', '#fov': 'fov', '#pitch': 'pitch', '#sky': 'sky', '#horizon': 'horizon',
    '#follow': 'follow', '#sun': 'sun', '#sharp': 'sharp', '#kick-type': 'kick', '#live': 'live', '#live-sw': 'live',
    '#record': 'record', '#record-2': 'record' };
  for (const [sel, id] of Object.entries(tag)) if ($(sel)) $(sel).dataset.learn = id;
}

// ---- the MIDI panel ----

function renderMidiPanel() {
  if (OUTPUT || $('#midi-panel').hidden) return;
  const now = performance.now();
  $('#midi-devices').replaceChildren(...(devices.size ? [...devices.entries()].map(([id, d]) => {
    const li = document.createElement('li');
    const roles = [];
    if (profiles.profile.devices?.some((x) => d.name.toLowerCase().includes(x.toLowerCase()))) roles.push(`profile "${profiles.current}"`);
    if (clock.input === id && external()) roles.push('clock in');
    li.innerHTML = `<span class="act${now - d.hit < 200 ? ' hit' : ''}">●</span><span class="n"></span><span class="dim"></span>`;
    li.children[1].textContent = d.name;
    li.children[2].textContent = roles.join(' · ');
    return li;
  }) : [Object.assign(document.createElement('li'), { className: 'dim', textContent: 'No MIDI device connected. The keyboard does everything; plug in a controller any time.' })]));
  $('#midi-last').textContent = lastMessage ? `last: ${lastMessage}` : 'last: nothing received yet';

  const sel = $('#midi-profile');
  sel.replaceChildren(...Object.keys(profiles.profiles).map((n) => Object.assign(document.createElement('option'), { value: n, textContent: n })));
  sel.value = profiles.current;
  const p = profiles.profile;
  $('#midi-profile-note').textContent = p.devices?.length ? `Switches in by itself when this controller connects: ${p.devices[0]}.` : 'Not tied to a controller yet: plug one in and click "use with connected controller".';

  const list = p.bindings.map((b, i) => ({ b, i, c: controls.get(b.to) })).sort((x, y) => (x.c?.label || x.b.to).localeCompare(y.c?.label || y.b.to));
  $('#midi-bindings').replaceChildren(...(list.length ? list.map(({ b, i, c }) => {
    const li = document.createElement('li');
    li.innerHTML = '<span class="src"></span><span class="to"></span><button class="mode"></button><button class="x" title="Remove">×</button>';
    li.querySelector('.src').textContent = describe(b.src);
    li.querySelector('.to').textContent = `→ ${c ? c.label : b.to}`;
    const mode = li.querySelector('.mode');
    if (b.src.startsWith('cc:')) {
      const modes = { abs: ['⇥', 'knob or fader (0–127)'], rel: ['∞', 'endless knob (nudges)'], press: ['●', 'button (press)'] };
      const [sym, what] = modes[b.mode || 'abs'];
      mode.textContent = sym;
      mode.title = `${what}: click to change`;
      mode.addEventListener('click', () => {
        const order = ['abs', 'rel', 'press'];
        b.mode = order[(order.indexOf(b.mode || 'abs') + 1) % 3];
        profiles.push();
        renderLearn();
      });
    } else mode.hidden = true;
    li.querySelector('.x').addEventListener('click', () => { profiles.unbind(i); renderLearn(); });
    li.addEventListener('mouseenter', () => { for (const el of document.querySelectorAll(`[data-learn="${CSS.escape(b.to)}"]`)) el.classList.add('pointed'); });
    li.addEventListener('mouseleave', () => { for (const el of document.querySelectorAll('.pointed')) el.classList.remove('pointed'); });
    return li;
  }) : [Object.assign(document.createElement('li'), { className: 'dim', textContent: 'No mappings in this profile yet: press M, click a control, move a knob.' })]));
}

if (!OUTPUT) {
  buildControls();
  const name = () => $('#midi-name').value.trim();
  $('#midi-btn').addEventListener('click', () => { closeProjectMenu(); renderMidiPanel(); });
  $('#midi-learn').addEventListener('click', () => setLearnMode(!learnMode));
  $('#midi-profile').addEventListener('change', (e) => { profiles.use(e.target.value); e.target.blur(); status(`MIDI profile: ${profiles.current}.`); renderLearn(); });
  $('#midi-new').addEventListener('click', () => {
    const n = name();
    if (!n || n in profiles.profiles) return status(n ? `There's already a profile called "${n}".` : 'Type a name for the new profile first.');
    profiles.create(n);
    status(`New, empty profile "${n}": press M to start mapping.`);
    renderLearn();
  });
  $('#midi-dup').addEventListener('click', () => {
    const n = name() || `${profiles.current} copy`;
    if (n in profiles.profiles) return status(`There's already a profile called "${n}".`);
    profiles.create(n, profiles.profile);
    renderLearn();
  });
  $('#midi-rename').addEventListener('click', async () => {
    const n = name();
    const from = profiles.current;
    if (!n || n === from || n in profiles.profiles) return status('Type a new name in the box first.');
    profiles.create(n, profiles.profile);
    await profiles.remove(from);
    profiles.use(n);
    status(`Renamed "${from}" to "${n}".`);
    renderLearn();
  });
  $('#midi-delete').addEventListener('click', async () => {
    if (!confirm(`Delete the MIDI profile "${profiles.current}"?`)) return;
    await profiles.remove(profiles.current);
    renderLearn();
  });
  $('#midi-reset').addEventListener('click', () => {
    if (!confirm('Put the MiniLab 3 profile back to how MIDIMap knew it?')) return;
    profiles.profiles['minilab 3'] = MINILAB();
    profiles.use('minilab 3');
    profiles.push();
    renderLearn();
  });
  $('#midi-for-device').addEventListener('click', () => {
    const names = [...devices.values()].map((d) => d.name);
    if (!names.length) return status('No MIDI controller connected.');
    for (const p of Object.values(profiles.profiles)) p.devices = (p.devices || []).filter((d) => !names.includes(d));
    profiles.profile.devices = [...new Set([...names, ...(profiles.profile.devices || [])])];
    profiles.push();
    status(`"${profiles.current}" now switches in when ${names.join(', ')} connects.`);
    renderLearn();
  });
  $('#midi-export').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(profiles.profile, null, 2)], { type: 'application/json' });
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `${profiles.current}.midimap-midi.json` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  });
  $('#midi-import').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const p = JSON.parse(await file.text());
      if (!Array.isArray(p.bindings)) throw new Error('no mappings in it');
      let n = (p.name || file.name.replace(/\..*$/, '')).slice(0, 60);
      while (n in profiles.profiles) n = `${n} (imported)`.slice(0, 60);
      profiles.create(n, { ...p, version: PROFILE_VERSION });
      status(`Imported the MIDI profile "${n}".`);
      renderLearn();
    } catch (err) {
      status(`Could not import that file: ${err.message}`, true);
    }
  });
  for (const b of document.querySelectorAll('[data-arm]')) b.addEventListener('click', () => arm(b.dataset.arm));
  setInterval(renderMidiPanel, 150); // activity lights and the last message
  addEventListener('resize', placeBadges);
  document.addEventListener('scroll', placeBadges, true);
  for (const t of document.querySelectorAll('#insp-tabs [data-tab]')) t.addEventListener('click', () => setTimeout(placeBadges, 0));
  profiles.syncNow().then(() => renderLearn()).catch(() => {});
  setInterval(() => profiles.syncNow().catch(() => {}), 30000);
  renderLearn();
  Object.assign(window.blend, { profiles, controls, onMidi });
}

// ---- the run strip, the loop, place details (phase 5) ---------------------------------------

function setLoopPoint(which) {
  if (takeContext()) return setTakeLoopPoint(which);
  if (!S.runA) return;
  if (which === 'in') S.loopIn = S.index; else S.loopOut = S.index;
  if (S.loopIn !== null && S.loopOut !== null && S.loopIn > S.loopOut) [S.loopIn, S.loopOut] = [S.loopOut, S.loopIn];
  if (loopSpanAny()) S.loop = true;
  status(S.loop ? `Loop: photos ${S.loopIn + 1} → ${S.loopOut + 1}. Shift+I turns it off.` : `Loop ${which} at photo ${S.index + 1}. Now set the other end (${which === 'in' ? 'O' : 'I'}).`);
  prefetch(S.index);
  renderLoop();
}
const loopSpanAny = () => S.loopIn !== null && S.loopOut !== null && S.loopOut > S.loopIn;

function toggleLoop() {
  if (takeContext()) { take.loop = !take.loop; renderTake(); return status(take.loop ? 'Take loop on.' : 'Take loop off: it stops at the end.'); }
  if (!loopSpanAny()) return status('Set loop in (I) and loop out (O) first.');
  S.loop = !S.loop;
  if (S.loop) prefetch(S.index);
  status(S.loop ? 'Loop on.' : 'Loop off: playing carries on along the run.');
  renderLoop();
}

function renderLoop() {
  setSw('#loop', S.loop);
  $('#loop-in').classList.toggle('on', S.loopIn !== null);
  $('#loop-out').classList.toggle('on', S.loopOut !== null);
  markLoopButtons();
  factsKey = '';
  runFacts();
  drawStrip();
}

// Distance along the run between two photos, from the details loaded so far.
function runMetres(from, to) {
  let m = 0;
  let missing = false;
  for (let i = from; i < to; i++) {
    const a = S.runA.at(i);
    const b = S.runA.at(i + 1);
    if (a && b) m += distance(a, b); else missing = true;
  }
  return { m, missing };
}

let stripColours = null;
function drawStrip() {
  const c = $('#strip');
  if (!c || !c.clientWidth) return; // its tab isn't showing
  const dpr = devicePixelRatio;
  const w = Math.round(c.clientWidth * dpr);
  const h = Math.round(c.clientHeight * dpr);
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  stripColours ||= Object.fromEntries(['--line', '--line-2', '--hot', '--run', '--live'].map((v) => [v, getComputedStyle(document.documentElement).getPropertyValue(v).trim()]));
  const g = c.getContext('2d');
  g.fillStyle = '#0a0a0a';
  g.fillRect(0, 0, w, h);
  g.strokeStyle = stripColours['--line-2'];
  g.lineWidth = dpr;
  g.strokeRect(dpr / 2, dpr / 2, w - dpr, h - dpr);
  g.fillStyle = stripColours['--line-2'];
  for (let k = 1; k < 20; k++) g.fillRect(Math.round((k / 20) * w), h - 6 * dpr, dpr, 6 * dpr);
  const A = S.runA;
  if (!A) return;
  const N = A.length;
  const x = (i) => ((i + 0.5) / N) * w;
  const cell = Math.max(dpr, w / N);
  if (S.loopIn !== null) {
    const a = x(S.loopIn);
    const b = S.loopOut !== null ? x(S.loopOut) : a;
    g.fillStyle = S.loop ? 'rgba(232,168,76,.22)' : 'rgba(232,168,76,.08)';
    g.fillRect(a, 0, Math.max(dpr, b - a), h);
    g.fillStyle = stripColours['--hot'];
    g.fillRect(a - dpr, 0, 2 * dpr, h);
    if (S.loopOut !== null) g.fillRect(b - dpr, 0, 2 * dpr, h);
  }
  // Loaded ahead (green), following the loop if it wraps.
  g.fillStyle = 'rgba(74,222,128,.55)';
  let j = S.index;
  for (let k = buffered(); k > 0; k--) { j = nextIndex(j); g.fillRect(x(j) - cell / 2, 6 * dpr, cell, h - 12 * dpr); }
  g.fillStyle = stripColours['--live'];
  g.fillRect(x(S.index) - dpr, 0, 2 * dpr, h);
  // Where you are, in words, on whichever side has room.
  const label = `photo ${S.index + 1} / ${N}`;
  g.font = `${10 * dpr}px "SF Mono", ui-monospace, Menlo, monospace`;
  const tw = g.measureText(label).width;
  const lx = x(S.index) > w / 2 ? 6 * dpr : w - tw - 6 * dpr;
  g.fillStyle = 'rgba(10,10,10,.75)';
  g.fillRect(lx - 3 * dpr, 4 * dpr, tw + 6 * dpr, h - 8 * dpr);
  g.fillStyle = '#b8b2a4';
  g.textBaseline = 'middle';
  g.fillText(label, lx, h / 2);
}

const COMPASS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
let factsKey = '';
function runFacts() {
  $('#strip').hidden = S.source === 'sv';
  if (S.source === 'sv') return svFacts();
  const A = S.runA;
  const a = A && A.at(S.index);
  if (!a) {
    if (A && factsKey !== 'loading') { factsKey = 'loading'; $('#run-facts').innerHTML = '<p class="note">loading this part of the run…</p>'; }
    return;
  }
  const next = A.at(Math.min(A.length - 1, S.index + 1));
  const heading = Math.round(travelHeading(S.index));
  const others = otherRuns.length ? `${otherRuns.length} other run${otherRuns.length === 1 ? '' : 's'} within 20 m` : 'no other runs within 20 m';
  const key = `${A.id}:${S.index}:${others}:${S.loopIn}:${S.loopOut}`;
  if (key === factsKey) return;
  factsKey = key;
  $('#strip-end').textContent = `${A.length}`;
  if (loopSpanAny()) {
    const { m, missing } = runMetres(S.loopIn, S.loopOut);
    $('#strip-loop').textContent = `loop ${S.loopIn + 1} → ${S.loopOut + 1} · ${S.loopOut - S.loopIn + 1} photos · ${missing ? '≈ ' : ''}${m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${Math.round(m)} m`}`;
    if (missing) A.ensure(S.loopIn, S.loopOut + 1).then(() => { factsKey = ''; }).catch(() => {});
  } else $('#strip-loop').textContent = S.loopIn !== null ? `loop in at ${S.loopIn + 1}: set out (O)` : 'I · O set a loop';
  const fact = (label, text) => `<div><span>${label}</span>${text}</div>`;
  $('#run-facts').innerHTML =
    fact('run', `${day(a.captured_at)} · ${A.length} photos`) +
    fact('here', `photo ${S.index + 1} · ${a.lat.toFixed(5)}, ${a.lng.toFixed(5)}`) +
    fact('heading', `${heading}° ${COMPASS[Math.round(heading / 45) % 8]}${next && next !== a ? ` · ${distance(a, next).toFixed(1)} m to the next` : ''}`) +
    fact('layer b candidates', others);
}

// The credit Mapillary's licence asks for: fetched once per photo, only while the tab shows.
const credits = new Map();
let placeKey = '';
function placeFacts() {
  if (S.source === 'sv') return svPlaceFacts();
  const A = S.runA;
  if (!A || !$('#place-facts').clientWidth) return;
  const id = A.ids[S.index];
  const a = A.at(S.index);
  if (!a) return;
  if (!credits.has(id)) {
    credits.set(id, null);
    graph(id, { fields: 'creator,make,model,camera_type' }).then((d) => { credits.set(id, d); placeKey = ''; }).catch(() => credits.set(id, { failed: true }));
  }
  const cr = credits.get(id);
  const key = `${id}:${!!cr}:${currentSlot}:${otherRuns.length}`;
  if (key === placeKey) return;
  placeKey = key;
  const slot = slots[currentSlot - 1];
  if (document.activeElement !== $('#place-name')) {
    $('#place-name').value = slot ? slot.name : '';
    $('#place-name').placeholder = slot ? '' : 'not on a pad yet: store it on one first';
    $('#place-name').disabled = !slot;
  }
  $('#place-slot').replaceChildren(...slots.map((x, i) => Object.assign(document.createElement('option'), { value: String(i + 1), textContent: `${i + 1} · ${x.name}` })));
  $('#place-slot').value = String(currentSlot || 1);
  const when = new Date(a.captured_at);
  const who = cr === null ? 'asking Mapillary…' : cr.failed ? 'not available' : cr.creator?.username || 'not given';
  const known = (x) => x && !/^(none|unknown)$/i.test(x);
  const camera = cr && !cr.failed ? [cr.make, cr.model].filter(known).join(' ') || (known(cr.camera_type) ? cr.camera_type : '') : '';
  const dates = otherRuns.length ? `${otherRuns.length} other run${otherRuns.length === 1 ? '' : 's'}: ${day(otherRuns[0].captured_at)} … ${day(otherRuns.at(-1).captured_at)}` : 'none within 20 m';
  const fact = (label, html) => `<div><span>${label}</span>${html}</div>`;
  $('#place-facts').innerHTML =
    fact('captured', `${when.toISOString().slice(0, 10)} · ${when.toTimeString().slice(0, 5)}`) +
    fact('photographer', `${who}${camera ? ` · ${camera}` : ''}`) +
    fact('licence', 'Mapillary · CC BY-SA 4.0') +
    fact('other dates here', dates);
  $('#place-note').innerHTML = `Photo ${id} · <a href="https://www.mapillary.com/app/?pKey=${id}&focus=photo" target="_blank" rel="noopener">open it on mapillary.com</a>. Credit the photographer and Mapillary when you show recordings.`;
}

if (!OUTPUT) {
  $('#loop-in').addEventListener('click', () => setLoopPoint('in'));
  $('#loop-out').addEventListener('click', () => setLoopPoint('out'));
  onSwitch('#loop', toggleLoop);
  $('#place-name').addEventListener('change', (e) => {
    const slot = slots[currentSlot - 1];
    const v = e.target.value.trim();
    if (slot && v) { slot.name = v; saveSlots(); status(`Renamed place ${currentSlot} to "${v}".`); }
    e.target.blur();
  });
  $('#place-name').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === 'Escape') e.target.blur(); });
  $('#place-slot').addEventListener('change', (e) => e.target.blur());
  $('#place-store').addEventListener('click', () => { storeSlot(+$('#place-slot').value); placeKey = ''; });
  // Click or drag the strip to go anywhere in the run.
  const strip = $('#strip');
  const goTo = (e) => {
    if (!S.runA) return;
    const r = strip.getBoundingClientRect();
    S.index = Math.max(0, Math.min(S.runA.length - 1, Math.floor(((e.clientX - r.left) / r.width) * S.runA.length)));
    S.runA.ensure(S.index - 5, S.index + 10).catch(() => {});
    drawStrip();
  };
  strip.addEventListener('pointerdown', (e) => { if (learnMode) return; strip.setPointerCapture(e.pointerId); goTo(e); });
  strip.addEventListener('pointermove', (e) => { if (strip.hasPointerCapture(e.pointerId)) goTo(e); });
  strip.addEventListener('pointerup', () => { if (S.runA) prefetch(S.index); });
  for (const t of document.querySelectorAll('#insp-tabs [data-tab]')) t.addEventListener('click', () => { factsKey = ''; placeKey = ''; });
  controls.set('loop', { id: 'loop', label: 'loop on/off', kind: 'toggle', get: () => S.loop, flip: toggleLoop });
  controls.set('loop.in', { id: 'loop.in', label: 'loop in (here)', kind: 'trigger', run: () => setLoopPoint('in') });
  controls.set('loop.out', { id: 'loop.out', label: 'loop out (here)', kind: 'trigger', run: () => setLoopPoint('out') });
  $('#loop').dataset.learn = 'loop';
  $('#loop-in').dataset.learn = 'loop.in';
  $('#loop-out').dataset.learn = 'loop.out';
  renderLoop();
}
if (!OUTPUT) Object.assign(window.blend, { runFacts, drawStrip }); // for tests and the console

// ---- Street View as layer A (phase 6; the layer itself is in streetview.js) --------------------

sv = new StreetViewLayer($('#monitor'), {
  onError: (msg) => status(msg, true),
  onMove: (w) => { svWhere = w; },
});
// Keep the HUD, badges and hints above Google's picture.
$('#monitor').insertBefore(sv.stage, $('#view').nextSibling);

async function svGo(place) {
  try {
    status(`Street View: going to ${place.name || 'the map'}…`);
    svWhere = await sv.goTo(place);
    svYaw = S.yawOffset;
    status(svWhere.description ? `Street View: ${svWhere.description}.` : 'Street View.');
  } catch (err) {
    status(err.message.startsWith('Google') ? err.message : `Street View: ${err.message}`, true);
  }
}

// G (or the layer A buttons): switch between Mapillary and Street View.
// Street View starts where the Mapillary photo is (and the other way round).
async function setSource(source, place) {
  if (source === S.source && !place) return;
  if (source === 'sv') {
    const a = S.runA?.at(S.index);
    // From Mapillary: the same spot, facing the same way.
    const where = place || svWhere || (a && { lat: a.lat, lng: a.lng, heading: S.travel + S.yawOffset, pitch: S.pitch, name: 'this Mapillary photo' }) || { ...slots[(currentSlot || START_SLOT) - 1] };
    S.source = 'sv';
    sv.show(true);
    sync();
    await svGo(where);
  } else {
    S.source = 'mapillary';
    sv.show(false);
    sync();
    const w = svWhere;
    if (place === undefined && w && (!S.runA || !S.runA.at(S.index) || distance(S.runA.at(S.index), w) > 200)) openNear({ lat: w.lat, lng: w.lng }, 400, 'this Street View', false);
  }
  postState();
}

// What doesn't apply to Google's picture greys out (and says why).
function renderSource() {
  const on = S.source === 'sv';
  setSeg('#source', 'src', S.source);
  for (const id of ['#layer-b-frame', '#blend-frame', '#flat-frame']) $(id).classList.toggle('na', on);
  for (const id of ['#sun', '#sharp']) $(id).classList.toggle('na', on);
  for (const [id, r] of rows) {
    const na = on && !SV_EFFECTS.has(id);
    r.row.classList.toggle('na', na);
    r.row.title = na ? "Not possible on Street View: Google's pictures can't be read" : '';
  }
  $('#sv-motion').hidden = !on;
  for (const id of ['#loop-in', '#loop-out', '#loop']) $(id).hidden = on;
  $('#sv-note').hidden = !on;
}

if (!OUTPUT) {
  for (const b of $('#source').querySelectorAll('[data-src]')) b.addEventListener('click', () => setSource(b.dataset.src));
  for (const b of $('#sv-motion').querySelectorAll('[data-motion]')) b.addEventListener('click', () => { S.svMotion = b.dataset.motion; sync(); });
  controls.set('source', { id: 'source', label: 'layer a: mapillary / street view', kind: 'choice', options: ['mapillary', 'sv'], get: () => S.source, set: (v) => setSource(v) });
  controls.set('sv.motion', { id: 'sv.motion', label: 'street view: travel / drift', kind: 'choice', options: ['travel', 'drift'], get: () => S.svMotion, set: (v) => { S.svMotion = v; sync(); } });
  $('#source').dataset.learn = 'source';
  $('#sv-motion').dataset.learn = 'sv.motion';
  Object.assign(window.blend, { setSource });
}
window.blend.sv = sv; // for tests and the console (the output windows too)

// Under the picture while Street View shows: its own details instead of a run's.
function svFacts() {
  const w = sv?.where();
  const key = `sv:${w?.pano}:${w?.heading}`;
  if (!w || w.lat === undefined || key === factsKey) return;
  factsKey = key;
  const fact = (label, text) => `<div><span>${label}</span>${text}</div>`;
  $('#run-facts').innerHTML =
    fact('street view', w.description || 'here') +
    fact('here', `${w.lat.toFixed(5)}, ${w.lng.toFixed(5)}`) +
    fact('heading', `${w.heading}° ${COMPASS[Math.round(w.heading / 45) % 8]}`) +
    fact('moving', S.svMotion === 'travel' ? 'travel: one hop along the road per step (at most every 0.9 s)' : 'drift: turning in place') +
    '<p class="note" style="grid-column: 1 / -1">Street View has no run to show as a strip: it is a web of panoramas, and travel hops to the next one along the road.</p>';
}

function svPlaceFacts() {
  const w = sv?.where();
  if (!w || w.lat === undefined || !$('#place-facts').clientWidth) return;
  const key = `sv:${w.pano}:${currentSlot}`;
  if (key === placeKey) return;
  placeKey = key;
  const slot = slots[currentSlot - 1];
  if (document.activeElement !== $('#place-name')) {
    $('#place-name').value = slot ? slot.name : '';
    $('#place-name').disabled = !slot;
  }
  $('#place-slot').replaceChildren(...slots.map((x, i) => Object.assign(document.createElement('option'), { value: String(i + 1), textContent: `${i + 1} · ${x.name}` })));
  $('#place-slot').value = String(currentSlot || 1);
  const fact = (label, html) => `<div><span>${label}</span>${html}</div>`;
  $('#place-facts').innerHTML =
    fact('address', w.description || '—') +
    fact('panorama', w.pano) +
    fact('imagery', '© Google (Street View)') +
    fact('position', `${w.lat.toFixed(5)}, ${w.lng.toFixed(5)}`);
  $('#place-note').innerHTML = `<a href="https://www.google.com/maps/@?api=1&map_action=pano&pano=${encodeURIComponent(w.pano)}" target="_blank" rel="noopener">open it in Google Maps</a>. Google's imagery can be shown live but not recorded or stored here.`;
}

// ---- the site menu (phase 7): the wordmark lists the rest of MIDIMap ----
if (!OUTPUT) {
  $('#site-btn').addEventListener('click', () => {
    $('#site-menu').hidden = !$('#site-menu').hidden;
    $('#midi-panel').hidden = true;
    closeProjectMenu();
    $('#site-btn').classList.toggle('on', !$('#site-menu').hidden);
  });
  for (const a of document.querySelectorAll('#site-menu a')) a.addEventListener('click', () => { $('#site-menu').hidden = true; $('#site-btn').classList.remove('on'); });
}

// ---- the performance recorder (phase 8, from experiment 4; takes: recorder.js) --------------
// Q records a take (it starts on the beat line before, and ends on a whole
// beat); W plays it from the next beat. Playback sets the same state the
// output follows; muted lanes stay in your hands. Takes are kept in this browser.

const TAKES_KEY = 'midimap.record.takes.v1';
const takeRec = new Recorder();
const take = {
  all: (() => { try { return JSON.parse(localStorage.getItem(TAKES_KEY)) || {}; } catch { return {}; } })(),
  current: null,  // name of the selected take
  prep: null,     // prepare(take) for playback
  playing: false, pendingAt: 0, beat: 0, lastFrame: -1,
  loop: true, reverse: false, rate: 1,
  mute: new Set(), solo: new Set(),
  recAcc: 0, recAt: 0,
};
function takePlaying() { return take.playing || take.pendingAt > 0; }
const saveTakes = () => { try { localStorage.setItem(TAKES_KEY, JSON.stringify(take.all)); } catch { status('Could not keep the takes in this browser (storage full?): export them.', true); } };
const round = (v, n = 3) => (typeof v === 'number' ? +v.toFixed(n) : v);

// What a take records: everything the output follows except the tempo.
function takeState() {
  const st = {
    source: S.source, dir: S.dir,
    pitch: round(S.pitch, 2), yawOffset: round(S.yawOffset, 2), glance: round(S.glance, 2), fov: round(S.fov, 2), sun: S.sun, follow: S.follow,
    mode: S.mode, mix: round(S.mix), smooth: round(S.smooth), bMode: S.bMode, delay: S.delay, runB: S.bMode === 'run' ? S.runB?.id || null : null,
    live: S.live, kick: kick.type,
  };
  if (S.source === 'sv' && sv?.ready) {
    st['sv.pano'] = sv.engine.pano.getPano();
    st['sv.heading'] = round(sv.engine.heading, 1);
    st['sv.pitch'] = round(sv.engine.pitch, 1);
  } else if (S.runA) {
    st.run = S.runA.id;
    st.index = S.index;
    st.image = S.runA.ids[S.index];
  }
  for (const k of Object.keys(neutralLook())) st[`look.${k}`] = round(look[k], 4);
  for (const [k, v] of Object.entries(S.flat)) {
    if (k === 'look') for (const [lk, lv] of Object.entries(v)) st[`flat.look.${lk}`] = round(lv, 4);
    else st[`flat.${k}`] = round(v);
  }
  return st;
}

// A lane plays from the take unless it's muted, another is soloed, or an overdub has taken it over.
const laneOn = (lane) => !take.od?.open.has(lane) && (take.solo.size ? take.solo.has(lane) : !take.mute.has(lane));
let svBusy = false;
let runBusy = null;

// Put the picture where the take was at this frame (only the lanes that are on).
function applyTakeState(st) {
  const on = (k) => laneOn(laneOf(k));
  if (on('source')) {
    if (st.source === 'sv' && st['sv.pano']) {
      if ((S.source !== 'sv' || sv.where()?.pano !== st['sv.pano']) && !svBusy) {
        svBusy = true;
        setSource('sv', { pano: st['sv.pano'], heading: st['sv.heading'], pitch: st['sv.pitch'] }).finally(() => { svBusy = false; });
      } else if (sv.ready) {
        sv.engine.heading = st['sv.heading'];
      }
    } else if (st.source === 'mapillary') {
      if (S.source === 'sv') setSource('mapillary', null);
      if (st.run && S.runA?.id !== st.run) {
        if (runBusy !== st.run) { runBusy = st.run; startRun(st.run, st.image).finally(() => { runBusy = null; }); }
      } else if (S.runA && st.index !== undefined && S.index !== st.index) {
        S.index = st.index;
        prefetch(st.index);
      }
      if (st.dir) S.dir = take.reverse ? -st.dir : st.dir; // load ahead the way the take is going
    }
  }
  for (const k of ['pitch', 'yawOffset', 'glance', 'fov', 'follow', 'mode', 'mix', 'smooth', 'delay']) if (on(k) && st[k] !== undefined) S[k] = st[k];
  if (S.source === 'sv') svYaw = S.yawOffset; // the heading above already holds the turn
  if (on('sun') && st.sun !== S.sun) S.sun = st.sun;
  if (on('bMode') && st.bMode !== S.bMode) {
    if (st.bMode === 'run' && st.runB && S.runB?.id !== st.runB) useRunB(st.runB, null); else setBMode(st.bMode);
  }
  if (on('live') && st.live !== undefined && st.live !== S.live) S.live = st.live;
  if (on('kick') && st.kick && st.kick !== kick.type) setKick(st.kick);
  let flatChanged = false;
  for (const [k, v] of Object.entries(st)) {
    if (!k.startsWith('flat.') || !on(k)) continue;
    if (k.startsWith('flat.look.')) { const lk = k.slice(10); if (S.flat.look[lk] !== v) { S.flat.look[lk] = v; flatChanged = true; } }
    else if (S.flat[k.slice(5)] !== v) { S.flat[k.slice(5)] = v; flatChanged = true; }
  }
  if (flatChanged) { flats.pickKey = ''; if (!OUTPUT) syncFlat(); }
  let looked = false;
  for (const k of Object.keys(neutralLook())) if (on(`look.${k}`) && st[`look.${k}`] !== undefined && look[k] !== st[`look.${k}`]) { look[k] = st[`look.${k}`]; looked = true; }
  if (looked && !OUTPUT) refreshEffects(); // the sliders follow the take, so you can see where you'd be playing over
  sync();
}

function toggleTakeRecord() {
  const now = performance.now();
  if (takeRec.take) {
    const t = takeRec.stop(S.bpm);
    let n = 1;
    while (`take ${n}` in take.all) n++;
    t.name = `take ${n}`;
    take.all[t.name] = t;
    saveTakes();
    selectTake(t.name);
    status(`Recorded "${t.name}": ${t.beats} beats. W plays it back.`);
  } else {
    if (take.playing) stopTake();
    // The take starts on the beat line just before now, so it lines up with the grid.
    const phase = (((now - clock.origin) / beatMs()) % 1 + 1) % 1;
    takeRec.start(takeState(), phase);
    take.recAt = now;
    status('Recording a take: play. Q stops (it ends on a whole beat).');
  }
  renderTake();
}

function toggleTakePlay() {
  if (takePlaying()) return stopTake();
  if (takeRec.take) toggleTakeRecord();
  if (!take.prep) return status('No take yet: Q records one.');
  if (laneOn('route')) S.playing = false; // the take moves the photos now
  take.pendingAt = beatAfter(performance.now()); // start on the next beat
  take.lastFrame = -1;
  status(`Playing "${take.current}" from the next beat.${take.loop ? ' Loop on.' : ''} W stops.`);
  renderTake();
}

function stopTake() {
  if (take.od) stopOverdub();
  take.playing = false;
  take.pendingAt = 0;
  status('Take stopped: the controls are yours again.');
  renderTake();
}

function selectTake(name) {
  if (take.od) stopOverdub();
  take.current = name;
  take.prep = name && take.all[name] ? prepare(take.all[name]) : null;
  take.beat = 0;
  take.lastFrame = -1;
  renderTake();
}

// Every frame: record, or play.
let recPending = 0;
function takeTick(ms, now) {
  const beats = ms / beatMs();
  if (takeRec.take) {
    recPending += beats;
    // Photo and place changes are taken at once (snapped to the step grid when
    // locked); everything else about 30 times a second.
    const where = `${S.source}:${S.runA?.id}:${S.index}:${sv?.ready ? sv.engine.pano.getPano() : ''}`;
    if (where !== take.recWhere || now - take.recAt >= 33) {
      take.recWhere = where;
      takeRec.advance(recPending, takeState(), S.tempo ? 1 / S.stepsPerBeat : 0);
      recPending = 0;
      take.recAt = now;
    }
  }
  if (take.pendingAt && now >= take.pendingAt) {
    // Count from the beat itself, not from this frame (which comes a little after it).
    const since = ((now - take.pendingAt) / beatMs()) * take.rate;
    const [lo, hi] = take.loop ? takeSpan() : [0, take.prep.take.beats];
    take.pendingAt = 0;
    take.playing = true;
    take.beat = take.reverse ? hi - 1e-6 - since : lo + since;
    if (!OUTPUT) renderLaunchers();
  } else if (take.playing && take.prep) {
    take.beat += beats * take.rate * (take.reverse ? -1 : 1);
  }
  if (take.playing && take.prep) {
    const len = take.prep.take.beats;
    const [lo, hi] = takeSpan();
    if (take.loop && (take.beat >= hi || take.beat < lo)) {
      const span = hi - lo;
      take.beat = lo + (((take.beat - lo) % span) + span) % span;
    } else if (take.beat >= len || take.beat < 0) {
      stopTake();
      return;
    }
    if (take.od) overdubTick(now); // before the take moves things, so your change is seen first
    const i = frameAt(take.prep, take.beat);
    if (i !== take.lastFrame) {
      take.lastFrame = i;
      applyTakeState(take.prep.states[i]);
      if (take.od) overdubApplied();
    }
  }
}

// ---- overdub ----
// Shift+Q while a take plays (or to start one): the take keeps playing, and a
// lane becomes yours the moment you change something in it (the live value
// differs from what the take last put there). From then on, until you stop,
// the take leaves that lane alone and what you play is recorded into it at the
// take's playhead, round the loop. Stopping lays it over the take (overdub()
// in recorder.js); ⌘Z swaps the take back to how it was (again: redo).

function toggleOverdub() {
  if (take.od) return stopOverdub();
  if (!take.prep) return status('No take yet: Q records one.');
  if (takeRec.take) return status('Finish the recording first (Q), then overdub it.');
  if (take.reverse) return status("Overdub plays forward only: turn reverse off first.");
  take.od = { open: new Map(), segs: [], ref: takeState(), last: {}, prev: null, hold: false, at: 0 };
  if (!takePlaying()) toggleTakePlay();
  status(`Overdubbing "${take.current}": play over it. Whatever you change becomes yours (red); the rest keeps playing. Shift+Q stops.`);
  renderTake();
}

const OD_TOLERANCE = { 'sv.heading': 0.5, 'sv.pitch': 0.5 }; // Google eases its view a little
function odDiffers(k, a, b) {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) > (OD_TOLERANCE[k] || 1e-6);
  return a !== b;
}

function overdubTick(now) {
  const o = take.od;
  const live = takeState();
  // A place or panorama the take is still loading isn't you: wait for it, then look again.
  let routeQuiet = false;
  if (runBusy || svBusy) { o.hold = true; routeQuiet = true; } else if (o.hold) { o.hold = false; routeQuiet = true; take.lastFrame = -1; }
  // Round the loop: each pass is its own stretch, so a later pass replaces an earlier one.
  if (o.prev !== null && take.beat < o.prev - 1e-9) { const [lo, hi] = takeSpan(); cutOverdub(hi, lo, live); }
  o.prev = take.beat;
  for (const k of new Set([...Object.keys(live), ...Object.keys(o.ref)])) {
    const lane = laneOf(k);
    if (lane === 'other' || o.open.has(lane) || k === 'runB' || (lane === 'route' && routeQuiet)) continue;
    if (odDiffers(k, live[k], o.ref[k])) punchIn(lane, live);
  }
  // Lanes the take isn't playing (muted, or not soloed) follow you until you change them.
  for (const k of Object.keys(live)) if (!laneOn(laneOf(k))) o.ref[k] = live[k];
  // Record what you play in your lanes (photo changes at once, the rest ~30 times a second).
  const due = now - o.at >= 33;
  if (due) o.at = now;
  for (const seg of o.open.values()) {
    seg.b = take.beat;
    for (const [k, v] of Object.entries(live)) {
      if (laneOf(k) !== seg.lane || v === o.last[k] || (!due && seg.lane !== 'route')) continue;
      seg.events.push({ b: odBeat(seg.lane), k, v });
      o.last[k] = v;
    }
  }
}

// After the take has put a frame in place: that's what "unchanged" means now.
function overdubApplied() {
  const live = takeState();
  for (const k of Object.keys(live)) if (laneOn(laneOf(k))) take.od.ref[k] = live[k];
}

// The take's playhead; photo steps snap to the step grid (as in a recording).
function odBeat(lane) {
  let b = take.beat;
  if (lane === 'route' && S.tempo) {
    const step = take.rate / S.stepsPerBeat;
    const snapped = Math.round(b / step) * step;
    if (Math.abs(snapped - b) < 0.15 * take.rate) b = snapped;
  }
  return b;
}

function punchIn(lane, live) {
  const o = take.od;
  const seg = { lane, a: take.beat, b: take.beat, events: [] };
  for (const [k, v] of Object.entries(live)) if (laneOf(k) === lane) { seg.events.push({ b: take.beat, k, v }); o.last[k] = v; }
  o.open.set(lane, seg);
  status(`Overdub: "${laneName(lane)}" is yours now (red). Shift+Q keeps it.`);
  renderTake();
}

// The playhead jumped (round the loop, or a click on a lane): close each open
// stretch where it was and start a new one where it is now.
function cutOverdub(end, start, live = takeState()) {
  const o = take.od;
  for (const [lane, seg] of o.open) {
    seg.b = end;
    o.segs.push(seg);
    const next = { lane, a: start, b: start, events: [] };
    for (const [k, v] of Object.entries(live)) if (laneOf(k) === lane) { next.events.push({ b: start, k, v }); o.last[k] = v; }
    o.open.set(lane, next);
  }
}

function stopOverdub() {
  const o = take.od;
  if (!o) return;
  take.od = null;
  const t = take.prep?.take;
  if (!t) return renderTake();
  if (take.playing) overdubTickFinal(o);
  const end = Math.max(0, Math.min(t.beats, take.beat));
  for (const seg of o.open.values()) { seg.b = take.playing ? end : seg.b; o.segs.push(seg); }
  const segs = o.segs.filter((sg) => sg.b > sg.a);
  if (!segs.length) { status('Overdub stopped: nothing was changed, the take is as it was.'); return renderTake(); }
  const name = take.current;
  const merged = overdub(t, segs);
  take.undo = { name, other: t, undone: false };
  take.all[name] = merged;
  saveTakes();
  take.prep = prepare(merged);
  take.lastFrame = -1;
  const lanes = [...new Set(segs.map((sg) => laneName(sg.lane)))];
  status(`Overdub kept in "${name}": ${lanes.join(', ')} replaced. ⌘Z undoes it.`);
  renderTake();
}
// The last moment of an overdub counts too (a knob turned just before stopping).
function overdubTickFinal(o) { take.od = o; overdubTick(performance.now() + 1000); take.od = null; }

// ⌘Z: the take as it was before the last overdub; again: the overdub back.
function undoOverdub() {
  if (take.od) return status('Stop the overdub first (Shift+Q).');
  const u = take.undo;
  if (!u || !take.all[u.name]) return status('No overdub to undo.');
  const now = take.all[u.name];
  take.all[u.name] = u.other;
  u.other = now;
  u.undone = !u.undone;
  saveTakes();
  if (take.current === u.name) { take.prep = prepare(take.all[u.name]); take.lastFrame = -1; renderTake(); } else selectTake(u.name);
  status(u.undone ? `Overdub undone: "${u.name}" is as it was. ⌘Z again brings the overdub back.` : `Overdub back in "${u.name}".`);
}

// ---- the lanes ----

const LANE_ORDER = ['route', 'camera', 'blend', 'flats', 'live', 'kick'];
function lanesOf(prep) {
  const has = new Set([...prep.lanes.keys(), ...(take.od ? take.od.open.keys() : [])]);
  const fx = [...has].filter((l) => l.startsWith('fx.')).sort();
  return [...LANE_ORDER.filter((l) => l === 'route' || has.has(l)), ...fx];
}
const laneName = (l) => LANE_LABEL[l] || (l.startsWith('fx.') ? l.slice(3).replace('_', ' ') : l);
const laneTitle = (l) => LANE_TITLE[l] || (l.startsWith('fx.') ? `the ${l.slice(3).replace('_', ' ')} effect` : l);

let renderTake = function renderTakeBase() {
  $('#take-rec').classList.toggle('on', !!takeRec.take);
  $('#take-rec').innerHTML = takeRec.take ? 'stop rec <kbd>Q</kbd>' : 'rec take <kbd>Q</kbd>';
  $('#take-od').classList.toggle('on', !!take.od);
  $('#take-od').innerHTML = take.od ? 'stop overdub <kbd>⇧Q</kbd>' : 'overdub <kbd>⇧Q</kbd>';
  $('#take-undo').disabled = !take.undo || !take.all[take.undo.name];
  $('#take-undo').innerHTML = `${take.undo?.undone ? 'redo' : 'undo'} overdub <kbd>⌘Z</kbd>`;
  $('#take-play').classList.toggle('on', takePlaying());
  $('#take-play').innerHTML = takePlaying() ? '■ stop <kbd>W</kbd>' : '▶ play <kbd>W</kbd>';
  setSw('#take-loop', take.loop);
  setSw('#take-rev', take.reverse);
  setSeg('#take-rate', 'rate', take.rate);
  if (document.activeElement !== $('#take-name')) $('#take-name').value = take.current || '';
  const p = take.prep;
  $('#take-menu-btn').textContent = `${take.current || 'no take'} ▾`;
  $('#take-menu-title').textContent = take.current || 'no take yet';
  $('#take-empty').hidden = !!p || !!takeRec.take;
  for (const id of ['#take-name', '#take-trim-in', '#take-trim-out', '#take-clear-loop', '#take-to-pad', '#take-export', '#take-delete']) $(id).disabled = !p;
  for (const id of ['#take-od', '#take-play', '#take-loop', '#take-rev', '#take-rate']) $(id).classList.toggle('na', !p);
  $('#take-info').textContent = p ? `${p.take.beats} beats · recorded at ${p.take.bpm} BPM, now ${S.bpm}: ${(S.bpm / p.take.bpm).toFixed(2)}× as fast · ${p.take.frames.length} changes.` : 'Q records a take; or import one from a file.';
  // Clearing a lane is in this menu, away from mute and solo.
  $('#take-clear-lanes').replaceChildren(...(p ? [Object.assign(document.createElement('span'), { className: 'dim', textContent: 'clear a lane:' }), ...lanesOf(p).map((lane) => {
    const b = Object.assign(document.createElement('button'), { textContent: laneName(lane), title: `remove the ${laneTitle(lane)} changes: the value at the start holds` });
    b.dataset.lane = lane;
    b.addEventListener('click', () => {
      if (!confirm(`Clear "${laneName(lane)}" in this take? Its value at the start will hold.`)) return;
      if (take.od) stopOverdub();
      clearLane(take.prep.take, lane);
      saveTakes();
      selectTake(take.current);
    });
    return b;
  })] : []));
  setSw('#loop', S.loop);
  $('#loop-in').classList.toggle('on', S.loopIn !== null);
  $('#loop-out').classList.toggle('on', S.loopOut !== null);
  markLoopButtons();
  const ruler = document.createElement('div');
  ruler.className = 'ruler';
  ruler.innerHTML = '<span></span><span></span><canvas class="ruler-c" title="beats"></canvas>';
  $('#lanes').replaceChildren(...(p ? [ruler] : []), ...(p ? lanesOf(p).map((lane) => {
    const row = document.createElement('div');
    row.className = `lane${take.od?.open.has(lane) ? ' od' : laneOn(lane) ? '' : ' muted'}`;
    row.innerHTML = `<span class="lname" title="${laneTitle(lane)}">${laneName(lane)}</span><span class="lbtns"><button class="m" title="mute: leave this to you">m</button><button class="s" title="solo: play only this">s</button></span><canvas></canvas>`;
    row.querySelector('.m').classList.toggle('on', take.mute.has(lane));
    row.querySelector('.s').classList.toggle('on', take.solo.has(lane));
    row.querySelector('.m').addEventListener('click', () => { if (!take.mute.delete(lane)) take.mute.add(lane); take.lastFrame = -1; renderTake(); });
    row.querySelector('.s').addEventListener('click', () => { if (!take.solo.delete(lane)) take.solo.add(lane); take.lastFrame = -1; renderTake(); });
    const c = row.querySelector('canvas');
    c.dataset.lane = lane;
    c.addEventListener('click', (e) => {
      const r = c.getBoundingClientRect();
      const from = take.beat;
      take.beat = ((e.clientX - r.left) / r.width) * p.take.beats;
      if (take.od) { cutOverdub(from, take.beat); take.od.prev = take.beat; }
      take.lastFrame = -1;
      const i = frameAt(p, take.beat);
      take.lastFrame = i;
      applyTakeState(p.states[i]);
      drawLanes();
    });
    return row;
  }) : []));
  drawLanes();
}

// Above the lanes: beat numbers, the take's loop and the playhead.
function drawRuler(p) {
  const c = $('#lanes .ruler-c');
  if (!c || !c.clientWidth) return;
  const dpr = devicePixelRatio;
  const w = (c.width = Math.round(c.clientWidth * dpr));
  const h = (c.height = Math.round(c.clientHeight * dpr));
  const g = c.getContext('2d');
  const len = p.take.beats;
  const x = (b) => (b / len) * w;
  g.clearRect(0, 0, w, h);
  const t = p.take;
  if (t.loopIn != null && t.loopOut != null) { g.fillStyle = 'rgba(232,168,76,.35)'; g.fillRect(x(t.loopIn), h - 3 * dpr, x(t.loopOut) - x(t.loopIn), 3 * dpr); }
  g.font = `${9 * dpr}px "SF Mono", ui-monospace, Menlo, monospace`;
  g.textBaseline = 'top';
  const every = Math.max(1, Math.ceil(len / Math.max(1, w / (22 * dpr)))); // numbers far enough apart to read
  for (let b = 0; b < len; b++) {
    g.fillStyle = b % 4 ? '#5a5650' : '#b8b2a4';
    g.fillRect(Math.round(x(b)), h - 5 * dpr, dpr, 5 * dpr);
    if (b % every === 0) { g.fillStyle = '#b8b2a4'; g.fillText(String(b + 1), x(b) + 3 * dpr, 0); }
  }
  if (!takeRec.take) { g.fillStyle = '#ff5a45'; g.fillRect(x(take.beat) - dpr, 0, 2 * dpr, h); }
}

// Each lane: beat lines, then its changes (a line for numbers, marks for the rest), and the playhead.
function drawLanes() {
  const p = take.prep;
  if (!p) return;
  const len = p.take.beats;
  const colours = ['#e8a84c', '#4ade80', '#67e8f9', '#f472b6', '#c084fc', '#dcd7c9'];
  drawRuler(p);
  for (const c of document.querySelectorAll('#lanes .lane canvas')) {
    if (!c.clientWidth) continue;
    const dpr = devicePixelRatio;
    const w = (c.width = Math.round(c.clientWidth * dpr));
    const h = (c.height = Math.round(c.clientHeight * dpr));
    const g = c.getContext('2d');
    const x = (b) => (b / len) * w;
    g.fillStyle = '#0a0a0a';
    g.fillRect(0, 0, w, h);
    for (let b = 0; b <= len; b++) { g.fillStyle = b % 4 ? '#1d1d1d' : '#343434'; g.fillRect(Math.round(x(b)), 0, dpr, h); }
    const lane = c.dataset.lane;
    const on = laneOn(lane);
    // The lane's busiest key, through the take.
    const counts = new Map();
    for (const f of p.take.frames.slice(1)) for (const k of Object.keys(f.d)) if (laneOf(k) === lane) counts.set(k, (counts.get(k) || 0) + 1);
    const key = lane === 'route' ? (p.states[0].source === 'sv' ? 'sv.pano' : 'index') : [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    // What this overdub has covered so far in this lane.
    const odSegs = take.od ? [...take.od.segs, ...take.od.open.values()].filter((sg) => sg.lane === lane) : [];
    const odX = odSegs.map((sg) => [x(sg.a), Math.max(2 * dpr, x(sg.b) - x(sg.a))]);
    const drawCurve = (ink) => {
      if (key) {
        const pts = p.states.map((st, i) => [p.times[i], st[key]]);
        const nums = pts.map(([, v]) => v).filter((v) => typeof v === 'number');
        g.globalAlpha = ink || on ? 1 : 0.35;
        if (nums.length === pts.length && nums.length > 1) {
          const lo = Math.min(...nums);
          const hi = Math.max(...nums);
          g.strokeStyle = ink || (lane === 'route' ? '#4ade80' : '#e8a84c');
          g.lineWidth = (ink ? 2 : 1.5) * dpr;
          g.beginPath();
          pts.forEach(([b, v], i) => {
            const y = h - 3 * dpr - ((v - lo) / (hi - lo || 1)) * (h - 6 * dpr);
            if (i) g.lineTo(x(b), y); else g.moveTo(x(b), y);
            if (i === pts.length - 1) g.lineTo(w, y);
          });
          g.stroke();
        } else if (!ink) {
          // Categories (a run, a panorama, a look on/off): a colour per value.
          const seen = new Map();
          pts.forEach(([b, v], i) => {
            if (!seen.has(String(v))) seen.set(String(v), colours[seen.size % colours.length]);
            g.fillStyle = seen.get(String(v));
            const end = i + 1 < pts.length ? pts[i + 1][0] : len;
            g.fillRect(x(b), 4 * dpr, Math.max(dpr, x(end) - x(b)), h - 8 * dpr);
            g.fillStyle = '#050505';
            g.fillRect(x(b), 4 * dpr, dpr, h - 8 * dpr);
          });
        }
        g.globalAlpha = 1;
      }
    };
    drawCurve();
    const tk = p.take;
    if (tk.loopIn != null && tk.loopOut != null) {
      g.fillStyle = take.loop ? 'rgba(232,168,76,.18)' : 'rgba(232,168,76,.07)';
      g.fillRect(x(tk.loopIn), 0, x(tk.loopOut) - x(tk.loopIn), h);
      g.fillStyle = '#e8a84c';
      g.fillRect(x(tk.loopIn) - dpr, 0, 2 * dpr, h);
      g.fillRect(x(tk.loopOut) - dpr, 0, 2 * dpr, h);
    }
    if (odX.length) {
      // The overdubbed part stands out: the line in white on red, a red frame
      // with a bold edge where it punched in, a white tick per recorded change.
      g.save();
      g.beginPath();
      for (const [x0, wd] of odX) g.rect(x0, 0, wd, h);
      g.clip();
      g.fillStyle = '#c23a2b'; // solid, drawn last: the loop shading can't wash it out
      g.fillRect(0, 0, w, h);
      g.globalAlpha = 1;
      drawCurve('#ffffff');
      g.restore();
      g.fillStyle = '#ff5a45';
      for (const [x0, wd] of odX) { g.fillRect(x0, 0, wd, 2 * dpr); g.fillRect(x0, h - 2 * dpr, wd, 2 * dpr); g.fillRect(x0, 0, 2 * dpr, h); }
      g.fillStyle = '#ffffff';
      for (const sg of odSegs) for (const ev of sg.events) g.fillRect(x(ev.b), h - 6 * dpr, dpr, 4 * dpr);
    }
    const at = takeRec.take ? null : take.beat;
    if (at !== null) { g.fillStyle = take.od ? '#ffffff' : '#ff5a45'; g.fillRect(x(at) - dpr, 0, 2 * dpr, h); } // white over the red while overdubbing
  }
}

if (!OUTPUT) {
  $('#take-rec').addEventListener('click', toggleTakeRecord);
  $('#take-play').addEventListener('click', toggleTakePlay);
  $('#take-od').addEventListener('click', toggleOverdub);
  $('#take-undo').addEventListener('click', undoOverdub);
  onSwitch('#take-loop', () => { take.loop = !take.loop; renderTake(); });
  onSwitch('#take-rev', () => { if (take.od && !take.reverse) return status('Overdub plays forward only.'); take.reverse = !take.reverse; renderTake(); });
  for (const b of $('#take-rate').querySelectorAll('[data-rate]')) b.addEventListener('click', () => { take.rate = +b.dataset.rate; renderTake(); });
  $('#take-name').addEventListener('change', (e) => {
    const to = e.target.value.trim();
    const from = take.current;
    e.target.blur();
    if (!from || !to || to === from || to in take.all) return renderTake();
    if (take.od) stopOverdub();
    take.all[to] = { ...take.all[from], name: to };
    if (take.undo?.name === from) take.undo.name = to;
    delete take.all[from];
    saveTakes();
    for (const sl of slots) if (sl.take === from) { sl.take = to; sl.name = to; }
    saveSlots();
    for (const b of profiles.profile.bindings) if (b.to === `take:${from}`) b.to = `take:${to}`;
    profiles.push();
    selectTake(to);
  });
  $('#take-name').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === 'Escape') e.target.blur(); });
  $('#take-trim-in').addEventListener('click', () => {
    if (!take.prep) return;
    if (take.od) stopOverdub();
    trim(take.prep.take, take.beat, take.prep.take.beats);
    saveTakes(); selectTake(take.current);
    status('Trimmed the start to where the playhead was.');
  });
  $('#take-trim-out').addEventListener('click', () => {
    if (take.od) stopOverdub();
    if (!take.prep || take.beat < 1) return status('Move the playhead (click a lane) past the first beat first.');
    trim(take.prep.take, 0, Math.ceil(take.beat));
    saveTakes(); selectTake(take.current);
    status('Trimmed the end to the beat after the playhead.');
  });
  $('#take-delete').addEventListener('click', () => {
    if (!take.current || !confirm(`Delete "${take.current}"?`)) return;
    if (takePlaying()) stopTake();
    delete take.all[take.current];
    saveTakes();
    selectTake(Object.keys(take.all)[0] || null);
  });
  $('#take-export').addEventListener('click', () => {
    if (!take.prep) return;
    const blob = new Blob([JSON.stringify(take.prep.take)], { type: 'application/json' });
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `${take.current}.midimap-take.json` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  });
  $('#take-import').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const t = JSON.parse(await file.text());
      if (!Array.isArray(t.frames) || !t.beats) throw new Error('not a take');
      let n = t.name || file.name.replace(/\..*$/, '');
      while (n in take.all) n = `${n} (imported)`;
      take.all[n] = { ...t, name: n };
      saveTakes();
      selectTake(n);
    } catch (err) {
      status(`Could not import that file: ${err.message}`, true);
    }
  });
  setInterval(() => {
    $('#take-pos').innerHTML = takeRec.take ? `recording · beat <b>${Math.floor(takeRec.beat) + 1}</b>` : take.prep ? `beat <b>${Math.min(take.prep.take.beats, Math.floor(take.beat) + 1)}</b> / ${take.prep.take.beats}` : '';
  }, 100);
  setInterval(() => { if (take.playing || takeRec.take) drawLanes(); if (takeRec.take) { const b = Math.floor(takeRec.beat); $('#hud-rec').textContent = `● take · beat ${b + 1}`; } else if (take.od) $('#hud-rec').textContent = `● overdub · beat ${Math.floor(take.beat) + 1}`; else if (!$('#hud-rec').textContent.includes('REC')) $('#hud-rec').textContent = ''; }, 100);
  controls.set('take.record', { id: 'take.record', label: 'record a take', kind: 'trigger', run: toggleTakeRecord });
  controls.set('take.play', { id: 'take.play', label: 'play / stop the take', kind: 'trigger', run: toggleTakePlay });
  controls.set('take.loop', { id: 'take.loop', label: 'take loop', kind: 'toggle', get: () => take.loop, flip: () => { take.loop = !take.loop; renderTake(); } });
  controls.set('take.overdub', { id: 'take.overdub', label: 'overdub the take (start / stop)', kind: 'trigger', run: toggleOverdub });
  controls.set('take.undo', { id: 'take.undo', label: 'undo / redo the last overdub', kind: 'trigger', run: undoOverdub });
  $('#take-od').dataset.learn = 'take.overdub';
  $('#take-undo').dataset.learn = 'take.undo';
  $('#take-rec').dataset.learn = 'take.record';
  $('#take-play').dataset.learn = 'take.play';
  $('#take-loop').dataset.learn = 'take.loop';
  selectTake(Object.keys(take.all).at(-1) || null);
  Object.assign(window.blend, { take, takeRec, takeState });
}
if (!OUTPUT) window.blend.onScreen = () => shown.a; // which photo is actually showing (tests)

// ---- takes on pads and MIDI; a take's own loop (in / out in beats) ---------------------------

// I / O and the loop switch act on the take while one is playing, or while the
// sequence tab is open with a take selected; otherwise on the run, as before.
function takeContext() {
  return takesReady && !!take.prep && takePlaying();
}

// While a take plays, the transport's in / out / loop act on it: they turn green
// and show the take's loop instead of the run's.
var takesReady = false; // var: sync() runs before the takes are set up
function markLoopButtons() {
  const tk = takeContext();
  for (const sel of ['#loop-in', '#loop-out', '#loop']) $(sel).classList.toggle('take', tk);
  if (!tk) return;
  const t = take.prep.take;
  setSw('#loop', take.loop);
  $('#loop-in').classList.toggle('on', t.loopIn != null);
  $('#loop-out').classList.toggle('on', t.loopOut != null);
}

// The stretch a take loops: its own in/out if set, else all of it.
function takeSpan() {
  const t = take.prep.take;
  return t.loopIn != null && t.loopOut != null && t.loopOut > t.loopIn ? [t.loopIn, t.loopOut] : [0, t.beats];
}

function setTakeLoopPoint(which) {
  const t = take.prep.take;
  const b = Math.max(0, Math.min(t.beats, Math.round(take.beat))); // on a whole beat, so it loops in time
  if (which === 'in') t.loopIn = b; else t.loopOut = b;
  if (t.loopIn != null && t.loopOut != null && t.loopIn > t.loopOut) [t.loopIn, t.loopOut] = [t.loopOut, t.loopIn];
  if (t.loopIn != null && t.loopOut != null && t.loopOut > t.loopIn) {
    take.loop = true;
    status(`Take loop: beats ${t.loopIn + 1} → ${t.loopOut} (${t.loopOut - t.loopIn} beats). "clear loop" loops the whole take again.`);
  } else status(`Take loop ${which} at beat ${b + 1}; now set the other end (${which === 'in' ? 'O' : 'I'}).`);
  saveTakes();
  renderTake();
}

function clearTakeLoop() {
  if (!take.prep) return;
  delete take.prep.take.loopIn;
  delete take.prep.take.loopOut;
  saveTakes();
  renderTake();
  status('The take loops whole again.');
}

// A pad, a key or any learned MIDI press launches a take on the next beat; the same again stops it.
function launchTake(name) {
  if (!take.all[name]) return status(`There's no take called "${name}" any more.`, true);
  if (take.current === name && takePlaying()) return stopTake();
  take.playing = false;
  take.pendingAt = 0;
  selectTake(name);
  toggleTakePlay();
}

// One launch button per take: click to launch, or (in learn mode) to put it on a MIDI press.
function renderLaunchers() {
  const box = $('#take-launchers');
  const names = Object.keys(take.all);
  for (const id of [...controls.keys()]) if (id.startsWith('take:') && !names.includes(id.slice(5))) controls.delete(id);
  box.replaceChildren(...names.map((n) => {
    controls.set(`take:${n}`, { id: `take:${n}`, label: `launch "${n}"`, kind: 'trigger', run: () => launchTake(n) });
    const b = document.createElement('button');
    const cur = take.current === n;
    b.className = `launch chip${cur ? ' cur' : ''}${cur && take.playing ? ' playing' : ''}${cur && take.pendingAt > 0 ? ' next' : ''}`;
    b.dataset.learn = `take:${n}`;
    b.textContent = n;
    b.title = 'stopped: choose this take · playing: switch to it on the next beat (the playing one: stop) · in learn mode (M): click, then press a pad or key to launch it';
    // Stopped: choose it (W plays). Playing: launch it on the next beat, as a pad does.
    b.addEventListener('click', () => (takePlaying() || takeRec.take ? launchTake(n) : selectTake(n)));
    return b;
  }));
  if (names.length) box.prepend(Object.assign(document.createElement('span'), { className: 'dim', textContent: 'takes' }));
  $('#take-pad').replaceChildren(...slots.map((sl, i) => Object.assign(document.createElement('option'), { value: String(i + 1), textContent: `pad ${i + 1} · ${sl.name}` })));
}

if (!OUTPUT) {
  const base = renderTake;
  renderTake = function renderTakeAndLaunchers() {
    base();
    renderLaunchers();
    const t = take.prep?.take;
    $('#take-loop-info').textContent = t?.loopIn != null && t?.loopOut != null ? `loop ${t.loopIn + 1} → ${t.loopOut}` : 'loops whole';
    setTimeout(() => renderLearn(), 0);
  };
  $('#take-to-pad').addEventListener('click', () => {
    if (!take.current) return status('Record or choose a take first.');
    const n = +$('#take-pad').value;
    slots[n - 1] = { take: take.current, name: take.current, lat: slots[n - 1]?.lat, lng: slots[n - 1]?.lng };
    saveSlots();
    status(`"${take.current}" is on pad ${n}: press ${n} (or the pad) to launch it on the next beat, again to stop.`);
    renderTake();
  });
  $('#take-clear-loop').addEventListener('click', clearTakeLoop);
  // take ▾ opens upwards over the picture, from the take bar.
  const menu = $('#take-menu');
  $('#take-menu-btn').addEventListener('click', () => {
    menu.hidden = !menu.hidden;
    $('#take-menu-btn').classList.toggle('on', !menu.hidden);
    if (!menu.hidden) menu.style.bottom = `${$('.main').clientHeight - $('#timeline').offsetTop + 4}px`;
  });
  document.addEventListener('pointerdown', (e) => {
    if (!menu.hidden && !e.target.closest('#take-menu, #take-menu-btn')) { menu.hidden = true; $('#take-menu-btn').classList.remove('on'); }
  });
  takesReady = true;
  renderTake();
}

// ---- demo prep: the perform view (D), the controller map, warming up places (U) ----------------

// D: a view for showing the work: the picture as large as the window allows, the
// controller map (what each knob does, live) and the places; the rest folds away.
// Remembered, so the app opens the way it was left.
const PERFORM_KEY = 'midimap.editor.perform.v1';
function setPerform(on) {
  document.body.classList.toggle('perform', on);
  $('#perform-btn').classList.toggle('on', on);
  try { localStorage.setItem(PERFORM_KEY, on ? '1' : ''); } catch { /* this visit only */ }
  if (on) buildCtlMap();
  setTimeout(() => map.resize(), 0);
}
if (!OUTPUT) {
  $('#perform-btn').addEventListener('click', () => { setPerform(!document.body.classList.contains('perform')); $('#perform-btn').blur(); });
  window.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.target.closest('input, select, [contenteditable]')) return;
    if (e.code === 'KeyD') setPerform(!document.body.classList.contains('perform'));
    else if (e.code === 'KeyU') warmUp();
  });
  try { if (localStorage.getItem(PERFORM_KEY)) setPerform(true); } catch { /* no */ }
}

// The controller map: the current profile's mappings by hardware name (MiniLab:
// knob 1, fader 2…), split into driving and the picture, each with its value;
// a row lights up when its knob moves.
const DRIVE = /^(speed|turn|pitch|glance|fov|play|dir|step\.|place\.|tempo|bpm|tap|spb|sky|horizon|follow|live|sun)/;
const HW_ORDER = ['main knob', 'mod strip', 'pitch strip', 'knob 1', 'knob 2', 'knob 3', 'knob 4', 'knob 5', 'knob 6', 'knob 7', 'knob 8', 'fader 1', 'fader 2', 'fader 3', 'fader 4', 'pads', 'keys'];
var ctlRows = [];   // { el, c, b }
var ctlSig = '';
function buildCtlMap() {
  const p = profiles.profile;
  ctlSig = JSON.stringify([profiles.current, p?.bindings]);
  const rows = { drive: [], picture: [] };
  const pads = [];
  for (const b of p?.bindings || []) {
    const c = controls.get(b.to);
    if (!c) continue;
    if (b.src.startsWith('pc:') && b.to.startsWith('place.')) { pads.push(b); continue; }
    (DRIVE.test(b.to) ? rows.drive : rows.picture).push({ b, c, hw: hardwareName(p, b.src) });
  }
  if (pads.length) rows.drive.push({ b: { src: 'pc:*:*', to: 'place' }, c: { kind: 'pads', label: `places 1–${pads.length}` }, hw: hardwareName(p, 'pc:*:*') });
  const rank = (r) => { const i = HW_ORDER.indexOf(r.hw); return i < 0 ? 50 : i; };
  ctlRows = [];
  const out = [];
  for (const [group, list] of Object.entries(rows)) {
    if (!list.length) continue;
    out.push(Object.assign(document.createElement('div'), { className: 'group', textContent: group === 'drive' ? 'drive' : 'the picture' }));
    for (const r of list.sort((x, y) => rank(x) - rank(y) || x.hw.localeCompare(y.hw))) {
      const el = document.createElement('div');
      el.className = 'crow';
      el.dataset.to = r.b.to;
      el.innerHTML = '<span class="hw"></span><span class="what"></span><span class="v"></span>' + (r.c.kind === 'range' ? '<span class="bar"><i></i></span>' : '');
      el.querySelector('.hw').textContent = r.hw;
      el.querySelector('.what').textContent = r.c.label.replace(/ \(.*\)$/, '');
      el.title = `${describe(r.b.src)} → ${r.c.label}`;
      out.push(el);
      ctlRows.push({ el, ...r });
    }
  }
  if (!out.length) out.push(Object.assign(document.createElement('p'), { className: 'note', textContent: 'Nothing mapped yet: press M, click a control, move a knob.' }));
  $('#ctl-map').replaceChildren(...out);
  refreshCtlMap();
}

function ctlValue({ b, c }) {
  const n = (v) => (Math.abs(v) < 10 && v % 1 ? v.toFixed(2) : String(Math.round(v)));
  switch (c.kind) {
    case 'range': {
      if (b.to === 'speed') return [S.tempo ? `${Math.round(S.bpm)} bpm` : `${S.fps}/s`, c.get()];
      const v = c.get();
      return [`${n(v)}${b.to === 'fov' || b.to === 'pitch' ? '°' : ''}`, (v - c.min) / (c.max - c.min || 1)];
    }
    case 'choice': {
      const v = c.get();
      return [b.to === 'blend' ? BLEND_MODES[v] : c.options.length === 2 && c.options[0] === 0 ? (v ? 'on' : 'off') : String(v)];
    }
    case 'toggle': return [c.get() ? 'on' : 'off'];
    case 'turn': return [`${Math.round((((S.yawOffset % 360) + 540) % 360) - 180)}°`];
    case 'glance': return [`${Math.round(S.glance)}°`];
    case 'pads': return [currentSlot ? `${currentSlot}` : ''];
    default: return [''];
  }
}

function refreshCtlMap() {
  const names = [...devices.values()].map((d) => d.name);
  const dev = $('#ctl-device');
  dev.textContent = names.length ? `● ${names.join(', ')}` : '○ none connected · the keyboard works';
  dev.classList.toggle('on', names.length > 0);
  for (const r of ctlRows) {
    const [text, frac] = ctlValue(r);
    const v = r.el.querySelector('.v');
    if (v.textContent !== text) v.textContent = text;
    if (frac !== undefined) r.el.querySelector('.bar i').style.width = `${Math.max(0, Math.min(1, frac)) * 100}%`;
  }
}
if (!OUTPUT) setInterval(() => {
  if (!document.body.classList.contains('perform')) return;
  if (JSON.stringify([profiles.current, profiles.profile?.bindings]) !== ctlSig) buildCtlMap();
  else refreshCtlMap();
}, 100);

// Called by onMidi for each control a message moved.
function ctlHit(to) {
  if (!ctlRows.length) return;
  for (const r of ctlRows) {
    if (r.b.to !== to && !(r.b.to === 'place' && to.startsWith('place.'))) continue;
    r.el.classList.add('hit');
    clearTimeout(r.timer);
    r.timer = setTimeout(() => r.el.classList.remove('hit'), 160);
  }
}

// U: keep the start of every place on this computer (warm.js): ~150 photos ahead
// and 20 behind. A place that is a search point is pinned to the run it finds,
// so what plays tomorrow is what was warmed tonight. Street View places can't be kept.
const WARM_KEY = 'midimap.editor.warm.v1'; // { 'sequence:image': { at, photos } }
var warming = null;   // { n, done, total } while running
const readWarm = () => { try { return JSON.parse(localStorage.getItem(WARM_KEY)) || {}; } catch { return {}; } };

function markWarm() {
  const kept = readWarm();
  [...$('#slots').children].forEach((pad, i) => {
    const slot = slots[i];
    const bar = pad.querySelector('.warm');
    const ready = slot?.sequence && kept[`${slot.sequence}:${slot.image}`] && warmIds.has(slot.image);
    pad.querySelector('.src')?.classList.toggle('ready', !!ready);
    if (bar) bar.style.width = warming?.n === i + 1 ? `${(warming.done / (warming.total || 1)) * 100}%` : '0';
  });
  $('#warm').classList.toggle('on', !!warming);
  if (!warming) {
    const n = slots.filter((s) => s.sequence && kept[`${s.sequence}:${s.image}`] && warmIds.has(s.image)).length;
    $('#warm-state').textContent = n ? `${n} of 8 ready offline` : '';
  }
}

async function warmUp() {
  if (OUTPUT) return;
  if (warming) return status('Already warming up the places…');
  warming = { n: 0, done: 0, total: 0 };
  const kept = readWarm();
  const t0 = performance.now();
  let bytes = 0;
  const problems = [];
  for (let n = 1; n <= SLOT_COUNT; n++) {
    const slot = slots[n - 1];
    Object.assign(warming, { n, done: 0, total: 0 });
    markWarm();
    $('#warm-state').textContent = `warming ${n} of 8…`;
    if (slot.source === 'sv') { problems.push(`${n} is Street View (Google's photos can't be kept)`); continue; }
    try {
      if (!slot.sequence) {
        status(`Warming up ${n} of 8: finding the run at ${slot.name}…`);
        map.jumpTo({ center: [slot.lng, slot.lat], zoom: 16 });
        const img = await findRun(slot, 400, true, true);
        if (!img) { problems.push(`${n}: no 360° run near ${slot.name}`); continue; }
        // Pinned, so tomorrow plays what was warmed; not at the very end of the run,
        // or the first step forward would wrap round to its start.
        const run = await loadRun(img.sequence);
        let i = Math.max(0, run.ids.indexOf(img.id));
        if (i > run.length - 120) i = Math.max(0, run.length - 120);
        slots[n - 1] = { ...slot, sequence: img.sequence, image: run.ids[i] };
        saveSlots();
      }
      const s2 = slots[n - 1];
      status(`Warming up ${n} of 8: ${s2.name}…`);
      const run = await loadRun(s2.sequence);
      const index = Math.max(0, run.ids.indexOf(s2.image));
      const r = await warmPlace(run, index, { onProgress: (done, total) => { Object.assign(warming, { done, total }); markWarm(); } });
      bytes += r.bytes;
      if (r.failed) problems.push(`${n}: ${r.failed} photos didn't download`);
      kept[`${s2.sequence}:${s2.image}`] = { at: Date.now(), photos: r.photos };
      try { localStorage.setItem(WARM_KEY, JSON.stringify(kept)); } catch { /* no record: pads won't say ready */ }
    } catch (err) {
      problems.push(`${n}: ${err.message}`);
    }
  }
  warming = null;
  markWarm();
  const a = S.runA?.at(S.index);
  if (a) map.jumpTo({ center: a, zoom: 16 });
  const mins = ((performance.now() - t0) / 60000).toFixed(1);
  status(`Warm-up done in ${mins} min: ${warmIds.size} photos kept on this computer (${Math.round(bytes / 1e6)} MB new).${problems.length ? ` Not warmed: ${problems.join('; ')}.` : ' All 8 places play at once, even offline.'}`, problems.length > 0);
}
if (!OUTPUT) {
  $('#warm').addEventListener('click', (e) => { e.stopPropagation(); warmUp(); $('#warm').blur(); });
  markWarm();
}
