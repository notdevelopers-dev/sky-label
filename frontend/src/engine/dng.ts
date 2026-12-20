// Лінійні DNG (уже дебаєризовані: Samsung Expert RAW з JPEG XL, Apple ProRAW з lossless JPEG,
// файли Adobe DNG Converter). Відповідник ingest._load_linear_dng і _stretch_linear: та сама
// арифметика float32, щоб яскравість для пошуку зір збігалася з серверною до біта.
// DNG з мозаїкою Баєра (CFA — Google Pixel, режими «Про» більшості Android) тут не читаються:
// для них потрібне дебаєризування LibRaw, яке є лише на сервері.

import type { JxlDecoder } from "./jxl";
import { decodeLjpeg } from "./ljpeg";
import { checkPixels, UnsupportedImage } from "./limits";
import { first, numbers, TiffFile, type Ifd } from "./tiff";

const PHOTOMETRIC_CFA = 32803;
const PHOTOMETRIC_LINEAR_RAW = 34892;

export interface LinearImage {
  width: number;
  height: number;
  /** Яскравість (середнє каналів) після балансу білого, як gray у Python. */
  gray: Float32Array;
  /** Прев'ю: розтягнута яскравість із приглушеним кольором, як _stretch_linear. */
  rgba: Uint8ClampedArray;
}

export type JxlLoader = () => Promise<JxlDecoder>;

const f32 = Math.fround;

/** Python round(): половина — до парного (DefaultCrop буває раціональним). */
function roundHalfEven(v: number): number {
  const r = Math.round(v);
  return Math.abs(v % 1) === 0.5 && r % 2 ? r - 1 : r;
}

/** Відліки кадру: W × H × spp, канали чергуються (як main.asarray() у tifffile). */
async function readSamples(tif: TiffFile, ifd: Ifd, jxl: JxlLoader): Promise<{ data: Uint16Array; spp: number }> {
  const W = first(ifd, 256, 0), H = first(ifd, 257, 0);
  const spp = first(ifd, 277, 1), bps = first(ifd, 258, 1), comp = first(ifd, 259, 1);
  if (first(ifd, 284, 1) !== 1 && spp > 1) throw new UnsupportedImage("DNG з окремими площинами каналів не підтримується");
  if (first(ifd, 339, 1) !== 1) throw new UnsupportedImage("DNG з дійсними (float) відліками в браузері не підтримується");
  const predictor = first(ifd, 317, 1);

  const tiled = ifd.has(322);
  const tw = tiled ? first(ifd, 322, 0) : W;
  const th = tiled ? first(ifd, 323, 0) : Math.min(first(ifd, 278, H), H);
  const offsets = ifd.get(tiled ? 324 : 273)?.values ?? [];
  const counts = ifd.get(tiled ? 325 : 279)?.values ?? [];
  if (!tw || !th || !offsets.length || offsets.length !== counts.length) throw new UnsupportedImage("Пошкоджений DNG: немає даних кадру");
  // Плитка може бути трохи більшою за малий кадр (кратна 16), але не на порядки: інакше підроблений файл
  // з крихітним кадром змусив би розпаковувати гігабайти
  if (tw > W + 1024 || th > H + 1024) throw new UnsupportedImage(`Пошкоджений DNG: плитка ${tw}×${th} більша за кадр ${W}×${H}`);
  const tileSamples = tw * th * spp;
  const across = Math.ceil(W / tw);

  const out = new Uint16Array(W * H * spp);
  let dec: JxlDecoder | null = null;
  try {
    for (let k = 0; k < offsets.length; k++) {
      const x0 = (k % across) * tw, y0 = Math.floor(k / across) * th;
      if (y0 >= H) break;
      const off = offsets[k], len = counts[k];
      if (off + len > tif.buf.byteLength) throw new UnsupportedImage("Пошкоджений DNG: дані кадру обрізано");
      const bytes = new Uint8Array(tif.buf, off, len);
      let data: Uint16Array, w = tw;
      switch (comp) {
        case 1:
          data = plain(bytes, bps, tif.le);
          break;
        case 8:
        case 32946:
          data = plain(await inflate(bytes, tileSamples * (bps <= 8 ? 1 : 2)), bps, tif.le);
          if (predictor === 2) unpredict(data, tw * spp, spp, bps <= 8 ? 0xff : 0xffff);
          else if (predictor !== 1) throw new UnsupportedImage(`DNG: предиктор ${predictor} не підтримується`);
          break;
        case 7:
          // Розміри JPEG можуть відрізнятися від плитки (відліки йдуть підряд), але не їхня кількість
          data = decodeLjpeg(bytes, tileSamples).data;
          break;
        case 52546: {
          dec ??= await jxl();
          const t = dec.decode(bytes);
          if (t.channels !== spp) throw new UnsupportedImage(`Плитка DNG: ${t.channels} канали замість ${spp}`);
          data = t.data;
          w = t.width;
          break;
        }
        default:
          throw new UnsupportedImage(`Стиснення DNG ${comp} у браузері не підтримується`);
      }
      const rows = Math.min(Math.floor(data.length / (w * spp)), th, H - y0);
      const cols = Math.min(w, tw, W - x0);
      for (let r = 0; r < rows; r++)
        out.set(data.subarray(r * w * spp, (r * w + cols) * spp), ((y0 + r) * W + x0) * spp);
    }
  } finally {
    dec?.release();
  }
  return { data: out, spp };
}

