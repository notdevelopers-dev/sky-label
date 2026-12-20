// Каталог зір (HYG 4.1 до 8m) і лінії сузір'їв, підготовлені scripts/prepare_web_data.py.
// Відповідник sky_label/catalog.py.

export const J2000_YEAR = 2000;

const GREEK: Record<string, string> = {
  Alp: "α", Bet: "β", Gam: "γ", Del: "δ", Eps: "ε", Zet: "ζ", Eta: "η", The: "θ", Iot: "ι", Kap: "κ",
  Lam: "λ", Mu: "μ", Nu: "ν", Xi: "ξ", Omi: "ο", Pi: "π", Rho: "ρ", Sig: "σ", Tau: "τ", Ups: "υ",
  Phi: "φ", Chi: "χ", Psi: "ψ", Ome: "ω",
};
const SUP = "⁰¹²³⁴⁵⁶⁷⁸⁹";

/** 'Del-1' → 'δ¹', 'Alp' → 'α'. */
export function bayerSymbol(bayer: string): string {
  if (!bayer) return "";
  const [letter, num = ""] = bayer.split("-");
  return (GREEK[letter] ?? letter) + num.replace(/\d/g, (d) => SUP[Number(d)]);
}

function designation(bayer: string, flam: string, con: string, hip: number, hr: number): string {
  if (bayer && con) return `${bayerSymbol(bayer)} ${con}`;
  if (flam && con) return `${flam} ${con}`;
  if (hip) return `HIP ${hip}`;
  if (hr) return `HR ${hr}`;
  return "";
}

export interface StarInfo {
  name: string;
  proper_name: string | null;
  designation: string | null;
  constellation: string | null;
  hip: number | null;
  hr: number | null;
  mag: number;
}

export class StarCatalog {
  constructor(
    readonly ra: Float32Array,
    readonly dec: Float32Array,
    readonly pmra: Float32Array,
    readonly pmdec: Float32Array,
    readonly mag: Float32Array,
    readonly hip: Int32Array,
    readonly hr: Int32Array,
    /** Назви лише для зір до 6,5m: [власна назва, Байєр, Флемстід, сузір'я]. */
    readonly names: Record<string, [string, string, string, string]>,
  ) {}

  get length() {
    return this.ra.length;
  }

  /** Координати з урахуванням власного руху на епоху (лінійно); idx — підмножина. */
  positionsAt(year: number, idx?: ArrayLike<number>): { ra: Float64Array; dec: Float64Array } {
    const n = idx ? idx.length : this.length;
    const ra = new Float64Array(n), dec = new Float64Array(n);
    const dt = year - J2000_YEAR;
    for (let k = 0; k < n; k++) {
      const i = idx ? idx[k] : k;
      const cosd = Math.max(Math.cos((this.dec[i] * Math.PI) / 180), 1e-6);
      dec[k] = this.dec[i] + (this.pmdec[i] * dt) / 3.6e6;
      ra[k] = (((this.ra[i] + (this.pmra[i] * dt) / 3.6e6 / cosd) % 360) + 360) % 360;
    }
    return { ra, dec };
  }

  describe(i: number): StarInfo {
    const [proper, bayer, flam, con] = this.names[i] ?? ["", "", "", ""];
    const hip = this.hip[i], hr = this.hr[i];
    const des = designation(bayer, flam, con, hip, hr);
    return {
      name: proper || des,
      proper_name: proper || null,
      designation: des || null,
      constellation: con || null,
      hip: hip || null,
      hr: hr || null,
      mag: Math.round(this.mag[i] * 100) / 100,
    };
  }
}

export interface ConstellationLines {
  con: string[];
  a: number[];
  b: number[];
}

const DATA_CACHE = "skylabel-data";

/**
 * Файли даних. Якщо поруч є manifest.json (prepare_web_data.py), файл має адресу з хешем вмісту
 * (`tetra3.db?v=<хеш>`) і зберігається в Cache Storage браузера: повторне відкриття сторінки не
 * завантажує його знову, доки не зміниться хеш (тоді стара версія видаляється). На HTTP-кеш тут
 * покладатися не можна: 23-мегабайтний файл браузер може не зберегти чи витіснити першим.
 * Сам маніфест (~0,3 КБ) щоразу перевіряється на сервері. Великі файли лежать стиснутими (`.gz`)
 * і розпаковуються тут: не всі хостинги стискають двійкові файли самі.
 *
 * Вміст звіряється з хешем із маніфесту (`sha256`, а для `.gz`, який хостинг розпакував сам, —
 * `raw_sha256`). Пошкоджений запис у Cache Storage видаляється й завантажується знову; якщо й мережа
 * двічі віддала не те (друга спроба — повз HTTP-кеш), завантаження падає, а не кешує поганий файл.
 */
export class DataFiles {
  private constructor(private base: string, private versions: Record<string, string>, private gz: Set<string>,
    /** Допустимі хеші вмісту (перші 16 hex-знаків sha256) для кожного файлу маніфесту. */
    private sums: Record<string, string[]>,
    /** Версія tetra3rs, якою зібрано tetra3.db (з manifest.json). */
    readonly tetra3Version?: string,
    /** Поле зору (°), для якого зібрано базу tetra3: ширше чи вужче вона не розв'язує. */
    readonly tetra3Fov?: [number, number]) {}

