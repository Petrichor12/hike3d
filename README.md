# Hike3D

A browser-based hiking map in the spirit of Komoot, AllTrails and maps.me:

- Browse every mapped footpath and trail and tap one to open it.
- Keep a library of your hikes, completed or planned.
- Plan routes, record hikes with GPS, and fly through any route in 3D on real terrain.
- Share a hike with a link, or embed it on another website.

It installs as an app and keeps working offline for areas you've viewed.

It's a plain static site (HTML + JavaScript modules, no build step), so the same folder you run locally can be uploaded to any static web host.

## Run it locally

```powershell
python serve.py --open
```

That serves the folder at http://localhost:8765 with caching off, so edits show up on refresh. (A local server is needed because browsers block JS modules opened straight from `file://`.)

## Using it

- **Import:** drag files anywhere onto the page, or click **Add hikes**.
  - Formats: GPX, KML, TCX and GeoJSON. Many files at once are fine (a few hundred take seconds, with a progress note); duplicates are skipped, including the same route under another name.
  - If a file has no elevation, it's filled in from the terrain model automatically.
- **Completed or planned:** every hike is either **Planned** or **Completed** (with the date you hiked it).
  - Toggle it on the hike page, or tick the circle next to it in the library.
  - Files with timestamps (recorded on a watch or phone) arrive as Completed on their recorded date; plain routes arrive as Planned.
  - On the map, completed hikes are solid lines with filled pins; planned hikes are dashed lines with hollow pins.
- **Library:**
  - Filter by All / Completed / Planned.
  - Search by name, region, tag or notes.
  - Sort by region, name, distance, elevation gain, date completed or recently added. The map shows the same hikes as the list.
  - Hikes are grouped by region. On import the region comes from the part of the name before ` - ` (e.g. `Tengchong - Yunfeng Mountain`).
- **Hike page:**
  - Stats: distance, gain/loss, high/low point, estimated or moving time, and difficulty.
  - **Edit** lets you change the name, region, tags and notes. Click a tag to see every hike with it.
  - Elevation source can be switched between GPS (from the file) and the terrain model.
  - Download as GPX, or delete.
- **Stats** (sidebar footer): progress, totals for completed and still-to-do hikes, progress by region, distance by year, and records (longest, most climbing, highest).
- **Backup / Restore** (sidebar footer):
  - **Backup** downloads your whole library, including status, notes, tags, photos and the original GPX files, as one `.json` file. Do this now and then, unless you use sync: hikes otherwise live only in this browser's storage.
  - **Restore** (or dropping the file on the page) merges it back in, keeping whichever copy of each hike was edited most recently.
- **Map layers** (top right):
  - Topo / Satellite / Streets. Satellite loads one zoom level of extra detail, so it stays sharp on high-DPI screens and in tilted 3D views.
  - 3D height (how much mountains are stretched in 3D), hillshade (Topo and Streets only: satellite photos have real shadows), marked hiking trails.
  - Show all my hikes.
  - **Selected route colour**: Solid / Elevation / Steepness, with a legend.
- **2D / 3D:** 3D terrain switches itself on whenever the map is tilted and off when it's flat again. Tilt with the **2D / 3D button** (above the zoom buttons), `Ctrl` + drag, right-drag, or two fingers on a touch screen.
- **Sidebar:** hide it with « in its header or the panel button at the top left of the map. Clicking a hike on the map opens it again. On a hike page, **×** closes the hike and leaves you on the map where you are (**Library** goes back to the list).
- **Elevation profile:** coloured by steepness class (legend top right). Hover to see the point on the map; click or drag to scrub.
- **Flythrough:** press **Fly through in 3D** or ▶.
  - **Camera** (bar under the map): Follow, Drone (high and wide), First person (low, looking ahead) or Orbit (circles the hiker). You can switch mid-flight.
  - **Pace:** for recordings with timestamps, *As recorded* follows your real speed (slow on climbs, quick on easy stretches, breaks skipped), and a clock shows the time of day.
  - **Pauses** (options button ⚙): holds at photos and waypoints with a caption card, and does a slow 360° orbit at the summit. Each can be switched off.
  - Drag to orbit, drag up/down to tilt, scroll to zoom, double-click to reset.
  - `Space` plays/pauses, `←`/`→` seek.
  - **Exit** (or `Esc`) leaves the follow camera and keeps the view where it is; **×** on the bar closes the hike too, also without zooming out. Only a flythrough that plays to the end pulls back to show the whole route.
  - Speed goes from 0.25× to 8×.
