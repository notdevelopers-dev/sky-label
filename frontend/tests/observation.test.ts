// Двійник tests/test_observation.py сервера.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Result } from "../src/api";
import type { ImageMeta } from "../src/engine/ingest";
import { observationWarnings, reobserve, resolveLocation } from "../src/engine/pipeline";

const meta = (gps?: [number, number, number]): ImageMeta => ({
  time_utc: null, local_time_without_offset: null, exposure_s: null, focal_length_mm: null, focal_length_35mm: null,
  iso: null, make: null, model: null, gps_lat: gps?.[0] ?? null, gps_lon: gps?.[1] ?? null, gps_elevation_m: gps?.[2] ?? null,
});

test("пріоритет місця: форма → EXIF → звичне місце → за замовчуванням", () => {
  assert.equal(resolveLocation({ lat: 1, lon: 2, fallback_lat: 5, fallback_lon: 6 }, meta([3, 4, 10])).source, "user");
  const fallback = { fallback_lat: 5, fallback_lon: 6, fallback_elevation_m: 70 };
  assert.equal(resolveLocation(fallback, meta([3, 4, 10])).source, "exif");
  assert.deepEqual(resolveLocation(fallback, meta()), { lat: 5, lon: 6, elevation_m: 70, source: "fallback" });
  const d = resolveLocation({}, meta());
  assert.deepEqual([d.lat, d.elevation_m, d.source], [49.8397, 300, "default"]);
});

const obs = (time: string | null, source: string, local: string | null = null) =>
  ({ time_utc: time, location: { lat: 1, lon: 2, elevation_m: 0, source }, camera: { local_time_without_offset: local } }) as unknown as Result["observation"];

test("попередження про час і місце", () => {
  const t = "2025-04-19T00:00:00+00:00";
  assert.deepEqual(observationWarnings(obs(t, "user")), []);
  assert.ok(observationWarnings(obs(t, "default"))[0].startsWith("Місце зйомки невідоме"));
  assert.ok(observationWarnings(obs(null, "default"))[0].startsWith("Час зйомки невідомий"));
  assert.ok(observationWarnings(obs(null, "exif", "2025-04-19T21:54:31"))[0].includes("без часового поясу"));
  const w = observationWarnings(obs("2060-01-01T00:00:00+00:00", "default"));
  assert.ok(w.length === 1 && w[0].includes("поза межами ефемериди"), JSON.stringify(w));
});

test("reobserve потребує розв'язаного кадру", () => {
  assert.throws(() => reobserve({ solved: false } as Result, { lat: 1, lon: 2 }));
});
