// Екрани головної області, крім результату: вітання, обробка, помилка, «не знайдено».

import { STATIC, type Job } from "./api";
import { openCredits } from "./credits";
import { pickAndUpload } from "./upload";
import { estimateMemoryMb } from "./engine/limits";
import { $, duration, h, icon, num } from "./util";

const feature = (glyph: string, title: string, text: string) =>
  h("div.feature", {}, h("span", {}, glyph), h("b", {}, title), h("p", {}, text));

export function welcomeScreen(doneCount: number): HTMLElement {
  return h("div.welcome", {},
    h("div.orbit", { "aria-hidden": "true" }, h("i"), h("i"), h("i")),
    h("h1", {}, "Що там, на вашому небі?"),
    h("p.lead", {}, "Завантажте фото нічного неба — з телефона чи камери, хоч через вікно. ",
      "SkyLabel знайде зорі, визначить, куди дивилася камера, підпише зорі, планети й Місяць і покаже, наскільки точно все збіглося."),
    h("button.btn.primary.cta", { onclick: pickAndUpload }, icon("upload"), "Вибрати фото"),
    ...(STATIC ? [localNote()] : []),
    h("div.features", {},
      STATIC
        ? feature("✦", "Plate solving", "tetra3, зібраний у WebAssembly, і уточнення TAN-SIP за каталогом HYG — просто у вкладці браузера.")
        : feature("✦", "Plate solving", "tetra3rs за мілісекунди, astrometry.net як запасний варіант, уточнення TAN-SIP за каталогом HYG."),
      STATIC
        ? feature("♃", "Планети й Місяць", "Положення за astronomy-engine на момент зйомки з вашої точки на Землі.")
        : feature("♃", "Планети й Місяць", "Положення за ефемеридою JPL DE421 на момент зйомки з вашої точки на Землі."),
      feature("◎", "Горизонт", "Висота й азимут кожної точки кадру, сітка й лінія горизонту з урахуванням рефракції."),
      feature("⌖", "Чесна точність", "Скільки зір збіглося і наскільки вони відхилилися від каталогу, у кутових секундах.")),
    doneCount
      ? h("p.muted", {}, `Уже розпізнано кадрів: ${doneCount}. Виберіть будь-який ліворуч.`)
      : STATIC ? null : h("p.muted", {}, "Усе працює локально й офлайн: фото нікуди не відправляються."),
    h("p.muted.credits-link", {}, "Каталоги HYG і Gaia, лінії d3-celestial — ",
      h("button.link", { onclick: openCredits }, "дані й ліцензії")),
  );
}

/** Статична версія: браузеру бракує потрібних можливостей. */
export function unsupportedScreen(missing: string[], minBrowsers: string): HTMLElement {
  return h("div.empty-state.failed", {},
    h("div.failed-icon", {}, "✕"),
    h("h1", {}, "Цей браузер не впорається з обробкою"),
    h("p", {}, "Кадр обробляється просто в браузері, і для цього бракує:"),
    h("ul.missing", {}, ...missing.map((m) => h("li", {}, m))),
    h("p", {}, `Відкрийте сторінку в новішому браузері: ${minBrowsers}.`));
}

/** Статична версія: пояснення, що кадр не покидає пристрій. */
export function localNote(): HTMLElement {
  return h("div.local-note", { role: "note" },
    h("span.local-icon", { "aria-hidden": "true" }, "🔒"),
    h("div", {},
      h("b", {}, "Усе обробляється на вашому пристрої."),
      " Фото нікуди не надсилається: пошук зір, розв'язок і розрахунки виконує ваш браузер, а кадри зберігаються лише в ньому. ",
      "З мережі завантажуються тільки сама сторінка й зоряний каталог — ~17 МБ при першому відкритті, далі вони беруться з кешу."));
}

