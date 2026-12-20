// Повний цикл обробки одного фото → результат того самого формату, що й result.json сервера.
// Відповідник sky_label/pipeline.py.

import type { Result } from "../api";
import { J2000_YEAR, type ConstellationLines, type StarCatalog } from "./catalog";
import { detect, type Detection } from "./detect";
import { DEFAULT_LOCATION, inEphemeris, isoUtc, type Params } from "./common";
import type { JxlLoader } from "./dng";
import { loadImage, type ImageMeta, type LoadedImage } from "./ingest";
import { PointGrid } from "./linalg";
import { starsInFrame } from "./projection";
import { describe, refine, type Solution } from "./refine";
import { SipWcs } from "./sip";
import { bodies, constellationLines, horizontal, starAltaz, type Place } from "./sky";
import { fovHintDeg, solveTetra3, type Tetra3 } from "./tetra3";

const LABEL_MAG_LIMIT = 6.5;
const RESULT_VERSION = 1;

export interface Engine {
  catalog: StarCatalog;
  lines: ConstellationLines | null;
  tetra3: Tetra3;
  /** Поле зору бази tetra3 (manifest.json); без нього перебираються всі поля. */
  fovRange?: [number, number];
  /** Декодер JPEG XL для лінійних DNG (завантажується лише тоді, коли він знадобився). */
  jxl?: JxlLoader;
}

type Observation = Result["observation"];

export function resolveLocation(p: Params, meta: ImageMeta): Observation["location"] {
  let lat: number, lon: number, elev: number | null | undefined, source: Observation["location"]["source"];
  if (p.lat != null && p.lon != null) [lat, lon, elev, source] = [p.lat, p.lon, p.elevation_m, "user"];
  else if (meta.gps_lat != null && meta.gps_lon != null) [lat, lon, elev, source] = [meta.gps_lat, meta.gps_lon, meta.gps_elevation_m, "exif"];
  else if (p.fallback_lat != null && p.fallback_lon != null)
    [lat, lon, elev, source] = [p.fallback_lat, p.fallback_lon, p.fallback_elevation_m, "fallback"];
  else [lat, lon, elev, source] = [DEFAULT_LOCATION.lat, DEFAULT_LOCATION.lon, DEFAULT_LOCATION.elevation_m, "default"];
  return { lat, lon, elevation_m: elev ?? DEFAULT_LOCATION.elevation_m, source };
}

export function observationWarnings(obs: Observation): string[] {
  const out: string[] = [];
  if (obs.time_utc === null) {
    out.push(obs.camera.local_time_without_offset
      ? "У EXIF є місцевий час без часового поясу; вкажіть час з поясом, щоб порахувати планети й висоту над горизонтом."
      : "Час зйомки невідомий: планети й висота над горизонтом не рахуються.");
  } else if (!inEphemeris(new Date(obs.time_utc).getTime())) {
    out.push(`Час зйомки ${obs.time_utc.slice(0, 10)} поза межами ефемериди (1900-01-01…2053-09-30): ` +
      "планети й висота над горизонтом не рахуються. Перевірте годинник камери або вкажіть час.");
    return out;
  }
  const loc = obs.location;
  if (loc.source === "default" && obs.time_utc !== null)
    out.push(`Місце зйомки невідоме (у EXIF немає GPS): висоти, азимути, горизонт і Місяць пораховано для місця ` +
      `за замовчуванням (${loc.lat.toFixed(4)}°, ${loc.lon.toFixed(4)}°). Вкажіть, де знято фото.`);
  return out;
}

function decimalYear(t: Date): number {
  const y = t.getUTCFullYear();
  const start = Date.UTC(y, 0, 1), end = Date.UTC(y + 1, 0, 1);
  return y + (t.getTime() - start) / (end - start);
}

const rnd = (v: number, n: number) => Math.round(v * 10 ** n) / 10 ** n;

export async function process(engine: Engine, buf: ArrayBuffer, name: string, type: string, p: Params,
  images?: { display: boolean; done: (thumb: Blob | null, display: Blob | null) => void }): Promise<Result> {
  const timings: Record<string, number> = {};
  let t0 = performance.now();
  const lap = (key: string) => {
    const now = performance.now();
    timings[key] = (now - t0) / 1000;
    t0 = now;
  };
  const im = await loadImage(buf, name, type, images?.display ?? false, engine.jxl);
  lap("load_s");
  images?.done(im.thumb ?? null, im.display ?? null);
  im.thumb = im.display = null;
  return processImage(engine, im, p, timings);
}

