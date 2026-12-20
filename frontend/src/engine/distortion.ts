// Підгонка «TAN + дисторсія» за парами зоря каталогу ↔ точка на кадрі.
// Відповідник sky_label/distortion.py (там пояснено, чому модель саме така):
// ξ, η = поліном від нормованих (u, v) з центру кадру, лінійні найменші квадрати,
// точка дотику уточнюється, вибір моделі — 5-кратна перехресна перевірка, результат — TAN-SIP.

import { lstsq, rng } from "./linalg";
import { degnomonic, gnomonic, SipWcs, type Terms } from "./sip";

/** [степінь повного полінома, радіальні степені r^k]. */
export type Model = [number, number[]];

export const MODELS: Model[] = [
  [1, []],
  [2, []],
  [3, []],
  [3, [4]],
  [3, [4, 6]],
  [5, []],
];
const CV_FOLDS = 5;
const MIN_STARS_PER_PARAM = 4;
const CV_TOLERANCE = 1.05;
const TANGENT_ITERATIONS = 3;

export const modelKey = (m: Model) => `${m[0]}|${m[1].join(",")}`;

export function describeModel([order, radial]: Model): string {
  if (order === 1 && !radial.length) return "без дисторсії (TAN)";
  let text = `поліном ${order}-го степеня`;
  if (radial.length) {
    const sup = (k: number) => String(k).replace(/\d/g, (d) => "⁰¹²³⁴⁵⁶⁷⁸⁹"[Number(d)]);
    text += " + радіальні " + radial.map((k) => `r${sup(k)}`).join(", ");
  }
  return text;
}

type Column = [number, number, number][]; // [p, q, вага] для u^p·v^q

function binom(n: number, k: number): number {
  let r = 1;
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
  return r;
}

function columns([order, radial]: Model): Column[] {
  const cols: Column[] = [];
  for (let n = 0; n <= order; n++) for (let p = n; p >= 0; p--) cols.push([[p, n - p, 1]]);
  for (const k of radial) {
    const m = k / 2;
    const cu: Column = [], cv: Column = [];
    for (let j = 0; j <= m; j++) {
      cu.push([2 * j + 1, 2 * m - 2 * j, binom(m, j)]);
      cv.push([2 * j, 2 * m - 2 * j + 1, binom(m, j)]);
    }
    cols.push(cu, cv);
  }
  return cols;
}

export const nParams = (m: Model) => columns(m).length;

function designRow(u: number, v: number, cols: Column[], scale: number): Float64Array {
  const un = u / scale, vn = v / scale;
  return Float64Array.from(cols, (c) => c.reduce((s, [p, q, w]) => s + w * un ** p * vn ** q, 0));
}

export class PolyFit {
  constructor(
    readonly model: Model,
    readonly crpix: [number, number],
    readonly crval: [number, number],
    readonly scale: number,
    readonly a: Float64Array,
    readonly b: Float64Array,
  ) {}

  predict(x: number, y: number): [number, number] {
    const row = designRow(x - this.crpix[0], y - this.crpix[1], columns(this.model), this.scale);
    let xi = 0, eta = 0;
    for (let j = 0; j < row.length; j++) {
      xi += row[j] * this.a[j];
      eta += row[j] * this.b[j];
    }
    return [xi, eta];
  }

  /** Коефіцієнти одночленів у пікселях. */
  private monomials() {
    const ma = new Map<string, number>(), mb = new Map<string, number>();
    const cols = columns(this.model);
    cols.forEach((c, j) => {
      for (const [p, q, w] of c) {
        const k = w / this.scale ** (p + q);
        const key = `${p},${q}`;
        ma.set(key, (ma.get(key) ?? 0) + this.a[j] * k);
        mb.set(key, (mb.get(key) ?? 0) + this.b[j] * k);
      }
    });
    const cd: [number, number, number, number] = [ma.get("1,0") ?? 0, ma.get("0,1") ?? 0, mb.get("1,0") ?? 0, mb.get("0,1") ?? 0];
    return { ma, mb, cd };
  }

  pixelScaleDeg(): number {
    const { cd } = this.monomials();
    return Math.sqrt(Math.abs(cd[0] * cd[3] - cd[1] * cd[2]));
  }

  /** SIP: ξ,η = CD·(u + f, v + g), тож f, g = CD⁻¹·(нелінійна частина). */
  toWcs(): SipWcs {
    const { ma, mb, cd } = this.monomials();
    const det = cd[0] * cd[3] - cd[1] * cd[2];
    const A: Terms = [], B: Terms = [];
    for (const [key, va] of ma) {
      const [p, q] = key.split(",").map(Number);
      if (p + q < 2) continue;
      const vb = mb.get(key) ?? 0;
      const fa = (cd[3] * va - cd[1] * vb) / det;
      const fb = (-cd[2] * va + cd[0] * vb) / det;
      if (fa) A.push([p, q, fa]);
      if (fb) B.push([p, q, fb]);
    }
    return new SipWcs([...this.crpix], [...this.crval], cd, A, B);
  }
}

