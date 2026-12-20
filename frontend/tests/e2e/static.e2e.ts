// E2E статичної версії в Chromium (Playwright): збірка dist-static, справжній worker, WASM і дані.
// Перед запуском: `npm run build:static` (з даними в static-public/data) і тестове фото:
//   ASTRO_CATALOG_DIR=./catalog python frontend/tests/e2e/make_photo.py frontend/tests/e2e/.photo/sky.jpg
//   npm run test:e2e
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";

const DIST = fileURLToPath(new URL("../../dist-static/", import.meta.url));
const PHOTO = fileURLToPath(new URL(".photo/sky.jpg", import.meta.url));
const DNG = fileURLToPath(new URL(".photo/sky.dng", import.meta.url));
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm",
  ".json": "application/json", ".svg": "image/svg+xml", ".gz": "application/octet-stream", ".txt": "text/plain; charset=utf-8",
};

let server: Server, url: string, browser: Browser;

before(async () => {
  assert.ok(existsSync(join(DIST, "index.html")), "немає dist-static: спершу npm run build:static");
  assert.ok(existsSync(join(DIST, "data/manifest.json")), "у dist-static немає даних: scripts/prepare_web_data.py перед збіркою");
  assert.ok(existsSync(PHOTO) && existsSync(DNG), "немає тестового фото: tests/e2e/make_photo.py");
  // Простий статичний хостинг, як GitHub Pages: без стискання, без особливих заголовків
  server = createServer((req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname));
    const file = join(DIST, path.endsWith("/") ? path + "index.html" : path);
    if (!file.startsWith(DIST) || !existsSync(file)) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  server?.close();
});

/** Контекст браузера, що збирає помилки сторінки, консолі й порушення CSP: тести вимагають, щоб їх не було. */
async function context(init?: () => void): Promise<{ ctx: BrowserContext; problems: string[]; page: () => Promise<Page> }> {
  const ctx = await browser.newContext({ acceptDownloads: true });
  if (init) await ctx.addInitScript(init);
  await ctx.addInitScript(() =>
    document.addEventListener("securitypolicyviolation", (e) => console.error(`CSP: ${e.violatedDirective} ${e.blockedURI}`)));
  const problems: string[] = [];
  const page = async () => {
    const p = await ctx.newPage();
    p.on("console", (m) => { if (m.type() === "error") problems.push(m.text()); });
    p.on("pageerror", (e) => problems.push(e.message));
    await p.goto(url);
    await p.waitForSelector("#health .pill", { timeout: 60_000 });
    return p;
  };
  return { ctx, problems, page };
}

/** Сторінка запам'ятала «зберігати оригінали» (за замовчуванням вони після обробки видаляються). */
const keepOriginals = () => localStorage.setItem("astro-keep-originals", "true");

/** Скільки записів у сховищі IndexedDB. */
const count = (p: Page, store: string) => p.evaluate((store) => new Promise<number>((res, rej) => {
  const r = indexedDB.open("skylabel");
  r.onerror = () => rej(r.error);
  r.onsuccess = () => {
    const q = r.result.transaction(store).objectStore(store).count();
    q.onsuccess = () => res(q.result);
  };
}), store);

type Stats = { width: number; height: number; kind: string; memory_mb: number; wasm_mb: number; engine_s: number; process_s: number };
type JobRow = {
  id: string; filename: string; status: string; started?: string; error?: string; attempts?: number;
  stats?: Stats; frame?: { width: number; height: number }; sizes?: { original: number; copies: number; result: number };
};
const jobs = (p: Page) => p.evaluate(() => new Promise<JobRow[]>((res, rej) => {
  const r = indexedDB.open("skylabel");
  r.onerror = () => rej(r.error);
  r.onsuccess = () => {
    const q = r.result.transaction("jobs").objectStore("jobs").getAll();
    q.onsuccess = () => res(q.result.map((j: JobRow) =>
      ({ id: j.id, filename: j.filename, status: j.status, started: j.started, error: j.error, attempts: j.attempts,
        stats: j.stats, frame: j.frame, sizes: j.sizes })));
  };
}));

/** Дочекатися, поки статуси задач (за назвою файлу) стануть такими. */
async function waitStatuses(p: Page, want: Record<string, string>, timeoutMs = 120_000) {
  const t0 = Date.now();
  for (;;) {
    const got = Object.fromEntries((await jobs(p)).map((j) => [j.filename, j.status]));
    if (JSON.stringify(got, Object.keys(want).sort()) === JSON.stringify(want, Object.keys(want).sort()) &&
      Object.keys(got).length === Object.keys(want).length) return got;
    if (Date.now() - t0 > timeoutMs) assert.deepEqual(got, want);
    await p.waitForTimeout(200);
  }
}

async function upload(p: Page, name: string) {
  await p.setInputFiles("#rail-file", { name, mimeType: "image/jpeg", buffer: readFileSync(PHOTO) });
}

