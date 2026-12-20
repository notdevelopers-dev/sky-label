// Текст licenses.txt, який vite.config.js кладе в обидві збірки: дані (licenses/data.txt),
// код SkyLabel (LICENSE), бібліотеки JavaScript, що йдуть у браузер (усі не-dev пакети з
// package-lock.json, з текстом ліцензії з самого пакета), і — у статичній збірці — код Rust
// у tetra3.wasm і jxl.wasm (src/engine/*.licenses.txt, генерує wasm/licenses.py).
// Збірка падає, якщо в пакета немає файлу ліцензії і його тексту в licenses/npm/.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const FRONTEND = fileURLToPath(new URL("..", import.meta.url));
const read = (...p) => readFileSync(join(FRONTEND, ...p), "utf8").trim();

/** Пакети, що йдуть у браузер: не-dev записи package-lock.json (разом із транзитивними). */
function runtimePackages() {
  const lock = JSON.parse(read("package-lock.json"));
  return Object.entries(lock.packages)
    .filter(([path, p]) => path.startsWith("node_modules/") && !p.dev)
    .map(([path]) => path)
    .sort();
}

function packageNotice(path) {
  const pkg = JSON.parse(read(path, "package.json"));
  let texts = readdirSync(join(FRONTEND, path))
    .filter((f) => /^(licen[cs]e|copying|notice)/i.test(f))
    .sort()
    .map((f) => [f, read(path, f)]);
  // Пакет без файлу ліцензії (astronomy-engine тримає її лише в коментарі, який мінімізація
  // викидає): текст із репозиторію автора на тій самій версії — licenses/npm/<пакет>.txt
  const own = join(FRONTEND, "licenses", "npm", `${pkg.name}.txt`);
  if (!texts.length && existsSync(own)) texts = [[`LICENSE (${pkg.name} ${pkg.version}, з репозиторію автора)`, read("licenses", "npm", `${pkg.name}.txt`)]];
  if (!texts.length) throw new Error(`${pkg.name}: у пакеті немає файлу ліцензії — додайте його текст у licenses/npm/${pkg.name}.txt`);
  const author = typeof pkg.author === "string" ? pkg.author : pkg.author?.name;
  const link = pkg.homepage || (typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url) || "";
  return [
    `== ${pkg.name} ${pkg.version} ==`,
    `Ліцензія: ${pkg.license ?? "—"}${link ? ` — ${link.replace(/^git\+/, "")}` : ""}`,
    `Автор: ${author ?? "—"}`,
    "",
    ...texts.flatMap(([name, text]) => [`--- ${name} ---`, text, ""]),
  ].join("\n");
}

export function licensesText({ wasm }) {
  const parts = [
    "SkyLabel — ліцензії й джерела",
    "",
    "Код SkyLabel — MIT. Дані й бібліотеки сторонніх авторів — під їхніми ліцензіями, нижче.",
    "Ніхто з них не пов'язаний із SkyLabel і не схвалював його.",
    "",
    "",
    read("licenses", "data.txt"),
    "",
    "",
    "КОД SKYLABEL",
    "============",
    "",
    readFileSync(join(FRONTEND, "..", "LICENSE"), "utf8").trim(),
    "",
    "",
    "БІБЛІОТЕКИ JAVASCRIPT",
    "=====================",
    "",
    ...runtimePackages().map(packageNotice),
  ];
  if (wasm)
    for (const mod of ["tetra3", "jxl"]) {
      const rust = join(FRONTEND, "src", "engine", `${mod}.licenses.txt`);
      if (!existsSync(rust)) throw new Error(`немає src/engine/${mod}.licenses.txt: його пише wasm/${mod}-web/build.sh`);
      const title = `КОД RUST У ${mod.toUpperCase()}.WASM`;
      parts.push("", title, "=".repeat(title.length), "", readFileSync(rust, "utf8").trim());
    }
  return parts.join("\n").trim() + "\n";
}