/** Розмір кадру й оцінка пам'яті на піку обробки (растрові формати: розмір відомий із заголовка). */
function frameMemory(f: { width: number; height: number }): string {
  const mp = (f.width * f.height) / 1e6;
  return `Кадр ${f.width}×${f.height} (${num(mp, 1)} Мп): обробка займе до ~${num(estimateMemoryMb(mp, "raster"), 0)} МБ пам'яті`;
}

const pendingStage = (job: Job) => (job.status === "queued" ? "Чекає в черзі" : "Шукаю зорі й розв'язую кадр");
const pendingElapsed = (job: Job) => duration(job.started ?? job.created);

/** Обробка триває: прев'ю (коли з'явиться) під «радаром». */
/** Скасувати можна кадр у черзі, а в статичній версії — і той, що обробляється (сервер його не перериває). */
const cancellable = (job: Job) => STATIC || job.status === "queued";

export function pendingScreen(job: Job, onDelete: () => void): HTMLElement {
  const img = h("img", { src: job.status === "running" ? job.links.preview : null, alt: "", class: "missing" });
  img.addEventListener("error", () => img.classList.add("missing"));
  img.addEventListener("load", () => img.classList.remove("missing"));
  return h("div.pending", { "data-id": job.id },
    h("div.pending-img", {}, img, h("div.radar"), h("div.scanline")),
    h("div.pending-text", {},
      h("p.eyebrow", {}, job.filename),
      h("h1.pending-stage", {}, pendingStage(job)),
      h("p.muted", {}, "минуло ", h("span.pending-time", {}, pendingElapsed(job))),
      STATIC && job.frame ? h("p.muted.pending-memory", {}, frameMemory(job.frame)) : null,
      STATIC ? h("p.muted.local-hint", {}, "🔒 Кадр обробляється на цьому пристрої. Якщо закрити вкладку, обробка продовжиться, коли ви її знову відкриєте.") : null,
      h("ol.steps", {},
        ["Читання файлу й EXIF", "Пошук зір на кадрі", STATIC ? "Plate solving: tetra3 у браузері" : "Plate solving: tetra3rs → astrometry.net", "Уточнення за каталогом HYG", "Планети, Місяць, сітка висоти"].map((t) => h("li", {}, t))),
      h("button.btn.pending-cancel", { onclick: onDelete, hidden: !cancellable(job) }, icon("trash"), "Скасувати й видалити")));
}

/** Оновити вже показаний екран обробки, не перемальовуючи анімацію. */
export function updatePending(el: HTMLElement, job: Job) {
  $(".pending-stage", el).textContent = pendingStage(job);
  $(".pending-time", el).textContent = pendingElapsed(job);
  $<HTMLButtonElement>(".pending-cancel", el).hidden = !cancellable(job);
  const img = $<HTMLImageElement>(".pending-img img", el);
  // Прев'ю з'являється лише після читання файлу: поки задача в черзі, його не просимо.
  // У статичній версії прев'ю — це сам файл (blob:), він є одразу.
  if (img && !img.naturalWidth && job.status === "running" && !job.links.preview.startsWith("blob:"))
    img.src = `${job.links.preview}?t=${Date.now()}`;
}

export function failedScreen(job: Job, onDelete: () => void): HTMLElement {
  return h("div.empty-state.failed", {},
    h("div.failed-icon", {}, "✕"),
    h("h1", {}, "Не вдалося обробити кадр"),
    h("p", {}, job.filename),
    h("pre", {}, job.error ?? "невідома помилка"),
    h("div.row", {},
      job.links.original ? h("a.btn", { href: job.links.original }, icon("download"), "Оригінал") : null,
      h("button.btn.danger", { onclick: onDelete }, icon("trash"), "Видалити")));
}

export function notFoundScreen(message: string): HTMLElement {
  return h("div.empty-state", {}, h("h1", {}, "Задачу не знайдено"), h("p", {}, message), h("a.btn", { href: "#/" }, "На головну"));
}
