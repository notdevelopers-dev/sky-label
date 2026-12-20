// Сторінка віддається сервером з "/", а ресурси — з "/static/".
// Під час розробки (npm run dev) запити /api проксуються на запущений бекенд.
//
// Статична версія (npm run build:static, режим "static"): без сервера, усе рахується в браузері.
// Відносні шляхи ("./"), тож dist-static можна викласти в будь-яку теку будь-якого хостингу.
// Її дані лежать у static-public/data (готує scripts/prepare_web_data.py), а не в public,
// щоб не потрапляти в серверну збірку. tetra3.wasm імпортує worker (src/engine), тож він
// отримує ім'я з хешем, як JS.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// Content-Security-Policy статичної версії: сторінка не ходить нікуди, крім свого сайту, тож
// політика сувора. Це й технічна гарантія обіцянки «фото нікуди не надсилається». Вона йде двічі:
// <meta> в index.html (діє на будь-якому хостингу, але лише на сторінку) і заголовок HTTP з
// файлу _headers (Cloudflare Workers Static Assets; діє й на worker, на який meta не поширюється).
// Лише для збірки: режим розробки Vite потребує вбудованих скриптів і WebSocket.
const CSP = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self'",
  "img-src 'self' blob: data:",
  "connect-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

// _headers для Cloudflare Workers Static Assets (інші хостинги файл просто віддають чи ігнорують).
// frame-ancestors діє лише в заголовку: у <meta> браузер його ігнорує з попередженням.
// Файли в assets/ мають хеш у назві, тож їх можна кешувати назавжди; решта (index.html, data/)
// лишається з типовим для Cloudflare «public, max-age=0, must-revalidate» з ETag.
const HEADERS = `# Генерує frontend/vite.config.js — не правити вручну.
/*
  Content-Security-Policy: ${CSP}; frame-ancestors 'none'
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  Cross-Origin-Opener-Policy: same-origin

/assets/*
  Cache-Control: public, max-age=31536000, immutable
`;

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
    // Бекенд сторінки (src/api.ts): HTTP-клієнт сервера або рушій у браузері
    resolve: {
      alias: { "@backend": fileURLToPath(new URL(isStatic ? "src/engine/local.ts" : "src/httpApi.ts", import.meta.url)) },
    },
    plugins: isStatic
      ? [{
          name: "relative-static-paths",
          // index.html посилається на /static/… (так його віддає сервер)
          transformIndexHtml: (html) => html.replaceAll('"/static/', '"./'),
          // Спільне з серверною збіркою (public) теж потрібне
          generateBundle() {
            this.emitFile({ type: "asset", fileName: "favicon.svg", source: readFileSync("public/favicon.svg") });
            this.emitFile({ type: "asset", fileName: "_headers", source: HEADERS });
          },
        }, {
          name: "csp",
          apply: "build",
          transformIndexHtml: (html) =>
            html.replace("<head>", `<head>\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`),
        }]
      : [],
    server: {
      proxy: isStatic ? undefined : { "/api": process.env.ASTRO_API || "http://127.0.0.1:8080" },
    },
  };
});
