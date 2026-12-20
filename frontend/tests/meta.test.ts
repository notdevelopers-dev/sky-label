// EXIF: TS (exifr) має читати те саме, що сервер (exifread) — еталон у fixtures/exif.json.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { readMeta } from "../src/engine/ingest";

const dir = new URL("./fixtures/", import.meta.url);
const expected = JSON.parse(readFileSync(new URL("exif.json", dir), "utf8")) as Record<string, Record<string, unknown>>;

for (const [name, want] of Object.entries(expected))
  test(`EXIF ${name} — як на сервері`, async () => {
    const b = readFileSync(new URL(name, dir));
    const got = (await readMeta(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))) as unknown as Record<string, unknown>;
    for (const [k, v] of Object.entries(want)) {
      if (typeof v === "number") assert.ok(typeof got[k] === "number" && Math.abs((got[k] as number) - v) < 1e-9, `${k}: ${got[k]} ≠ ${v}`);
      else assert.equal(got[k], v, k);
    }
  });

test("зламаний файл — порожні метадані, без винятку", async () => {
  const m = await readMeta(new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, 40, 0x45, 0x78, 0x69, 0x66, 0, 0, 1, 2, 3]).buffer);
  assert.equal(m.time_utc, null);
  assert.equal(m.gps_lat, null);
});
