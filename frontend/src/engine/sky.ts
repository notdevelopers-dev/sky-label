// Планети, Місяць, висота й азимут, сітка горизонту, лінії сузір'їв. Відповідник sky_label/sky.py.
//
// Замість ефемериди de421 (skyfield) — astronomy-engine (MIT). Порівняння з de421 (Львів,
// 2024–2030): Сонце й Меркурій–Юпітер до 7″, Сатурн–Нептун до 16″, Місяць до 18″.
// Висоти зір тут без річної аберації, тож відрізняються від сервера до ~20″.

import * as A from "astronomy-engine";
import type { ConstellationLines } from "./catalog";
import type { Detection } from "./detect";
import { PointGrid } from "./linalg";
import { clipPolyline, fromVector, inFrame, projector, unitVector, type Vec3 } from "./projection";
import type { SipWcs } from "./sip";

const BODIES: [string, A.Body][] = [
  ["Mercury", A.Body.Mercury], ["Venus", A.Body.Venus], ["Mars", A.Body.Mars], ["Jupiter", A.Body.Jupiter],
  ["Saturn", A.Body.Saturn], ["Uranus", A.Body.Uranus], ["Neptune", A.Body.Neptune], ["Moon", A.Body.Moon],
  ["Sun", A.Body.Sun],
];
const NO_REFRACTION = "";
// Рефракція — як у сервера (skyfield.earthlib.refract, 10 °C, 1010 мбар), а не модель astronomy-engine:
// та під горизонтом не обнуляється (−16° давало б +0,5°), і висоти двох версій розходилися б.
const TEMPERATURE_C = 10, PRESSURE_MBAR = 1010;

function refraction(alt: number): number {
  if (!(alt >= -1 && alt <= 89.9)) return 0;
  const r = 0.016667 / Math.tan(((alt + 7.31 / (alt + 4.4)) * Math.PI) / 180);
  return r * ((0.28 * PRESSURE_MBAR) / (TEMPERATURE_C + 273));
}

/** Геометрична висота → видима (з рефракцією), ітераціями, як skyfield. */
export function refract(alt: number): number {
  let a = alt;
  for (let i = 0; i < 100; i++) {
    const next = alt + refraction(a);
    const done = !(Math.abs(next - a) > 3e-5);
    a = next;
    if (done) break;
  }
  return a;
}

const rnd = (v: number, n: number) => Math.round(v * 10 ** n) / 10 ** n;

export interface Place {
  lat: number;
  lon: number;
  elevation_m: number;
}

function context(when: Date, place: Place) {
  const time = A.MakeTime(when);
  const observer = new A.Observer(place.lat, place.lon, place.elevation_m);
  return { time, observer, toHor: A.Rotation_EQJ_HOR(time, observer), toEqj: A.Rotation_HOR_EQJ(time, observer) };
}
type Ctx = ReturnType<typeof context>;

/** Висота (без рефракції та з нею) і азимут для напрямку J2000. */
function altaz(ctx: Ctx, ra: number, dec: number): [number, number, number] {
  const [x, y, z] = unitVector(ra, dec);
  const hv = A.RotateVector(ctx.toHor, new A.Vector(x, y, z, ctx.time));
  const geo = A.HorizonFromVector(hv, NO_REFRACTION);
  return [geo.lat, refract(geo.lat), geo.lon];
}

/** Висота й азимут → напрямок J2000 (RA, Dec). */
function altazToRadec(ctx: Ctx, alt: number, az: number): [number, number] {
  const hv = A.VectorFromHorizon(new A.Spherical(alt, az, 1), ctx.time, NO_REFRACTION);
  const v = A.RotateVector(ctx.toEqj, hv);
  return fromVector([v.x, v.y, v.z] as Vec3);
}

export function starAltaz(ra: number[], dec: number[], when: Date, place: Place): [number, number, number][] {
  const ctx = context(when, place);
  return ra.map((r, i) => altaz(ctx, r, dec[i]));
}

export function bodies(wcs: SipWcs, width: number, height: number, when: Date, place: Place, dets: Detection[]) {
  const ctx = context(when, place);
  const project = projector(wcs, width, height);
  const grid = dets.length ? new PointGrid(dets.map((d) => d[0]), dets.map((d) => d[1]), 32) : null;
  const scale = wcs.pixelScaleDeg() * 3600;
  const out = [];
  for (const [name, body] of BODIES) {
    // Астрометричне топоцентричне положення J2000 — як у каталозі зір
    const eq = A.Equator(body, ctx.time, ctx.observer, false, false);
    const ra = eq.ra * 15, dec = eq.dec;
    const [x, y] = project(ra, dec);
    if (!inFrame(x, y, width, height)) continue;
    // Видиме положення на дату — для висоти й азимута
    const app = A.Equator(body, ctx.time, ctx.observer, true, true);
    const hor = A.Horizon(ctx.time, ctx.observer, app.ra, app.dec, NO_REFRACTION);
    let mag: number | null = null;
    if (name !== "Moon" && name !== "Sun") {
      try {
        mag = rnd(A.Illumination(body, ctx.time).mag, 2);
      } catch {
        /* немає формули для цієї фази */
      }
    }
    let nearest = null;
    if (grid) {
      const radius = Math.max(5, 600 / scale); // у межах ~10′
      const [j, d] = grid.nearest(x, y, radius);
      if (j >= 0)
        nearest = {
          index: j, x: rnd(dets[j][0], 2), y: rnd(dets[j][1], 2),
          offset_px: rnd(d, 2), offset_arcsec: rnd(d * scale, 1),
        };
    }
    out.push({
      name, x: rnd(x, 2), y: rnd(y, 2), ra_deg: rnd(ra, 5), dec_deg: rnd(dec, 5),
      distance_au: rnd(eq.dist, 5), alt_deg: rnd(hor.altitude, 3), alt_refracted_deg: rnd(refract(hor.altitude), 3),
      az_deg: rnd(hor.azimuth, 3), mag, nearest_detection: nearest,
    });
  }
  return out;
}

