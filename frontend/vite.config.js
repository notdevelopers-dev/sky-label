// Сторінка віддається сервером з "/", а ресурси — з "/static/".
// Під час розробки (npm run dev) запити /api проксуються на запущений бекенд.
//
// Статична версія (npm run build:static, режим "static"): без сервера, усе рахується в браузері.
// Відносні шляхи ("./"), тож dist-static можна викласти в будь-яку теку будь-якого хостингу.
// Її дані лежать у static-public/data (готує scripts/prepare_web_data.py), а не в public,
// щоб не потрапляти в серверну збірку. tetra3.wasm імпортує worker (src/engine), тож він
// отримує ім'я з хешем, як JS.
import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

export default defineConfig(({ mode }) => {
  const isStatic = mode === "static";
  return {
    base: isStatic ? "./" : "/static/",
    publicDir: isStatic ? "static-public" : "public",
    build: {
      outDir: isStatic ? "dist-static" : process.env.ASTRO_WEB_DIR || "dist",
      emptyOutDir: true,
      assetsInlineLimit: 0,
    },
    worker: { format: "es" },
    plugins: isStatic
      ? [{
          name: "relative-static-paths",
          // index.html посилається на /static/… (так його віддає сервер)
          transformIndexHtml: (html) => html.replaceAll('"/static/', '"./'),
          // Спільне з серверною збіркою (public) теж потрібне
          generateBundle() {
            this.emitFile({ type: "asset", fileName: "favicon.svg", source: readFileSync("public/favicon.svg") });
          },
        }]
      : [],
    server: {
      proxy: isStatic ? undefined : { "/api": process.env.ASTRO_API || "http://127.0.0.1:8080" },
    },
  };
});
