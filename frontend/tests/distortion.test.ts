// Двійник tests/test_distortion.py сервера: ті самі випадки, ті самі пороги.
import assert from "node:assert/strict";
import { test } from "node:test";
import { choose, cvFolds, describeModel, feasible, fit, MODELS, modelKey, residualsPx } from "../src/engine/distortion";
import { arcsec, H, makeWcs, sample, W } from "./helpers";

const WAVY = { 2: 3e-10, 4: -1e-16 };

test("радіальна модель точно відновлює хвилясту дисторсію, і TAN-SIP дає те саме", () => {
  const truth = makeWcs(WAVY);
  const { x, y, ra, dec } = sample(truth);
  const f = fit(x, y, ra, dec, W, H, 80.1, 19.9, [3, [4, 6]]);
  assert.ok(Math.max(...residualsPx(f, x, y, ra, dec)) < 1e-3);
  const w = f.toWcs();
  let worst = 0;
  for (let i = 0; i < 9; i++)
    for (let j = 0; j < 7; j++) {
      const gx = ((W - 1) * i) / 8, gy = ((H - 1) * j) / 6;
      worst = Math.max(worst, arcsec(...w.pixToWorld(gx, gy), ...truth.pixToWorld(gx, gy)));
    }
  assert.ok(worst / 3600 / 0.02 < 1e-3, `${worst}″`);
});

test("кубічний поліном не встигає за хвилястою дисторсією", () => {
  const { x, y, ra, dec } = sample(makeWcs(WAVY));
  const f = fit(x, y, ra, dec, W, H, 80, 20, [3, []]);
  assert.ok(Math.max(...residualsPx(f, x, y, ra, dec)) > 0.5);
});

test("без дисторсії вибір — простий TAN, і оцінено всі моделі", () => {
  const { x, y, ra, dec } = sample(makeWcs(), 0, 400, 0.3);
  const { model, scores } = choose(x, y, ra, dec, W, H, 80, 20);
  assert.deepEqual(model, [1, []]);
  assert.deepEqual(new Set(scores.keys()), new Set(MODELS.map(modelKey)));
});

test("для хвилястої дисторсії вибір бере радіальні члени", () => {
  const { x, y, ra, dec } = sample(makeWcs(WAVY), 0, 400, 0.3);
  assert.ok(choose(x, y, ra, dec, W, H, 80, 20).model[1].length > 0);
});

test("мало зір — менше моделей", () => {
  assert.deepEqual(feasible(20), [[1, []]]);
  assert.ok(feasible(40).some((m) => modelKey(m) === "2|"));
  assert.ok(!feasible(60).some((m) => modelKey(m) === "5|"));
});

test("опис моделі", () => {
  assert.equal(describeModel([1, []]), "без дисторсії (TAN)");
  assert.equal(describeModel([3, [4, 6]]), "поліном 3-го степеня + радіальні r⁴, r⁶");
});

test("поділ на частини для перехресної перевірки збігається з Python (cv_folds)", () => {
  assert.deepEqual(cvFolds(7), [0, 1, 1, 0, 2, 3, 4]);
  assert.deepEqual(cvFolds(23), [1, 1, 4, 2, 0, 2, 2, 1, 3, 2, 1, 1, 0, 2, 3, 0, 0, 0, 3, 4, 4, 3, 4]);
});
