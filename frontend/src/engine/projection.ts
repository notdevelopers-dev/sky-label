// Небо ↔ пікселі кадру: межі кадру, точки поблизу нього, обрізання ламаних.
// Відповідник sky_label/projection.py.

import type { SipWcs } from "./sip";

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;

export type Vec3 = [number, number, number];

export function unitVector(ra: number, dec: number): Vec3 {
  const a = ra * D2R, d = dec * D2R;
  return [Math.cos(d) * Math.cos(a), Math.cos(d) * Math.sin(a), Math.sin(d)];
}

export function fromVector(v: Vec3): [number, number] {
  const ra = (Math.atan2(v[1], v[0]) * R2D + 360) % 360;
  const dec = Math.asin(Math.max(-1, Math.min(1, v[2] / Math.hypot(...v)))) * R2D;
  return [ra, dec];
}

/** Кутова відстань, градуси. */
export function separation(ra1: number, dec1: number, ra2: number, dec2: number): number {
  const a = unitVector(ra1, dec1), b = unitVector(ra2, dec2);
  // atan2 точніший за arccos для малих кутів
  const cx = a[1] * b[2] - a[2] * b[1], cy = a[2] * b[0] - a[0] * b[2], cz = a[0] * b[1] - a[1] * b[0];
  return Math.atan2(Math.hypot(cx, cy, cz), a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) * R2D;
}

/** Позиційний кут точки 2 від точки 1: від півночі через схід, градуси 0…360. */
export function positionAngle(ra1: number, dec1: number, ra2: number, dec2: number): number {
  const da = (ra2 - ra1) * D2R, d1 = dec1 * D2R, d2 = dec2 * D2R;
  const y = Math.sin(da) * Math.cos(d2);
  const x = Math.cos(d1) * Math.sin(d2) - Math.sin(d1) * Math.cos(d2) * Math.cos(da);
  return (Math.atan2(y, x) * R2D + 360) % 360;
}

/** Предикат «точка неба поблизу кадру»: SIP можна застосовувати лише там. */
export function nearFieldTest(wcs: SipWcs, width: number, height: number): (ra: number, dec: number) => boolean {
  const [cra, cdec] = wcs.pixToWorld(width / 2, height / 2);
  const corners: [number, number][] = [[0, 0], [width - 1, 0], [0, height - 1], [width - 1, height - 1]];
  const radius = Math.max(...corners.map(([x, y]) => separation(cra, cdec, ...wcs.pixToWorld(x, y)))) * 1.15;
  const c = unitVector(cra, cdec);
  const lim = Math.cos(Math.min(radius, 89) * D2R);
  return (ra, dec) => {
    const u = unitVector(ra, dec);
    return u[0] * c[0] + u[1] * c[1] + u[2] * c[2] > lim;
  };
}

/** Небо → пікселі; для точок далеко від кадру — NaN. */
export function projector(wcs: SipWcs, width: number, height: number): (ra: number, dec: number) => [number, number] {
  const near = nearFieldTest(wcs, width, height);
  return (ra, dec) => (near(ra, dec) ? wcs.worldToPix(ra, dec) : [NaN, NaN]);
}

export function inFrame(x: number, y: number, width: number, height: number): boolean {
  return Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= width - 1 && y >= 0 && y <= height - 1;
}

/** Індекси зір у кадрі та їхні пікселі. */
export function starsInFrame(wcs: SipWcs, width: number, height: number, ra: ArrayLike<number>, dec: ArrayLike<number>) {
  const project = projector(wcs, width, height);
  const idx: number[] = [], xs: number[] = [], ys: number[] = [];
  for (let i = 0; i < ra.length; i++) {
    const [x, y] = project(ra[i], dec[i]);
    if (inFrame(x, y, width, height)) {
      idx.push(i);
      xs.push(x);
      ys.push(y);
    }
  }
  return { idx, xs, ys };
}

const r1 = (v: number) => Math.round(v * 10) / 10;

/** Розбиває ламану на шматки в межах кадру (точність 0,1 px). */
export function clipPolyline(xs: number[], ys: number[], width: number, height: number): [number, number][][] {
  const lines: [number, number][][] = [];
  let cur: [number, number][] = [];
  for (let i = 0; i < xs.length; i++) {
    if (inFrame(xs[i], ys[i], width, height)) cur.push([r1(xs[i]), r1(ys[i])]);
    else {
      if (cur.length > 1) lines.push(cur);
      cur = [];
    }
  }
  if (cur.length > 1) lines.push(cur);
  return lines;
}
