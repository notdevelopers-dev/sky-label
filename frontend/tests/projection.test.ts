import assert from "node:assert/strict";
import { test } from "node:test";
import { clipPolyline, nearFieldTest, positionAngle, separation, starsInFrame } from "../src/engine/projection";
import { H, makeWcs, W } from "./helpers";

test("near field відкидає інший бік неба", () => {
  const near = nearFieldTest(makeWcs(), W, H);
  assert.deepEqual([near(80, 20), near(260, -20)], [true, false]);
});

test("starsInFrame повертає лише точки всередині кадру", () => {
  const w = makeWcs();
  const pts = [[10, 10], [W / 2, H / 2], [W + 50, 10]].map(([x, y]) => w.pixToWorld(x, y));
  const r = starsInFrame(w, W, H, pts.map((p) => p[0]), pts.map((p) => p[1]));
  assert.deepEqual(r.idx, [0, 1]);
  assert.ok(Math.abs(r.xs[1] - W / 2) < 1e-6 && Math.abs(r.ys[1] - H / 2) < 1e-6);
});

test("clipPolyline розбиває ламану на краях кадру (як test_clip_polyline_splits_at_frame_edges)", () => {
  const xs = [10, 20, -5, -6, 30, 40, NaN, 50], ys = new Array(8).fill(10);
  assert.deepEqual(clipPolyline(xs, ys, W, H), [[[10, 10], [20, 10]], [[30, 10], [40, 10]]]);
});

test("кутова відстань: точна для малих кутів і через межу RA 0/360", () => {
  assert.ok(Math.abs(separation(0, 0, 90, 0) - 90) < 1e-12);
  assert.ok(Math.abs(separation(359.99, 0, 0.01, 0) - 0.02) < 1e-12);
  assert.ok(Math.abs(separation(10, 20, 10, 20 + 1e-6) - 1e-6) < 1e-15, "acos тут втрачав би точність");
  assert.ok(Math.abs(separation(0, 89.9, 180, 89.9) - 0.2) < 1e-9, "через полюс");
});

test("позиційний кут: північ 0°, схід 90°", () => {
  assert.ok(Math.abs(positionAngle(10, 20, 10, 21)) < 1e-9);
  assert.ok(Math.abs(positionAngle(10, 0, 11, 0) - 90) < 1e-9);
});
