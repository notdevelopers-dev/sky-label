// Обмеження статичної версії: кадр обробляється на пристрої користувача, тож розмір кадру,
// час і пам'ять треба тримати в межах, які витримає й телефон.

/** Найбільший файл. JPG/PNG/HEIC навіть на 200 Мп — до ~60 МБ, 48-мегапіксельний ProRAW — до ~100 МБ;
 *  більший файл — майже напевно не фото неба. */
export const MAX_FILE_MB = 150;

/** Скільки секунд може тривати обробка одного кадру, перш ніж її зупинять (звичайно — 2–5 с на ПК). */
export const JOB_TIMEOUT_S = 180;

/** Перерахунок часу й місця без розв'язку (звичайно ~1 с). */
export const OBSERVE_TIMEOUT_S = 60;

/** Через скільки бездіяльності закрити обробник і віддати системі його пам'ять (база tetra3, каталог). */
export const IDLE_RELEASE_MS = 2 * 60_000;

/**
 * Автоматична межа кадру в мегапікселях для цього пристрою. Живі дані обробки — ~32 байти на піксель
 * (пошук зір 16, декодування 12, показ кадру на сторінці 4), на 50 Мп це ~1,5 ГБ: бюджет — чверть пам'яті
 * пристрою (navigator.deviceMemory є в Chrome і Edge, округлений до 8 ГБ). Разом зі сміттям, яке браузер
 * ще не прибрав, пам'яті займається більше (BYTES_PER_PIXEL), але під тиском він прибирає його раніше.
 * Де браузер її не повідомляє (Safari, Firefox) — 50 Мп: так проходять 48-мегапіксельні кадри iPhone.
 */
export function autoMegapixels(): number {
  const gb = deviceMemoryGb();
  if (!gb) return 50;
  return Math.min(100, Math.max(12, Math.round(gb * 12.5)));
}

/** Пам'ять пристрою в ГБ, як її повідомляє браузер (лише Chrome і Edge, не більше 8); null — не повідомляє. */
export function deviceMemoryGb(): number | null {
  return (globalThis.navigator as { deviceMemory?: number } | undefined)?.deviceMemory || null;
}

/** Ключ localStorage, де головний потік тримає межу, вибрану користувачем (null — автоматична). */
export const MAX_MP_KEY = "astro-max-mp";
/** Межі, які можна вибрати в довідці. */
export const MP_CHOICES = [12, 16, 24, 32, 50, 75, 100, 150, 200];

/** Межа, вибрана користувачем, для обробника (у Worker немає localStorage: її передає local.ts). */
let userMegapixels: number | null = null;
export function setMaxMegapixels(mp: number | null | undefined): void {
  userMegapixels = mp && mp > 0 ? mp : null;
}

/** Найбільший кадр у мегапікселях: вибраний користувачем або автоматичний. */
export function maxMegapixels(): number {
  return userMegapixels ?? autoMegapixels();
}

/** Ключ localStorage з межею сховища для кадрів, МБ (null — без межі): понад неї найстаріші кадри видаляються. */
export const STORAGE_LIMIT_KEY = "astro-storage-limit-mb";
export const STORAGE_CHOICES = [100, 250, 500, 1000, 2000];

/** Пам'ять, без якої обробник не обходиться: каталог, база tetra3 і модулі WASM. */
export const BASE_MEMORY_MB = 60;
/** Байтів на піксель на піку обробки: растр (JPG, PNG…), лінійний DNG без стиснення чи з LJPEG і DNG
 *  з JPEG XL (модуль декодера сам тримає ~27 байтів на піксель, поки не віддасть кадр). Виміряно як приріст
 *  пам'яті процесів Chromium (RSS) на 12-Мп кадрах: JPG — 390–610 МБ, DNG — 470–880, DNG з JPEG XL — 650–1140.
 *  Розкид — від того, коли спрацює збирач сміття; оцінка бере верхній край. */
export const BYTES_PER_PIXEL = { raster: 45, dng: 70, "dng-jxl": 90 } as const;
export type FrameKind = keyof typeof BYTES_PER_PIXEL;

/** Оцінка пам'яті на піку обробки кадру, МБ. */
export function estimateMemoryMb(megapixels: number, kind: FrameKind): number {
  return Math.round(BASE_MEMORY_MB + megapixels * BYTES_PER_PIXEL[kind]);
}

