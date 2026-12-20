// Бюджет розміру збірок і перевірка, що серверна збірка не тягне рушій статичної версії.
// Запуск після `npm run build` і `npm run build:static`:  node scripts/check-bundle.mjs
// Межі — gzip, з запасом ~25 % над станом на грудень 2026; перевищення — привід подивитися, що додалося.
import { readdirSync, readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

const KB = 1024;
const BUDGET = {
  // головний потік: те, що потрібне до першого показу сторінки
  main: 40 * KB,
  css: 12 * KB,
  // Web Worker статичної версії: конвеєр, exifr, astronomy-engine
  worker: 90 * KB,
  wasm: 140 * KB,
  // декодер JPEG XL (jxl-oxide): вантажиться лише тоді, коли відкрили DNG з такими плитками
  jxl: 700 * KB,
};

const gz = (path) => gzipSync(readFileSync(path), { level: 9 }).length;
const list = (dir) => readdirSync(dir).map((f) => ({ name: f, size: gz(`${dir}/${f}`) }));
let failed = 0;
const check = (what, size, limit) => {
  const ok = size <= limit;
  failed += !ok;
  console.log(`${ok ? "✓" : "✗"} ${what}: ${(size / KB).toFixed(1)} КБ gzip (межа ${limit / KB} КБ)`);
};
const sum = (files, re) => files.filter((f) => re.test(f.name)).reduce((s, f) => s + f.size, 0);

const server = list("dist/assets");
const engine = server.filter((f) => /worker|tetra3|local|\.wasm$/.test(f.name));
if (engine.length) {
  failed++;
  console.log(`✗ серверна збірка містить рушій статичної версії: ${engine.map((f) => f.name).join(", ")}`);
} else console.log("✓ серверна збірка без рушія статичної версії");
check("сервер: JS", sum(server, /\.js$/), BUDGET.main);
check("сервер: CSS", sum(server, /\.css$/), BUDGET.css);

const stat = list("dist-static/assets");
check("статична: JS головного потоку", sum(stat, /^(?!worker).*\.js$/), BUDGET.main);
check("статична: CSS", sum(stat, /\.css$/), BUDGET.css);
check("статична: worker", sum(stat, /^worker.*\.js$/), BUDGET.worker);
check("статична: tetra3.wasm", sum(stat, /^tetra3.*\.wasm$/), BUDGET.wasm);
check("статична: jxl.wasm (лише для DNG)", sum(stat, /^jxl.*\.wasm$/), BUDGET.jxl);
if (stat.some((f) => /\.wasm$/.test(f.name) && !/^(tetra3|jxl)/.test(f.name))) {
  failed++;
  console.log("✗ невідомий .wasm у збірці: додайте йому межу");
}
// exifr і конвеєр мають бути лише у worker (див. CLAUDE.md: імпорти рушія з головного потоку)
for (const f of stat.filter((f) => /\.js$/.test(f.name) && !f.name.startsWith("worker"))) {
  const src = readFileSync(`dist-static/assets/${f.name}`, "utf8");
  if (/Rotation_EQJ_HOR|DateTimeOriginal/.test(src)) {
    failed++;
    console.log(`✗ ${f.name}: у головний потік потрапив код рушія (astronomy-engine чи exifr)`);
  }
}
process.exit(failed ? 1 : 0);
