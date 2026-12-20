// Лінійні DNG: TS (dng.ts, ljpeg.ts, jxl.wasm) має читати те саме, що сервер (tifffile + imagecodecs)
// — еталон у fixtures/dng.json, його пише make_fixtures.py через ingest.load_image.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { loadImage } from "../src/engine/ingest";
import { JxlDecoder } from "../src/engine/jxl";
import { decodeLjpeg } from "../src/engine/ljpeg";

const dir = new URL("./fixtures/", import.meta.url);
const expected = JSON.parse(readFileSync(new URL("dng.json", dir), "utf8")) as Record<string, {
  kind: string; width: number; height: number; gray: string; preview: string; meta: Record<string, unknown>;
  data: string;
}>;
const wasm = fileURLToPath(new URL("../src/engine/jxl.wasm", import.meta.url));
globalThis.fetch = (async (u: string) => new Response(readFileSync(u))) as typeof fetch;
const jxl = () => JxlDecoder.load(wasm);

const file = (name: string) => {
  const b = readFileSync(new URL(name, dir));
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
};
const b64 = (s: string) => {
  const b = Buffer.from(s, "base64");
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
};

for (const [name, want] of Object.entries(expected)) {
  if (!name.endsWith("ljp"))
    test(`DNG ${name} — яскравість і прев'ю як на сервері`, async () => {
      const im = await loadImage(file(`dng/${name}.dng`), `${name}.dng`, "", false, jxl);
      assert.equal(im.kind, want.kind);
      assert.equal(im.width, want.width);
      assert.equal(im.height, want.height);
      assert.equal(im.rgba, null);
      assert.ok(im.gray);
      const gray = new Float32Array(b64(want.gray));
      // Втратний JPEG XL різні декодери відновлюють з різницею до 1 відліку; решта — до біта
      const lossy = name.includes("lossy");
      let worst = 0;
      for (let i = 0; i < gray.length; i++) worst = Math.max(worst, Math.abs(gray[i] - im.gray[i]));
      assert.ok(lossy ? worst < 2 / 4031 : worst === 0, `gray: найбільша різниця ${worst}`);
      for (const [k, v] of Object.entries(want.meta)) {
        const got = (im.meta as unknown as Record<string, unknown>)[k];
        if (typeof v === "number") assert.ok(typeof got === "number" && Math.abs(got - v) < 1e-9, `${k}: ${got} ≠ ${v}`);
        else assert.equal(got, v, k);
      }
    });
}

test("DNG: прев'ю (розтягнення asinh) — як _stretch_linear", async () => {
  // Прев'ю в Node не кодується в JPEG, тож порівнюємо пікселі напряму через loadLinearDng
  const { loadLinearDng } = await import("../src/engine/dng");
  for (const [name, want] of Object.entries(expected)) {
    if (name.endsWith("ljp") || name.includes("lossy")) continue;
    const im = await loadLinearDng(file(`dng/${name}.dng`), jxl);
    const rgb = new Uint8Array(b64(want.preview));
    let off = 0;
    for (let i = 0, n = im.width * im.height; i < n; i++)
      for (let c = 0; c < 3; c++) off = Math.max(off, Math.abs(rgb[3 * i + c] - im.rgba[4 * i + c]));
    // asinh у float32 (numpy) і в double (JS) зрідка округлюються по різні боки межі 8-бітного кроку
    assert.ok(off <= 1, `${name}: прев'ю розходиться на ${off}`);
  }
});

test("lossless JPEG з інтервалами перезапуску", () => {
  const want = expected["restart.ljp"];
  const im = decodeLjpeg(new Uint8Array(file("dng/restart.ljp")));
  assert.equal(im.width, want.width);
  assert.equal(im.height, want.height);
  assert.deepEqual(im.data, new Uint16Array(b64(want.data)));
});

test("DNG з мозаїкою Баєра — зрозуміла відмова", async () => {
  await assert.rejects(loadImage(file("dng/cfa.dng"), "pixel.dng", "", false, jxl), /мозаїкою Баєра/);
});

test("інші RAW — зрозуміла відмова", async () => {
  await assert.rejects(loadImage(new ArrayBuffer(16), "photo.CR2", "", false, jxl), /лише лінійні DNG/);
});

test("не DNG з розширенням .dng — помилка, а не збій", async () => {
  await assert.rejects(loadImage(file("exif_full.jpg"), "photo.dng", "", false, jxl), /TIFF|DNG/);
});

test("зламана плитка JPEG XL — помилка, а не пастка WASM", async () => {
  const d = await jxl();
  assert.throws(() => d.decode(new Uint8Array([0xff, 0x0a, 1, 2, 3, 4])), /Плитка DNG|JPEG XL/);
  // Після помилки той самий декодер читає справний файл
  const { loadLinearDng } = await import("../src/engine/dng");
  const im = await loadLinearDng(file("dng/jxl_tiles.dng"), async () => d);
  assert.equal(im.width, expected.jxl_tiles.width);
});

/** Копія файлу з іншим значенням тегу TIFF (SHORT чи LONG, одне значення; файл little-endian). */
function withTag(buf: ArrayBuffer, tag: number, value: number): ArrayBuffer {
  const out = buf.slice(0), b = new Uint8Array(out), dv = new DataView(out);
  let hits = 0;
  for (let i = 0; i + 12 <= b.length; i += 2) {
    if (dv.getUint16(i, true) !== tag || dv.getUint32(i + 4, true) !== 1) continue;
    const type = dv.getUint16(i + 2, true);
    if (type === 3) dv.setUint16(i + 8, value, true);
    else if (type === 4) dv.setUint32(i + 8, value, true);
    else continue;
    hits++;
  }
  assert.ok(hits > 0, `тег ${tag} не знайдено`);
  return out;
}

test("підроблений DNG не змушує виділяти гігабайти: межі плитки, deflate і lossless JPEG", async () => {
  const deflate = file("dng/deflate_tiles.dng");
  // Плитка, що «вміщує» менше, ніж розпаковується з неї: розпакування зупиняється на межі плитки
  await assert.rejects(loadImage(withTag(withTag(deflate, 322, 8), 323, 8), "x.dng", "", false, jxl),
    /розпаковується в більше даних/);
  // Плитка на порядки більша за кадр
  await assert.rejects(loadImage(withTag(deflate, 322, 65535), "x.dng", "", false, jxl), /плитка 65535×\d+ більша за кадр/);
  // JPEG, що обіцяє більше відліків, ніж уміщує плитка, відхиляється до виділення пам'яті
  const ljp = new Uint8Array(file("dng/restart.ljp"));
  assert.throws(() => decodeLjpeg(ljp, 10), /більше, ніж уміщує плитка/);
  assert.doesNotThrow(() => decodeLjpeg(ljp, expected["restart.ljp"].width * expected["restart.ljp"].height * 4));
});
