// Розмір полотна для PNG-експорту: великі кадри зменшуються до меж браузера.
import assert from "node:assert/strict";
import { test } from "node:test";
import { exportScale } from "../src/exportPng";

test("звичайний кадр експортується без зменшення", () => {
  assert.equal(exportScale(4000, 3000), 1);
  assert.equal(exportScale(4096, 4096), 1);
});

test("200-мегапіксельний кадр зменшується до ~16,7 Мп", () => {
  const k = exportScale(16320, 12240);
  assert.ok(k < 1);
  assert.ok(Math.floor(16320 * k) * Math.floor(12240 * k) <= 16_777_216);
  assert.ok(16320 * k * 12240 * k > 16_000_000);
});

test("дуже довга панорама обмежується стороною 16384", () => {
  const k = exportScale(40000, 2000);
  assert.ok(40000 * k <= 16384);
});
