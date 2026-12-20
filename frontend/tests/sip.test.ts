import assert from "node:assert/strict";
import { test } from "node:test";
import { rng } from "../src/engine/linalg";
import { degnomonic, gnomonic, SipWcs } from "../src/engine/sip";
import { arcsec, H, makeWcs, W } from "./helpers";

test("гномонічна проєкція оборотна, зокрема біля полюса й на межі RA 0/360", () => {
  const u = rng(3);
  for (const [ra0, dec0] of [[80, 20], [359.9, 89.5], [0.05, -60], [180, 0]]) {
    for (let i = 0; i < 200; i++) {
      const xi = (u() - 0.5) * 60, eta = (u() - 0.5) * 60;
      const [ra, dec] = degnomonic(xi, eta, ra0, dec0);
      assert.ok(ra >= 0 && ra < 360);
      const [x2, e2] = gnomonic(ra, dec, ra0, dec0);
      assert.ok(Math.abs(x2 - xi) < 1e-9 && Math.abs(e2 - eta) < 1e-9, `${ra0},${dec0}: ${xi},${eta} → ${x2},${e2}`);
    }
  }
  assert.ok(Number.isNaN(gnomonic(260, -20, 80, 20)[0]), "точка за 90° від дотику — NaN");
});

test("worldToPix обертає pixToWorld усередині кадру (як test_world2pix_roundtrip_inside_frame)", () => {
  const w = makeWcs({ 2: -2e-9 });
  const u = rng(0);
  for (let i = 0; i < 200; i++) {
    const x = u() * W, y = u() * H;
    const [px, py] = w.worldToPix(...w.pixToWorld(x, y));
    assert.ok(Math.hypot(px - x, py - y) < 0.01, `${x},${y} → ${px},${py}`);
  }
});

test("сильна дисторсія: не кидає винятків, а кожна прийнята точка точна до 0,5 px", () => {
  // На відміну від astropy (test_world2pix_marks_divergent_points_instead_of_raising), метод Ньютона
  // тут сходиться й там, де ітерації astropy розбігаються. Відповідь однаково перевіряється прямим ходом.
  const w = makeWcs({ 2: 1e-7 });
  let ok = 0;
  for (let i = 0; i < 400; i++) {
    const ra = 80 - 60 + (120 * i) / 399, dec = Math.max(-89, Math.min(89, 20 - 50 + (100 * i) / 399));
    const [px, py] = w.worldToPix(ra, dec);
    if (!Number.isFinite(px)) continue;
    ok++;
    const [r2, d2] = w.pixToWorld(px, py);
    assert.ok(arcsec(r2, d2, ra, dec) / 3600 / w.pixelScaleDeg() < 0.5);
  }
  assert.ok(ok > 0);
  assert.ok(Number.isNaN(w.worldToPix(260, -20)[0]), "інший бік неба");
});

test("центр кадру — CRVAL, і біля полюса теж", () => {
  const [ra, dec] = makeWcs({}, [359.9, 89.5]).pixToWorld(W / 2, H / 2);
  assert.ok(Math.abs(ra - 359.9) < 1e-9 && Math.abs(dec - 89.5) < 1e-9);
});

test("заголовок FITS: CD і SIP туди й назад, CRPIX від 1", () => {
  const w = makeWcs({ 2: -2e-9, 4: 1e-16 });
  const h = w.toHeader();
  assert.equal(h.CRPIX1, W / 2 + 1);
  assert.equal(h.CTYPE1, "RA---TAN-SIP");
  assert.equal(h.A_ORDER, 5);
  const w2 = SipWcs.fromHeader(h);
  for (const [x, y] of [[100, 200], [0, 0], [W - 1, H - 1]]) {
    const [r1, d1] = w.pixToWorld(x, y), [r2, d2] = w2.pixToWorld(x, y);
    assert.ok(arcsec(r1, d1, r2, d2) < 1e-6);
  }
});

test("заголовок з PC і CDELT замість CD (як пише astrometry.net)", () => {
  const w = SipWcs.fromHeader({ CRPIX1: 101, CRPIX2: 51, CRVAL1: 10, CRVAL2: 40, CDELT1: -0.01, CDELT2: 0.01, PC1_1: 1, PC2_2: 1 });
  assert.deepEqual(w.crpix, [100, 50]);
  assert.deepEqual(w.cd.map((v) => v + 0), [-0.01, 0, 0, 0.01]); // + 0 перетворює −0 на 0
  assert.ok(Math.abs(w.pixelScaleDeg() - 0.01) < 1e-12);
});
