# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

SkyLabel is a local, offline web service for night-sky photos: it finds stars on a frame, plate-solves it, labels stars, planets, the Moon and constellations, computes altitude/azimuth and reports accuracy. Backend is Python (aiohttp); frontend is Vite + TypeScript without a framework. README.md documents the API and the `result.json` schema. IDEAS.md records verified results, open questions and the plan; update its status lines when you finish something it lists.

The UI, docs, code comments and API error messages are in Ukrainian. Keep them in Ukrainian. Commit messages are in English.

## Commands

Development without Docker (Linux, Python 3.10+). astrometry.net is optional; without it only tetra3rs solves.

```bash
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
python scripts/prepare_data.py --out ./catalog          # downloads HYG + constellation lines, builds tetra3.db (~15 s)
(cd frontend && npm ci && npm run build)                 # page into frontend/dist
ASTRO_CATALOG_DIR=./catalog python -m sky_label          # server on 127.0.0.1:8080
ASTRO_CATALOG_DIR=./catalog python -m sky_label.cli photo.jpg --time 2024-11-01T22:30:01+02:00 --out result.json
```

`sky_label.cli` writes `preview.jpg` into the current directory by default (it is git-ignored).

- Frontend with hot reload: run the server, then `cd frontend && npm run dev` (Vite at `http://localhost:5173/static/`, `/api` proxied to `127.0.0.1:8080` or `$ASTRO_API`).
- Type-check the frontend: `cd frontend && npm run typecheck` (sources, then `tests/` with Node types). `npm run build` type-checks the sources only.
- TS unit tests: `cd frontend && npm test` (`node:test` + tsx, no catalog needed). One file: `node --import tsx --test tests/sip.test.ts`. Fixtures in `tests/fixtures` (sky positions, EXIF, small GIF/BMP/AVIF/HEIC for header sizes, tiny linear DNGs in every supported layout with the server's gray and preview in `dng.json`) are produced by the Python code: `python frontend/tests/fixtures/make_fixtures.py`; regenerate them when `sky.py`, `ingest.read_meta` or the DNG reading changes. Synthetic DNGs come from `scripts/make_dng.py` (also used by pytest `tests/test_dng.py`, `check_parity.py` and the e2e photo). `tests/params_cases.json` holds the upload/observation parameter cases that both pytest and `frontend/tests/params.test.ts` run: add a case there when you change parsing on either side.
- E2E of the static build in Chromium: `ASTRO_CATALOG_DIR=./catalog python frontend/tests/e2e/make_photo.py frontend/tests/e2e/.photo/sky.jpg` (also writes `sky.dng`), then `cd frontend && npm run build:static && npm run test:e2e` (needs the static data).
- Bundle budget after both builds: `cd frontend && npm run check:bundle` (gzip limits, no engine in the server build or the main thread).
- Unit tests (no catalog or network needed): `pip install -r requirements-dev.txt && python -m pytest`. Run a single test with `python -m pytest tests/test_distortion.py::test_choose_prefers_plain_tan_without_distortion`. They cover projection helpers, the distortion fit and model choice, location priority and observation warnings, API parameter validation, the request guard and the job queue (restart order, crash and timeout handling).
- Accuracy check after touching detection, solving or refinement: `ASTRO_CATALOG_DIR=./catalog python scripts/check_accuracy.py`. It renders 16 synthetic frames from known WCS (no distortion, barrel, the wavy distortion measured on a real Galaxy S24 Ultra frame, narrow field; stars everywhere, in one half, one quarter, bright only), runs detection → tetra3rs → refine and measures error over the whole frame, including the empty parts. It exits 1 if any case leaves its threshold in `LIMITS`.
- Static (backend-free) build: `python scripts/prepare_web_data.py --catalog ./catalog` (writes `frontend/static-public/data`, git-ignored), then `cd frontend && npm run build:static` (→ `frontend/dist-static`, relative paths) or `npm run dev:static`.
- Accuracy check of the TS engine: `ASTRO_CATALOG_DIR=./catalog python scripts/check_accuracy_web.py`. Same 16 frames and `LIMITS` as `check_accuracy.py`, solved by `frontend/scripts/check-frame.mts` in Node via `tsx`. Run it after touching `frontend/src/engine`; its numbers should match the Python ones to ~0.01 px.
- Python ↔ TS parity: `ASTRO_CATALOG_DIR=./catalog python scripts/check_parity.py` runs the same pixels through `pipeline.process` and the TS `pipeline.processImage` (`frontend/scripts/process-file.mts`) and compares `result.json` field by field; DNGs are decoded by the TS engine itself. `PARITY_PHOTOS=<dir>` adds real photos, JPG/PNG/DNG (params in `<photo>.json`), `PARITY_DUMP=<dir>` keeps both results. Run it after changing either pipeline.
- Rebuild a WebAssembly module (only after changing its crate): `wasm/tetra3-web/build.sh` or `wasm/jxl-web/build.sh` (rustup installs the pinned toolchain and target). The built `frontend/src/engine/tetra3.wasm` and `jxl.wasm` are committed (imported with `?url`, so they get hashed names); CI rebuilds them and fails if the bytes differ, so `build.sh` remaps `~/.cargo` and the project path out of panic strings.
- CI (`.github/workflows/ci.yml`): pytest; frontend typecheck, tests, both builds and bundle budget; both accuracy scripts, parity and e2e on a cached catalog, plus a static-data reproducibility check; WASM rebuild; on push to `main`, the `accuracy` job packs the e2e-tested `dist-static` with `upload-pages-artifact`, and `deploy` publishes it to GitHub Pages after all jobs (skipped with a warning while Pages is not set to the "GitHub Actions" source). `main` runs are not cancelled by newer pushes.
- Licenses: both builds get `licenses.txt` (`frontend/scripts/licenses.mjs`, a Vite plugin) from `frontend/licenses/data.txt` (data notices), `LICENSE`, the license files of non-dev npm packages (fallback `frontend/licenses/npm/<pkg>.txt`; the build fails if neither exists) and, in the static build, `frontend/src/engine/tetra3.licenses.txt` and `jxl.licenses.txt` (Rust crates in each WASM, written by `wasm/licenses.py`, run by each `build.sh`; fallback `wasm/licenses/<crate>.txt`; CI checks they are current). The help dialog's "Дані й ліцензії" section is `credits.ts`. When you add a dependency or a data source, update these; `tests/test_licenses.py` keeps the d3-celestial BSD text in `prepare_data.py` and `data.txt` identical.
- There is no configured linter.
- Docker: `docker build -t sky-label .` and `docker run --rm -p 127.0.0.1:8080:8080 -v sky-label-data:/data sky-label`. Docker Hub is blocked from the Claude cloud environment, so the image cannot be built there; verify the steps by running them directly (venv, `prepare_data.py`, `scripts/entrypoint.sh`).

Configuration is env vars, all `ASTRO_*`, read in `sky_label/config.py`. The README has the full table.

## Architecture

### Processing pipeline (`sky_label/pipeline.py: process`)

1. `ingest.load_image` reads JPG/PNG/HEIC through Pillow, RAW through rawpy and linear DNG through tifffile. It returns a grayscale array, an RGB preview of the **same pixel size**, and EXIF metadata. All pixel coordinates in results are 0-based, x right, y down, identical to the preview. FITS `CRPIX` is 1-based.
2. `stars.detect` subtracts background, keeps peaks above 5σ (MAD) and centroids them. For raster images it also drops strongly coloured points.
3. Initial solve, TAN only: `solve.solve_tetra3` first, then `solve.solve_astrometry` as fallback.
4. `solve.refine` matches HYG catalog stars to detections (mutual nearest neighbour), clips outliers and fits the distortion model. Thresholds and the next matching radius use a median-based σ (`_robust_sigma`), and the radius never grows past the initial one. With an rms-based σ, false pairs inflated the radius until refinement diverged.
5. `distortion.py` fits TAN plus distortion by linear least squares in normalized coordinates. Candidate models run from plain TAN through cubic + radial r⁴/r⁶ to a full quintic. 5-fold cross-validation (folds from `cv_folds`, a mulberry32 shuffle identical to the TS `cvFolds`) picks the simplest model within 5 % of the best, and the result is exported as standard TAN-SIP. Avoid `astropy.wcs.utils.fit_wcs_from_points` for refinement:
   - with `proj_point="center"` it averages RA, which breaks near the celestial pole;
   - it fits polynomials in raw pixels, so it is ill-conditioned above SIP order 3.

   It is still used only for the initial TAN mapping, with an explicit tangent point.
6. Labels and overlays:
   - stars ≤ 6.5m in the frame;
   - `detection.in_fit: false` for bright, saturated stars or tight doubles that were found on the frame but excluded from the fit;
   - constellation lines (`sky.constellation_lines`): great-circle segments sampled and projected through the WCS, clipped to the frame.
7. `_apply_observation` computes everything that depends on time and place: star alt/az, bodies (`sky.bodies`, JPL DE421, topocentric) and the horizon grid (`sky.horizontal`). Without a capture time these are left empty.

Sky ↔ pixel geometry lives in `projection.py`. Sky → pixel conversion must go through `projection.world2pix`, or `projection.project`, which also applies `near_field`. Raw `wcs.all_world2pix` raises `NoConvergence` for the whole array as soon as one far-off point diverges under SIP. The pixel scale comes from `projection.pixel_scale_deg`.

### Time and location

Location priority, in `pipeline._resolve_location`:

1. form `lat`/`lon`;
2. EXIF GPS;
3. the browser's remembered "usual place", sent as `fallback_*` upload fields;
4. the server default (Lviv).

The source is recorded in `observation.location.source` (`user`/`exif`/`fallback`/`default`). Time/location warnings live in `observation.warnings` as well as in the top-level `warnings`.

`POST /api/jobs/{id}/observation` calls `pipeline.reobserve`. It rebuilds the WCS from `solution.wcs_header` and re-runs only `_apply_observation`, without solving again. If you add a time- or location-dependent field, compute it in `_apply_observation` so both paths stay consistent.

### Data (`scripts/prepare_data.py`, run at image build)

- `stars.npz`: HYG 4.1 subset to 8m.
- `constellations.npz`: d3-celestial IAU lines (BSD, pinned commit), stored as **index pairs into `stars.npz`**, so lines follow catalog proper motion. The two files must be built together. The d3-celestial license text is written next to them.
- `tetra3.db`.

`catalog.load_lines` returns `None` for catalogs prepared before the lines existed; code must tolerate that. The ephemeris comes from the `skyfield-data` package. At runtime nothing is downloaded.

### Jobs and server

`jobs.JobManager` keeps one job per directory under `ASTRO_DATA_DIR/jobs/<id>/`: `job.json`, the original, `preview.jpg`, `thumb.jpg` (list thumbnail, ≤ 320 px) and `result.json`. Writes are atomic (tmp + `os.replace`). Folders without `job.json` (an interrupted upload) are removed at start.

Processing runs one job at a time in a single-worker `ProcessPoolExecutor` using the `spawn` context. The worker is warmed up by `pipeline.warmup`: catalog, constellation lines, the tetra3 DB and the ephemeris.
- A crashed worker is recreated; a job longer than `ASTRO_JOB_TIMEOUT_S` kills the pool and fails.
- Queued and running jobs are re-queued on restart, oldest first. `Job.attempts` counts starts: a job left `running` after `MAX_ATTEMPTS` (2) starts is failed instead, so a frame that kills the worker cannot loop.
- The queue loop survives its own errors (logged, retried after 5 s).
- `reobserve` runs in a thread of the main process, so it does not wait behind the queue.

`server.py` serves `index.html` from `ASTRO_WEB_DIR` at `/` and the built assets at `/static/`. The `guard` middleware protects the local API from other sites in the user's browser: the `Host` must be local or in `ASTRO_ALLOWED_HOSTS` (DNS rebinding), and non-GET requests must come from the same origin (`Sec-Fetch-Site`/`Origin`). `/observation` accepts only JSON. Every response gets a CSP and `nosniff` (`SECURITY_HEADERS`). Times outside the DE421 range (`sky.in_ephemeris`, 1900–2053) are rejected as input, and EXIF times outside it give a warning and no ephemeris-based fields.

### Docker and frontend build

The Dockerfile is multi-stage. The `node:22` stage runs `npm ci` and a type-check. The final Ubuntu image gets the `node` binary and `frontend/` including `node_modules`.

`scripts/entrypoint.sh` rebuilds the frontend on **every container start**, offline, into `ASTRO_WEB_DIR` (`/app/web`). If that build fails, it keeps the copy built during `docker build`. Backend code is copied at build time, so backend changes need `docker build`; frontend source can be mounted (`-v ./frontend/src:/app/frontend/src:ro`) and picked up on restart.

### Frontend (`frontend/src`)

Vite `base` is `/static/`.

- `main.ts` is a thin entry point: server health, polling `/api/jobs` (fast while anything is queued or running), hash routing `#/<job id>`, and keyboard shortcuts. Re-opening the same job keeps the view (`Viewer.getView/setView`) and the open tab.
- `layout.ts` is the page shell:
  - the left panel, which collapses to a rail and is a drawer on phones;
  - the hideable result panel;
  - fullscreen, night mode, the help dialog and toasts.
- `upload.ts` holds the upload form, the immediate upload (rail "+", start-page button, drag-and-drop when the form is hidden), the "usual place" fallback fields and the hint.
- `screens.ts` builds the welcome, processing, failed and not-found screens. `jobList.ts` renders the frame list and the rail thumbnails.
- `viewer.ts`:
  - the `<img>` is transformed with CSS, and the SVG overlay works in **screen coordinates**. Grid and constellation lines use a group transform with `vector-effect: non-scaling-stroke`. Markers are repositioned every frame.
  - labels are placed greedily without overlap, in this order: body labels, constellation names, marker circles, star labels.
  - star label tiers by zoom: proper names and Bayer letters always, Flamsteed numbers from ×1.8, HIP/HR from ×3.5.
- Pieces split out of the viewer:
  - `marks.ts`: layer and target types, display names, marker radii and label tiers, shared by the viewer, the panel and the PNG export;
  - `cards.ts`: the object popover;
  - `exportPng.ts`: redraws the visible layers at full resolution.
- `panels.ts` holds the result tabs, including the time/place form from `place.ts`.
- The live cursor readout uses `engine/sip.ts` (`SipWcs`, the same TAN-SIP as the engine) for pix→sky and `altaz.ts` for approximate alt/az.
- `storage.ts` wraps localStorage so a blocked storage never breaks the page. Keys: `astro-ui` (panel state), `astro-home` (the usual place), `astro-night` (red night mode), `astro-keep-originals` (static version: keep original photos after processing; default off), `astro-max-mp` (static: user frame limit in MP, null = automatic) and `astro-storage-limit-mb` (static: prune the oldest finished frames above it).
- `styles/*.css` is one cascade split by area. `main.ts` imports the files in a fixed order, and that order matters.

### Static version (`frontend/src/engine`, prototype)

`vite --mode static` builds the same page without a server. `api.ts` exports `api` from the module `@backend`, which `vite.config.js` aliases by mode: `httpApi.ts` for the server build, `engine/local.ts` for the static one (so the server build never contains the engine). Both export `backend: Backend`. `tsconfig.json` maps `@backend` to `httpApi.ts` for type-checking. `ApiError` lives in `errors.ts` so both backends can import it without importing `api.ts`.

- `local.ts` implements the same calls as the HTTP API. IndexedDB `skylabel` (version 3, `onupgradeneeded` migrates older versions) has the stores `jobs`, `files` (originals), `results`, `thumbs` and `previews` (display copies ≤ 2048 px), all keyed by job id; results are kept out of `jobs` so polling the list does not clone them. By default (`keep_original` not sent) the original is deleted in the same transaction that stores the result, and the viewer shows the `previews` copy; jobs stored before this choice existed keep their originals. A DNG always gets a `previews` copy (`needsDisplay`): the browser cannot show it, so even a kept original is only offered for download. Writes go through `tx()`, which resolves on `oncomplete` (quota errors arrive as an abort), and `updateJob()`, which reads and writes in one transaction and never resurrects a deleted job. One job at a time; `links.preview`/`original` are blob URLs of the original file (`original` is empty once it is gone, and the UI hides the download), `links.thumb` of the thumbnail the worker made. Params are validated by `params.ts`, the twin of `server._parse_params`.
- `worker.ts` (Web Worker) holds the catalog and tetra3 and runs `pipeline.process` / `pipeline.reobserve`. `local.ts` keeps two of them (`EngineWorker`): `engine` processes frames, `observer` only runs `reobserve` and never loads the catalog, so a long frame does not delay a time/place change and a timeout on one never kills the other. Blob URL caches hold promises, so concurrent `withLinks` calls share one URL and `forgetUrls` can revoke it. Results have the same `Result` shape as `result.json`.
- The engine is a module-by-module port of the Python pipeline: `ingest` (browser decoding + exifr; linear DNG through `dng.ts` = `ingest._load_linear_dng` + `_stretch_linear` with the same float32 arithmetic, bit-exact, reading TIFF with `tiff.ts`, lossless JPEG with `ljpeg.ts` and JPEG XL with `jxl.ts`; Bayer DNG and other RAW are refused with `UnsupportedImage`), `detect` (= `stars.py`), `sip` and `projection` (TAN-SIP WCS with a Newton inverse instead of astropy), `distortion`, `refine` (= `solve.refine`/`describe`), `tetra3` (WASM loader with a minimal WASI shim + FOV sweep), `sky` (astronomy-engine instead of skyfield/de421; refraction uses skyfield's formula), `catalog`. When you change pipeline logic in Python, change the TS twin too, and run both accuracy scripts and `check_parity.py`.
- `wasm/jxl-web` is a C-ABI `cdylib` for `wasm32-unknown-unknown` (no imports, `simd128`) around `jxl-oxide` without rayon. It returns integer u16 samples like `imagecodecs.jpegxl_decode` (lossless exact, lossy within ±1). The worker passes `Engine.jxl`, a lazy loader, so the module is fetched only for such DNGs, and a fresh instance is used per file (~27 bytes per pixel at peak). Errors about the file itself are `UnsupportedImage` (`limits.ts`): the worker does not log their stack.
- `wasm/tetra3-web` is a C-ABI `cdylib` for `wasm32-wasip1` around the `tetra3` crate (no wasm-bindgen). Its tetra3 version must match the `tetra3rs` that `prepare_web_data.py` uses to write `tetra3.db`.
- Static-only data lives in `frontend/static-public/data` (Vite `publicDir` in static mode), so the server build never ships it. `stars.bin` and `tetra3.db` are stored as `.gz` and unpacked with `DecompressionStream`. `manifest.json` holds content hashes: `DataFiles` (`catalog.ts`) fetches `name?v=<hash>` and keeps it in Cache Storage (`skylabel-data`), so repeat visits download only the manifest. Content is checked against the hash (`crypto.subtle`; for `.gz` also `raw_sha256`, in case the host decoded it): a bad cache entry is deleted and fetched again, a bad download is retried once bypassing the HTTP cache and then fails without being cached. `manifest.json` also carries `catalog_stars` (for `health()`, which must not start the engine) and `tetra3_fov_deg` (the database's field range; narrower hints are skipped). Keep main-thread imports of the engine (`local.ts`, `main.ts`, `upload.ts`, `viewer.ts`) to `common.ts`, `limits.ts`, `support.ts` and `sip.ts`; anything else drags the pipeline and exifr out of the worker chunk.
- One queue per browser: only the leader tab runs `pump` and re-queues jobs left `running` (or fails them after `MAX_ATTEMPTS`, like the server). The leader holds the `navigator.locks` lock `skylabel-queue`, or, where `navigator.locks` is missing (plain http outside localhost), a renewed lease in localStorage (`skylabel-queue-leader`). Other tabs add jobs to IndexedDB and wake it via `BroadcastChannel("skylabel")`, which also fires `skylabel:changed` so `main.ts` refreshes the list.
- The worker replies `fatal: true` for `WebAssembly.RuntimeError` (tetra3 is built with `panic = "abort"`) and out-of-memory errors; `local.ts` then replaces the worker. A worker that fails to load (a stale tab after a deploy) is `EngineUnavailable`: the job stays queued and the health pill asks to reload. A running job can be deleted; that stops the worker.
- `support.ts` checks browser features at startup (`main.ts` shows `unsupportedScreen`). `#boot-fail` in `index.html` is removed by `main.ts`; if the code never ran, CSS shows it after 15 s.
- The static build gets a strict CSP `<meta>` (`vite.config.js`). It is hosted on GitHub Pages, which allows no custom headers, so the worker runs without a CSP. Do not add inline scripts or `style` attributes: `h()` sets `style` through CSSOM for that reason.
- `tetra3.wasm` exports `t3_version()` (from `Cargo.lock` via `build.rs`); `manifest.json` records the `tetra3rs` version, and `Tetra3.load` refuses a mismatch before downloading the database. `prepare_web_data.py` fails early if `tetra3rs` differs from `wasm/tetra3-web/Cargo.toml`. The Rust toolchain is pinned in `wasm/tetra3-web/rust-toolchain.toml`, and the build is reproducible.
- Resource limits are in `engine/limits.ts`: file size, megapixels by `navigator.deviceMemory` (checked from the JPEG/PNG/WebP/GIF/BMP/AVIF/HEIC header before decoding), the job and `observe` timeouts, and closing the idle worker to free its memory. The user can override the megapixel limit (`astro-max-mp`): the worker has no localStorage, so `local.ts` sends `maxMp` with each job and the worker calls `setMaxMegapixels`. `estimateMemoryMb` uses per-pixel costs measured as Chromium RSS growth. The worker returns `stats` (size, kind, estimate, measured WASM memory), `local.ts` adds timings and stores them with `sizes` (bytes per frame) in the job; `storage()`/`prune()` are optional `Backend` methods only the static build has, and the help section is `resources.ts`. For raster frames `detect` reads brightness from RGBA on the fly (`gray: null`), ~16 bytes per pixel at peak.