/** Найменші квадрати; точка дотику зсувається, доки центр кадру не стане CRVAL. */
export function fit(x: number[], y: number[], ra: number[], dec: number[], width: number, height: number,
  ra0: number, dec0: number, model: Model): PolyFit {
  const crpix: [number, number] = [width / 2, height / 2];
  const scale = Math.hypot(width, height) / 2;
  const cols = columns(model);
  const M = x.map((xi, i) => designRow(xi - crpix[0], y[i] - crpix[1], cols, scale));
  const solve = (r0: number, d0: number) => {
    const rows: Float64Array[] = [], bx: number[] = [], by: number[] = [];
    for (let i = 0; i < ra.length; i++) {
      const [xi, eta] = gnomonic(ra[i], dec[i], r0, d0);
      if (!Number.isFinite(xi)) continue;
      rows.push(M[i]);
      bx.push(xi);
      by.push(eta);
    }
    return lstsq(rows, [Float64Array.from(bx), Float64Array.from(by)]);
  };
  for (let it = 0; it < TANGENT_ITERATIONS; it++) {
    const [a, b] = solve(ra0, dec0);
    // Перший стовпець — сталий член: де опинився центр кадру відносно точки дотику
    [ra0, dec0] = degnomonic(a[0], b[0], ra0, dec0);
  }
  const [a, b] = solve(ra0, dec0);
  return new PolyFit(model, crpix, [ra0, dec0], scale, a, b);
}

/** Відхилення в пікселях у площині дотику. */
export function residualsPx(f: PolyFit, x: number[], y: number[], ra: number[], dec: number[]): number[] {
  const s = f.pixelScaleDeg();
  return x.map((xi, i) => {
    const [px, py] = f.predict(xi, y[i]);
    const [gx, gy] = gnomonic(ra[i], dec[i], f.crval[0], f.crval[1]);
    return Math.hypot(px - gx, py - gy) / s;
  });
}

export function feasible(nStars: number): Model[] {
  const usable = (nStars * (CV_FOLDS - 1)) / CV_FOLDS;
  const out = MODELS.filter((m) => usable >= MIN_STARS_PER_PARAM * nParams(m));
  return out.length ? out : [MODELS[0]];
}

/** Поділ на частини для перехресної перевірки, як `cv_folds` у distortion.py: обидві версії ділять зорі однаково. */
export function cvFolds(n: number, seed = 0): number[] {
  const order = Array.from({ length: n }, (_, i) => i);
  const rand = rng(seed);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  const fold = new Array<number>(n);
  order.forEach((idx, k) => (fold[idx] = k % CV_FOLDS));
  return fold;
}

function crossValidate(x: number[], y: number[], ra: number[], dec: number[], width: number, height: number,
  ra0: number, dec0: number, model: Model): number {
  const fold = cvFolds(x.length);
  let sum = 0, n = 0;
  for (let k = 0; k < CV_FOLDS; k++) {
    const tr = x.map((_, i) => i).filter((i) => fold[i] !== k);
    const te = x.map((_, i) => i).filter((i) => fold[i] === k);
    if (!te.length) continue;
    const pick = (a: number[], ids: number[]) => ids.map((i) => a[i]);
    const f = fit(pick(x, tr), pick(y, tr), pick(ra, tr), pick(dec, tr), width, height, ra0, dec0, model);
    for (const e of residualsPx(f, pick(x, te), pick(y, te), pick(ra, te), pick(dec, te)))
      if (Number.isFinite(e)) {
        sum += e * e;
        n++;
      }
  }
  return Math.sqrt(sum / n);
}

/** Найпростіша модель, чия похибка на перехресній перевірці близька до найкращої. */
export function choose(x: number[], y: number[], ra: number[], dec: number[], width: number, height: number,
  ra0: number, dec0: number): { model: Model; scores: Map<string, [Model, number]> } {
  const scores = new Map<string, [Model, number]>();
  for (const m of feasible(x.length)) scores.set(modelKey(m), [m, crossValidate(x, y, ra, dec, width, height, ra0, dec0, m)]);
  const best = Math.min(...[...scores.values()].map(([, v]) => v));
  for (const m of MODELS) {
    const s = scores.get(modelKey(m));
    if (s && s[1] <= best * CV_TOLERANCE) return { model: m, scores };
  }
  return { model: [...scores.values()].sort((a, b) => a[1] - b[1])[0][0], scores };
}
