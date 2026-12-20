// Небесна механіка TS (astronomy-engine) проти сервера (skyfield + JPL de421): еталон у fixtures/sky.json,
// його пише fixtures/make_fixtures.py. Допуски — виміряна різниця двох ефемерид із запасом.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { SipWcs } from "../src/engine/sip";
import { bodies, horizontal, refract, starAltaz } from "../src/engine/sky";
import { arcsec } from "./helpers";

const ref = JSON.parse(readFileSync(new URL("./fixtures/sky.json", import.meta.url), "utf8"));
const { W, H } = ref;
const tan = (crval: [number, number], scale: number) => new SipWcs([W / 2, H / 2], crval, [-scale, 0, 0, scale]);
const place = ([lat, lon, elevation_m]: number[]) => ({ lat, lon, elevation_m });

test("тіла Сонячної системи: положення, висота, азимут, блиск — як de421", () => {
  for (const c of ref.bodies) {
    const want = c.body;
    const got = bodies(tan(c.crval, c.scale), W, H, new Date(c.time), place(c.place), []).find((b) => b.name === want.name);
    assert.ok(got, `${want.name} ${c.time}: немає в кадрі`);
    const at = `${want.name} ${c.time} ${c.place}`;
    const lim = want.name === "Moon" ? 25 : 20; // ″: Місяць — найбільша різниця ефемерид
    assert.ok(arcsec(got.ra_deg, got.dec_deg, want.ra_deg, want.dec_deg) < lim, `${at}: положення`);
    assert.ok(Math.hypot(got.x - want.x, got.y - want.y) < lim / 36 + 0.02, `${at}: пікселі`);
    assert.ok(Math.abs(got.alt_deg - want.alt_deg) * 3600 < lim + 5, `${at}: висота ${got.alt_deg} ≠ ${want.alt_deg}`);
    if (want.alt_deg > -1) // рефракція під горизонтом не має сенсу й рахується по-різному
      assert.ok(Math.abs(got.alt_refracted_deg - want.alt_refracted_deg) * 3600 < 60, `${at}: висота з рефракцією`);
    if (Math.abs(want.alt_deg) < 85)
      assert.ok(Math.abs(((got.az_deg - want.az_deg + 540) % 360) - 180) * Math.cos((want.alt_deg * Math.PI) / 180) * 3600 < lim + 5, `${at}: азимут`);
    if (want.mag !== null) assert.ok(got.mag !== null && Math.abs(got.mag - want.mag) < 0.2, `${at}: блиск ${got.mag} ≠ ${want.mag}`);
    assert.ok(Math.abs(got.distance_au - want.distance_au) / want.distance_au < 1e-4, `${at}: відстань`);
  }
});

test("висота й азимут зір — як на сервері (до ~30″: без річної аберації)", () => {
  for (const c of ref.stars) {
    const got = starAltaz(c.ra, c.dec, new Date(c.time), place(c.place));
    got.forEach(([alt, altR, az], i) => {
      const at = `${c.time} ${c.place} #${i}`;
      assert.ok(Math.abs(alt - c.alt[i]) * 3600 < 30, `${at}: висота`);
      if (c.alt[i] > 0) assert.ok(Math.abs(altR - c.alt_refracted[i]) * 3600 < 60, `${at}: з рефракцією`);
      if (Math.abs(c.alt[i]) < 85)
        assert.ok(Math.abs(((az - c.az[i] + 540) % 360) - 180) * Math.cos((c.alt[i] * Math.PI) / 180) * 3600 < 30, `${at}: азимут`);
    });
  }
});

test("сітка висоти й азимута, центр і зеніт — як на сервері", () => {
  for (const c of ref.horizontal) {
    const want = c.result;
    const got = horizontal(tan(c.crval, c.scale), W, H, new Date(c.time), place(c.place));
    const at = `центр ${c.crval}`;
    assert.ok(Math.abs(got.center.alt_deg - want.center.alt_deg) < 0.01, `${at}: висота центру`);
    const cosAlt = Math.cos((want.center.alt_deg * Math.PI) / 180); // азимут біля зеніту — нестійкий
    assert.ok(Math.abs(got.center.az_deg - want.center.az_deg) * cosAlt < 0.01, `${at}: азимут центру`);
    assert.ok(Math.abs(got.alt_range_deg[0] - want.alt_range_deg[0]) < 0.02 && Math.abs(got.alt_range_deg[1] - want.alt_range_deg[1]) < 0.02, `${at}: діапазон`);
    if (want.zenith_direction_deg === null) assert.equal(got.zenith_direction_deg, null, `${at}: зеніт`);
    // Напрямок на зеніт береться за точкою лише за 1° від центру, тож ~18″ різниці (у Python
    // obs.from_altaz не враховує аберацію, а star_altaz — враховує) дають до ~0,3° кута
    else assert.ok(Math.abs(got.zenith_direction_deg! - want.zenith_direction_deg) < 0.3, `${at}: напрямок на зеніт`);
    const key = (g: { kind: string; value: number }) => `${g.kind}${g.value}`;
    assert.deepEqual(got.grid.map(key), want.grid.map(key), `${at}: лінії сітки`);
    // Кожна точка лінії сервера — не далі 1 px від лінії TS (1 px = 72″ при масштабі 0,02°)
    want.grid.forEach((g: { lines: [number, number][][] }, i: number) => {
      const pts = got.grid[i].lines.flat();
      for (const [x, y] of g.lines.flat()) {
        const d = Math.min(...pts.map(([px, py]) => Math.hypot(px - x, py - y)));
        assert.ok(d < 1, `${at} ${key(want.grid[i])}: точка ${x},${y} за ${d.toFixed(2)} px`);
      }
    });
  }
});

test("рефракція — як skyfield.earthlib.refract (10 °C, 1010 мбар), під горизонтом нуль", () => {
  // Значення порахував skyfield 1.x
  const ref: [number, number][] = [[-30, -30], [-1.5, -1.5], [-1, -0.3454003356405495], [-0.5, 0.06123741935336713],
    [0, 0.4819388815393739], [0.5, 0.9162549710015013], [2, 2.2823165735369657], [10, 10.089051704734514],
    [45, 45.01655986083187], [80, 80.0029099409769], [89.95, 89.95]];
  for (const [alt, want] of ref) assert.ok(Math.abs(refract(alt) - want) < 1e-9, `${alt}° → ${refract(alt)} замість ${want}`);
});
