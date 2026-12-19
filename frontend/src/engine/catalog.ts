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

export async function loadCatalog(base: string): Promise<{ catalog: StarCatalog; lines: ConstellationLines | null }> {
  const [bin, names, lines] = await Promise.all([
    fetchOk(base + "stars.bin").then((r) => r.arrayBuffer()),
    fetchOk(base + "names.json").then((r) => r.json()),
    fetch(base + "constellations.json").then((r) => (r.ok ? r.json() : null)).catch(() => null),
  ]);
  const n = new DataView(bin).getUint32(0, true);
  const f32 = (k: number) => new Float32Array(bin, 4 + k * n * 4, n);
  const i32 = (k: number) => new Int32Array(bin, 4 + k * n * 4, n);
  const catalog = new StarCatalog(f32(0), f32(1), f32(2), f32(3), f32(4), i32(5), i32(6), names);
  return { catalog, lines };
}

export async function fetchOk(url: string): Promise<Response> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Не вдалося завантажити ${url.split("/").pop()}: ${r.status}`);
  return r;
}