function plain(bytes: Uint8Array, bps: number, le: boolean): Uint16Array {
  if (bps === 8) return Uint16Array.from(bytes);
  if (bps !== 16) throw new UnsupportedImage(`DNG: ${bps}-бітні відліки без стиснення не підтримуються`);
  const n = bytes.length >> 1, out = new Uint16Array(n);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, n * 2);
  for (let i = 0; i < n; i++) out[i] = dv.getUint16(2 * i, le);
  return out;
}

/** Розпакувати deflate, але не більше max байтів (стільки займає плитка): «бомба» з кількох кілобайтів
 *  розпакувалася б у гігабайти. */
async function inflate(bytes: Uint8Array, max: number): Promise<Uint8Array> {
  const reader = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("deflate")).getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new UnsupportedImage("Пошкоджений DNG: плитка розпаковується в більше даних, ніж уміщує");
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let o = 0;
  for (const p of parts) (out.set(p, o), (o += p.length));
  return out;
}

/** Горизонтальний предиктор TIFF (2): кожен відлік зберігається як різниця з попереднім того ж каналу. */
function unpredict(data: Uint16Array, rowLen: number, spp: number, mask: number) {
  for (let r = 0; r + rowLen <= data.length; r += rowLen)
    for (let i = r + spp; i < r + rowLen; i++) data[i] = (data[i] + data[i - spp]) & mask;
}

/** Поворот за Orientation: індекс джерела = base + xo·sx + yo·sy (як _apply_orientation). */
function orient(o: number, W: number, cx: number, cy: number, w: number, h: number) {
  const at = (x: number, y: number) => (cy + y) * W + cx + x;
  switch (o) {
    case 2: return { ow: w, oh: h, base: at(w - 1, 0), sx: -1, sy: W };
    case 3: return { ow: w, oh: h, base: at(w - 1, h - 1), sx: -1, sy: -W };
    case 4: return { ow: w, oh: h, base: at(0, h - 1), sx: 1, sy: -W };
    case 5: return { ow: h, oh: w, base: at(0, 0), sx: W, sy: 1 };
    case 6: return { ow: h, oh: w, base: at(0, h - 1), sx: -W, sy: 1 };
    case 7: return { ow: h, oh: w, base: at(w - 1, h - 1), sx: -W, sy: -1 };
    case 8: return { ow: h, oh: w, base: at(w - 1, 0), sx: W, sy: -1 };
    default: return { ow: w, oh: h, base: at(0, 0), sx: 1, sy: W };
  }
}