- **Photos** (hike page → *Add photos*, or drop images on an open hike):
  - Placement: by the photo's GPS, else by its capture time if the hike is a timestamped recording, else at the flythrough marker. Scrub the profile and press *Move here* to re-place one.
  - Each photo gets an optional caption.
  - Photos are stored shrunk to 1600 px. iPhone HEIC files need exporting as JPEG first.
- **Video** (● Video in the bar):
  - Records the whole flythrough, from the intro to the final overview, as an MP4 (or WebM in browsers without MP4 recording).
  - The video includes the title, distance/elevation, an elevation profile, photo cards and map attribution.
  - Formats: 16:9, 9:16 (phone) or the window shape, rendered at up to 1920 px.
  - **Smooth render** (on by default, in the ⚙ options; Chrome and Edge): draws the video one frame at a time at an exact 30 fps, waiting for the map tiles of each frame, so it never stutters. It takes longer than the video lasts (about 2 minutes for a 3 km hike); the bar shows progress. Without it, the flythrough is recorded live; use 1× speed or slower then so tiles load sharply.
  - **Stop & save** keeps what's recorded so far; **Discard** throws it away.

- **Browse trails like a trail app:**
  - With *Hiking paths & peaks* on (the default), every footpath, track and set of steps mapped in OpenStreetMap is drawn as a bold dashed line from zoom 12, with trail names and peak labels.
  - **Tap any path** to trace it into a whole trail. Named trails follow their name; unnamed paths run to the next junction.
  - The trail opens as a full hike page: distance, climb, estimated time, difficulty, elevation profile and 3D flythrough. **Save to my library** keeps it.
  - The *Find trails* tool lists waymarked routes and named paths in view.
