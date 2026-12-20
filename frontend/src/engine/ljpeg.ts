// Декодер lossless JPEG (ITU T.81, процес 14, «LJ92»): так стиснуто плитки багатьох DNG,
// зокрема Apple ProRAW і файлів Adobe DNG Converter. Підтримано предиктори 1–7, точкове
// перетворення, інтервали перезапуску по рядках і будь-яку кількість компонент з H = V = 1.

import { UnsupportedImage } from "./limits";
export interface LjpegImage {
  width: number;
  height: number;
  components: number;
  precision: number;
  /** Відліки рядок за рядком, компоненти чергуються: width × height × components. */
  data: Uint16Array;
}

interface Huffman {
  /** За 16 наступними бітами: (довжина коду << 8) | символ; 0 — коду немає. */
  lut: Uint32Array;
}

function buildHuffman(counts: Uint8Array, symbols: Uint8Array): Huffman {
  const lut = new Uint32Array(1 << 16);
  let code = 0, k = 0;
  for (let len = 1; len <= 16; len++) {
    for (let i = 0; i < counts[len - 1]; i++, k++) {
      if (code >= 1 << len) throw new UnsupportedImage("Пошкоджений JPEG: хибна таблиця Хаффмана");
      const shift = 16 - len;
      const base = code << shift;
      const entry = (len << 8) | symbols[k];
      for (let j = 0; j < 1 << shift; j++) lut[base + j] = entry;
      code++;
    }
    code <<= 1;
  }
  return { lut };
}

/** maxSamples — скільки відліків може бути в цьому JPEG (у DNG — плитка): заголовок, що обіцяє більше,
 *  відхиляється до виділення пам'яті (підроблений файл міг би попросити 65535² × 4 відліків). */
export function decodeLjpeg(bytes: Uint8Array, maxSamples = Infinity): LjpegImage {
  const n = bytes.length;
  if (n < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new UnsupportedImage("Пошкоджений lossless JPEG: немає SOI");
  const tables: (Huffman | undefined)[] = [];
  let width = 0, height = 0, precision = 0;
  let compIds: number[] = [];
  let restart = 0;
  let p = 2;
  const u16 = (o: number) => (bytes[o] << 8) | bytes[o + 1];

  for (;;) {
    if (p + 4 > n) throw new UnsupportedImage("Пошкоджений lossless JPEG: немає даних кадру");
    if (bytes[p] !== 0xff) throw new UnsupportedImage("Пошкоджений lossless JPEG: очікувався маркер");
    const m = bytes[p + 1];
    if (m === 0xff) {
      p++;
      continue;
    }
    const len = u16(p + 2);
    const seg = p + 4, end = p + 2 + len;
    if (end > n) throw new UnsupportedImage("Пошкоджений lossless JPEG: сегмент обрізано");
    if (m === 0xc3) {
      precision = bytes[seg];
      height = u16(seg + 1);
      width = u16(seg + 3);
      const nf = bytes[seg + 5];
      compIds = [];
      for (let i = 0; i < nf; i++) {
        compIds.push(bytes[seg + 6 + 3 * i]);
        if (bytes[seg + 7 + 3 * i] !== 0x11) throw new UnsupportedImage("Lossless JPEG з проріджуванням компонент не підтримується");
      }
    } else if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      throw new UnsupportedImage("Плитка стиснута не lossless JPEG (SOF3), а іншим різновидом JPEG — не підтримується");
    } else if (m === 0xc4) {
      let q = seg;
      while (q < end) {
        const id = bytes[q] & 0x0f;
        const counts = bytes.subarray(q + 1, q + 17);
        const total = counts.reduce((a, b) => a + b, 0);
        tables[id] = buildHuffman(counts, bytes.subarray(q + 17, q + 17 + total));
        q += 17 + total;
      }
    } else if (m === 0xdd) {
      restart = u16(seg);
    } else if (m === 0xda) {
      if (!width || !height || !compIds.length) throw new UnsupportedImage("Пошкоджений lossless JPEG: SOS до SOF3");
      const ns = bytes[seg];
      if (ns !== compIds.length) throw new UnsupportedImage("Lossless JPEG з кількома сканами не підтримується");
      const huff: Huffman[] = [];
      for (let i = 0; i < ns; i++) {
        const t = tables[bytes[seg + 2 + 2 * i] >> 4];
        if (!t) throw new UnsupportedImage("Пошкоджений lossless JPEG: немає таблиці Хаффмана");
        huff.push(t);
      }
      const predictor = bytes[seg + 1 + 2 * ns];
      const pt = bytes[seg + 3 + 2 * ns] & 0x0f;
      return scan(bytes, end, width, height, compIds.length, precision, predictor, pt, restart, huff, maxSamples);
    } else if (m === 0xd9) {
      throw new UnsupportedImage("Пошкоджений lossless JPEG: немає скану");
    }
    p = end;
  }
}

