import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { autoMegapixels, checkPixels, estimateMemoryMb, imageSize, maxMegapixels, setMaxMegapixels } from "../src/engine/limits";

const bytes = (...parts: (number[] | Uint8Array)[]) => {
  const out: number[] = [];
  for (const p of parts) out.push(...p);
  return new Uint8Array(out).buffer;
};
const u16 = (v: number) => [v >> 8, v & 0xff];
const seg = (marker: number, body: number[]) => [0xff, marker, ...u16(body.length + 2), ...body];
const sof = (marker: number, w: number, h: number) => seg(marker, [8, ...u16(h), ...u16(w), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);

test("JPEG: розмір з першого SOF, мініатюра всередині APP1 пропускається", () => {
  // Мініатюра 160×120 з власним SOF0 лежить у даних APP1 — вона не має збити розмір
  const thumb = [0xff, 0xd8, ...sof(0xc0, 160, 120), 0xff, 0xd9];
  const jpg = bytes([0xff, 0xd8], seg(0xe1, [0x45, 0x78, 0x69, 0x66, 0, 0, ...thumb]), seg(0xdb, new Array(65).fill(1)),
    sof(0xc0, 4000, 3000), seg(0xda, [1, 1, 0, 0, 0x3f, 0]));
  assert.deepEqual(imageSize(jpg), { width: 4000, height: 3000 });
});

test("JPEG: прогресивний (SOF2) і байти-заповнювачі 0xFF між маркерами", () => {
  const jpg = bytes([0xff, 0xd8, 0xff, 0xff], sof(0xc2, 8064, 6048), seg(0xda, [1, 1, 0, 0, 0x3f, 0]));
  assert.deepEqual(imageSize(jpg), { width: 8064, height: 6048 });
});

test("JPEG: DHT (0xC4) не плутається з SOF, обрізаний файл — null", () => {
  const jpg = bytes([0xff, 0xd8], seg(0xc4, new Array(20).fill(0)), sof(0xc1, 640, 480), seg(0xda, [1, 1, 0, 0, 0x3f, 0]));
  assert.deepEqual(imageSize(jpg), { width: 640, height: 480 });
  assert.equal(imageSize(bytes([0xff, 0xd8], seg(0xe1, new Array(40).fill(0)).slice(0, 30))), null);
});

test("PNG: IHDR", () => {
  const png = bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
    0, 0, 0x2e, 0xe0, 0, 0, 0x23, 0x28, 8, 6, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(imageSize(png), { width: 12000, height: 9000 });
});

test("WebP: VP8, VP8L, VP8X", () => {
  const riff = (kind: string, body: number[]) => bytes([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50],
    [...kind].map((c) => c.charCodeAt(0)), [0, 0, 0, 0], body, new Array(16).fill(0));
  // VP8: кадровий заголовок 10 байтів, потім ширина й висота по 14 біт (little-endian)
  assert.deepEqual(imageSize(riff("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, 0xd2, 0x04, 0x37, 0x02])), { width: 1234, height: 567 });
  // VP8L: підпис 0x2f, далі (ширина−1) і (висота−1) по 14 біт
  const v = (1234 - 1) | ((567 - 1) << 14);
  assert.deepEqual(imageSize(riff("VP8L", [0x2f, v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff])), { width: 1234, height: 567 });
  // VP8X: прапорці, 3 байти резерву, (ширина−1) і (висота−1) по 24 біти
  assert.deepEqual(imageSize(riff("VP8X", [0, 0, 0, 0, 0xd1, 0x04, 0, 0x36, 0x02, 0])), { width: 1234, height: 567 });
});

test("інші формати й сміття — null, без винятків", () => {
  assert.equal(imageSize(new Uint8Array(10).buffer), null);
  assert.equal(imageSize(new TextEncoder().encode("ftypheic" + " ".repeat(40)).buffer), null);
  const u = new Uint8Array(4096);
  for (let i = 0; i < u.length; i++) u[i] = (i * 2654435761) >>> 24;
  u[0] = 0xff;
  u[1] = 0xd8;
  assert.doesNotThrow(() => imageSize(u.buffer));
});

function withDeviceMemory(gb: number | undefined, fn: () => void) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: gb === undefined ? {} : { deviceMemory: gb }, configurable: true });
  try {
    fn();
  } finally {
    if (saved) Object.defineProperty(globalThis, "navigator", saved);
  }
}

test("межа мегапікселів за пам'яттю пристрою", () => {
  withDeviceMemory(undefined, () => assert.equal(maxMegapixels(), 50));
  withDeviceMemory(0.5, () => assert.equal(maxMegapixels(), 12));
  withDeviceMemory(2, () => assert.equal(maxMegapixels(), 25));
  withDeviceMemory(4, () => assert.equal(maxMegapixels(), 50));
  withDeviceMemory(8, () => assert.equal(maxMegapixels(), 100));
  withDeviceMemory(4, () => {
    assert.doesNotThrow(() => checkPixels(8064, 6048));
    assert.throws(() => checkPixels(12000, 9000), /108 Мп.*межа для пристрою — 50 Мп/);
  });
});

test("межа, вибрана користувачем, замінює автоматичну — і вниз, і вгору", () => {
  withDeviceMemory(4, () => {
    try {
      setMaxMegapixels(24);
      assert.equal(maxMegapixels(), 24);
      assert.equal(autoMegapixels(), 50);
      assert.throws(() => checkPixels(8064, 6048), /49 Мп.*вибрана межа — 24 Мп.*в довідці/);
      setMaxMegapixels(200);
      assert.doesNotThrow(() => checkPixels(16320, 12240)); // 200 Мп
      setMaxMegapixels(null);
      assert.equal(maxMegapixels(), 50);
      setMaxMegapixels(0); // нуль чи від'ємне — як «автоматично»
      assert.equal(maxMegapixels(), 50);
    } finally {
      setMaxMegapixels(null);
    }
  });
});

test("оцінка пам'яті: база плюс байти на піксель", () => {
  assert.equal(estimateMemoryMb(0, "raster"), 60);
  assert.equal(estimateMemoryMb(12, "raster"), 60 + 12 * 45);
  assert.equal(estimateMemoryMb(12, "dng-jxl"), 60 + 12 * 90);
  // DNG з JPEG XL дорожчий за растр того ж розміру
  assert.ok(estimateMemoryMb(50, "dng-jxl") > estimateMemoryMb(50, "raster"));
});

test("GIF, BMP, AVIF, HEIC: розмір із заголовка (файли з make_fixtures.py)", () => {
  const size = (ext: string) => {
    const f = readFileSync(new URL(`fixtures/size_64x48.${ext}`, import.meta.url));
    return imageSize(f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength));
  };
  for (const ext of ["gif", "bmp", "avif"]) assert.deepEqual(size(ext), { width: 64, height: 48 }, ext);
  // HEIC кодується плитками: ispe може бути більшим за видимий кадр (обрізку задає clap). Для перевірки
  // пам'яті це безпечна оцінка зверху
  const heic = size("heic")!;
  assert.equal(heic.width, 64);
  assert.ok(heic.height >= 48 && heic.height <= 64);
});

test("BMP: старий заголовок (12 байтів) і рядки згори вниз (від'ємна висота)", () => {
  const core = new DataView(new ArrayBuffer(40));
  core.setUint16(0, 0x424d);
  core.setUint32(14, 12, true);
  core.setUint16(18, 300, true);
  core.setUint16(20, 200, true);
  assert.deepEqual(imageSize(core.buffer), { width: 300, height: 200 });
  const v5 = new DataView(new ArrayBuffer(60));
  v5.setUint16(0, 0x424d);
  v5.setUint32(14, 124, true);
  v5.setInt32(18, 9000, true);
  v5.setInt32(22, -8000, true);
  assert.deepEqual(imageSize(v5.buffer), { width: 9000, height: 8000 });
});
