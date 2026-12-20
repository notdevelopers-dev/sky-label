// Спільне для тестів TS-рушія: той самий синтетичний WCS, що й у tests/conftest.py сервера.

import { rng } from "../src/engine/linalg";
import { SipWcs, type Terms } from "../src/engine/sip";

export const W = 4000, H = 3000;

/** TAN (або TAN-SIP з радіальною дисторсією u·r^k, v·r^k) з центром у центрі кадру — як make_wcs у conftest.py. */
export function makeWcs(radial: Record<number, number> = {}, crval: [number, number] = [80, 20], scale = 0.02): SipWcs {
  const A: Terms = [], B: Terms = [];
  const binom = (n: number, k: number) => {
    let r = 1;
    for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
    return r;
  };
  for (const [k, c] of Object.entries(radial).map(([k, c]) => [Number(k), c])) {
    const m = k / 2;
    for (let j = 0; j <= m; j++) {
      A.push([2 * j + 1, 2 * m - 2 * j, c * binom(m, j)]);
      B.push([2 * j, 2 * m - 2 * j + 1, c * binom(m, j)]);
    }
  }
  return new SipWcs([W / 2, H / 2], crval, [-scale, 0, 0, scale], A, B);
}

/** Генератор з нормальним розподілом (Бокс — Мюллер) поверх детермінованого rng. */
export function normal(seed: number) {
  const u = rng(seed);
  return (sigma = 1) => sigma * Math.sqrt(-2 * Math.log(1 - u())) * Math.cos(2 * Math.PI * u());
}

/** Точки кадру та їхні RA/Dec за WCS; шум — у пікселях, як sample у test_distortion.py. */
export function sample(w: SipWcs, seed = 0, n = 400, noisePx = 0) {
  const u = rng(seed), g = normal(seed + 1);
  const x: number[] = [], y: number[] = [], ra: number[] = [], dec: number[] = [];
  for (let i = 0; i < n; i++) {
    const px = u() * W, py = u() * H;
    const [r, d] = w.pixToWorld(px + g(noisePx), py + g(noisePx));
    x.push(px);
    y.push(py);
    ra.push(r);
    dec.push(d);
  }
  return { x, y, ra, dec };
}

/** Кут між напрямками, кутові секунди. */
export function arcsec(ra1: number, dec1: number, ra2: number, dec2: number): number {
  const r = Math.PI / 180;
  const a = Math.sin(((dec2 - dec1) * r) / 2) ** 2 + Math.cos(dec1 * r) * Math.cos(dec2 * r) * Math.sin(((ra2 - ra1) * r) / 2) ** 2;
  return (2 * Math.asin(Math.min(1, Math.sqrt(a))) * 180 * 3600) / Math.PI;
}