const range = (from: number, to: number, step: number) =>
  Array.from({ length: Math.floor((to - from) / step + 1e-9) + 1 }, (_, i) => from + i * step);

/** Куди дивився телефон і сітка висоти/азимута в пікселях (висоти геометричні). */
export function horizontal(wcs: SipWcs, width: number, height: number, when: Date, place: Place) {
  const ctx = context(when, place);
  const project = projector(wcs, width, height);
  const toPix = (alt: number, az: number) => project(...altazToRadec(ctx, alt, az));

  const [cAlt, cAltR, cAz] = altaz(ctx, ...wcs.pixToWorld(width / 2, height / 2));
  let zenithAngle: number | null = null;
  if (cAlt + 1 < 89.9) {
    const [zx, zy] = toPix(cAlt + 1, cAz);
    if (Number.isFinite(zx) && Number.isFinite(zy))
      zenithAngle = ((Math.atan2(zx - width / 2, height / 2 - zy) * 180) / Math.PI + 360) % 360;
  }
  const grid: { kind: "alt" | "az"; value: number; lines: [number, number][][] }[] = [];
  const azDense = range(0, 360, 0.5);
  for (let alt = 0; alt < 90; alt += 10) {
    const pts = azDense.map((az) => toPix(alt, az));
    const lines = clipPolyline(pts.map((p) => p[0]), pts.map((p) => p[1]), width, height);
    if (lines.length) grid.push({ kind: "alt", value: alt, lines });
  }
  const altDense = range(-5, 89.5, 0.5);
  for (let az = 0; az < 360; az += 15) {
    const pts = altDense.map((alt) => toPix(alt, az));
    const lines = clipPolyline(pts.map((p) => p[0]), pts.map((p) => p[1]), width, height);
    if (lines.length) grid.push({ kind: "az", value: az, lines });
  }
  // Діапазон висот сіткою по всьому кадру: найвища точка буває всередині
  let lo = Infinity, hi = -Infinity;
  for (let j = 0; j <= 20; j++)
    for (let i = 0; i <= 20; i++) {
      const [a] = altaz(ctx, ...wcs.pixToWorld(((width - 1) * i) / 20, ((height - 1) * j) / 20));
      lo = Math.min(lo, a);
      hi = Math.max(hi, a);
    }
  const [zx, zy] = toPix(90, 0);
  if (inFrame(zx, zy, width, height)) hi = 90;
  return {
    center: { alt_deg: rnd(cAlt, 3), alt_refracted_deg: rnd(cAltR, 3), az_deg: rnd(cAz, 3) },
    alt_range_deg: [rnd(lo, 2), rnd(hi, 2)] as [number, number],
    zenith_direction_deg: zenithAngle === null ? null : rnd(zenithAngle, 2),
    grid,
  };
}

/** Лінії сузір'їв: дуги великих кіл між зорями (крок ~1/23 відрізка), обрізані кадром. */
export function constellationLines(wcs: SipWcs, width: number, height: number, ra: ArrayLike<number>,
  dec: ArrayLike<number>, lines: ConstellationLines) {
  const project = projector(wcs, width, height);
  const n = 24;
  const out = new Map<string, { id: string; lines: [number, number][][]; stars: [number, number][] }>();
  lines.con.forEach((con, k) => {
    const a = unitVector(ra[lines.a[k]], dec[lines.a[k]]);
    const b = unitVector(ra[lines.b[k]], dec[lines.b[k]]);
    const omega = Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])));
    const xs: number[] = [], ys: number[] = [];
    for (let i = 0; i < n; i++) {
      const t = i / (n - 1);
      const s = Math.sin(omega);
      const wa = s > 1e-12 ? Math.sin((1 - t) * omega) / s : 1 - t;
      const wb = s > 1e-12 ? Math.sin(t * omega) / s : t;
      const [pr, pd] = fromVector([wa * a[0] + wb * b[0], wa * a[1] + wb * b[1], wa * a[2] + wb * b[2]]);
      const [x, y] = project(pr, pd);
      xs.push(x);
      ys.push(y);
    }
    const segs = clipPolyline(xs, ys, width, height);
    if (!segs.length) return;
    let item = out.get(con);
    if (!item) out.set(con, (item = { id: con, lines: [], stars: [] }));
    item.lines.push(...segs);
    for (const e of [0, n - 1]) if (inFrame(xs[e], ys[e], width, height)) item.stars.push([xs[e], ys[e]]);
  });
  return [...out.values()].map(({ id, lines: ls, stars }) => {
    const pts = stars.length ? stars : ls.flat();
    const cx = pts.reduce((s, p) => s + p[0], 0) / pts.length;
    const cy = pts.reduce((s, p) => s + p[1], 0) / pts.length;
    return { id, lines: ls, label: [rnd(cx, 1), rnd(cy, 1)] as [number, number] };
  });
}
