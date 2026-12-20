// Читання фото в браузері (у Web Worker) і метаданих EXIF. Відповідник sky_label/ingest.py.
// Декодує сам браузер: JPG, PNG, WebP, AVIF, BMP скрізь, HEIC — лише в Safari.
// RAW/DNG у статичній версії поки не підтримуються (для лінійних DNG потрібен свій декодер JPEG XL).

import exifr from "exifr";
import { isoUtc } from "./common";
import { checkPixels, imageSize } from "./limits";

export interface ImageMeta {
  time_utc: string | null;
  local_time_without_offset: string | null;
  exposure_s: number | null;
  focal_length_mm: number | null;
  focal_length_35mm: number | null;
  iso: number | null;
  make: string | null;
  model: string | null;
  gps_lat: number | null;
  gps_lon: number | null;
  gps_elevation_m: number | null;
}

export interface LoadedImage {
  /** Яскравість; null — рахувати з rgba на льоту (detect), щоб не тримати ще 4 байти на піксель. */
  gray: Float32Array | null;
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  kind: "raster";
  meta: ImageMeta;
  /** Мініатюра для списку кадрів (JPEG, до THUMB_PX), якщо середовище вміє її зробити. */
  thumb?: Blob | null;
  /** Зменшена копія для показу (JPEG, до DISPLAY_PX), коли оригінал не зберігається. */
  display?: Blob | null;
}

/** Більша сторона мініатюри — як THUMB_PX у pipeline.py. */
const THUMB_PX = 320;
/** Більша сторона копії для показу замість оригіналу: на екрані різкості досить, а важить у ~10 разів менше. */
export const DISPLAY_PX = 2048;

async function scaledJpeg(bmp: ImageBitmap, maxPx: number, quality: number): Promise<Blob | null> {
  try {
    const k = Math.min(1, maxPx / Math.max(bmp.width, bmp.height));
    const c = new OffscreenCanvas(Math.max(1, Math.round(bmp.width * k)), Math.max(1, Math.round(bmp.height * k)));
    const ctx = c.getContext("2d");
    if (!ctx) return null;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bmp, 0, 0, c.width, c.height);
    return await c.convertToBlob({ type: "image/jpeg", quality });
  } catch {
    return null; // без мініатюри список покаже сам файл
  }
}

const RAW_EXTENSIONS = new Set([
  "dng", "cr2", "cr3", "nef", "nrw", "arw", "srf", "sr2", "raf", "orf", "rw2", "pef", "srw", "3fr", "iiq", "rwl", "x3f",
]);

/** Число з тегу EXIF. Раціональні значення exifr без reviveValues віддає як [чисельник, знаменник]. */
const num = (v: unknown): number | null => {
  let x = v;
  if (ArrayBuffer.isView(v) || Array.isArray(v)) {
    const a = v as ArrayLike<number>;
    x = a.length === 2 && a[1] ? a[0] / a[1] : a[0];
  }
  return typeof x === "number" && Number.isFinite(x) ? x : null;
};
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim().replace(/\0+$/, "") : null);

function gpsCoord(v: unknown, ref: unknown): number | null {
  if (!Array.isArray(v) || v.length !== 3 || typeof ref !== "string") return null;
  const deg = v[0] + v[1] / 60 + v[2] / 3600;
  if (!Number.isFinite(deg)) return null;
  return /^[SW]/i.test(ref.trim()) ? -deg : deg;
}