  static async open(base: string): Promise<DataFiles> {
    let versions: Record<string, string> = {};
    const gz = new Set<string>();
    const sums: Record<string, string[]> = {};
    let tetra3: string | undefined, fov: [number, number] | undefined;
    try {
      const r = await fetch(base + "manifest.json", { cache: "no-cache" });
      if (r.ok) {
        const m = (await r.json()) as {
          tetra3?: string; tetra3_fov_deg?: [number, number];
          files: Record<string, { sha256: string; raw_sha256?: string; gz?: boolean }>;
        };
        tetra3 = m.tetra3;
        fov = m.tetra3_fov_deg;
        versions = Object.fromEntries(Object.entries(m.files).map(([k, v]) => [k, v.sha256]));
        for (const [k, v] of Object.entries(m.files)) {
          if (v.gz) gz.add(k);
          sums[k] = [v.sha256, ...(v.raw_sha256 ? [v.raw_sha256] : [])];
        }
      }
    } catch {
      // без маніфесту — звичайні адреси й звичайне кешування
    }
    return new DataFiles(base, versions, gz, sums, tetra3, fov);
  }

  url(name: string): string {
    const v = this.versions[name];
    return this.base + name + (this.gz.has(name) ? ".gz" : "") + (v ? `?v=${v}` : "");
  }

  async fetch(name: string): Promise<Response> {
    const r = await this.fetchRaw(name);
    if (!this.gz.has(name)) return r;
    const buf = await r.arrayBuffer();
    const b = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
    // Хостинг міг сам віддати .gz із Content-Encoding: gzip — тоді браузер уже розпакував
    if (b[0] !== 0x1f || b[1] !== 0x8b) return new Response(buf);
    return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip")));
  }

  private async fetchRaw(name: string): Promise<Response> {
    const url = this.url(name);
    const store = this.versions[name] ? await openCache() : null;
    const hit = await store?.match(url).catch(() => undefined);
    if (hit) {
      const buf = await hit.arrayBuffer().catch(() => null);
      if (buf && (await this.intact(name, buf))) return new Response(buf);
      await store!.delete(url).catch(() => false); // обрізаний чи зіпсований запис — завантажимо знову
    }
    let buf = await download(url, name, "default");
    if (!(await this.intact(name, buf))) {
      buf = await download(url, name, "reload"); // поганий файл міг лишитися й у HTTP-кеші
      if (!(await this.intact(name, buf)))
        throw new Error(`Файл ${name} завантажився пошкодженим (не збігається хеш). Перевірте з'єднання й оновіть сторінку.`);
    }
    if (store) {
      try {
        await store.put(url, new Response(buf));
        // Попередні версії цього ж файлу більше не знадобляться
        for (const req of await store.keys())
          if (req.url !== url && new URL(req.url).pathname === new URL(url).pathname) await store.delete(req);
      } catch {
        // немає місця чи сховище заборонене — просто без кешу
      }
    }
    return new Response(buf);
  }

  /** Чи збігається вміст із хешем маніфесту. Без маніфесту чи без crypto.subtle (не https) — не перевіряє. */
  private async intact(name: string, buf: ArrayBuffer): Promise<boolean> {
    const want = this.sums[name];
    const subtle = globalThis.crypto?.subtle;
    if (!want?.length || !subtle) return true;
    const hex = Array.from(new Uint8Array(await subtle.digest("SHA-256", buf)), (b) => b.toString(16).padStart(2, "0")).join("");
    return want.some((w) => hex.startsWith(w));
  }
}

async function download(url: string, name: string, cache: RequestCache): Promise<ArrayBuffer> {
  const r = await fetch(url, { cache });
  if (!r.ok) throw new Error(`Не вдалося завантажити ${name}: ${r.status}`);
  return r.arrayBuffer();
}

/** Cache Storage, якщо він є (лише на https чи localhost). */
async function openCache(): Promise<Cache | null> {
  try {
    return typeof caches === "undefined" ? null : await caches.open(DATA_CACHE);
  } catch {
    return null;
  }
}

export async function loadCatalog(files: DataFiles): Promise<{ catalog: StarCatalog; lines: ConstellationLines | null }> {
  const [bin, names, lines] = await Promise.all([
    files.fetch("stars.bin").then((r) => r.arrayBuffer()),
    files.fetch("names.json").then((r) => r.json()),
    files.fetch("constellations.json").then((r) => r.json()).catch(() => null),
  ]);
  const n = new DataView(bin).getUint32(0, true);
  const f32 = (k: number) => new Float32Array(bin, 4 + k * n * 4, n);
  const i32 = (k: number) => new Int32Array(bin, 4 + k * n * 4, n);
  const catalog = new StarCatalog(f32(0), f32(1), f32(2), f32(3), f32(4), i32(5), i32(6), names);
  return { catalog, lines };
}