function scan(bytes: Uint8Array, start: number, width: number, height: number, nc: number, precision: number,
  predictor: number, pt: number, restart: number, huff: Huffman[], maxSamples: number): LjpegImage {
  if (predictor < 1 || predictor > 7) throw new UnsupportedImage(`Lossless JPEG: невідомий предиктор ${predictor}`);
  if (restart && restart % width) throw new UnsupportedImage("Lossless JPEG: інтервал перезапуску не кратний рядку — не підтримується");
  const rowsPerRestart = restart ? restart / width : 0;
  if (width * height * nc > maxSamples)
    throw new UnsupportedImage(`Пошкоджений lossless JPEG: ${width}×${height}×${nc} відліків — більше, ніж уміщує плитка`);
  const data = new Uint16Array(width * height * nc);
  const stride = width * nc;
  const initial = 1 << (precision - pt - 1);
  const n = bytes.length;

  // Читач бітів: 32-бітний акумулятор, байт FF 00 — це FF; на маркері далі підставляються нулі
  let pos = start, acc = 0, bits = 0, marker = false;
  const fill = () => {
    while (bits <= 24) {
      let b = 0;
      if (!marker && pos < n) {
        b = bytes[pos++];
        if (b === 0xff) {
          const nb = pos < n ? bytes[pos] : 0;
          if (nb === 0) pos++;
          else {
            marker = true;
            pos--; // маркер лишається на місці (RSTn знайде resync)
            b = 0;
          }
        }
      }
      acc = (acc | (b << (24 - bits))) >>> 0;
      bits += 8;
    }
  };
  const resync = () => {
    // Пропустити до маркера RSTn і почати з чистого акумулятора
    while (pos + 1 < n && !(bytes[pos] === 0xff && bytes[pos + 1] >= 0xd0 && bytes[pos + 1] <= 0xd7)) pos++;
    pos += 2;
    acc = 0;
    bits = 0;
    marker = false;
  };
  const decodeDiff = (h: Huffman): number => {
    fill();
    const e = h.lut[acc >>> 16];
    if (!e) throw new UnsupportedImage("Пошкоджений lossless JPEG: невідомий код Хаффмана");
    const len = e >> 8, s = e & 0xff;
    acc = (acc << len) >>> 0;
    bits -= len;
    if (s === 0) return 0;
    if (s === 16) return 32768;
    if (s > 16) throw new UnsupportedImage("Пошкоджений lossless JPEG: хибна категорія різниці");
    fill();
    let v = acc >>> (32 - s);
    acc = (acc << s) >>> 0;
    bits -= s;
    if (v < 1 << (s - 1)) v -= (1 << s) - 1;
    return v;
  };

  let first = true; // перший рядок зображення чи інтервалу перезапуску
  for (let y = 0; y < height; y++) {
    if (rowsPerRestart && y && y % rowsPerRestart === 0) {
      resync();
      first = true;
    }
    const row = y * stride;
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < nc; c++) {
        const i = row + x * nc + c;
        let pred: number;
        if (first) pred = x === 0 ? initial : data[i - nc];
        else if (x === 0) pred = data[i - stride];
        else {
          const ra = data[i - nc], rb = data[i - stride], rc = data[i - stride - nc];
          switch (predictor) {
            case 1: pred = ra; break;
            case 2: pred = rb; break;
            case 3: pred = rc; break;
            case 4: pred = ra + rb - rc; break;
            case 5: pred = ra + ((rb - rc) >> 1); break;
            case 6: pred = rb + ((ra - rc) >> 1); break;
            default: pred = (ra + rb) >> 1;
          }
        }
        data[i] = (pred + decodeDiff(huff[c])) & 0xffff;
      }
    }
    first = false;
  }
  if (pt) for (let i = 0; i < data.length; i++) data[i] <<= pt;
  return { width, height, components: nc, precision, data };
}