test("фото обробляється в браузері: результат, вкладки, JSON, без помилок і порушень CSP", async () => {
  const { ctx, problems, page } = await context();
  const p = await page();
  assert.equal(await p.$("#boot-fail"), null, "запасне повідомлення прибрано");
  await upload(p, "sky.jpg");
  await p.waitForSelector(".result", { timeout: 120_000 });
  // Мініатюра в списку — маленька, а не весь 12-Мп кадр
  await p.waitForFunction(() => (document.querySelector(".rail-job.done img") as HTMLImageElement | null)?.naturalWidth);
  const thumb = await p.$eval(".rail-job.done img", (i) => [(i as HTMLImageElement).naturalWidth, (i as HTMLImageElement).naturalHeight]);
  assert.ok(Math.max(...thumb) === 320, `мініатюра ${thumb}`);
  for (const tab of await p.$$("[role=tab]")) await tab.click();
  const [dl] = await Promise.all([p.waitForEvent("download"), p.click('button:has-text("Результат (JSON)")')]);
  const result = JSON.parse(readFileSync((await dl.path())!, "utf8"));
  assert.equal(result.solved, true);
  assert.ok(result.solution.matched_stars >= 300, `зіставлено ${result.solution.matched_stars} зір`);
  assert.equal(result.observation.location.source, "exif");
  assert.ok(result.horizontal, "є горизонт: час і місце з EXIF");
  const [png] = await Promise.all([p.waitForEvent("download"), p.click('button:has-text("Кадр із підписами (PNG)")')]);
  assert.equal(readFileSync((await png.path())!).subarray(1, 4).toString(), "PNG");
  // За замовчуванням оригінал після обробки не зберігається: лишається копія до 2048 px для показу
  assert.deepEqual([await count(p, "files"), await count(p, "previews")], [0, 1]);
  const shown = await p.$eval("img.photo", (i) => Math.max((i as HTMLImageElement).naturalWidth, (i as HTMLImageElement).naturalHeight));
  assert.equal(shown, 2048);
  assert.equal(await p.$('a.btn:has-text("Оригінал")'), null);
  // Форма часу й місця: є всі реальні неповногодинні пояси
  await (await p.$$("[role=tab]"))[0].click();
  await p.click('button:has-text("Змінити час і місце")');
  const tzs = await p.$$eval(".place-form select option", (o) => o.map((x) => x.textContent));
  for (const z of ["UTC+05:45", "UTC+08:45", "UTC+12:45", "UTC+13:45", "UTC−02:30"]) assert.ok(tzs.includes(z), z);
  await p.click('.place-form button:has-text("Скасувати")');
  // Після перезавантаження кадр лишається (IndexedDB), і повторна обробка не запускається
  await p.reload();
  await p.waitForSelector(".result", { timeout: 60_000 });
  assert.deepEqual((await jobs(p)).map((j) => j.status), ["done"]);
  assert.deepEqual(problems, []);
  await ctx.close();
});