export async function readMeta(buf: ArrayBuffer): Promise<ImageMeta> {
  const m: ImageMeta = {
    time_utc: null, local_time_without_offset: null, exposure_s: null, focal_length_mm: null,
    focal_length_35mm: null, iso: null, make: null, model: null, gps_lat: null, gps_lon: null, gps_elevation_m: null,
  };
  let t: Record<string, unknown> | undefined;
  try {
    t = await exifr.parse(buf, { tiff: true, exif: true, gps: true, reviveValues: false, translateValues: false, mergeOutput: true });
  } catch {
    return m;
  }
  if (!t) return m;

  // Час зйомки: DateTimeOriginal, інакше DateTimeDigitized (у exifr — CreateDate). DateTime — час
  // останньої зміни файлу (редактор його переписує), тож для неба він не годиться. Як ingest.read_meta.
  const orig = str(t.DateTimeOriginal) != null;
  const dto = orig ? str(t.DateTimeOriginal) : str(t.CreateDate);
  const mt = dto?.match(/^(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d):(\d\d)$/);
  if (mt) {
    let local = `${mt[1]}-${mt[2]}-${mt[3]}T${mt[4]}:${mt[5]}:${mt[6]}`;
    const subTag = orig ? t.SubSecTimeOriginal : t.SubSecTimeDigitized;
    const sub = str(subTag) ?? (typeof subTag === "number" ? String(subTag) : null);
    if (sub && /^\d+$/.test(sub)) local += "." + sub.padEnd(6, "0").slice(0, 6);
    const off = str(orig ? t.OffsetTimeOriginal : t.OffsetTimeDigitized) ?? str(t.OffsetTime);
    if (off && /^[+-]\d\d:\d\d$/.test(off)) {
      const d = new Date(local.slice(0, 23) + off);
      if (!Number.isNaN(d.getTime())) m.time_utc = isoUtc(d);
    } else m.local_time_without_offset = local;
  }
  m.exposure_s = num(t.ExposureTime);
  m.focal_length_mm = num(t.FocalLength);
  m.focal_length_35mm = num(t.FocalLengthIn35mmFormat) || null;
  const isoTag = (t.ISO ?? t.ISOSpeedRatings) as unknown;
  const iso = typeof isoTag === "number" ? isoTag : ArrayBuffer.isView(isoTag) || Array.isArray(isoTag) ? (isoTag as ArrayLike<number>)[0] : null;
  m.iso = iso ? Math.round(iso) : null;
  m.make = str(t.Make);
  m.model = str(t.Model);
  const lat = gpsCoord(t.GPSLatitude, t.GPSLatitudeRef);
  const lon = gpsCoord(t.GPSLongitude, t.GPSLongitudeRef);
  if (lat !== null && lon !== null && !(lat === 0 && lon === 0)) {
    m.gps_lat = lat;
    m.gps_lon = lon;
    const alt = num(t.GPSAltitude);
    if (alt !== null) {
      const ref = t.GPSAltitudeRef;
      const below = (Array.isArray(ref) || ref instanceof Uint8Array ? ref[0] : ref) === 1;
      m.gps_elevation_m = below ? -alt : alt;
    }
  }
  return m;
}

export async function loadImage(buf: ArrayBuffer, name: string, type: string, withDisplay = false): Promise<LoadedImage> {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  if (RAW_EXTENSIONS.has(ext))
    throw new Error("RAW і DNG у статичній версії поки не підтримуються. Завантажте JPG, PNG чи HEIC.");
  // Розмір — із заголовка, до декодування: завеликий кадр не встигне з'їсти пам'ять
  const size = imageSize(buf);
  if (size) checkPixels(size.width, size.height);
  const meta = await readMeta(buf);
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(new Blob([buf], { type }), { imageOrientation: "from-image" });
  } catch {
    throw new Error(ext === "heic" || ext === "heif"
      ? "Цей браузер не відкриває HEIC (це вміє Safari). Збережіть фото як JPG."
      : `Браузер не зміг відкрити файл ${name}.`);
  }
  const { width, height } = bmp;
  try {
    checkPixels(width, height); // для форматів, чий заголовок не розбирається (TIFF, ICO…), і про всяк випадок
  } catch (e) {
    bmp.close();
    throw e;
  }
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("Немає 2D-контексту для читання пікселів");
  ctx.drawImage(bmp, 0, 0);
  const thumb = await scaledJpeg(bmp, THUMB_PX, 0.8);
  const display = withDisplay ? await scaledJpeg(bmp, DISPLAY_PX, 0.85) : null;
  bmp.close();
  const rgba = ctx.getImageData(0, 0, width, height).data;
  canvas.width = canvas.height = 0; // звільнити буфер полотна, не чекаючи збирача сміття
  return { gray: null, rgba, width, height, kind: "raster", meta, thumb, display };
}
