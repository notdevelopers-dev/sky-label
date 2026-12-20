// Найменші квадрати для невеликих задач (сотні рядків, до ~25 стовпців).
// Хаусхолдерів QR: стійкіший за нормальні рівняння, бо не підносить обумовленість до квадрата.

/** Розв'язок min‖M·x − b‖ для кількох правих частин. M — рядки довжини p. */
export function lstsq(M: Float64Array[], rhs: Float64Array[]): Float64Array[] {
  const n = M.length;
  const p = M[0]?.length ?? 0;
  if (n < p) throw new Error("lstsq: рядків менше, ніж невідомих");
  // Копія по стовпцях: A[j][i]
  const A = Array.from({ length: p }, (_, j) => Float64Array.from(M, (row) => row[j]));
  const B = rhs.map((b) => Float64Array.from(b));
  for (let k = 0; k < p; k++) {
    const col = A[k];
    let norm = 0;
    for (let i = k; i < n; i++) norm += col[i] * col[i];
    norm = Math.sqrt(norm);
    if (norm === 0) continue;
    const alpha = col[k] > 0 ? -norm : norm;
    // v = x − α·e₁, зберігається на місці стовпця
    col[k] -= alpha;
    let vv = 0;
    for (let i = k; i < n; i++) vv += col[i] * col[i];
    const apply = (c: Float64Array) => {
      let s = 0;
      for (let i = k; i < n; i++) s += col[i] * c[i];
      s = (2 * s) / vv;
      for (let i = k; i < n; i++) c[i] -= s * col[i];
    };
    for (let j = k + 1; j < p; j++) apply(A[j]);
    for (const b of B) apply(b);
    // Після відбиття діагональний елемент R дорівнює α
    for (let i = k + 1; i < n; i++) col[i] = 0;
    col[k] = alpha;
  }
  // Зворотна підстановка R·x = Qᵀb
  return B.map((b) => {
    const x = new Float64Array(p);
    for (let k = p - 1; k >= 0; k--) {
      let s = b[k];
      for (let j = k + 1; j < p; j++) s -= A[j][k] * x[j];
      x[k] = A[k][k] !== 0 ? s / A[k][k] : 0;
    }
    return x;
  });
}

export function median(values: ArrayLike<number>): number {
  const a = Float64Array.from(values).filter(Number.isFinite).sort();
  if (!a.length) return NaN;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

export function percentile(values: ArrayLike<number>, q: number): number {
  const a = Float64Array.from(values).filter(Number.isFinite).sort();
  if (!a.length) return NaN;
  const pos = (a.length - 1) * (q / 100);
  const lo = Math.floor(pos);
  const hi = Math.min(lo + 1, a.length - 1);
  return a[lo] + (a[hi] - a[lo]) * (pos - lo);
}

/** Детермінований генератор (mulberry32): перехресна перевірка має давати той самий вибір. */
export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Просторова сітка точок для пошуку найближчого сусіда в межах радіуса. */
export class PointGrid {
  private cells = new Map<number, number[]>();
  constructor(private xs: ArrayLike<number>, private ys: ArrayLike<number>, private cell: number) {
    for (let i = 0; i < xs.length; i++) {
      if (!Number.isFinite(xs[i]) || !Number.isFinite(ys[i])) continue;
      const k = this.key(Math.floor(xs[i] / cell), Math.floor(ys[i] / cell));
      const list = this.cells.get(k);
      if (list) list.push(i);
      else this.cells.set(k, [i]);
    }
  }
  private key(cx: number, cy: number) {
    return (cx + 32768) * 65536 + (cy + 32768);
  }
  /** Найближча точка не далі за maxR: [індекс, відстань] або [-1, Infinity]. */
  nearest(x: number, y: number, maxR: number): [number, number] {
    const [i, d2] = this.nearest2(x, y, maxR * maxR);
    return [i, Math.sqrt(d2)];
  }

  /** Те саме з квадратами відстаней, без sqrt: [індекс, d²] або [-1, Infinity]. */
  nearest2(x: number, y: number, maxD2: number): [number, number] {
    let best = -1;
    let bestD2 = maxD2;
    const r = Math.ceil(Math.sqrt(maxD2) / this.cell);
    const cx = Math.floor(x / this.cell);
    const cy = Math.floor(y / this.cell);
    for (let dy = -r; dy <= r; dy++)
      for (let dx = -r; dx <= r; dx++) {
        const list = this.cells.get(this.key(cx + dx, cy + dy));
        if (!list) continue;
        for (const i of list) {
          const d2 = (this.xs[i] - x) ** 2 + (this.ys[i] - y) ** 2;
          if (d2 <= bestD2) {
            bestD2 = d2;
            best = i;
          }
        }
      }
    return best < 0 ? [-1, Infinity] : [best, bestD2];
  }
}
