// Пошук зір на кадрі: центри з точністю до частки пікселя. Відповідник sky_label/stars.py
// (опис кроків — там). Результат — масив [x, y, потік, пік], від найяскравіших.

const CORE_R = 3;
const RING_R = 8;
const PEAK_R = 4;
const EDGE = RING_R + 1;

export type Detection = [number, number, number, number];

/** k-та порядкова статистика (на місці, швидкий вибір Хоара). */
function select(a: Float32Array, k: number): number {
  let l = 0, r = a.length - 1;
  while (l < r) {
    const p = a[(l + r) >> 1];
    let i = l, j = r;
    while (i <= j) {
      while (a[i] < p) i++;
      while (a[j] > p) j--;
      if (i <= j) {
        const t = a[i];
        a[i] = a[j];
        a[j] = t;
        i++;
        j--;
      }
    }
    if (k <= j) r = j;
    else if (k >= i) l = i;
    else break;
  }
  return a[k];
}

function median(a: Float32Array): number {
  const n = a.length;
  return n % 2 ? select(a, (n - 1) >> 1) : (select(a, n / 2 - 1) + select(a, n / 2)) / 2;
}

/** Яскравість пікселя за його індексом. */
type Lum = (i: number) => number;

/** Фон: медіани блоків 64×64, згладжені медіаною 3×3, білінійно розтягнуті на кадр. */
function background(lum: Lum, w: number, h: number, B = 64): Float32Array {
  const bw = Math.ceil(w / B), bh = Math.ceil(h / B);
  const med = new Float32Array(bw * bh);
  const buf = new Float32Array(B * B);
  for (let by = 0; by < bh; by++)
    for (let bx = 0; bx < bw; bx++) {
      let k = 0;
      for (let y = 0; y < B; y++) {
        const row = Math.min(by * B + y, h - 1) * w;
        for (let x = 0; x < B; x++) buf[k++] = lum(row + Math.min(bx * B + x, w - 1));
      }
      med[by * bw + bx] = median(buf);
    }
  const m2 = new Float32Array(bw * bh);
  const nb = new Float32Array(9);
  for (let y = 0; y < bh; y++)
    for (let x = 0; x < bw; x++) {
      let k = 0;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++)
          nb[k++] = med[Math.min(Math.max(y + dy, 0), bh - 1) * bw + Math.min(Math.max(x + dx, 0), bw - 1)];
      m2[y * bw + x] = median(nb);
    }
  const bg = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const fy = Math.min(Math.max((y + 0.5) / B - 0.5, 0), bh - 1);
    const y0 = Math.floor(fy), y1 = Math.min(y0 + 1, bh - 1), ty = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = Math.min(Math.max((x + 0.5) / B - 0.5, 0), bw - 1);
      const x0 = Math.floor(fx), x1 = Math.min(x0 + 1, bw - 1), tx = fx - x0;
      const top = m2[y0 * bw + x0] * (1 - tx) + m2[y0 * bw + x1] * tx;
      const bot = m2[y1 * bw + x0] * (1 - tx) + m2[y1 * bw + x1] * tx;
      bg[y * w + x] = top * (1 - ty) + bot * ty;
    }
  }
  return bg;
}

/** Гаусове згладжування σ = 1 (роздільне, ядро ±4σ); tmp — робочий буфер того самого розміру. */
function gauss(src: Float32Array, w: number, h: number, tmp: Float32Array): Float32Array {
  const r = 4;
  const k = Array.from({ length: 2 * r + 1 }, (_, i) => Math.exp(-((i - r) ** 2) / 2));
  const s = k.reduce((a, b) => a + b, 0);
  for (let i = 0; i < k.length; i++) k[i] /= s;
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let a = 0;
      for (let i = -r; i <= r; i++) {
        const xx = x + i < 0 ? 0 : x + i >= w ? w - 1 : x + i;
        a += k[i + r] * src[row + xx];
      }
      tmp[row + x] = a;
    }
  }
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let a = 0;
      for (let i = -r; i <= r; i++) {
        const yy = y + i < 0 ? 0 : y + i >= h ? h - 1 : y + i;
        a += k[i + r] * tmp[yy * w + x];
      }
      out[y * w + x] = a;
    }
  return out;
}

/** Максимум у рядку в межах ±r (перший прохід роздільного максимум-фільтра) — у out. */
function rowMax(src: Float32Array, w: number, h: number, r: number, out: Float32Array): void {
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let m = -Infinity;
      const e = row + Math.min(x + r, w - 1);
      for (let i = row + Math.max(x - r, 0); i <= e; i++) if (src[i] > m) m = src[i];
      out[row + x] = m;
    }
  }
}

/** Шум за MAD на вибірці до ~1 млн точок. */
function noise(x: Float32Array): number {
  const step = Math.max(1, Math.floor(x.length / 1_000_000));
  const s = new Float32Array(Math.ceil(x.length / step));
  for (let i = 0, k = 0; i < x.length; i += step) s[k++] = x[i];
  const med = median(s.slice());
  const dev = s.map((v) => Math.abs(v - med));
  const mad = median(dev);
  if (mad > 0) return 1.4826 * mad;
  // Квантовані темні кадри: MAD = 0 — береться σ центральних 90 %
  const sorted = s.slice().sort();
  const lo = sorted[Math.floor(0.05 * (sorted.length - 1))], hi = sorted[Math.floor(0.95 * (sorted.length - 1))];
  let sum = 0, sum2 = 0, n = 0;
  for (const v of s)
    if (v >= lo && v <= hi) {
      sum += v;
      sum2 += v * v;
      n++;
    }
  return Math.sqrt(Math.max(sum2 / n - (sum / n) ** 2, 0)) || 1e-6;
}