/** Лінійний DNG → яскравість і прев'ю. Помилка — якщо це не DNG або DNG не лінійний. */
export async function loadLinearDng(buf: ArrayBuffer, jxl: JxlLoader): Promise<LinearImage> {
  const tif = new TiffFile(buf);
  const ifd0 = tif.ifd0;
  if (!ifd0.has(50706)) throw new UnsupportedImage("Файл не схожий на DNG (немає тегу DNGVersion).");
  const candidates = [ifd0, ...tif.subIfds];
  const main = candidates.find((p) => first(p, 254, 0) === 0 && first(p, 262, -1) === PHOTOMETRIC_LINEAR_RAW);
  if (!main) {
    if (candidates.some((p) => first(p, 262, -1) === PHOTOMETRIC_CFA))
      throw new UnsupportedImage("Цей DNG — сирі дані сенсора з мозаїкою Баєра (так знімають Google Pixel і режим «Про» " +
        "більшості Android). У браузері читаються лише лінійні DNG (Samsung Expert RAW, Apple ProRAW). " +
        "Відкрийте його в серверній версії або збережіть кадр як JPG чи PNG.");
    throw new UnsupportedImage("У DNG немає повнорозмірного кадру, який можна прочитати.");
  }
  const W = first(main, 256, 0), H = first(main, 257, 0);
  if (!W || !H) throw new UnsupportedImage("Пошкоджений DNG: немає розміру кадру");
  checkPixels(W, H);
  const { data, spp } = await readSamples(tif, main, jxl);
  if (spp !== 1 && spp < 3) throw new UnsupportedImage(`DNG з ${spp} каналами не підтримується`);

  const tag = (t: number) => {
    const v = numbers(main.get(t) ?? ifd0.get(t));
    return v && v.length ? v : null;
  };
  const blackList = tag(50714);
  const black = blackList ? blackList.reduce((a, b) => a + b, 0) / blackList.length : 0;
  const whiteList = tag(50717);
  let white: number;
  if (whiteList) white = Math.max(...whiteList);
  else {
    white = 0;
    for (let i = 0; i < data.length; i++) if (data[i] > white) white = data[i];
  }
  // Як numpy: Python-числа в операціях з float32 спершу округлюються до float32
  const black32 = f32(black), range32 = f32(Math.max(white - black, 1));

  let cx = 0, cy = 0, cw = W, ch = H;
  const origin = tag(50719), size = tag(50720);
  if (origin && size && origin.length === 2 && size.length === 2) {
    const [ox, oy] = origin.map(roundHalfEven), [sx, sy] = size.map(roundHalfEven);
    // Зріз numpy a[oy:oy + sy, ox:ox + sx] обрізається межами масиву
    cx = Math.min(Math.max(ox, 0), W);
    cy = Math.min(Math.max(oy, 0), H);
    cw = Math.min(cx + Math.max(sx, 0), W) - cx;
    ch = Math.min(cy + Math.max(sy, 0), H) - cy;
    if (cw <= 0 || ch <= 0) throw new UnsupportedImage("Пошкоджений DNG: область кадру (DefaultCrop) порожня");
  }

  const neutral = tag(50728);
  const wb = neutral && neutral.length === 3 && spp === 3 && Math.min(...neutral) > 0 ? neutral.map(f32) : null;
  const orientation = first(ifd0, 274, 1);
  const { ow, oh, base, sx, sy } = orient(orientation, W, cx, cy, cw, ch);

  const c1 = spp === 1 ? 0 : 1, c2 = spp === 1 ? 0 : 2;
  const rgb = new Float32Array(3);
  /** Три канали пікселя s (індекс у неповернутому кадрі) у rgb. */
  const pixel = (s: number) => {
    const o = s * spp;
    let r = f32(f32(data[o] - black32) / range32);
    let g = f32(f32(data[o + c1] - black32) / range32);
    let b = f32(f32(data[o + c2] - black32) / range32);
    if (wb) {
      r = f32(r / wb[0]);
      g = f32(g / wb[1]);
      b = f32(b / wb[2]);
    }
    rgb[0] = r;
    rgb[1] = g;
    rgb[2] = b;
  };
  // linear.mean(axis=2) у float32: (r + g) + b, тоді ділення на 3
  const mean = () => f32(f32(f32(rgb[0] + rgb[1]) + rgb[2]) / 3);

  const gray = new Float32Array(ow * oh);
  for (let yo = 0, i = 0; yo < oh; yo++) {
    let s = base + yo * sy;
    for (let xo = 0; xo < ow; xo++, i++, s += sx) {
      pixel(s);
      gray[i] = mean();
    }
  }

  // _stretch_linear: фон — медіана, верх — 99.95-й перцентиль (за вибіркою до ~2 млн пікселів)
  const step = Math.max(1, Math.floor(gray.length / 2_000_000));
  const sample = new Float32Array(Math.ceil(gray.length / step));
  for (let i = 0, j = 0; i < gray.length; i += step) sample[j++] = gray[i];
  sample.sort();
  const bg = percentile32(sample, 50), top = percentile32(sample, 99.95);
  const span32 = f32(Math.max(top - bg, 1e-9));
  const ASINH_A = Math.asinh(12);
  const rgba = new Uint8ClampedArray(ow * oh * 4);
  for (let yo = 0, i = 0; yo < oh; yo++) {
    let s = base + yo * sy;
    for (let xo = 0; xo < ow; xo++, i++, s += sx) {
      pixel(s);
      const lum = gray[i];
      const x = Math.max(f32(f32(lum - bg) / span32), 0);
      const y = f32(Math.asinh(f32(12 * x))) / ASINH_A;
      for (let c = 0; c < 3; c++) {
        const ratio = lum > 0 ? f32(rgb[c] / lum) : 1;
        const out = y * f32(1 + f32(f32(0.35) * f32(ratio - 1)));
        rgba[4 * i + c] = Math.floor(Math.min(Math.max(out, 0), 1) * 255 + 0.5);
      }
      rgba[4 * i + 3] = 255;
    }
  }
  return { width: ow, height: oh, gray, rgba };
}

/** np.percentile(sample, q) (метод linear) для відсортованого float32: інтерполяція теж у float32. */
function percentile32(sorted: Float32Array, q: number): number {
  const n = sorted.length;
  const vi = (n - 1) * (q / 100);
  const lo = Math.min(Math.max(Math.floor(vi), 0), n - 1);
  const hi = Math.min(lo + 1, n - 1);
  const t = vi - lo;
  const a = sorted[lo], b = sorted[hi];
  const d = f32(b - a);
  return t >= 0.5 ? f32(b - f32(d * f32(1 - t))) : f32(a + f32(d * f32(t)));
}
