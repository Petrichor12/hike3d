# Hike3D roadmap

## ✅ Stage 1: core viewer (done)

- 3D terrain map (MapLibre + free AWS elevation tiles), with Topo / Satellite / Streets basemaps, hillshade and a marked-hiking-trails overlay
- GPX import by drag-and-drop or file picker, multiple files at once, duplicates skipped
- Library saved in the browser, grouped by region, searchable, with trailhead pins when zoomed out
- Per-hike stats: distance, gain/loss, high/low point, estimated or moving time, difficulty
- Elevation profile coloured by grade, linked both ways with the map (hover and scrub)
- 3D flythrough: smoothed follow camera, orbit/tilt/zoom while flying, speed control, scrubbing, travelled-route highlight
- Works on phones (drawer sidebar)

## ✅ Stage 2: library & data (done)

- **Completed / Planned status** with the date hiked. Set it on the hike page or from the list; recordings with timestamps arrive as Completed. Completed = solid line and filled pin, planned = dashed line and hollow pin.
- Edit name, region, tags and notes; click a tag to filter
- Filter by status, search (name, region, tags, notes), and sort (region, name, distance, gain, date completed, recently added); the map follows the list
- Stats dashboard: progress, completed vs still-to-do totals, by region, distance by year, records
- Backup to a single `.json` file, and restore/merge (newest edit wins)
- Elevation from the terrain model, automatic when a file has none, switchable per hike
- Import KML, TCX and GeoJSON besides GPX (KMZ and FIT give a helpful message instead)
- Colour the selected route by elevation or steepness, with legends; the profile uses the same steepness classes

### Possible Stage 2 extras (not done)
- FIT and KMZ import (both need a decoder library)
- Bulk actions (select several hikes, tag or delete them together)
- Trips: group hikes into a named trip with its own map and totals

## ✅ Stage 3: cinematic flythrough (done)

- Camera modes: Follow, Drone, First person, Orbit, with smooth transitions (switchable mid-flight)
- Summit moment: the flythrough holds at the highest point and orbits 360° while pulling back
- Photos: add JPEGs to a hike, placed by EXIF GPS, by capture time on timestamped recordings, or by hand ("Move here"); captions; thumbnails on the map; included in backups
- Pauses with caption cards at photos and GPX waypoints (each toggleable)
- As-recorded pace for timestamped tracks (breaks skipped) with a time-of-day clock
- **Video export:** MP4/WebM at up to 1080p, in 16:9, 9:16 or window shape, with title, stats, elevation profile, photo cards and map attribution drawn in

### Not done in Stage 3
- Sun position / time-of-day lighting. MapLibre can't cast real terrain shadows, and satellite imagery has its own baked-in shadows, so the result wouldn't look convincing.
- Pre-loading tiles before recording (fast recordings can show blurry tiles for a moment)
- Background music for videos

## ✅ Stage 4: discovery & planning (done)

- Place search (Photon geocoder) with search-as-you-type and coordinate input
- Route planner: click/drag/remove points, segments snap to trails via BRouter (hiking profile), "any path" or straight lines; automatic straight-line fallback where no trail is near; live stats and profile; save as planned hike or export GPX
- Marked trails in view from OpenStreetMap (Waymarked Trails API): list, click on map, details, save as planned hike (ways stitched into one line, terrain elevation)
- GPS: "my location" control, and hike recording with crash-safe autosave, screen wake lock, pause/resume, saved as a completed hike
- Installable app (web manifest, icons, opens GPX/KML files on desktop) with offline support: app files cached, viewed map tiles cached (capped)
- Terrain elevation is now smoothed along the path (±75 m), so gain on steep slopes isn't inflated

### Not done in Stage 4
- **Download an area for offline use:** the free tile servers used here forbid bulk downloading. It needs a provider that allows it (e.g. MapTiler/Stadia with a key) or self-hosted map files (PMTiles).
- ~~Unmarked paths in trail search~~ → solved with the OpenFreeMap path layer (tap any path). Areas with nothing mapped in OpenStreetMap (e.g. around Dayingshan) still show no paths.
- **Background GPS recording with the screen off:** browsers can't do this. It needs a native app wrapper (e.g. Capacitor).
- **Turn-by-turn navigation and off-route alerts**

## ✅ Trail browsing (added after Stage 4)

- Every OpenStreetMap footpath/track/steps drawn boldly from zoom 12, with trail names and peak labels (OpenFreeMap vector tiles)
- Tap a path → traced into a whole trail (named: by name across tiles; unnamed: to the next junction; pans to load more when it runs off the map) → full hike page with stats, profile and 3D flythrough, "Save to my library"
- "Find trails" lists waymarked routes and named paths in view; both open as hike pages

