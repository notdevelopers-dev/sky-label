// Розв'язувач tetra3 у WebAssembly (wasm/tetra3-web) і початкове наближення TAN.
// Відповідник solve.solve_tetra3: перебір оцінок поля зору, потім TAN за вибіркою точок.

import { fit } from "./distortion";
import type { Detection } from "./detect";
import type { SipWcs } from "./sip";

interface Exports {
  memory: WebAssembly.Memory;
  _initialize?: () => void;
  t3_version?: () => number;
  t3_alloc(len: number): number;
  t3_free(ptr: number, len: number): void;
  t3_alloc_aligned(len: number): number;
  t3_free_aligned(ptr: number, len: number): void;
  t3_load_db(ptr: number, len: number): number;
  t3_solve(cents: number, n: number, w: number, h: number, fovDeg: number, timeoutMs: number): number;
  t3_info(out: number): number;
  t3_pixel_to_world(x: number, y: number, out: number): number;
}

/** Мінімальна заглушка WASI: модулю потрібні лише годинник, випадкові числа й вивід помилок. */
function wasiImports(mem: () => WebAssembly.Memory) {
  const ENOSYS = 52;
  return {
    clock_time_get(_id: number, _precision: bigint, out: number) {
      const ns = BigInt(Math.round((performance.timeOrigin + performance.now()) * 1e6));
      new DataView(mem().buffer).setBigUint64(out, ns, true);
      return 0;
    },
    random_get(buf: number, len: number) {
      crypto.getRandomValues(new Uint8Array(mem().buffer, buf, len));
      return 0;
    },
    environ_sizes_get(count: number, size: number) {
      const dv = new DataView(mem().buffer);
      dv.setUint32(count, 0, true);
      dv.setUint32(size, 0, true);
      return 0;
    },
    environ_get: () => 0,
    fd_write(_fd: number, iovs: number, iovsLen: number, nwritten: number) {
      const dv = new DataView(mem().buffer);
      let total = 0;
      let text = "";
      for (let i = 0; i < iovsLen; i++) {
        const ptr = dv.getUint32(iovs + i * 8, true);
        const len = dv.getUint32(iovs + i * 8 + 4, true);
        text += new TextDecoder().decode(new Uint8Array(mem().buffer, ptr, len));
        total += len;
      }
      if (text.trim()) console.warn("tetra3:", text.trim());
      dv.setUint32(nwritten, total, true);
      return 0;
    },
    proc_exit(code: number) {
      throw new Error(`tetra3 завершився з кодом ${code}`);
    },
    fd_close: () => ENOSYS,
    fd_seek: () => ENOSYS,
  };
}

export class Tetra3 {
  private constructor(private x: Exports, readonly stars: number) {}

  /** Скільки пам'яті зараз займає модуль (з базою), байтів. */
  get memoryBytes(): number {
    return this.x.memory.buffer.byteLength;
  }

  /**
   * wasmUrl — адреса з хешем від Vite (тож кеш без перевірок); db — завантаження бази.
   * dbVersion — версія tetra3rs, якою зібрано базу (manifest.json): якщо модуль іншої версії,
   * помилка буде до завантаження 16 МБ бази, а не загадкове «не розв'язано» після.
   */
  static async load(wasmUrl: string, db: () => Promise<Response>, dbVersion?: string): Promise<Tetra3> {
    let exp: Exports | null = null;
    const imports = { wasi_snapshot_preview1: wasiImports(() => exp!.memory) };
    const mod = await WebAssembly.compileStreaming(fetch(wasmUrl, { cache: "force-cache" })).catch(async () =>
      WebAssembly.compile(await (await fetch(wasmUrl, { cache: "force-cache" })).arrayBuffer()));
    const inst = await WebAssembly.instantiate(mod, imports);
    exp = inst.exports as unknown as Exports;
    exp._initialize?.();
    const v = exp.t3_version?.();
    const wasmVersion = v ? `${Math.floor(v / 10000)}.${Math.floor(v / 100) % 100}.${v % 100}` : null;
    if (dbVersion && wasmVersion && dbVersion !== wasmVersion)
      throw new Error(`База tetra3 зібрана tetra3rs ${dbVersion}, а розв'язувач — tetra3 ${wasmVersion}. ` +
        "Перезберіть дані (scripts/prepare_web_data.py) тією самою версією.");
    const dbBuf = await (await db()).arrayBuffer();
    const ptr = exp.t3_alloc(dbBuf.byteLength);
    new Uint8Array(exp.memory.buffer, ptr, dbBuf.byteLength).set(new Uint8Array(dbBuf));
    const n = exp.t3_load_db(ptr, dbBuf.byteLength);
    if (n < 0) throw new Error(`База tetra3 пошкоджена або іншого формату (розв'язувач — tetra3 ${wasmVersion ?? "?"})`);
    return new Tetra3(exp, n);
  }

