// Повна обробка одного фото TS-рушієм у Node — для scripts/check_parity.py.
// Пікселі декодує Python (PIL, ті самі, що бачить сервер) і передає сирим RGB; EXIF читає exifr з оригіналу.
//   npx tsx scripts/process-file.mts job.json out.json
//   job.json: { "file": "фото.jpg", "rgb": "кадр.rgb", "W": 4000, "H": 3000, "params": { … як у формі } }
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DataFiles, loadCatalog } from "../src/engine/catalog.ts";
import { readMeta } from "../src/engine/ingest.ts";
import { parseParams } from "../src/engine/params.ts";
import { processImage } from "../src/engine/pipeline.ts";
import { Tetra3 } from "../src/engine/tetra3.ts";

const root = fileURLToPath(new URL("../static-public/", import.meta.url));
globalThis.fetch = (async (u: string) => new Response(readFileSync(u.split("?")[0]))) as typeof fetch;

const job = JSON.parse(readFileSync(process.argv[2], "utf8"));
const files = await DataFiles.open(root + "data/");
const { catalog, lines } = await loadCatalog(files);
const tetra3 = await Tetra3.load(fileURLToPath(new URL("../src/engine/tetra3.wasm", import.meta.url)),
  () => files.fetch("tetra3.db"), files.tetra3Version);

const orig = readFileSync(job.file);
const meta = await readMeta(orig.buffer.slice(orig.byteOffset, orig.byteOffset + orig.byteLength));
const rgb = readFileSync(job.rgb);
const n = job.W * job.H;
const rgba = new Uint8ClampedArray(n * 4);
for (let i = 0; i < n; i++) {
  rgba[4 * i] = rgb[3 * i];
  rgba[4 * i + 1] = rgb[3 * i + 1];
  rgba[4 * i + 2] = rgb[3 * i + 2];
  rgba[4 * i + 3] = 255;
}
const fields = Object.fromEntries(Object.entries(job.params ?? {}).map(([k, v]) => [k, String(v)]));
const result = processImage({ catalog, lines, tetra3, fovRange: files.tetra3Fov }, { gray: null, rgba, width: job.W, height: job.H, kind: "raster", meta },
  parseParams(fields));
writeFileSync(process.argv[3], JSON.stringify(result));
