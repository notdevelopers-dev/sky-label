// Пошук зір на синтетичному кадрі з відомими центрами: точність, відкидання ліній, гарячих
// пікселів і кольорових точок, однаковий результат із gray і з RGBA.
import assert from "node:assert/strict";
import { test } from "node:test";
import { detect } from "../src/engine/detect";
import { rng } from "../src/engine/linalg";
import { normal } from "./helpers";

const w = 480, h = 360;
type Star = { x: number; y: number; amp: number };

function render(stars: Star[], extra?: (img: Float32Array) => void) {
  const img = new Float32Array(w * h);
  const g = normal(7);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) img[y * w + x] = 0.08 + 0.05 * (x / w) + g(0.004);
  for (const s of stars)
    for (let y = Math.floor(s.y) - 8; y <= Math.floor(s.y) + 8; y++)
      for (let x = Math.floor(s.x) - 8; x <= Math.floor(s.x) + 8; x++)
        img[y * w + x] += s.amp * Math.exp(-((x - s.x) ** 2 + (y - s.y) ** 2) / (2 * 1.4 ** 2));
  extra?.(img);
  return img;
}

function stars(n: number): Star[] {
  const u = rng(11), out: Star[] = [];
  while (out.length < n) {
    const s = { x: 20 + u() * (w - 40), y: 20 + u() * (h - 40), amp: 0.06 + u() * 0.5 };
    if (out.every((o) => Math.hypot(o.x - s.x, o.y - s.y) > 24)) out.push(s);
  }
  return out;
}

/** Найближча знахідка до кожної зорі: відстань у пікселях. */
const errors = (truth: Star[], dets: ReturnType<typeof detect>) =>
  truth.map((s) => Math.min(...dets.map(([x, y]) => Math.hypot(x - s.x, y - s.y))));

test("знаходить усі зорі з точністю до частки пікселя, найяскравіші — першими", () => {
  const truth = stars(30);
  const dets = detect(render(truth), w, h);
  assert.equal(dets.length, 30);
  const err = errors(truth, dets);
  assert.ok(Math.max(...err) < 0.1, `найгірше ${Math.max(...err).toFixed(3)} px`);
  for (let i = 1; i < dets.length; i++) assert.ok(dets[i - 1][2] >= dets[i][2], "відсортовано за потоком");
});

test("відкидає слід супутника і гарячий піксель, а зорю поруч лишає", () => {
  const truth = stars(10);
  const img = render(truth, (im) => {
    for (let t = 0; t < 60; t++) im[(300 + Math.round(t * 0.3)) * w + 60 + t] += 0.4; // слід
    im[50 * w + 400] += 0.3; // гарячий піксель (не найяскравіший: найяскравіший вважається насиченим)
  });
  const dets = detect(img, w, h);
  const onTrail = dets.filter(([x, y]) => x > 55 && x < 125 && y > 295 && y < 322);
  // Відома межа (і в stars.py так само): на кінці сліду вікно 17×17 бачить лише пів лінії,
  // видовженість ~2,3 < 3, тож кінець може дати одну хибну «зорю». Середина сліду — ніколи.
  assert.ok(onTrail.length <= 2, `${onTrail.length} точок на сліді`);
  assert.ok(onTrail.every(([x]) => x < 68 || x > 110), "середина сліду не має давати зір");
  assert.ok(!dets.some(([x, y]) => Math.hypot(x - 400, y - 50) < 3), "гарячий піксель");
  assert.ok(Math.max(...errors(truth, dets)) < 0.1);
});

function toRgba(gray: Float32Array, tint?: (i: number) => [number, number, number] | null) {
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < gray.length; i++) {
    const v = Math.round(Math.min(1, gray[i]) * 255);
    const t = tint?.(i);
    [rgba[4 * i], rgba[4 * i + 1], rgba[4 * i + 2]] = t ?? [v, v, v];
    rgba[4 * i + 3] = 255;
  }
  return rgba;
}

test("з RGBA без gray — той самий результат, що з gray = (R+G+B)/765", () => {
  const rgba = toRgba(render(stars(30)));
  const gray = new Float32Array(w * h);
  for (let i = 0; i < gray.length; i++) gray[i] = (rgba[4 * i] + rgba[4 * i + 1] + rgba[4 * i + 2]) / 765;
  assert.deepEqual(detect(null, w, h, rgba), detect(gray, w, h, rgba));
});

test("насичено кольорова точка (вогник, підпис) відкидається лише з RGBA", () => {
  const truth = stars(10);
  const red = truth[0];
  const img = render(truth);
  const rgba = toRgba(img, (i) => {
    const x = i % w, y = Math.floor(i / w);
    if (Math.hypot(x - red.x, y - red.y) > 4) return null;
    const v = Math.round(Math.min(1, img[i]) * 255);
    return [Math.min(255, v * 3), Math.round(v * 0.1), Math.round(v * 0.1)];
  });
  const near = (d: ReturnType<typeof detect>) => d.some(([x, y]) => Math.hypot(x - red.x, y - red.y) < 1);
  assert.ok(near(detect(img, w, h)), "без кольору — зоря");
  assert.ok(!near(detect(null, w, h, rgba)), "червона точка — не зоря");
});

test("порожній кадр і кадр без шуму не падають", () => {
  assert.deepEqual(detect(new Float32Array(w * h), w, h), []);
  assert.throws(() => detect(null, w, h, null), /gray або rgba/);
});
