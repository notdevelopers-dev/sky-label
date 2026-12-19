// WCS «TAN + SIP»: піксель ↔ небо. Аналог astropy WCS для потреб конвеєра.
// Пікселі тут від 0 (x вправо, y вниз), як у result.json; у FITS-заголовку CRPIX — від 1.

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;

export type Header = Record<string, string | number | boolean>;
/** Одночлени полінома SIP: [p, q, коефіцієнт] для u^p·v^q. */
export type Terms = [number, number, number][];

/** Небо → стандартні координати ξ, η (градуси) відносно точки дотику; NaN за 90° від неї. */
export function gnomonic(ra: number, dec: number, ra0: number, dec0: number): [number, number] {
  const a = ra * D2R, d = dec * D2R, a0 = ra0 * D2R, d0 = dec0 * D2R;
  const cosc = Math.sin(d0) * Math.sin(d) + Math.cos(d0) * Math.cos(d) * Math.cos(a - a0);
  if (!(cosc > 0)) return [NaN, NaN];
  const xi = (Math.cos(d) * Math.sin(a - a0)) / cosc;
  const eta = (Math.cos(d0) * Math.sin(d) - Math.sin(d0) * Math.cos(d) * Math.cos(a - a0)) / cosc;
  return [xi * R2D, eta * R2D];
}

/** Стандартні координати → небо. */
export function degnomonic(xi: number, eta: number, ra0: number, dec0: number): [number, number] {
  const x = xi * D2R, e = eta * D2R, a0 = ra0 * D2R, d0 = dec0 * D2R;
  const den = Math.cos(d0) - e * Math.sin(d0);
  const ra = a0 + Math.atan2(x, den);
  const dec = Math.atan2(Math.sin(d0) + e * Math.cos(d0), Math.hypot(x, den));
  return [(((ra * R2D) % 360) + 360) % 360, dec * R2D];
}

function poly(t: Terms, u: number, v: number): number {
  let s = 0;
  for (const [p, q, c] of t) s += c * u ** p * v ** q;
  return s;
}

/** Частинні похідні полінома за u і v. */
function polyGrad(t: Terms, u: number, v: number): [number, number] {
  let du = 0, dv = 0;
  for (const [p, q, c] of t) {
    if (p) du += c * p * u ** (p - 1) * v ** q;
    if (q) dv += c * q * u ** p * v ** (q - 1);
  }
  return [du, dv];
}

export class SipWcs {
  /** crpix — від 0. cd — [CD1_1, CD1_2, CD2_1, CD2_2], градуси на піксель. */
  constructor(
    readonly crpix: [number, number],
    readonly crval: [number, number],
    readonly cd: [number, number, number, number],
    readonly A: Terms = [],
    readonly B: Terms = [],
  ) {}

  get hasSip() {
    return this.A.length > 0 || this.B.length > 0;
  }

  get sipOrder(): number | null {
    if (!this.hasSip) return null;
    return Math.max(...[...this.A, ...this.B].map(([p, q]) => p + q));
  }

  pixToWorld(x: number, y: number): [number, number] {
    const u = x - this.crpix[0];
    const v = y - this.crpix[1];
    const uu = u + poly(this.A, u, v);
    const vv = v + poly(this.B, u, v);
    const [c11, c12, c21, c22] = this.cd;
    return degnomonic(c11 * uu + c12 * vv, c21 * uu + c22 * vv, this.crval[0], this.crval[1]);
  }