test("зіпсований файл даних у Cache Storage помічається за хешем і завантажується знову", async () => {
  const { ctx, problems, page } = await context();
  const p = await page();
  await upload(p, "a.jpg");
  await waitStatuses(p, { "a.jpg": "done" });
  // Обрізаємо закешований stars.bin.gz (так буває, коли запис перервано чи сховище пошкоджено)
  const key = await p.evaluate(async () => {
    const c = await caches.open("skylabel-data");
    const req = (await c.keys()).find((r) => r.url.includes("stars.bin.gz"))!;
    const buf = await (await c.match(req))!.arrayBuffer();
    await c.put(req, new Response(buf.slice(0, buf.byteLength >> 1)));
    return req.url;
  });
  await p.reload();
  await p.waitForSelector("#health .pill", { timeout: 60_000 });
  const fetched: string[] = [];
  p.on("request", (r) => { if (r.url().includes("/data/")) fetched.push(new URL(r.url()).pathname.replace(/.*\/data\//, "")); });
  await upload(p, "b.jpg");
  await waitStatuses(p, { "a.jpg": "done", "b.jpg": "done" });
  assert.ok(fetched.includes("stars.bin.gz"), `завантажено знову: ${fetched}`);
  assert.ok(!fetched.includes("tetra3.db.gz"), "цілі файли беруться з кешу");
  const size = await p.evaluate(async (k) => (await (await (await caches.open("skylabel-data")).match(k))!.arrayBuffer()).byteLength, key);
  const manifest = JSON.parse(readFileSync(join(DIST, "data/manifest.json"), "utf8"));
  assert.equal(size, manifest.files["stars.bin"].gz_bytes, "у кеші знову цілий файл");
  assert.deepEqual(problems, []);
  await ctx.close();
});

test("дані й ліцензії: розділ у довідці зі стартового екрана, повні тексти в licenses.txt", async () => {
  const { ctx, problems, page } = await context();
  const p = await page();
  await p.click(".credits-link button");
  assert.ok(await p.isVisible("#help #credits"), "довідка відкрилася на розділі");
  const text = await p.textContent("#help .credits");
  for (const s of ["HYG Database", "CC BY-SA 4.0", "Gaia DR3", "CC BY-NC 3.0 IGO", "d3-celestial", "tetra3", "astronomy-engine", "exifr"])
    assert.ok(text?.includes(s), `у розділі є «${s}»`);
  // Розділ — останній, одразу перед кнопкою «Зрозуміло» (після розділів статичної версії)
  assert.equal(await p.$eval("#help form", (f) => f.previousElementSibling?.classList.contains("credits-note")), true);
  const href = await p.$eval("#help .credits-note a[href$='licenses.txt']", (a) => (a as HTMLAnchorElement).href);
  const licenses = await (await fetch(href)).text();
  for (const s of ["HYG Database v4.1", "Gaia Multilateral Agreement", "Olaf Frohn", "КОД SKYLABEL",
    "== astronomy-engine", "== exifr", "== tetra3 0.14.0", "Стандартна бібліотека Rust"])
    assert.ok(licenses.includes(s), `licenses.txt містить «${s}»`);
  assert.deepEqual(problems, []);
  await ctx.close();
});

test("телефон: вітання не обрізане зверху, кнопки шапки праворуч, у довідці без клавіш", async () => {
  const ctx = await browser.newContext({ viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true });
  const p = await ctx.newPage();
  await p.goto(url);
  await p.waitForSelector(".welcome h1");
  // Вміст вищий за екран: заголовок і кнопка мають бути на початку прокрутки, а не за верхнім краєм
  const top = await p.$eval(".welcome", (w) => [w.scrollTop, w.getBoundingClientRect().top,
    w.querySelector("h1")!.getBoundingClientRect().top, w.scrollHeight > w.clientHeight]);
  assert.equal(top[0], 0);
  assert.ok(top[3], "вміст вищий за екран (інакше тест нічого не перевіряє)");
  assert.ok(top[2] >= top[1], `заголовок не над краєм прокрутки: ${top}`);
  const right = await p.$eval(".topbar-actions", (a) => a.getBoundingClientRect().right);
  assert.ok(right > 360 - 24, `кнопки шапки праворуч: ${right}`);
  assert.equal(await p.textContent("#dz-title"), "Виберіть фото неба");
  await p.click("#btn-help");
  assert.equal(await p.isVisible("#help dl.keys"), false, "клавіші на сенсорному екрані сховано");
  assert.ok(await p.isVisible("#help #credits"));
  await ctx.close();
});

test("«Зберігати оригінали»: вибір запам'ятовується, оригінал лишається й доступний для завантаження", async () => {
  const { ctx, problems, page } = await context();
  const p = await page();
  // Бічна форма може бути згорнута — галочка є й у довідці
  await p.keyboard.press("?");
  await p.check("#help .keep-original input");
  await p.keyboard.press("Escape");
  await upload(p, "keep.jpg");
  await p.waitForSelector(".result", { timeout: 120_000 });
  assert.deepEqual([await count(p, "files"), await count(p, "previews")], [1, 0]);
  const shown = await p.$eval("img.photo", (i) => (i as HTMLImageElement).naturalWidth);
  assert.equal(shown, 3000);
  for (const tab of await p.$$("[role=tab]")) await tab.click();
  assert.ok(await p.$('a.btn:has-text("Оригінал")'));
  await p.reload();
  await p.waitForSelector("#health .pill");
  assert.equal(await p.isChecked("#help .keep-original input"), true);
  assert.equal(await p.isChecked("#upload .keep-original input"), true);
  assert.deepEqual(problems, []);
  await ctx.close();
});

test("лінійний DNG (як Samsung Expert RAW): JPEG XL у браузері, показ — копією, оригінал можна завантажити", async () => {
  const { ctx, problems, page } = await context(keepOriginals);
  const p = await page();
  // Вибір файлу (на телефоні — галерея) має показувати DNG; setInputFiles нижче accept не перевіряє
  for (const id of ["#file", "#rail-file"]) {
    const accept = (await p.$eval(id, (i) => (i as HTMLInputElement).accept)).split(",");
    assert.ok(accept.includes(".dng") && !accept.includes(".cr2"), `${id} accept: ${accept}`);
  }
  const wasm: string[] = [];
  p.on("request", (r) => { if (r.url().endsWith(".wasm")) wasm.push(r.url().split("/").pop()!); });
  await p.setInputFiles("#rail-file", { name: "sky.dng", mimeType: "image/x-adobe-dng", buffer: readFileSync(DNG) });
  await p.waitForSelector(".result", { timeout: 120_000 });
  // Декодер JPEG XL вантажиться лише тепер, для DNG, і з хешованою назвою (кеш назавжди)
  assert.ok(wasm.some((n) => /^jxl-[\w-]+\.wasm$/.test(n)), `запити .wasm: ${wasm}`);
  for (const tab of await p.$$("[role=tab]")) await tab.click();
  const [dl] = await Promise.all([p.waitForEvent("download"), p.click('button:has-text("Результат (JSON)")')]);
  const result = JSON.parse(readFileSync((await dl.path())!, "utf8"));
  assert.deepEqual(result.image, { width: 3000, height: 4000, kind: "raw-linear" }); // Orientation = 6 застосовано
  assert.equal(result.solved, true);
  assert.ok(result.solution.matched_stars >= 300, `зіставлено ${result.solution.matched_stars} зір`);
  assert.equal(result.observation.location.source, "exif");
  assert.equal(result.observation.camera.make, "TestCam");
  // DNG браузер не показує: навіть зі збереженим оригіналом на екрані — JPEG-копія, а оригінал — для завантаження
  assert.deepEqual([await count(p, "files"), await count(p, "previews")], [1, 1]);
  const shown = await p.$eval("img.photo", (i) => [(i as HTMLImageElement).naturalWidth, (i as HTMLImageElement).naturalHeight]);
  assert.deepEqual(shown, [1536, 2048]);
  const thumb = await p.$eval(".rail-job.done img", (i) => (i as HTMLImageElement).naturalHeight);
  assert.equal(thumb, 320);
  const [orig] = await Promise.all([p.waitForEvent("download"), p.click('a.btn:has-text("Оригінал")')]);
  assert.equal(readFileSync((await orig.path())!).length, readFileSync(DNG).length);
  // Пам'ять обробки: оцінка за розміром і виміряна пам'ять WASM (tetra3 і декодер JPEG XL)
  const [{ stats, frame }] = await jobs(p);
  assert.equal(frame, undefined, "розмір DNG до обробки невідомий");
  assert.equal(stats?.kind, "dng-jxl");
  assert.deepEqual([stats?.width, stats?.height, stats?.memory_mb], [3000, 4000, 60 + 12 * 90]);
  assert.ok(stats!.wasm_mb > 300, `WASM ${stats!.wasm_mb} МБ`); // декодер тримає ~27 байтів на піксель
  assert.match(await p.$eval(".panel", (e) => e.textContent ?? ""), /Обробка в браузері.*лінійний DNG, JPEG XL/);
  assert.deepEqual(problems, []);
  await ctx.close();
});

test("пам'ять і сховище: межа кадру, оцінки, межа сховища видаляє найстаріші кадри", async () => {
  // Межа сховища — крихітна (не з меню): після кожного кадру лишається лише щойно оброблений
  const { ctx, problems, page } = await context(() => localStorage.setItem("astro-storage-limit-mb", "0.001"));
  const p = await page();
  await p.click("#btn-help");
  const auto = await p.$eval("#max-mp option[value='']", (o) => o.textContent ?? "");
  assert.match(auto, /^Автоматично — \d+ Мп$/);
  await p.selectOption("#max-mp", "12");
  assert.match(await p.$eval("#help", (e) => e.textContent ?? ""), /Кадр 12 Мп потребує на піку обробки до ~600 МБ/);
  assert.ok(!(await p.$("#help .setting-note .warn")), "без попередження в межах автоматичної межі");
  await p.selectOption("#max-mp", "200");
  assert.ok(await p.$("#help .setting-note .warn"), "попередження: більше за автоматичну межу");
  assert.equal(await p.evaluate(() => localStorage.getItem("astro-max-mp")), "200");
  await p.waitForFunction(() => /Кадрів: 0/.test(document.querySelector("#help .storage-usage")?.textContent ?? ""));
  await p.keyboard.press("Escape");

  // Межа нижча за кадр (12 Мп): відмова ще до обробки, з поясненням, де її змінити
  await p.evaluate(() => localStorage.setItem("astro-max-mp", "5"));
  await upload(p, "a.jpg");
  await waitStatuses(p, { "a.jpg": "failed" });
  assert.match((await jobs(p))[0].error ?? "", /вибрана межа — 5 Мп.*в довідці/);

  await p.evaluate(() => localStorage.removeItem("astro-max-mp"));
  // Повідомлення про видалення видно лише ~3 с: чекати його починаємо ще до завантаження
  const prunedToast = p.waitForSelector('.toast:has-text("Межа сховища")', { state: "attached", timeout: 120_000 });
  // Розмір растрового кадру відомий одразу (із заголовка): екран обробки показує оцінку пам'яті.
  // Екран обробки короткий, тож текст ловимо, щойно він з'явиться
  const pendingMemory = p.waitForSelector(".pending-memory", { state: "attached", timeout: 60_000 }).then((e) => e!.textContent());
  await upload(p, "b.jpg");
  assert.match((await pendingMemory) ?? "", /3000×4000 \(12,0 Мп\).*~600 МБ/);
  // Після b старіший a видалено межею сховища
  await waitStatuses(p, { "b.jpg": "done" });
  const [b] = await jobs(p);
  assert.deepEqual(b.frame, { width: 3000, height: 4000 });
  assert.equal(b.stats?.kind, "raster");
  assert.equal(b.stats?.memory_mb, 60 + 12 * 45);
  assert.ok(b.stats!.wasm_mb > 20 && b.stats!.process_s > 0, JSON.stringify(b.stats));
  assert.ok(b.sizes!.original === 0 && b.sizes!.copies > 0 && b.sizes!.result > 0, JSON.stringify(b.sizes));
  await prunedToast;

  await upload(p, "c.jpg");
  await waitStatuses(p, { "c.jpg": "done" });
  for (const store of ["files", "previews", "thumbs", "results"]) assert.equal(await count(p, store), store === "files" ? 0 : 1, store);
  await p.click("#btn-help");
  await p.waitForFunction(() => /Кадрів: 1, разом/.test(document.querySelector("#help .storage-usage")?.textContent ?? ""));
  // Без межі нічого не видаляється
  await p.selectOption("#storage-limit", "");
  await p.keyboard.press("Escape");
  await upload(p, "d.jpg");
  await waitStatuses(p, { "c.jpg": "done", "d.jpg": "done" });
  assert.deepEqual(problems, []);
  await ctx.close();
});

/** Стежити за Web Worker'ами сторінки (які повідомлення кому, чи закрито) і за живими blob-адресами;
 *  __holdProcess = true затримує кадр в обробнику, поки тест не викличе __release(). */
function watchWorkersAndBlobs() {
  type W = { types: string[]; terminated: boolean };
  const w = window as unknown as {
    __workers: W[]; __blobs: Map<string, number>; __holdProcess: boolean; __release: () => void;
  };
  w.__workers = [];
  w.__blobs = new Map();
  w.__holdProcess = false;
  w.__release = () => {};
  const Native = window.Worker;
  window.Worker = class extends Native {
    constructor(url: string | URL, opts?: WorkerOptions) {
      super(url, opts);
      const me: W = { types: [], terminated: false };
      w.__workers.push(me);
      const post = this.postMessage.bind(this) as (m: { type: string }, t?: Transferable[]) => void;
      this.postMessage = ((m: { type: string }, t?: Transferable[]) => {
        me.types.push(m.type);
        if (m.type === "process" && w.__holdProcess) w.__release = () => post(m, t);
        else post(m, t);
      }) as Worker["postMessage"];
      const term = this.terminate.bind(this);
      this.terminate = () => ((me.terminated = true), term());
    }
  };
  const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = (o: Blob | MediaSource) => {
    const u = create(o);
    w.__blobs.set(u, o instanceof Blob ? o.size : -1);
    return u;
  };
  URL.revokeObjectURL = (u: string) => (w.__blobs.delete(u), revoke(u));
}

test("blob-адреси: оригінал, який не зберігається, після обробки не тримається жодною адресою", async () => {
  const { ctx, problems, page } = await context(watchWorkersAndBlobs);
  const p = await page();
  await upload(p, "a.jpg");
  await waitStatuses(p, { "a.jpg": "done" });
  await p.waitForSelector(".result", { timeout: 60_000 });
  const size = readFileSync(PHOTO).length;
  const live = await p.evaluate(() => [...(window as unknown as { __blobs: Map<string, number> }).__blobs.values()]);
  assert.ok(!live.includes(size), `живі blob-адреси (байтів): ${live}; оригінал — ${size}`);
  // Друга вкладка показує той самий кадр; коли його видаляють у першій, вона звільняє свої адреси теж
  const b = await page();
  await b.waitForFunction(() => (document.querySelector(".rail-job.done img") as HTMLImageElement | null)?.naturalWidth);
  const blobsIn = (q: Page) => q.evaluate(() => (window as unknown as { __blobs: Map<string, number> }).__blobs.size);
  assert.ok((await blobsIn(b)) > 0);
  p.on("dialog", (d) => void d.accept());
  await p.click("[role=tab]:has-text('Дані')");
  await p.click('button:has-text("Видалити задачу")');
  await b.waitForFunction(() => !document.querySelector(".rail-job"), null, { timeout: 15_000 });
  await b.waitForFunction(() => (window as unknown as { __blobs: Map<string, number> }).__blobs.size === 0, null, { timeout: 15_000 })
    .catch(async () => assert.fail(`у другій вкладці лишилися адреси: ${await blobsIn(b)}`));
  assert.deepEqual(problems, []);
  await ctx.close();
});

test("зміна часу й місця — в окремому обробнику: не чекає за кадром в обробці й не зупиняє його", async () => {
  const { ctx, problems, page } = await context(watchWorkersAndBlobs);
  const p = await page();
  await upload(p, "a.jpg");
  await waitStatuses(p, { "a.jpg": "done" });
  const [a] = await jobs(p);
  // Другий кадр «застряг» в обробці (повідомлення затримано): так виглядає довга обробка на телефоні
  await p.evaluate(() => ((window as unknown as { __holdProcess: boolean }).__holdProcess = true));
  await upload(p, "b.jpg");
  await waitStatuses(p, { "a.jpg": "done", "b.jpg": "running" });
  await p.evaluate((id) => (location.hash = `#/${id}`), a.id);
  await p.waitForSelector(".result", { timeout: 60_000 });
  await (await p.$$("[role=tab]"))[0].click();
  await p.click('button:has-text("Змінити час і місце")');
  await p.fill('.place-form input[aria-label="Широта"]', "50.1");
  await p.click('.place-form button:has-text("Перерахувати небо")');
  await p.waitForSelector(".place-form", { state: "detached", timeout: 30_000 });
  type W = { types: string[]; terminated: boolean };
  const workers = await p.evaluate(() => (window as unknown as { __workers: W[] }).__workers);
  const proc = workers.filter((w) => w.types.includes("process")), obs = workers.filter((w) => w.types.includes("reobserve"));
  assert.equal(proc.length, 1, JSON.stringify(workers));
  assert.equal(obs.length, 1, JSON.stringify(workers));
  assert.ok(!obs[0].types.includes("process") && !obs[0].types.includes("init"), "перерахунок не піднімає рушій");
  assert.equal(proc[0].terminated, false, "обробку не зупинено");
  assert.equal((await jobs(p)).find((j) => j.filename === "b.jpg")?.status, "running");
  await p.evaluate(() => (window as unknown as { __release: () => void }).__release());
  await waitStatuses(p, { "a.jpg": "done", "b.jpg": "done" });
  assert.deepEqual(problems, []);
  await ctx.close();
});

test("DNG з мозаїкою Баєра й інші RAW — зрозуміла помилка", async () => {
  const { ctx, problems, page } = await context();
  const p = await page();
  await p.setInputFiles("#rail-file", { name: "pixel.dng", mimeType: "image/x-adobe-dng",
    buffer: readFileSync(new URL("../fixtures/dng/cfa.dng", import.meta.url)) });
  await p.waitForFunction(() => /мозаїкою Баєра/.test(document.body.textContent ?? ""), null, { timeout: 60_000 });
  assert.deepEqual(problems, []);
  await ctx.close();
});

test("дві вкладки: одна черга; кадр з другої обробляє лідер; після закриття лідера черга переходить", async () => {
  const { ctx, problems, page } = await context();
  const a = await page();
  await upload(a, "a1.jpg");
  await a.waitForSelector(".pending");
  // Друга вкладка, відкрита посеред обробки, не перезапускає задачу
  const b = await page();
  const startedA1 = (await jobs(a)).find((j) => j.filename === "a1.jpg")?.started;
  await a.waitForSelector(".result", { timeout: 120_000 });
  const a1 = (await jobs(a)).find((j) => j.filename === "a1.jpg");
  assert.equal(a1?.status, "done");
  if (startedA1) assert.equal(a1?.started, startedA1, "задачу не запустили вдруге");
  // Кадр, завантажений у вкладці B (не лідер), обробляє A, а B показує результат
  await upload(b, "b1.jpg");
  await b.waitForSelector(".result", { timeout: 120_000 });
  // Лідер закривається посеред обробки — B дообробляє
  await upload(b, "b2.jpg");
  await b.waitForSelector(".pending");
  await a.close();
  await b.waitForSelector(".result", { timeout: 120_000 });
  const all = await jobs(b);
  assert.deepEqual(all.map((j) => j.status).sort(), ["done", "done", "done"], JSON.stringify(all));
  assert.deepEqual(problems, []);
  await ctx.close();
});

test("браузеру бракує можливостей — зрозумілий екран замість зламаної сторінки", async () => {
  const ctx = await browser.newContext();
  await ctx.addInitScript(() => {
    delete (globalThis as { DecompressionStream?: unknown }).DecompressionStream;
  });
  const p = await ctx.newPage();
  await p.goto(url);
  await p.waitForSelector(".failed", { timeout: 15_000 });
  assert.match((await p.textContent(".failed")) ?? "", /DecompressionStream/);
  await ctx.close();
});

test("без JavaScript через 15 с видно пояснення", async () => {
  const ctx = await browser.newContext({ javaScriptEnabled: false });
  const p = await ctx.newPage();
  await p.goto(url);
  assert.equal(await p.isVisible("#boot-fail"), false);
  await p.waitForSelector("#boot-fail", { state: "visible", timeout: 20_000 });
  await ctx.close();
});

/** Змінити задачу прямо в IndexedDB (імітація стану, який лишила вкладка, що впала). */
const patchJob = (p: Page, id: string, patch: Record<string, unknown>) => p.evaluate(([id, patch]) => new Promise<void>((res, rej) => {
  const r = indexedDB.open("skylabel");
  r.onsuccess = () => {
    const t = r.result.transaction("jobs", "readwrite");
    const s = t.objectStore("jobs");
    const g = s.get(id as string);
    g.onsuccess = () => s.put({ ...g.result, ...(patch as object) });
    t.oncomplete = () => res();
    t.onerror = () => rej(t.error);
  };
}), [id, patch] as const);

test("кадр, на якому сторінка двічі впала, не береться втретє, а позначається помилкою", async () => {
  const { ctx, page } = await context(keepOriginals);
  const a = await page();
  await upload(a, "crash.jpg");
  await a.waitForSelector(".result", { timeout: 120_000 });
  const [job] = await jobs(a);
  assert.equal(job.attempts, 1);
  // Вкладка «впала» вдруге посеред обробки: лишилося running, спроб — 2
  await patchJob(a, job.id, { status: "running", attempts: 2 });
  await a.close();
  const b = await page();
  await b.waitForFunction(() => document.querySelector(".rail-job.failed"), null, { timeout: 15_000 });
  const [after] = await jobs(b);
  assert.equal(after.status, "failed");
  assert.match(after.error ?? "", /двічі обірвано/);
  // Одна спроба — звичайна передача черги: кадр повертається в чергу й дообробляється
  await patchJob(b, job.id, { status: "running", attempts: 1, error: null });
  await b.reload();
  await b.waitForSelector("#health .pill");
  await b.waitForFunction(() => document.querySelector(".rail-job.done"), null, { timeout: 120_000 });
  // Без «зберігати оригінали» провалений кадр втрачає оригінал — і в обліку сховища теж
  await patchJob(b, job.id, { status: "running", attempts: 2, keep_original: false, sizes: { original: 12345, copies: 7, result: 9 } });
  await b.reload();
  await b.waitForFunction(() => document.querySelector(".rail-job.failed"), null, { timeout: 15_000 });
  const [dropped] = await jobs(b);
  assert.deepEqual(dropped.sizes, { original: 0, copies: 7, result: 9 });
  assert.equal(await count(b, "files"), 0);
  await ctx.close();
});

test("сховище старої версії (результат у записі задачі) переноситься: кадр відкривається з результатом", async () => {
  const { ctx, problems, page } = await context(keepOriginals);
  const a = await page();
  await upload(a, "old.jpg");
  await a.waitForSelector(".result", { timeout: 120_000 });
  await a.close();
  // Переробити базу на схему v1: jobs з result усередині й files, без results
  const p = await ctx.newPage();
  await p.goto(url + "data/manifest.json");
  const id = await p.evaluate(() => new Promise<string>((res, rej) => {
    const r2 = indexedDB.open("skylabel");
    r2.onerror = () => rej(r2.error);
    r2.onsuccess = () => {
      const d2 = r2.result;
      const t = d2.transaction(["jobs", "files", "results"]);
      const gj = t.objectStore("jobs").getAll(), gf = t.objectStore("files").getAll(), gr = t.objectStore("results").getAll();
      t.oncomplete = () => {
        d2.close();
        const job = { ...gj.result[0], result: gr.result[0] };
        const del = indexedDB.deleteDatabase("skylabel");
        del.onsuccess = () => {
          const r1 = indexedDB.open("skylabel", 1);
          r1.onupgradeneeded = () => {
            r1.result.createObjectStore("jobs", { keyPath: "id" });
            r1.result.createObjectStore("files");
          };
          r1.onsuccess = () => {
            const t1 = r1.result.transaction(["jobs", "files"], "readwrite");
            t1.objectStore("jobs").put(job);
            t1.objectStore("files").put(gf.result[0], job.id);
            t1.oncomplete = () => { r1.result.close(); res(job.id); };
          };
        };
      };
    };
  }));
  await p.goto(url + "#/" + id);
  await p.waitForSelector("#health .pill");
  await p.waitForSelector(".result", { timeout: 30_000 });
  const stored = await p.evaluate((id) => new Promise<[number, boolean, boolean]>((res) => {
    const r = indexedDB.open("skylabel");
    r.onsuccess = () => {
      const t = r.result.transaction(["jobs", "results"]);
      const j = t.objectStore("jobs").get(id), rr = t.objectStore("results").get(id);
      t.oncomplete = () => res([r.result.version, "result" in j.result, rr.result?.solved === true]);
    };
  }), id);
  assert.deepEqual(stored, [3, false, true]);
  assert.deepEqual(problems, []);
  await ctx.close();
});

test("без navigator.locks (http не з localhost) черга одна: лідер — за орендою в localStorage", async () => {
  const { ctx, problems, page } = await context(() => {
    Object.defineProperty(navigator, "locks", { value: undefined });
  });
  const a = await page();
  await upload(a, "a1.jpg");
  await a.waitForSelector(".pending");
  const b = await page();
  await a.waitForSelector(".result", { timeout: 120_000 });
  const started = (await jobs(a))[0].started;
  // Кадр із вкладки B обробляє лідер A, а A1 ніхто не перезапускав
  await upload(b, "b1.jpg");
  await b.waitForSelector(".result", { timeout: 120_000 });
  const all = await jobs(b);
  assert.equal(all.find((j) => j.filename === "a1.jpg")?.started, started);
  assert.ok(all.every((j) => j.attempts === 1), JSON.stringify(all));
  // Лідер закрився (pagehide звільняє оренду) — B підхоплює чергу
  await upload(b, "b2.jpg");
  await b.waitForSelector(".pending");
  await a.close();
  await b.waitForSelector(".result", { timeout: 120_000 });
  assert.deepEqual((await jobs(b)).map((j) => j.status), ["done", "done", "done"]);
  assert.deepEqual(problems, []);
  await ctx.close();
});

test("кадр можна скасувати посеред обробки; черга йде далі", async () => {
  const { ctx, problems, page } = await context();
  // Повільна мережа: перший кадр довго «обробляється», поки завантажується база tetra3
  await ctx.route(/tetra3\.db/, async (r) => {
    await new Promise((res) => setTimeout(res, 15_000));
    await r.continue().catch(() => {});
  });
  const p = await page();
  await upload(p, "first.jpg");
  await waitStatuses(p, { "first.jpg": "running" });
  await upload(p, "second.jpg");
  // Після завантаження сторінка сама переходить на новий кадр — дочекатися, щоб не перебити наш перехід
  await waitStatuses(p, { "first.jpg": "running", "second.jpg": "queued" });
  const all = await jobs(p);
  const first = all.find((j) => j.filename === "first.jpg")!;
  const second = all.find((j) => j.filename === "second.jpg")!;
  await p.waitForFunction((id) => location.hash === "#/" + id, second.id);
  await p.goto(url + "#/" + first.id);
  await p.waitForSelector(`.pending[data-id="${first.id}"] .pending-cancel:not([hidden])`).catch(async (e) => {
    throw new Error(`${e}\n${JSON.stringify(await jobs(p))}\n${await p.locator("main").innerHTML().catch(() => "")}`.slice(0, 4000));
  });
  await p.click(`.pending[data-id="${first.id}"] .pending-cancel`, { timeout: 10_000 }).catch(async (e) => {
    throw new Error(`${e}\n${JSON.stringify(await jobs(p))}\n${p.url()}\n${await p.locator("main").innerHTML().catch(() => "")}`.slice(0, 3000));
  });
  // Рушій ще піднімався: видалення кадру — не збій рушія, у заголовку не має бути червоного «Кадр видалено»
  // (поки черга не порожня, стан оновлюється кожні 1,5 с; друга база ще ~15 с «завантажується»)
  await p.waitForTimeout(4000);
  assert.equal(await p.$eval("#health", (e) => e.querySelector(".pill.bad")?.textContent ?? null), null);
  await waitStatuses(p, { "second.jpg": "done" }, 120_000);
  assert.ok(!(await jobs(p)).some((j) => j.filename === "first.jpg"));
  assert.deepEqual(problems, []);
  await ctx.close();
});

test("обробник не завантажився (сайт оновили) — кадр чекає в черзі, а не провалюється", async () => {
  const { ctx, page } = await context();
  await ctx.route(/\/assets\/worker-[^/]+\.js$/, (r) => r.fulfill({ status: 404, body: "" }));
  const p = await page();
  await upload(p, "late.jpg");
  await p.waitForFunction(() => /перезавантажте/.test(document.querySelector("#health")?.textContent ?? ""), null, { timeout: 15_000 });
  await waitStatuses(p, { "late.jpg": "queued" }, 10_000);
  // Новий скрипт обробника знову доступний — після перезавантаження кадр обробляється
  await ctx.unroute(/\/assets\/worker-[^/]+\.js$/);
  await p.reload();
  await p.waitForSelector("#health .pill");
  await p.waitForFunction(() => document.querySelector(".rail-job.done"), null, { timeout: 120_000 });
  await ctx.close();
});

test("бракує місця в сховищі — зрозуміле повідомлення, і нічого не лишається напівзбереженим", async () => {
  const { ctx, page } = await context();
  const p = await page();
  const cdp = await ctx.newCDPSession(p);
  await cdp.send("Storage.overrideQuotaForOrigin", { origin: new URL(url).origin, quotaSize: 512 * 1024 });
  await upload(p, "big.jpg");
  await p.waitForFunction(() => /забракло місця/.test(document.body.textContent ?? ""), null, { timeout: 15_000 });
  assert.deepEqual(await jobs(p), []);
  const files = await p.evaluate(() => new Promise<number>((res) => {
    const r = indexedDB.open("skylabel");
    r.onsuccess = () => {
      const q = r.result.transaction("files").objectStore("files").count();
      q.onsuccess = () => res(q.result);
    };
  }));
  assert.equal(files, 0);
  await ctx.close();
});
