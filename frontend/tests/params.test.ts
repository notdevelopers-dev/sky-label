// Двійник tests/test_server_params.py: ті самі поля, ті самі тексти помилок.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseParams } from "../src/engine/params";

test("час переводиться в UTC у форматі Python isoformat", () => {
  assert.deepEqual(parseParams({ time: "2025-04-19T21:54:31+03:00" }), { time: "2025-04-19T18:54:31+00:00" });
  assert.deepEqual(parseParams({ time: "2025-04-19T18:54:31Z" }), { time: "2025-04-19T18:54:31+00:00" });
});

for (const [fields, message] of [
  [{ time: "2025-04-19T21:54:31" }, "часовий пояс"],
  [{ time: "вчора" }, "ISO 8601"],
  [{ lat: "50" }, "разом"],
  [{ lat: "91", lon: "0" }, "межах"],
  [{ lat: "x", lon: "0" }, "число"],
  [{ fov_deg: "0" }, "1…180"],
  [{ fallback_lon: "30" }, "разом"],
] as [Record<string, string>, string][])
  test(`помилка для ${JSON.stringify(fields)}`, () => {
    assert.throws(() => parseParams(fields), (e: Error) => e.message.includes(message));
  });

test("звичне місце", () => {
  assert.deepEqual(parseParams({ fallback_lat: "48.9", fallback_lon: "24.7", fallback_elevation_m: "250" }),
    { fallback_lat: 48.9, fallback_lon: 24.7, fallback_elevation_m: 250 });
});

test("кома як десятковий роздільник і порожні поля", () => {
  assert.deepEqual(parseParams({ lat: "49,84", lon: " 24,03 ", elevation_m: "" }), { lat: 49.84, lon: 24.03 });
});