## ✅ Stage 5: hosting, accounts & sharing

- **Live** on GitHub Pages: https://petrichor12.github.io/hike3d/ (pushes to `master` update it)
- **Share links** that carry the hike itself (`#hike=…`), no server or account; copy / native share; optional auto-flythrough
- **Link formats:** `#gpx=<url>`, `#id=` (own library; address bar follows the open hike), options `fly`, `cam`, `map`
- **Embed mode** (`&embed=1`) with copy-paste `<iframe>` code; generic link-preview card for chats
- **Sync across devices** (optional, Supabase): email sign-in (link or code), hikes + photos + deletions, last-edit-wins, per-account isolation by Row Level Security. Needs the 5-minute setup in the README.
- 2D/3D view toggle button

### Possible next steps
- Short share links (`/h/abc123`) with per-hike preview images, served from the sync backend
- Public profile / collection page of selected hikes
- Keyed tile provider (MapTiler/Stadia) if the site gets real traffic

## ✅ Audit: speed, movement and bug fixes (December 2026)

A full review of the code, measured with a 240-hike test library.

- **3D movement:** about twice the frame rate when panning in 3D (single terrain pass, lighter terrain tiles, cheap scale bar). Dragging no longer shifts the view when you let go. Views opened by a click (a hike, a search result) land where they were meant to even when the terrain loads late.
- **Flythrough:** about twice the frame rate and no long stalls (no per-pin GPU read-backs, cached terrain bookkeeping, route colouring refreshed a few times a second with a soft edge). Leaving the flythrough no longer makes the camera hop forward. Works with touch on phones.
- **Library with hundreds of hikes:** opening, closing or ticking off a hike is instant instead of freezing for up to a second; the list appears at once on start-up; importing shows progress.
- **Sync:** rewritten to pull and merge before pushing (see README → Sync across devices → How), with simulated-device tests in `tests/`.
- **Storage:** compact point format, original files stored separately, changes shared between tabs.
- **Fixes:** previews no longer saved by accident, video start/stop edge cases, phone layout of the flythrough bar, place-search and trail-finder races, planner Reverse + Back to start, GPS recorder error messages and safer Finish, keyboard shortcuts stealing Space from buttons, and more.

Follow-ups (same week):
- **Start-up** no longer waits for map tiles, so a map server that is down can't hold up the app; if the chosen basemap can't be reached, another one is shown for that visit. The map library loads from the offline cache.
- **Same hike imported on two devices** becomes one hike after syncing: imported files get an id made from the route itself, and the copy that has been edited (ticked off, notes) wins over a fresh import.
- **Steeply tilted 3D views:** clicking and hovering hikes, pins and paths works again past ~60° tilt (a MapLibre bug made every map query come back empty there), and tracing a path no longer stops early.
- **Routes across the 180° meridian** (Fiji, Chukotka, the Aleutians) are framed, drawn and flown the short way.
- **Phones:** pinch to zoom during a flythrough (only one finger was followed before); the map credits fold to their ⓘ button after a few seconds instead of covering the bottom of the map every time they change.
- **3D camera:** the step that keeps the view still when sharper terrain arrives could call itself in a loop at extreme tilt until the browser gave up; now it runs once at a time.
- Checked: a smooth (frame-by-frame) video render runs through to a playable 1080p MP4.

### Known limits after the audit
- 3D frame rate is bounded by MapLibre's terrain rendering on integrated graphics (roughly 25–35 fps on a mid-range laptop at full-screen size).
- Near the horizon in an almost flat view (over ~75° tilt) a click can land on the wrong spot; tilt back a little.
- Sync still relies on each device's clock for "latest edit wins".
- A hike already in the account with an old (random) id and imported again on a device that hasn't synced yet still shows twice; delete one.

## Notes / known issues

- **MapLibre 5.24 terrain bugs:** animated moves left the camera inside mountains. Small guarded patches live in `patchTerrainEaseElevation()` in `js/map.js`. Re-test the 3D camera if you upgrade MapLibre.
- **Tile usage policies:** OpenStreetMap and OpenTopoMap tiles are fine for personal use, but not for a busy public site. Switch to a keyed provider before launch.
- **Storage:** the library lives in this browser only. Use **Backup** regularly until accounts/sync exist (Stage 5).
- **Coordinates:** the Yunnan GPX files line up with satellite imagery, so they are WGS-84. GPX exported by some Chinese apps uses GCJ-02 and would show ~300–500 m offset; a conversion toggle can be added if that comes up.
