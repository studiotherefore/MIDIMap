# Editor and experiment browser checks

Playwright scripts written while building the editor (phases 1–8) and
experiment 4. Unlike `tests/smoke.mjs` they load the **real** pages from the
local server, with real Mapillary photos, a simulated MIDI controller and a
faked sync service (so nothing in the shared database is touched).

Run them with the local server going (`npm start`):

```
node tests/editor/run-all.mjs        # the everyday suites, ~15 minutes
node tests/editor/parity.mjs         # or one at a time
```

| Script | Checks |
|---|---|
| parity.mjs | phase 1: keys, mouse, fake MiniLab, learn, looks, output mirroring, recording (42) |
| phase2.mjs | live fade, output window, recording follows the output, mirror latency (13) |
| projects.mjs | phase 3: save/open/new/reload/draft/export/import/rename/delete/offline (22) |
| phase4.mjs | MIDI profiles, learn mode, panel, device switching (37) |
| phase5.mjs | run strip, loop in/out, place details (19) |
| phase6.mjs | Street View with the Google Maps stand-in (23) |
| clock-editor.mjs | external MIDI clock timing (fake pulses) |
| take.mjs, take2.mjs | the recorder (phase 8, in the editor since 2026-11-27; built as experiment 4): takes, playback timing, lanes, take loops, pads, MIDI launch (23 + 20) |
| overdub.mjs | the recorder: overdub (Shift+Q) over a looping take, only touched lanes replaced, timing, undo/redo (⌘Z) (29) |
| seqlayout.mjs | the editor with the recorder: the sequencer layout at a MacBook window size: timeline always visible, run strip in the transport, take chips, take ▾, info tab (35) |
| video.mjs | video recording (V) in the editor and experiment 4: size / frame rate / quality settings (kept, shared), and the file: ftyp-moov-mdat (not fragmented, so QuickTime edits it), H.264 High + AAC, exact size, pictures on the 1/fps grid (28) |
| demo.mjs | demo prep: perform view (D) layout at 1512×860, controller map with MiniLab names and lit rows, warm-up (W) pins a search-point place and keeps 2 runs, then with Mapillary blocked both places load and play (22) |
| mix.mjs | experiment 5 (360° + flat) at two places: flat photos found from the coverage tiles, A anchored (drawn in its camera's direction, gone when turned round, no stray lines off-axis, fading in/out, F/G face the photos and let go), B layer b never holding a photo it has left, which flat photos (O newest/oldest, Y each year, K a camera kind, also in B; a year with none), size (2× = twice the angle, .5× half, centred; Z .1×–4×), 6 at once, the flat photos' look (saturation 0 greys the photo, not the panorama; L), the age rule (R fainter, sepia; Shift+R), H (42) |
| menus.mjs | the square menus (menu.js) in place of the system's pop-up menus: mouse, keys (Enter ↓ Enter, Esc), Space still plays, inside the MIDI panel and take ▾; the top bar fits at 1440–1728 wide (16) |
| flats.mjs | the editor's flat photos layer: N finds and draws them (the picture changes), J / E / Shift+N / Y / X / A, their look (not the effects), MIDI learn on the mix, the output window shows the same photos, a take's "flat photos" lane plays back, projects keep it (31) |
| kick-editor.mjs | kick timing with an audio probe; `HEADED=1` for the real display/audio |
| svreal.mjs | real Google Street View in a visible window (a few billed panorama loads) |
| svapp.mjs, apptest.mjs, appdemo.mjs | the Mac app (quit the running app first: one instance only); appdemo opens the demo project, warms up in the app and plays all 8 pads with Mapillary blocked |
| clock-exp3.mjs, kick-exp3.mjs | the same timing checks against experiment 3 |

Screenshots and recordings go to `tests/editor/output/` (git-ignored).