/** Обробка вже декодованого кадру. Окремо від process, щоб у Node (check_parity.py) подати ті самі
 * пікселі, що декодував Python, і порівнювати лише рушій. */
export function processImage(engine: Engine, im: LoadedImage, p: Params, timings: Record<string, number> = {}): Result {
  let t0 = performance.now();
  const lap = (key: string) => {
    const now = performance.now();
    timings[key] = (now - t0) / 1000;
    t0 = now;
  };
  const when = p.time ?? im.meta.time_utc;
  const observation: Observation = {
    time_utc: when ?? null,
    time_source: p.time ? "user" : im.meta.time_utc ? "exif" : null,
    location: resolveLocation(p, im.meta),
    camera: im.meta,
  };
  observation.warnings = observationWarnings(observation);
  t0 = performance.now();
  // Кольорові точки (підписи, вогні) відкидаються лише на звичайних фото, як stars.detect(rgb=…) у Python
  const dets = detect(im.gray, im.width, im.height, im.kind === "raster" ? im.rgba : null);
  lap("detect_s");
  const W = im.width, H = im.height;

  const result: Result = {
    version: RESULT_VERSION,
    image: { width: W, height: H, kind: im.kind },
    observation,
    solved: false,
    solution: null,
    stars: [],
    bodies: [],
    horizontal: null,
    constellations: [],
    detections: dets.map(([x, y, f]) => [rnd(x, 2), rnd(y, 2), f]),
    warnings: [...observation.warnings],
    timings,
  };
  const epoch = when ? decimalYear(new Date(when)) : J2000_YEAR;
  const sol = solve(engine, dets, W, H, p.fov_deg ?? fovHintDeg(im.meta.focal_length_35mm, W, H), epoch, result, () => (t0 = performance.now()), lap);
  if (!sol) return finish(result);

  result.solved = true;
  result.solution = describe(sol, W, H);
  result.stars = labelStars(sol, engine.catalog, epoch, dets, W, H);
  if (engine.lines) {
    t0 = performance.now();
    const { ra, dec } = engine.catalog.positionsAt(epoch);
    result.constellations = constellationLines(sol.wcs, W, H, ra, dec, engine.lines);
    lap("constellations_s");
  }
  applyObservation(result, sol.wcs, dets);
  return finish(result);
}

function solve(engine: Engine, dets: Detection[], W: number, H: number, fovHint: number | null, epoch: number,
  result: Result, start: () => void, lap: (k: string) => void): Solution | null {
  if (dets.length < 6) {
    result.warnings.push("Знайдено замало зір для розв'язання.");
    return null;
  }
  start();
  const init = solveTetra3(engine.tetra3, dets, W, H, fovHint, engine.fovRange);
  lap("solve_s");
  if (!init) {
    result.warnings.push("Не вдалося визначити, куди дивилася камера.");
    const lo = engine.fovRange?.[0];
    if (lo && fovHint && fovHint < lo * 0.8)
      result.warnings.push(`Поле зору кадру ~${fovHint.toFixed(1)}° вужче за ${lo}°: статична версія такі кадри (сильний зум) не розв'язує, сервер — так.`);
    return null;
  }
  const sol = refine(init, dets, engine.catalog, epoch, W, H);
  lap("refine_s");
  if (!sol) result.warnings.push(`${init.solver} дав розв'язок, але його не підтвердили зорі каталогу.`);
  return sol;
}

