// Уточнення розв'язку за каталогом HYG: пари зоря ↔ точка, відсікання викидів, модель дисторсії.
// Відповідник solve.refine і solve.describe (пояснення порогів — там).

import type { StarCatalog } from "./catalog";
import type { Detection } from "./detect";
import { choose, describeModel, fit, modelKey, residualsPx, type Model, type PolyFit } from "./distortion";
import { median, percentile, PointGrid } from "./linalg";
import { positionAngle, separation, starsInFrame } from "./projection";
import type { SipWcs } from "./sip";
import type { InitialSolution } from "./tetra3";

const REFINE_ITERATIONS = 5;
const CLIP_ROUNDS = 5;
const CLIP_SIGMA = 4;
const RADIUS_SIGMA = 6;

export interface Solution {
  solver: string;
  wcs: SipWcs;
  solveMs: number;
  solverInfo: Record<string, unknown>;
  matchedCat: number[]; // індекси в каталозі
  matchedDet: number[]; // індекси у списку точок
  residualArcsec: number[];
  model: Model;
  cvArcsec: Map<string, [Model, number]>;
}

/** σ одного напрямку за медіаною відстаней (розподіл Релея: медіана = 1,1774σ). */
const robustSigma = (res: number[]) => median(res) / 1.1774;

/** Взаємно найближчі пари каталог ↔ точка кадру в межах радіуса. */
function match(cx: number[], cy: number[], dx: number[], dy: number[], radius: number): [number[], number[]] {
  if (!cx.length || !dx.length) return [[], []];
  const dets = new PointGrid(dx, dy, Math.max(radius, 4));
  const cat = new PointGrid(cx, cy, Math.max(radius, 4));
  const ci: number[] = [], dj: number[] = [];
  for (let i = 0; i < cx.length; i++) {
    const [j, d] = dets.nearest(cx[i], cy[i], radius);
    if (j < 0) continue;
    // Чи немає іншої зорі каталогу, ближчої до цієї точки. Допуск — бо d уже пройшла
    // через sqrt і, піднесена знову до квадрата, буває трохи меншою: тоді зоря «не бачить» сама себе
    const [back] = cat.nearest(dx[j], dy[j], d * (1 + 1e-9) + 1e-9);
    if (back === i) {
      ci.push(i);
      dj.push(j);
    }
  }
  return [ci, dj];
}

