// Обмеження статичної версії: кадр обробляється на пристрої користувача, тож розмір кадру,
// час і пам'ять треба тримати в межах, які витримає й телефон.

/** Найбільший файл. JPG/PNG/HEIC навіть на 200 Мп — до ~60 МБ; більший файл — майже напевно не фото неба. */
export const MAX_FILE_MB = 100;

/** Скільки секунд може тривати обробка одного кадру, перш ніж її зупинять (звичайно — 2–5 с на ПК). */
export const JOB_TIMEOUT_S = 180;

/** Перерахунок часу й місця без розв'язку (звичайно ~1 с). */
export const OBSERVE_TIMEOUT_S = 60;

/** Через скільки бездіяльності закрити обробник і віддати системі його пам'ять (база tetra3, каталог). */
export const IDLE_RELEASE_MS = 2 * 60_000;

/**
 * Найбільший кадр у мегапікселях для цього пристрою. Пошук зір тримає ~16 байтів на піксель,
 * декодування — ще ~12, показ кадру на сторінці — 4: на 50 Мп це вже ~1,5 ГБ на піку.
 * Бюджет — чверть пам'яті пристрою (navigator.deviceMemory є в Chrome і Edge, округлений до 8 ГБ).
 * Де браузер її не повідомляє (Safari, Firefox) — 50 Мп: так проходять 48-мегапіксельні кадри iPhone.
 */
export function maxMegapixels(): number {
  const gb = (globalThis.navigator as { deviceMemory?: number } | undefined)?.deviceMemory;
  if (!gb) return 50;
  return Math.min(100, Math.max(12, Math.round(gb * 12.5)));
}

/** Розмір кадру із заголовка JPEG, PNG чи WebP — без декодування. null, якщо формат інший чи заголовок не знайдено. */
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

/** Помилка, якщо кадр завеликий для цього пристрою. */
export function checkPixels(width: number, height: number): void {
  const mp = (width * height) / 1e6;
  const max = maxMegapixels();
  if (mp > max)
    throw new Error(
      `Кадр ${width}×${height} (${mp.toFixed(0)} Мп) завеликий для обробки в цьому браузері: межа для пристрою — ${max} Мп. ` +
      "Зменшіть фото (для пошуку зір вистачає 12–24 Мп) або скористайтеся серверною версією.");
}