function labelStars(sol: Solution, cat: StarCatalog, epoch: number, dets: Detection[], W: number, H: number): Result["stars"] {
  const bright: number[] = [];
  for (let i = 0; i < cat.length; i++) if (cat.mag[i] <= LABEL_MAG_LIMIT) bright.push(i);
  const { ra, dec } = cat.positionsAt(epoch, bright);
  const inside = starsInFrame(sol.wcs, W, H, ra, dec);
  const matched = new Map(sol.matchedCat.map((c, k) => [c, k]));
  const fitSet = new Set(sol.matchedCat);
  // Точки біля зір, що не ввійшли в підгонку (пересвічені, тісні подвійні): див. pipeline._nearby_detections
  const scale = sol.wcs.pixelScaleDeg() * 3600;
  const rmsPx = Math.sqrt(sol.residualArcsec.reduce((s, v) => s + v * v, 0) / sol.residualArcsec.length) / scale;
  const radius = Math.max(3, 5 * rmsPx);
  const grid = dets.length ? new PointGrid(dets.map((d) => d[0]), dets.map((d) => d[1]), Math.max(radius, 4)) : null;
  const stars: Result["stars"] = inside.idx.map((k, n) => {
    const i = bright[k];
    const item: Result["stars"][number] = {
      ...cat.describe(i),
      x: rnd(inside.xs[n], 2), y: rnd(inside.ys[n], 2),
      ra_deg: rnd(ra[k], 5), dec_deg: rnd(dec[k], 5),
      detection: null,
    };
    const m = matched.get(i);
    if (m !== undefined) item.detection = { index: sol.matchedDet[m], offset_arcsec: rnd(sol.residualArcsec[m], 1), in_fit: true };
    else if (grid && !fitSet.has(i)) {
      const [j, d] = grid.nearest(inside.xs[n], inside.ys[n], radius);
      if (j >= 0) item.detection = { index: j, offset_arcsec: rnd(d * scale, 1), in_fit: false };
    }
    return item;
  });
  return stars.sort((a, b) => a.mag - b.mag);
}

/** Усе, що залежить від часу й місця: висоти зір, тіла Сонячної системи, сітка горизонту. */
function applyObservation(result: Result, wcs: SipWcs, dets: Detection[]) {
  const obs = result.observation;
  for (const st of result.stars) {
    delete st.alt_deg;
    delete st.alt_refracted_deg;
    delete st.az_deg;
  }
  result.bodies = [];
  result.horizontal = null;
  delete result.timings.sky_s;
  if (obs.time_utc === null) return;
  const when = new Date(obs.time_utc);
  if (!inEphemeris(when.getTime())) return; // пояснення — в observationWarnings
  const t0 = performance.now();
  const place: Place = obs.location;
  const { width: W, height: H } = result.image;
  const aa = starAltaz(result.stars.map((s) => s.ra_deg), result.stars.map((s) => s.dec_deg), when, place);
  result.stars.forEach((st, k) => {
    st.alt_deg = rnd(aa[k][0], 3);
    st.alt_refracted_deg = rnd(aa[k][1], 3);
    st.az_deg = rnd(aa[k][2], 3);
  });
  result.bodies = bodies(wcs, W, H, when, place, dets);
  result.horizontal = horizontal(wcs, W, H, when, place);
  result.timings.sky_s = (performance.now() - t0) / 1000;
}

/** Новий час і/або місце для вже розв'язаного кадру — без повторного розпізнавання. */
export function reobserve(result: Result, p: Params): Result {
  if (!result.solved || !result.solution) throw new Error("Кадр не розв'язано: висоти й планети рахувати нема від чого");
  const obs = result.observation;
  if (p.time) {
    obs.time_utc = p.time;
    obs.time_source = "user";
  }
  if (p.lat != null && p.lon != null)
    obs.location = { lat: p.lat, lon: p.lon, elevation_m: p.elevation_m ?? DEFAULT_LOCATION.elevation_m, source: "user" };
  else if (p.elevation_m != null) obs.location.elevation_m = p.elevation_m;
  const old = new Set(obs.warnings ?? []);
  obs.warnings = observationWarnings(obs);
  result.warnings = [...result.warnings.filter((w) => !old.has(w)), ...obs.warnings];
  const dets: Detection[] = result.detections.map(([x, y, f]) => [x, y, f, 0]);
  result.timings = { ...result.timings };
  applyObservation(result, SipWcs.fromHeader(result.solution.wcs_header), dets);
  return finish(result);
}

function finish(result: Result): Result {
  for (const k of Object.keys(result.timings)) result.timings[k] = rnd(result.timings[k], 3);
  return result;
}

export { DEFAULT_LOCATION, isoUtc, type Params };