- **Find places** (search box at the top of the map): type a peak, village, park or trail name, or coordinates like `25.13, 98.46`.
- **Map tools** (buttons on the left of the map):
  - **Plan a route:**
    - Click the map to add points. Drag a point to move it; click it to remove it.
    - New segments follow **Trails** (BRouter's hiking profile), **Any path** (shortest) or **Straight** lines. Where no trail is close to your point, it draws a straight line and tells you.
    - Distance, gain/loss, estimated time and the elevation profile update as you go.
    - **Save as planned hike** adds the route to your library; **Export GPX** downloads it.
    - `Ctrl+Z` undoes, `Esc` closes the planner.
  - **Find marked trails:**
    - Lists the waymarked hiking routes in view (OpenStreetMap data via Waymarked Trails) and turns on the trail overlay.
    - Click a trail in the list or on the map to see its length, difficulty and links, then **Save as planned hike**. Elevation comes from the terrain model.
  - **Record a hike:**
    - Records your GPS track while the page is open and keeps the screen on.
    - Shows time, distance, altitude and GPS accuracy, and you can pause or resume.
    - **Finish** saves it as a completed hike. If the page is closed or reloaded mid-hike, the recording is kept and offered again next time.
    - Needs https (or localhost) and location permission. Phones stop GPS when the screen locks, so leave it on.
  - **My location** (button above the zoom controls): shows where you are and follows you.
- **Install & offline:**
  - In Chrome/Edge use *Install app* in the address bar; on a phone use *Add to Home screen*.
  - The app opens without a connection, and map tiles you've already viewed stay available offline (up to ~4,000 tiles).
  - Search, routing and trail lookup need a connection.
  - Once installed on a desktop, the app can open `.gpx` / `.kml` files directly.

## Links to a hike

Every hike page has **Share**. The link carries the hike itself (name, region, description, route, elevation, waypoints), compressed into the part of the URL after `#`. So:

- It works on any static host, with no account or server. Nothing is uploaded, because browsers never send the `#…` part to the web server.
- Whoever opens it sees the hike page, can fly through it and can **Save to my library**.
- Not included: timestamps, your notes and tags, photos, completed status.
- Long recordings are simplified just enough (typically ±1.5 m) to keep links under 4,000 characters. A 3,800-point recording became a 1,460-character link.

Link formats (all on the app's address, e.g. `https://you.github.io/hike3d/`):

| Link | Opens |
| --- | --- |
| `#hike=…` | a shared hike (made by the Share button) |
| `#gpx=https://example.com/route.gpx` | any GPX/KML/TCX/GeoJSON file on the web (the host must allow cross-site downloads, CORS) |
| `#gpx=public-hikes/route.gpx` | a file you publish next to the app, e.g. in a `public-hikes/` folder |
| `#id=…` | a hike in *this browser's* library (the address bar shows it while a hike is open, so bookmarks work) |

Options you can append with `&`:
- `fly=1` starts the 3D flythrough.
- `cam=drone|first|orbit` picks the camera.
- `map=topo|satellite|streets` picks the basemap.
- `embed=1` is the embed view.

**Embedding on a website:** Share → *Copy embed code* gives an `<iframe>`. The embed shows only that hike: map, profile, play button and an *Open in Hike3D* link, without the library or tools.

**Limits:** chat apps show a generic Hike3D preview card for these links (title, description, icon). A per-hike preview image would need a server. Links made on `localhost` only work on your computer; publish the app first.

## Sync across devices

Sign in with your email and your hikes, notes, tags, completed dates and photos stay the same on every device (computer, phone, installed app). It's optional: without it, everything stays in the browser as before.

It runs on a free [Supabase](https://supabase.com) project that you own. **This copy is already set up** (project `hike3d`, Central EU); the steps below are for setting up your own:

1. **Create the project:** sign up at supabase.com (free plan), then **New project**. Name it e.g. `hike3d` and pick a region near you. Supabase can generate the database password for you, since the app never needs it.
2. **Create the tables:** **SQL Editor** → **New query** → paste the contents of [`supabase/schema.sql`](supabase/schema.sql) → **Run**.
   - This creates the hikes and photos tables and a private photo bucket.
   - It also adds Row Level Security rules, so each account can only ever read and write its own data.
3. **Allow sign-in links back to the app:** **Authentication → URL Configuration**:
   - *Site URL*: `https://petrichor12.github.io/hike3d/`
   - *Redirect URLs*: add `https://petrichor12.github.io/hike3d/` and `http://localhost:8765/`
4. **Sign-in codes (optional):** Supabase's built-in email only contains a sign-in *link*, which must be opened in the same browser that asked for it. To also get a code you can type (handy for an installed app on iPhone), set up custom SMTP under **Authentication → Emails**, then add `{{ .Token }}` to the *Magic link or OTP* template.
5. **Connect the app:** **Project Settings → API**. Copy the *Project URL* and the *anon public* key into [`config.js`](config.js), then commit and push.
   - Both values are meant to be public: the security rules from step 2 protect the data.

Then press **Sync** (sidebar footer), enter your email, and click the link or type the code.

**What syncs**
- Your saved hikes, with route, name, region, status and date, notes and tags.
- Photos: the files go to the private bucket, one folder per account.
- Deletions.

**What doesn't**
- Previews and shared links, until you save them.
- The original imported file text. Other devices export GPX from the route instead.

**How**
- Changes sync a few seconds after you make them, when the app regains focus, when you come back online, and every 5 minutes.
- Every sync first fetches what changed on the server and merges it hike by hike, then uploads what is still newer on this device. A device that was offline for a while can't overwrite newer edits made elsewhere.
- If the same hike was edited on two devices, the latest edit wins. The same goes for deleting: an edit made after a hike was deleted elsewhere brings it back, a deletion made after an edit removes it.
- The same file imported on two devices becomes one hike: an imported hike's id is made from its route, so both copies are the same hike to the sync. A fresh, untouched import gives way to the copy that was already edited elsewhere (ticked off, notes, tags), even if it was imported later.
- Changes made while offline (or before the sync service could be reached) are remembered and go up on the next sync.
- Deleting hikes while **signed out** only affects this device; signing in again brings them back.
- Signing in with a different account on a device that already holds hikes asks first, because those hikes would be added to that account.
- One photo that fails to upload or download doesn't hold up the rest; it is retried on the next sync.
- The app can be open in two tabs (or the installed app next to a browser tab): each picks up the other's changes.

**Limits**
- Supabase's built-in email sender only sends a few sign-in emails per hour, which is plenty for personal use; a custom SMTP sender lifts that.
- From mainland China, Supabase (like GitHub Pages and several map servers) may be slow or blocked without a VPN. Hikes still work offline and sync once a connection works.

## Publishing (GitHub Pages)

The repo is ready for GitHub Pages as-is: it's a static site with `.nojekyll`, and `GPX/` is git-ignored so your personal files aren't published. With the GitHub CLI signed in:

```powershell
gh repo create hike3d --public --source . --remote origin --push
```

```powershell
gh api -X POST repos/{owner}/hike3d/pages -f "source[branch]=master" -f "source[path]=/"
```

It's live at **https://petrichor12.github.io/hike3d/** (repo: [Petrichor12/hike3d](https://github.com/Petrichor12/hike3d)). GitHub Pages needs a **public** repo on a free account. After that, every `git push` updates the site. Bump `SHELL_CACHE` in `sw.js` so installed copies refresh.

## Deploying elsewhere

Upload the whole folder (minus `GPX/` if you like) to any static host: Netlify Drop, Cloudflare Pages, GitHub Pages and so on. No server code is needed. Hosting must be **https** for GPS, installing and offline mode to work (all of those hosts are). When you change app files, bump `SHELL_CACHE` in `sw.js` so installed copies drop their old cache. Before real public traffic, see the tile-usage notes in [ROADMAP.md](ROADMAP.md).

## Project layout

| Path | What it does |
| --- | --- |
| `index.html` | Page structure |
| `css/style.css` | All styling (dark UI, mobile drawer under 800 px) |
| `js/main.js` | App wiring: library (filters, sorting, status, editing, backup), selection, UI and map events |
| `js/model.js` | Hike record fields, defaults/migration, derived track, backup format |
| `js/map.js` | MapLibre setup, basemaps, terrain, track layers, route colouring, and MapLibre 5.24 terrain workarounds |
| `js/flythrough.js` | Flythrough camera: modes, pauses ("beats"), recorded pace, gestures |
| `js/photos.js` | EXIF reader (GPS + capture time), photo resizing, placing photos on a route |
| `js/recorder.js` | Records map frames + overlay to a video live, with MediaRecorder |
| `js/frame-renderer.js` | Smooth video: renders frame by frame and encodes with WebCodecs + mp4-muxer |
| `js/video-overlay.js` | Title, stats, profile, photo cards and attribution drawn into the video |
| `js/profile.js` | Canvas elevation profile |
| `js/stats-view.js` | Stats dashboard |
| `js/formats.js` | KML / TCX / GeoJSON parsers and file-type detection |
| `js/gpx.js` | GPX parser and exporter |
| `js/dem.js` | Elevation lookup straight from terrain tiles |
| `js/colors.js` | Data colour ramps (elevation, steepness) |
| `js/geo.js` | Distance, stats, resampling, heading smoothing, formatting |
| `js/store.js` | IndexedDB persistence (hikes, photos, original GPX files); packed point storage; change events across tabs |
| `js/tools.js` | Map tools wiring: place search, planner, trails, GPS recording |
| `js/search.js` | Place search box (Photon geocoder) |
| `js/planner.js` | Route planner (BRouter snapping, straight segments, draggable points) |
| `js/osmtrails.js` | Traces OpenStreetMap paths from the vector tiles into whole trails; named paths in view |
| `js/sync.js` | Sync engine (pull, merge by last edit, push; timestamped deletions; photo files) and the Supabase connection |
| `tests/` | Sync engine checks with simulated devices: open `http://localhost:8765/tests/` |
| `config.js`, `supabase/schema.sql` | Sync settings (public) and the database setup script |
| `js/share.js` | Share links (route packed into the URL), link parsing |
| `js/trails.js` | Waymarked Trails API: routes in view, details, stitching ways into one line |
| `js/gps.js` | GPS hike recorder with crash-safe autosave and screen wake lock |
| `sw.js`, `manifest.webmanifest`, `icons/` | Installable app + offline cache |
| `serve.py` | No-cache local dev server |

## Performance notes

The app is tuned to stay responsive with a few hundred hikes and to keep 3D movement smooth. The main points, for anyone changing the code:

- **Start-up:** the hike list is shown at once from a copy kept from last time, and the library is read *before* the map is created (reading it competes with the map's tile downloads: 0.2 s alone, 2–3 s together). The map reopens where you left it. Nothing waits for map tiles to arrive: the tools, sync and offline support start as soon as the map's style is in.
- **Map servers that are down:** the basemaps come from free community servers. If the one you picked can't be reached, the app shows Streets (or Satellite) for that visit and says so; your saved choice is kept and tried again next time.
- **Storage:** route points are stored as typed arrays (about 10× faster to read than one small array per point), and the original GPX text lives in its own database, read only when you download the file.
- **Library on the map:** all hikes stay loaded in the map; opening a hike, filtering and searching only hide or show features. Lines are simplified to about 2.5 m. Nothing re-sends the whole library on a click.
- **3D:** every layer draped on the terrain (basemap, hillshade, paths, routes) comes first in the layer order, pins and labels last. A pin or label layer in between makes MapLibre draw the terrain once more per split.
- **3D terrain tiles** are declared 512 px with a finer mesh, which gives the same surface detail from far fewer tiles; route sources are capped at zoom 13–14.
- **No per-frame GPU read-backs:** the scale bar, the view-settling after a drag and marker placement all avoid reading pixels back from the graphics card, which stalls rendering.
- `js/map.js` contains several small patches of MapLibre 5.24 internals (each explained where it is). They are written to do nothing if those internals change, but re-test 3D movement and the flythrough when upgrading MapLibre.

## Data sources

- Map engine: [MapLibre GL JS](https://maplibre.org) 5.24.0 (from the unpkg CDN)
- Terrain: [AWS Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) (Terrarium encoding, free, no key)
- Basemaps: OpenTopoMap, Esri World Imagery, OpenStreetMap
- Paths, trail names and peaks: [OpenFreeMap](https://openfreemap.org) vector tiles (OpenStreetMap)
- Waymarked routes overlay and route data: [Waymarked Trails](https://hiking.waymarkedtrails.org) (OpenStreetMap)
- Place search: [Photon](https://photon.komoot.io) by Komoot (OpenStreetMap)
- Routing: [BRouter](https://brouter.de) (OpenStreetMap)

What leaves your browser: map tiles for the area you're viewing, the text you type into place search (to Photon), the points of a route you're planning (to BRouter), and the map area when listing trails (to Waymarked Trails). Your hikes, photos and GPS recordings stay in your browser unless you export them.
