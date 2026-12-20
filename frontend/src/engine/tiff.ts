// Мінімальний читач TIFF-структури для DNG: IFD0 і його SubIFD (тег 330), значення тегів числами.
// Пікселі читає dng.ts. BigTIFF не підтримується (у DNG його не буває).

import { UnsupportedImage } from "./limits";
export interface Tag {
  type: number;
  /** Числові значення; для RATIONAL/SRATIONAL — пари чисельник, знаменник поспіль. */
  values: number[];
}

export type Ifd = Map<number, Tag>;

/** Розмір одного значення за типом TIFF. */
const TYPE_SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4 };
/** Більше значень в одному тезі — пошкоджений файл (зсуви плиток 200-Мп кадру — десятки тисяч). */
const MAX_COUNT = 1 << 22;

export class TiffFile {
  readonly dv: DataView;
  readonly le: boolean;
  readonly ifd0: Ifd;
  /** SubIFD першого рівня (у DNG тут зазвичай сам кадр, а IFD0 — мініатюра). */
  readonly subIfds: Ifd[];

  constructor(readonly buf: ArrayBuffer) {
    this.dv = new DataView(buf);
    if (buf.byteLength < 8) throw new UnsupportedImage("Файл замалий для TIFF/DNG");
    const bo = this.dv.getUint16(0);
    if (bo !== 0x4949 && bo !== 0x4d4d) throw new UnsupportedImage("Це не TIFF/DNG: немає позначки порядку байтів");
    this.le = bo === 0x4949;
    const magic = this.u16(2);
    if (magic === 43) throw new UnsupportedImage("BigTIFF не підтримується");
    if (magic !== 42) throw new UnsupportedImage("Це не TIFF/DNG: невідомий підпис");
    this.ifd0 = this.readIfd(this.u32(4));
    this.subIfds = (this.ifd0.get(330)?.values ?? []).map((off) => this.readIfd(off));
  }

  u16(off: number): number {
    return this.dv.getUint16(off, this.le);
  }

  u32(off: number): number {
    return this.dv.getUint32(off, this.le);
  }

  private readIfd(off: number): Ifd {
    const ifd: Ifd = new Map();
    if (off < 8 || off + 2 > this.buf.byteLength) throw new UnsupportedImage("Пошкоджений TIFF: IFD поза файлом");
    const n = this.u16(off);
    if (off + 2 + n * 12 > this.buf.byteLength) throw new UnsupportedImage("Пошкоджений TIFF: IFD обрізано");
    for (let i = 0; i < n; i++) {
      const e = off + 2 + i * 12;
      const tag = this.u16(e), type = this.u16(e + 2), count = this.u32(e + 4);
      const size = TYPE_SIZE[type];
      if (!size || count > MAX_COUNT) continue; // невідомий тип — тег пропускається, як у tifffile
      const bytes = size * count;
      const at = bytes <= 4 ? e + 8 : this.u32(e + 8);
      if (at + bytes > this.buf.byteLength) continue;
      ifd.set(tag, { type, values: this.values(type, at, count) });
    }
    return ifd;
  }

  private values(type: number, at: number, count: number): number[] {
    const dv = this.dv, le = this.le;
    const out = new Array<number>(type === 5 || type === 10 ? count * 2 : count);
    for (let i = 0; i < count; i++) {
      switch (type) {
        case 1: case 2: case 7: out[i] = dv.getUint8(at + i); break;
        case 6: out[i] = dv.getInt8(at + i); break;
        case 3: out[i] = dv.getUint16(at + 2 * i, le); break;
        case 8: out[i] = dv.getInt16(at + 2 * i, le); break;
        case 4: case 13: out[i] = dv.getUint32(at + 4 * i, le); break;
        case 9: out[i] = dv.getInt32(at + 4 * i, le); break;
        case 11: out[i] = dv.getFloat32(at + 4 * i, le); break;
        case 12: out[i] = dv.getFloat64(at + 8 * i, le); break;
        case 5:
          out[2 * i] = dv.getUint32(at + 8 * i, le);
          out[2 * i + 1] = dv.getUint32(at + 8 * i + 4, le);
          break;
        case 10:
          out[2 * i] = dv.getInt32(at + 8 * i, le);
          out[2 * i + 1] = dv.getInt32(at + 8 * i + 4, le);
          break;
      }
    }
    return out;
  }
}

/** Перше значення тегу або def. */
export function first(ifd: Ifd, tag: number, def: number): number {
  const v = ifd.get(tag)?.values;
  return v && v.length ? v[0] : def;
}

/** Значення тегу як числа: RATIONAL → дріб (0 при нульовому знаменнику), як tag() у ingest._load_linear_dng. */
export function numbers(t: Tag | undefined): number[] | null {
  if (!t) return null;
  if (t.type === 5 || t.type === 10) {
    const out: number[] = [];
    for (let i = 0; i + 1 < t.values.length; i += 2) out.push(t.values[i + 1] ? t.values[i] / t.values[i + 1] : 0);
    return out;
  }
  return t.values.slice();
}