/**
 * gray — яскравість H×W; rgba — 8-бітні пікселі того самого кадру (для растрових
 * зображень: насичено кольорові точки — підписи, вогні — відкидаються). Без gray
 * яскравість береться з rgba як (R + G + B) / 765 на льоту: так кадр займає в пам'яті
 * на 4 байти на піксель менше. Пік пам'яті — 16 байтів на піксель разом із rgba.
 */
export function detect(gray: Float32Array | null, w: number, h: number, rgba?: Uint8ClampedArray | null,
  maxSources = 400, kSigma = 5, maxSaturation = 0.6): Detection[] {
  let lum: Lum;
  if (gray) lum = (i) => gray[i];
  else if (rgba) lum = (i) => Math.fround((rgba[4 * i] + rgba[4 * i + 1] + rgba[4 * i + 2]) / 765);
  else throw new Error("detect: потрібен gray або rgba");
  const n = w * h;
  const resid = background(lum, w, h); // далі на місці фону — залишок
  for (let i = 0; i < n; i++) resid[i] = lum(i) - resid[i];
  const tmp = new Float32Array(n);
  const smooth = gauss(resid, w, h, tmp);
  const sigma = noise(smooth);
  // Локальні максимуми у вікні 9×9: рядковий максимум для всього кадру, стовпчиковий — лише для кандидатів
  rowMax(smooth, w, h, PEAK_R, tmp);
  const thr = kSigma * sigma;
  const cand: number[] = [];
  for (let y = EDGE; y < h - EDGE; y++) {
    const y0 = Math.max(y - PEAK_R, 0) * w, y1 = Math.min(y + PEAK_R, h - 1) * w;
    for (let x = EDGE; x < w - EDGE; x++) {
      const i = y * w + x;
      const v = smooth[i];
      if (!(v > thr)) continue;
      let m = -Infinity;
      for (let j = y0 + x; j <= y1 + x; j += w) if (tmp[j] > m) m = tmp[j];
      if (v === m) cand.push(i);
    }
  }
  cand.sort((a, b) => smooth[b] - smooth[a]);
  cand.length = Math.min(cand.length, maxSources * 8);

  let vmax = -Infinity;
  for (let i = 0; i < n; i++) {
    const v = lum(i);
    if (v > vmax) vmax = v;
  }
  const satLevel = vmax * 0.98;
  const out: Detection[] = [];
  for (const i of cand) {
    const y = Math.floor(i / w), x = i - y * w;
    let flux = 0, sx = 0, sy = 0;
    for (let dy = -CORE_R; dy <= CORE_R; dy++)
      for (let dx = -CORE_R; dx <= CORE_R; dx++) {
        const v = Math.max(resid[i + dy * w + dx], 0);
        flux += v;
        sx += dx * v;
        sy += dy * v;
      }
    if (flux <= 0) continue;
    // Видовженість за другими моментами у вікні 17×17
    let s = 0, my = 0, mxx = 0;
    for (let dy = -RING_R; dy <= RING_R; dy++)
      for (let dx = -RING_R; dx <= RING_R; dx++) {
        const v = Math.max(resid[i + dy * w + dx], 0);
        s += v;
        my += dy * v;
        mxx += dx * v;
      }
    let elong = 99;
    if (s > 0) {
      my /= s;
      mxx /= s;
      let cyy = 0, cxx = 0, cxy = 0;
      for (let dy = -RING_R; dy <= RING_R; dy++)
        for (let dx = -RING_R; dx <= RING_R; dx++) {
          const v = Math.max(resid[i + dy * w + dx], 0) / s;
          cyy += (dy - my) ** 2 * v;
          cxx += (dx - mxx) ** 2 * v;
          cxy += (dx - mxx) * (dy - my) * v;
        }
      const tr = cxx + cyy, det = cxx * cyy - cxy * cxy;
      const disc = Math.sqrt(Math.max((tr * tr) / 4 - det, 0));
      const l2 = tr / 2 - disc;
      elong = l2 > 1e-9 ? Math.sqrt((tr / 2 + disc) / l2) : 99;
    }
    const ring = s - flux;
    if (elong > 3) continue; // лінія: край рами, слід літака чи супутника
    if (ring / flux > 1.5 && (elong > 1.6 || smooth[i] < 50 * sigma)) continue; // протяжний об'єкт
    const peak = lum(i);
    const c = resid[i];
    const neigh = (resid[i - w] + resid[i + w] + resid[i - 1] + resid[i + 1]) / 4;
    if (peak < satLevel && c > 0 && neigh < 0.15 * c) continue; // гарячий піксель
    if (rgba) {
      let r = 0, g = 0, b = 0;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const p = (i + dy * w + dx) * 4;
          r += rgba[p];
          g += rgba[p + 1];
          b += rgba[p + 2];
        }
      const hi = Math.max(r, g, b), lo = Math.min(r, g, b);
      if (hi > 0 && (hi - lo) / hi > maxSaturation) continue; // насичений колір: не зоря
    }
    out.push([x + sx / flux, y + sy / flux, flux, peak]);
  }
  out.sort((a, b) => b[2] - a[2]); // стійке (ES2019), як argsort(kind="stable") у stars.py
  return out.slice(0, maxSources);
}
