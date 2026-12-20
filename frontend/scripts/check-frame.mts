// Один синтетичний кадр через TS-рушій статичної версії: пошук зір → tetra3 (WASM) → уточнення.
// Запускає scripts/check_accuracy_web.py (там кадр, «правда» й пороги); тут лише розв'язок і похибка.
//   npx tsx scripts/check-frame.mts job.json out.json
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DataFiles, loadCatalog } from "../src/engine/catalog.ts";
import { detect } from "../src/engine/detect.ts";
import { separation } from "../src/engine/projection.ts";
import { describe, refine } from "../src/engine/refine.ts";
import { solveTetra3, Tetra3 } from "../src/engine/tetra3.ts";

const root = fileURLToPath(new URL("../static-public/", import.meta.url));
// fetch у Node не читає локальні файли: рушій отримує їх так само, як у браузері з сервера
globalThis.fetch = (async (u: string) => new Response(readFileSync(u.split("?")[0]))) as typeof fetch;

const job = JSON.parse(readFileSync(process.argv[2], "utf8"));
const files = await DataFiles.open(root + "data/");
const { catalog } = await loadCatalog(files);
const t3 = await Tetra3.load(fileURLToPath(new URL("../src/engine/tetra3.wasm", import.meta.url)), () => files.fetch("tetra3.db"), files.tetra3Version);
const raw = readFileSync(job.image);
const gray = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);

const t0 = performance.now();
const dets = detect(gray, job.W, job.H, null);
const init = solveTetra3(t3, dets, job.W, job.H, job.hint, files.tetra3Fov);
const sol = init ? refine(init, dets, catalog, job.epoch, job.W, job.H) : null;
const seconds = (performance.now() - t0) / 1000;
let out: Record<string, unknown> = { solved: !!sol, seconds };
if (sol) {
  // Похибка на сітці точок усього кадру: розв'язок проти «правди», у пікселях
  const err = job.grid.map(([x, y, ra, dec]: number[]) => separation(...sol.wcs.pixToWorld(x, y), ra, dec) / job.scale);
  out = { ...out, err, model: describe(sol, job.W, job.H).distortion.model };
}
writeFileSync(process.argv[3], JSON.stringify(out));
