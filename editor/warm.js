// Warmed places (demo prep): the start of each place's run kept on this computer,
// so a jump plays at once at a venue with slow or no internet.
//
// Mapillary signs every photo link anew on each request, so the browser's own
// cache can't find a photo again (in another window, or the next day). Instead
// the photos are kept in Cache Storage under their permanent ids, with the run's
// details (photo order, positions, compass), so a warmed run needs no Graph API
// call either. Same origin = same store: the editor, its output window and the
// app's Syphon output all use it. (The app on 127.0.0.1:8765 and Chrome on
// localhost:8000 are different origins, each with its own store.)
//
//   /warm/run/<sequence>  → { ids, details: { id: {…} }, chunks: [chunk numbers] }
//   /warm/img/<image id>  → the 1024-px photo

const CACHE = 'midimap-warm-v1';
const CHUNK = 50; // Run.ensure's chunk size (experiments/lib/mapillary.js)
export const warmIds = new Set(); // photos kept here (filled at start)
const store = () => caches.open(CACHE);

export async function initWarm() {
  if (!('caches' in self)) return;
  try {
    for (const r of await (await store()).keys()) {
      const m = new URL(r.url).pathname.match(/^\/warm\/img\/(\d+)$/);
      if (m) warmIds.add(m[1]);
    }
  } catch { /* storage blocked: nothing warmed */ }
}

// A run's kept details, or null.
export async function warmRunData(sequence) {
  try {
    const r = await (await store()).match(`/warm/run/${sequence}`);
    return r ? await r.json() : null;
  } catch {
    return null;
  }
}

// Fill a Run (not yet loaded) from kept details: those chunks never go to the network.
export function hydrate(run, data) {
  run.ids = data.ids;
  for (const [id, d] of Object.entries(data.details)) run.details.set(id, { ...d, id });
  for (const c of data.chunks) run._pending.set(c, Promise.resolve());
  return run;
}

// An object URL for a kept photo, or null.
export async function warmPhotoURL(id) {
  try {
    const r = await (await store()).match(`/warm/img/${id}`);
    return r ? URL.createObjectURL(await r.blob()) : null;
  } catch {
    return null;
  }
}

// Keep photos [index − behind, index + ahead] of a loaded run, and its details.
// onProgress(done, total). Returns { photos, bytes, failed }.
export async function warmPlace(run, index, { ahead = 150, behind = 20, onProgress = () => {} } = {}) {
  const from = Math.max(0, index - behind);
  const to = Math.min(run.length, index + ahead + 1);
  await run.ensure(from, to);
  const c = await store();
  // The details of whole chunks, so a hydrated run knows which chunks it has.
  const chunks = [];
  const details = {};
  for (let k = Math.floor(from / CHUNK); k * CHUNK < to; k++) {
    const ids = run.ids.slice(k * CHUNK, (k + 1) * CHUNK);
    if (!ids.every((id) => run.details.has(id))) continue;
    chunks.push(k);
    for (const id of ids) {
      const { url2048, ...d } = run.details.get(id); // the 2048 link expires and isn't kept
      details[id] = d;
    }
  }
  await c.put(`/warm/run/${run.id}`, new Response(JSON.stringify({ ids: run.ids, details, chunks, at: Date.now() }), { headers: { 'content-type': 'application/json' } }));

  const todo = run.ids.slice(from, to).filter((id) => run.details.get(id)?.url1024);
  let done = 0;
  let bytes = 0;
  let failed = 0;
  const one = async (id) => {
    if (!warmIds.has(id)) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await fetch(run.details.get(id).url1024, { mode: 'cors', credentials: 'omit' });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const blob = await res.blob();
          await c.put(`/warm/img/${id}`, new Response(blob, { headers: { 'content-type': blob.type || 'image/jpeg' } }));
          warmIds.add(id);
          bytes += blob.size;
          break;
        } catch {
          if (attempt === 2) failed++;
          else await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        }
      }
    }
    onProgress(++done, todo.length);
  };
  const queue = [...todo];
  await Promise.all(Array.from({ length: 6 }, async () => { while (queue.length) await one(queue.shift()); }));
  return { photos: todo.length - failed, bytes, failed };
}

// Forget everything kept (not used by the page yet; for the console).
export async function clearWarm() {
  await caches.delete(CACHE);
  warmIds.clear();
}