/** Розмір кадру із заголовка JPEG, PNG, WebP, GIF, BMP чи AVIF/HEIC — без декодування.
 *  null, якщо формат інший чи заголовок не знайдено. */
export function imageSize(buf: ArrayBuffer): { width: number; height: number } | null {
  const b = new Uint8Array(buf);
  const dv = new DataView(buf);
  if (b.length < 30) return null;
  // PNG: IHDR одразу після підпису
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47)
    return { width: dv.getUint32(16), height: dv.getUint32(20) };
  // WebP: RIFF....WEBP + VP8 / VP8L / VP8X
  if (dv.getUint32(0) === 0x52494646 && dv.getUint32(8) === 0x57454250) {
    const kind = String.fromCharCode(b[12], b[13], b[14], b[15]);
    if (kind === "VP8 ") return { width: dv.getUint16(26, true) & 0x3fff, height: dv.getUint16(28, true) & 0x3fff };
    if (kind === "VP8L") {
      const v = dv.getUint32(21, true);
      return { width: (v & 0x3fff) + 1, height: ((v >> 14) & 0x3fff) + 1 };
    }
    if (kind === "VP8X")
      return { width: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), height: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
    return null;
  }
  // GIF: логічний екран
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38)
    return { width: dv.getUint16(6, true), height: dv.getUint16(8, true) };
  // BMP: BITMAPCOREHEADER (12 байтів, 16-бітні розміри) чи новіші (32-бітні; висота від'ємна — рядки згори вниз)
  if (b[0] === 0x42 && b[1] === 0x4d) {
    if (dv.getUint32(14, true) === 12) return { width: dv.getUint16(18, true), height: dv.getUint16(20, true) };
    return { width: Math.abs(dv.getInt32(18, true)), height: Math.abs(dv.getInt32(22, true)) };
  }
  // AVIF / HEIC (ISO BMFF): властивості «ispe» у meta. Їх кілька (мініатюра, плитки сітки, сам кадр),
  // тож береться найбільша — для перевірки пам'яті це безпечна оцінка
  if (dv.getUint32(4) === 0x66747970) {
    let best: { width: number; height: number } | null = null;
    const end = Math.min(b.length - 20, 1 << 20);
    for (let i = 4; i < end; i++) {
      if (b[i] !== 0x69 || b[i + 1] !== 0x73 || b[i + 2] !== 0x70 || b[i + 3] !== 0x65) continue;
      const width = dv.getUint32(i + 8), height = dv.getUint32(i + 12);
      if (!best || width * height > best.width * best.height) best = { width, height };
    }
    return best;
  }
  // JPEG: перший маркер SOFn (мініатюра EXIF лежить усередині APP1 і пропускається разом із ним)
  if (b[0] === 0xff && b[1] === 0xd8) {
    let p = 2;
    while (p + 9 < b.length) {
      if (b[p] !== 0xff) return null;
      const m = b[p + 1];
      if (m === 0xff) {
        p++;
        continue;
      }
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
        p += 2;
        continue;
      }
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc)
        return { width: dv.getUint16(p + 7), height: dv.getUint16(p + 5) };
      if (m === 0xd9 || m === 0xda) return null;
      p += 2 + dv.getUint16(p + 2);
    }
  }
  return null;
}

/** Файл, який не вдається прочитати чи обробити на цьому пристрої (формат, розмір, пошкодження), —
 *  як UnsupportedImage у Python. Це не вада коду: обробник не пише для неї стек у консоль. */
export class UnsupportedImage extends Error {
  override name = "UnsupportedImage";
}

/** Помилка, якщо кадр завеликий для цього пристрою (чи для межі, вибраної користувачем). */
export function checkPixels(width: number, height: number): void {
  const mp = (width * height) / 1e6;
  const max = maxMegapixels();
  if (mp > max)
    throw new UnsupportedImage(
      `Кадр ${width}×${height} (${mp.toFixed(0)} Мп) завеликий для обробки в цьому браузері: ` +
      (userMegapixels ? `вибрана межа — ${max} Мп` : `межа для пристрою — ${max} Мп`) + ". " +
      "Зменшіть фото (для пошуку зір вистачає 12–24 Мп), змініть межу в довідці («Пам'ять і сховище») " +
      "або скористайтеся серверною версією.");
}