  /** Небо → пікселі. Обернений SIP шукається методом Ньютона; якщо він не зійшовся
   *  (точка далеко за кадром, де поліном уже нічого не описує), повертає NaN. */
  worldToPix(ra: number, dec: number): [number, number] {
    const [xi, eta] = gnomonic(ra, dec, this.crval[0], this.crval[1]);
    if (!Number.isFinite(xi)) return [NaN, NaN];
    const [c11, c12, c21, c22] = this.cd;
    const det = c11 * c22 - c12 * c21;
    const U = (c22 * xi - c12 * eta) / det;
    const V = (-c21 * xi + c11 * eta) / det;
    let u = U, v = V;
    if (this.hasSip) {
      let ok = false;
      for (let it = 0; it < 30; it++) {
        const fu = u + poly(this.A, u, v) - U;
        const fv = v + poly(this.B, u, v) - V;
        if (Math.hypot(fu, fv) < 1e-7) {
          ok = true;
          break;
        }
        const [au, av] = polyGrad(this.A, u, v);
        const [bu, bv] = polyGrad(this.B, u, v);
        const j11 = 1 + au, j12 = av, j21 = bu, j22 = 1 + bv;
        const jd = j11 * j22 - j12 * j21;
        if (!Number.isFinite(jd) || Math.abs(jd) < 1e-12) break;
        u -= (j22 * fu - j12 * fv) / jd;
        v -= (-j21 * fu + j11 * fv) / jd;
        if (!Number.isFinite(u) || !Number.isFinite(v)) break;
      }
      // Перевірка прямим перетворенням (як projection.world2pix: допуск 0,5 px)
      if (!ok) {
        const ru = u + poly(this.A, u, v) - U;
        const rv = v + poly(this.B, u, v) - V;
        if (!(Math.hypot(ru, rv) < 0.5)) return [NaN, NaN];
      }
    }
    return [u + this.crpix[0], v + this.crpix[1]];
  }

  /** Середній масштаб, градуси на піксель (як astropy proj_plane_pixel_scales). */
  pixelScaleDeg(): number {
    const [c11, c12, c21, c22] = this.cd;
    return (Math.hypot(c11, c21) + Math.hypot(c12, c22)) / 2;
  }

  toHeader(): Header {
    const h: Header = {
      WCSAXES: 2,
      CTYPE1: this.hasSip ? "RA---TAN-SIP" : "RA---TAN",
      CTYPE2: this.hasSip ? "DEC--TAN-SIP" : "DEC--TAN",
      CUNIT1: "deg",
      CUNIT2: "deg",
      CRPIX1: this.crpix[0] + 1,
      CRPIX2: this.crpix[1] + 1,
      CRVAL1: this.crval[0],
      CRVAL2: this.crval[1],
      CD1_1: this.cd[0],
      CD1_2: this.cd[1],
      CD2_1: this.cd[2],
      CD2_2: this.cd[3],
      RADESYS: "ICRS",
    };
    if (this.hasSip) {
      const order = this.sipOrder ?? 0;
      h.A_ORDER = order;
      for (const [p, q, c] of this.A) h[`A_${p}_${q}`] = c;
      h.B_ORDER = order;
      for (const [p, q, c] of this.B) h[`B_${p}_${q}`] = c;
    }
    return h;
  }

  static fromHeader(h: Header): SipWcs {
    const n = (k: string, d = 0) => (typeof h[k] === "number" ? (h[k] as number) : d);
    let cd: [number, number, number, number];
    if ("CD1_1" in h) cd = [n("CD1_1"), n("CD1_2"), n("CD2_1"), n("CD2_2")];
    else {
      const c1 = n("CDELT1", 1), c2 = n("CDELT2", 1);
      cd = [n("PC1_1", 1) * c1, n("PC1_2") * c1, n("PC2_1") * c2, n("PC2_2", 1) * c2];
    }
    const terms = (prefix: "A" | "B"): Terms => {
      const order = n(`${prefix}_ORDER`);
      const out: Terms = [];
      for (let p = 0; p <= order; p++)
        for (let q = 0; p + q <= order; q++) {
          const c = n(`${prefix}_${p}_${q}`);
          if (c) out.push([p, q, c]);
        }
      return out;
    };
    return new SipWcs([n("CRPIX1") - 1, n("CRPIX2") - 1], [n("CRVAL1"), n("CRVAL2")], cd, terms("A"), terms("B"));
  }
}