export function refine(init: InitialSolution, dets: Detection[], cat: StarCatalog, epoch: number,
  width: number, height: number, magLimit = 7.5): Solution | null {
  const bright: number[] = [];
  for (let i = 0; i < cat.length; i++) if (cat.mag[i] <= magLimit) bright.push(i);
  const pos = cat.positionsAt(epoch, bright);
  // Компоненти подвійних, яким HYG дає однакові координати (Alula Australis і B): лишити яскравішу
  // (за рівності — меншу за номером), інакше пару з точкою на кадрі «виграє» котрась випадково.
  // Те саме робить solve.refine — інакше сервер і статична версія розходяться в in_fit.
  const best = new Map<string, number>();
  bright.forEach((c, k) => {
    const key = `${pos.ra[k]},${pos.dec[k]}`;
    const o = best.get(key);
    if (o === undefined || cat.mag[c] < cat.mag[bright[o]]) best.set(key, k);
  });
  const keep = [...best.values()].sort((a, b) => a - b);
  const idxAll = keep.map((k) => bright[k]), raAll = keep.map((k) => pos.ra[k]), decAll = keep.map((k) => pos.dec[k]);
  const dx = dets.map((d) => d[0]), dy = dets.map((d) => d[1]);
  let wcs = init.wcs;
  const radius0 = Math.max(8, 0.006 * Math.hypot(width, height));
  let radius = radius0;
  let model: Model = [1, []];
  let scores = new Map<string, [Model, number]>();
  let pf: PolyFit | null = null;
  let ci: number[] = [], dj: number[] = [];
  const sub = (ids: number[]) => ({
    x: ids.map((_, k) => dx[dj[k]]), y: ids.map((_, k) => dy[dj[k]]),
    ra: ids.map((i) => raAll[i]), dec: ids.map((i) => decAll[i]),
  });
  for (let it = 0; it < REFINE_ITERATIONS; it++) {
    const inFrame = starsInFrame(wcs, width, height, raAll, decAll);
    const [cl, dm] = match(inFrame.xs, inFrame.ys, dx, dy, radius);
    if (cl.length < 6) return null;
    ci = cl.map((k) => inFrame.idx[k]);
    dj = dm;
    const [ra0, dec0] = wcs.pixToWorld(width / 2, height / 2);
    const fitRes = (m: Model) => {
      const s = sub(ci);
      const f = fit(s.x, s.y, s.ra, s.dec, width, height, ra0, dec0, m);
      return { f, res: residualsPx(f, s.x, s.y, s.ra, s.dec) };
    };
    let res: number[] = [];
    for (let clip = 0; clip < CLIP_ROUNDS; clip++) {
      ({ f: pf, res } = fitRes(model));
      if (!res.some(Number.isFinite)) return null;
      const lim = Math.max(CLIP_SIGMA * robustSigma(res), 1);
      const keep = res.map((r) => Number.isFinite(r) && r <= lim);
      const nKeep = keep.filter(Boolean).length;
      if (nKeep === keep.length || nKeep < 6 || clip === CLIP_ROUNDS - 1) break;
      ci = ci.filter((_, k) => keep[k]);
      dj = dj.filter((_, k) => keep[k]);
    }
    if (it >= 1) {
      // Пари вже надійні: модель дисторсії обирає перехресна перевірка
      const s = sub(ci);
      ({ model, scores } = choose(s.x, s.y, s.ra, s.dec, width, height, ra0, dec0));
      ({ f: pf, res } = fitRes(model));
    }
    wcs = pf!.toWcs();
    radius = Math.min(radius0, Math.max(3, RADIUS_SIGMA * robustSigma(res)));
  }
  const residualArcsec = ci.map((i, k) => {
    const [r, d] = wcs.pixToWorld(dx[dj[k]], dy[dj[k]]);
    return separation(r, d, raAll[i], decAll[i]) * 3600;
  });
  const pxArcsec = pf!.pixelScaleDeg() * 3600;
  const cv = new Map<string, [Model, number]>();
  for (const [k, [m, v]] of scores) cv.set(k, [m, v * pxArcsec]);
  return {
    solver: init.solver, wcs, solveMs: init.solveMs, solverInfo: init.info,
    matchedCat: ci.map((i) => idxAll[i]), matchedDet: dj, residualArcsec, model, cvArcsec: cv,
  };
}

const rnd = (v: number, n: number) => Math.round(v * 10 ** n) / 10 ** n;

export function describe(sol: Solution, width: number, height: number) {
  const w = sol.wcs;
  const center = w.pixToWorld(width / 2, height / 2);
  const up = w.pixToWorld(width / 2, height / 2 - height * 0.05);
  const left = w.pixToWorld(0, height / 2), right = w.pixToWorld(width - 1, height / 2);
  const top = w.pixToWorld(width / 2, 0), bottom = w.pixToWorld(width / 2, height - 1);
  const r = sol.residualArcsec;
  const own = sol.cvArcsec.get(modelKey(sol.model));
  return {
    solver: sol.solver,
    solve_ms: rnd(sol.solveMs, 1),
    solver_info: sol.solverInfo,
    center: { ra_deg: rnd(center[0], 5), dec_deg: rnd(center[1], 5) },
    fov_deg: [rnd(separation(...left, ...right), 3), rnd(separation(...top, ...bottom), 3)] as [number, number],
    scale_arcsec_per_px: rnd(w.pixelScaleDeg() * 3600, 3),
    up_position_angle_deg: rnd(positionAngle(...center, ...up), 2),
    matched_stars: r.length,
    residual_arcsec: {
      rms: rnd(Math.sqrt(r.reduce((s, v) => s + v * v, 0) / r.length), 1),
      median: rnd(median(r), 1),
      p90: rnd(percentile(r, 90), 1),
      max: rnd(Math.max(...r), 1),
    },
    sip_order: w.sipOrder,
    distortion: {
      model: describeModel(sol.model),
      cv_rms_arcsec: own ? rnd(own[1], 1) : null,
      candidates: [...sol.cvArcsec.values()].map(([m, v]) => ({
        model: describeModel(m), cv_rms_arcsec: rnd(v, 1), chosen: modelKey(m) === modelKey(sol.model),
      })),
    },
    wcs_header: w.toHeader(),
  };
}