  /** Розв'язок за центрами від центру кадру. null — не знайдено. */
  solve(cents: [number, number, number][], width: number, height: number, fovDeg: number, timeoutMs = 3000) {
    const x = this.x;
    const bytes = cents.length * 12;
    // Вирівняні буфери: Float32Array/Float64Array вимагають кратної адреси, а Rust — вирівняних вказівників
    const ptr = x.t3_alloc_aligned(bytes);
    const out = x.t3_alloc_aligned(32);
    try {
      new Float32Array(x.memory.buffer, ptr, cents.length * 3).set(cents.flat());
      const r = x.t3_solve(ptr, cents.length, width, height, fovDeg, timeoutMs);
      if (r < 0) throw new Error("Базу tetra3 не завантажено");
      if (r !== 1) return null;
      x.t3_info(out);
      const [matches, rmse, prob, ms] = new Float64Array(x.memory.buffer, out, 4);
      return { matches, rmseArcsec: rmse, probability: prob, ms };
    } finally {
      x.t3_free_aligned(ptr, bytes);
      x.t3_free_aligned(out, 32);
    }
  }

  /** Піксель від центру кадру → RA, Dec за останнім розв'язком. */
  pixelToWorld(x: number, y: number): [number, number] {
    const out = this.x.t3_alloc_aligned(16);
    try {
      this.x.t3_pixel_to_world(x, y, out);
      const [ra, dec] = new Float64Array(this.x.memory.buffer, out, 2);
      return [ra, dec];
    } finally {
      this.x.t3_free_aligned(out, 16);
    }
  }
}

const T3_CENTROIDS = 80;
// Крок ~1,25×: tetra3 знаходить розв'язок, якщо оцінка поля в межах приблизно ±30 %
const FOV_SWEEP = [30.5, 38, 24.4, 47.7, 19.5, 59.6, 15.6, 74.5, 12.5, 90, 10, 8];

/** Горизонтальне поле зору з еквівалентної фокусної (за діагоналлю кадру 35 мм). */
export function fovHintDeg(focal35: number | null, width: number, height: number): number | null {
  if (!focal35 || focal35 <= 0) return null;
  const halfDiag = Math.atan(43.27 / (2 * focal35));
  return (2 * Math.atan((Math.tan(halfDiag) * width) / Math.hypot(width, height)) * 180) / Math.PI;
}

/** Поля зору для спроб: підказка з EXIF і її сусіди, далі — перебір. Поза полем бази (range) tetra3 не
 * розв'язує, тож такі спроби лише гають час. */
export function fovCandidates(hint: number | null, range?: [number, number]): number[] {
  const out: number[] = hint ? [hint, hint * 0.8, hint * 1.25] : [];
  for (const f of FOV_SWEEP) if (out.every((o) => Math.abs(f / o - 1) > 0.12)) out.push(f);
  return range ? out.filter((f) => f >= range[0] * 0.9 && f <= range[1] * 1.1) : out;
}

export interface InitialSolution {
  solver: string;
  wcs: SipWcs;
  solveMs: number;
  info: Record<string, unknown>;
}

export function solveTetra3(t3: Tetra3, dets: Detection[], width: number, height: number,
  fovHint: number | null, fovRange?: [number, number]): InitialSolution | null {
  const cents = dets.slice(0, T3_CENTROIDS).map(([x, y, f]) => [x - width / 2, y - height / 2, f] as [number, number, number]);
  const t0 = performance.now();
  const tried: number[] = [];
  for (const fov of fovCandidates(fovHint, fovRange)) {
    tried.push(Math.round(fov * 10) / 10);
    const r = t3.solve(cents, width, height, fov);
    if (!r) continue;
    // TAN з вибірки 9×7 точок кадру; точка дотику — центр кадру
    const xs: number[] = [], ys: number[] = [], ra: number[] = [], dec: number[] = [];
    for (let j = 0; j < 7; j++)
      for (let i = 0; i < 9; i++) {
        const x = ((width - 1) * i) / 8, y = ((height - 1) * j) / 6;
        const [a, d] = t3.pixelToWorld(x - width / 2, y - height / 2);
        if (!Number.isFinite(a) || !Number.isFinite(d)) continue;
        xs.push(x);
        ys.push(y);
        ra.push(a);
        dec.push(d);
      }
    const [c_ra, c_dec] = t3.pixelToWorld(0, 0);
    const wcs = fit(xs, ys, ra, dec, width, height, c_ra, c_dec, [1, []]).toWcs();
    return {
      solver: "tetra3 (WASM)",
      wcs,
      solveMs: performance.now() - t0,
      info: {
        fov_tried_deg: tried,
        matches: r.matches,
        rmse_arcsec: Math.round(r.rmseArcsec * 10) / 10,
        probability: r.probability,
      },
    };
  }
  return null;
}
