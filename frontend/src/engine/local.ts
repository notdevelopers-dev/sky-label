// Статична версія: той самий інтерфейс, що й HTTP API сервера (api.ts), але все в браузері.
// Кадри й результати — в IndexedDB, обробка — у Web Worker (worker.ts), по одному кадру за раз.

import type { Backend, FrameStats, Health, Job, ObservationUpdate, Result, StorageUsage } from "../api";
import { ApiError } from "../errors";
import { IDLE_RELEASE_MS, imageSize, JOB_TIMEOUT_S, MAX_FILE_MB, MAX_MP_KEY, OBSERVE_TIMEOUT_S, STORAGE_LIMIT_KEY } from "./limits";
import { load } from "../storage";
import { DEFAULT_LOCATION, isoUtc, type Params } from "./common";
import { parseParams } from "./params";
import { newId } from "./support";
import type { ProcessReply, Reply, Request } from "./worker";

const VERSION = "static";
const DB_NAME = "skylabel";

// ---------------------------------------------------------------- IndexedDB

/** attempts — скільки разів кадр брали в обробку (див. MAX_ATTEMPTS). Результат лежить окремо
 *  (сховище results): список кадрів опитується часто, і клонувати всі результати щоразу не треба. */
type StoredJob = Omit<Job, "links" | "result"> & { mime: string; attempts?: number; keep_original?: boolean; sizes?: Sizes };

/** Скільки кадр займає в сховищі, байтів: оригінал, копія для показу з мініатюрою, результат (приблизно —
 *  довжина JSON). Кадри, збережені до появи цього поля, міряються під час читання (measure). */
interface Sizes {
  original: number;
  copies: number;
  result: number;
}
const total = (z: Sizes) => z.original + z.copies + z.result;

/** Кадр, на якому обробка двічі обірвалася разом із вкладкою, більше не береться: інакше вкладка, якій
 * не вистачає на нього пам'яті, падала б при кожному відкритті сторінки. */
const MAX_ATTEMPTS = 2;
const CRASHED = "Обробку цього кадру двічі обірвано разом зі сторінкою — ймовірно, браузеру забракло пам'яті. " +
  "Спробуйте менший кадр (наприклад, зменшений до 12 Мп) або інший браузер.";
const NO_SPACE = "У сховищі браузера забракло місця: видаліть старі кадри зі списку й спробуйте ще раз";

let dbPromise: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 3);
    req.onupgradeneeded = (ev) => {
      const d = req.result;
      if (ev.oldVersion < 1) {
        d.createObjectStore("jobs", { keyPath: "id" });
        d.createObjectStore("files");
      }
      if (ev.oldVersion < 2) {
        // v2: результати — окремим сховищем (переносимо їх із записів задач), мініатюри — теж
        d.createObjectStore("thumbs");
        const results = d.createObjectStore("results");
        const jobs = req.transaction!.objectStore("jobs");
        jobs.openCursor().onsuccess = (e) => {
          const cur = (e.target as IDBRequest<IDBCursorWithValue | null>).result;
          if (!cur) return;
          const { result, ...job } = cur.value as StoredJob & { result?: Result | null };
          if (result) results.put(result, job.id);
          if ("result" in cur.value) cur.update(job);
          cur.continue();
        };
      }
      // v3: зменшені копії для показу кадрів, чий оригінал не зберігається
      if (ev.oldVersion < 3) d.createObjectStore("previews");
    };
    // Іншу вкладку зі старою версією сторінки просимо закрити базу, щоб оновлення не зависло
    req.onblocked = () => console.warn("Оновлення сховища чекає, поки закриються інші вкладки SkyLabel");
    req.onsuccess = () => {
      const d = req.result;
      // Нова версія сторінки в іншій вкладці оновлює базу: звільнити її, наступний запит відкриє наново
      d.onversionchange = () => {
        d.close();
        dbPromise = null;
      };
      resolve(d);
    };
    req.onerror = () => reject(new ApiError("Сховище браузера (IndexedDB) недоступне"));
  });
  return dbPromise;
}

/**
 * Транзакція над одним чи кількома сховищами. Проміс вирішується, коли транзакцію зафіксовано, а не
 * коли успішний запит: нестача місця (QuotaExceededError) приходить саме як скасування під час фіксації.
 * fn повертає значення, яке віддасть проміс (його можна заповнити з обробників запитів).
 */
function tx<T>(stores: string | string[], mode: IDBTransactionMode, fn: (t: IDBTransaction) => () => T): Promise<T> {
  return db().then((d) => new Promise<T>((resolve, reject) => {
    let t: IDBTransaction, value: () => T;
    try {
      t = d.transaction(stores, mode);
      value = fn(t);
    } catch (e) {
      reject(e);
      return;
    }
    let failure: unknown = null;
    t.onerror = (ev) => (failure ??= (ev.target as IDBRequest | null)?.error ?? t.error);
    t.onabort = () => reject(t.error ?? failure ?? new DOMException("Транзакцію скасовано", "AbortError"));
    t.oncomplete = () => resolve(value());
  }));
}

/** Один запит до одного сховища. */
function one<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return tx(store, mode, (t) => {
    const req = fn(t.objectStore(store));
    return () => req.result;
  });
}

const getJob = (id: string) => one<StoredJob | undefined>("jobs", "readonly", (s) => s.get(id));
const allJobs = () => one<StoredJob[]>("jobs", "readonly", (s) => s.getAll());
const getFile = (id: string) => one<Blob | undefined>("files", "readonly", (s) => s.get(id));
const getResult = (id: string) => one<Result | undefined>("results", "readonly", (s) => s.get(id));

/**
 * Прочитати задачу й записати зміну в тій самій транзакції. fn повертає нову задачу або null — нічого
 * не міняти. Задачу, яку тим часом видалили, не воскрешає: її просто немає.
 */
/** Що записати разом зі зміною задачі. undefined — не чіпати; result: null — видалити результат. */
interface JobExtras {
  result?: Result | null;
  thumb?: Blob | null;
  display?: Blob | null;
  /** Видалити оригінал (користувач не просив його зберігати, а обробка вже закінчилась). */
  dropFile?: boolean;
}

const ALL_STORES = ["jobs", "files", "results", "thumbs", "previews"];

async function updateJob(id: string, fn: (j: StoredJob) => StoredJob | null, extras?: JobExtras): Promise<StoredJob | undefined> {
  const out = await tx(extras ? ALL_STORES : "jobs", "readwrite", (t) => {
    const s = t.objectStore("jobs");
    let next: StoredJob | undefined;
    const g = s.get(id);
    g.onsuccess = () => {
      const j = g.result as StoredJob | undefined;
      const n = j ? fn(j) : null;
      if (!n) return;
      s.put(n);
      next = n;
      if (!extras) return;
      if (extras.result === null) t.objectStore("results").delete(id);
      else if (extras.result) t.objectStore("results").put(extras.result, id);
      if (extras.thumb) t.objectStore("thumbs").put(extras.thumb, id);
      if (extras.display) t.objectStore("previews").put(extras.display, id);
      if (extras.dropFile) t.objectStore("files").delete(id);
    };
    return () => next;
  });
  if (out) changed();
  return out;
}

/** Оригінал зберігається, якщо так вибрали при завантаженні (кадри до появи вибору — завжди). */
const keepsOriginal = (j: StoredJob) => j.keep_original !== false;
/** DNG браузер не показує: для нього завжди робиться копія для показу, навіть коли оригінал зберігається. */
const needsDisplay = (j: StoredJob) => /\.dng$/i.test(j.filename);

const isQuota = (e: unknown) => (e as DOMException | null)?.name === "QuotaExceededError";

// ---------------------------------------------------------------- Worker

/** Рушій не піднявся (дані не завантажилися, сайт оновився й старих файлів уже немає…). Це не вада
 * кадру: задача лишається в черзі, а сторінка показує причину. */
class EngineUnavailable extends ApiError {}

/** Обробник закрили навмисно (кадр видалено, бездіяльність): це не збій рушія, у заголовку його не показувати. */
class Stopped extends ApiError {}

/**
 * Один Web Worker з рушієм. Їх два: `engine` обробляє кадри (тримає каталог і базу tetra3), `observer`
 * лише перераховує час і місце. Так перерахунок не чекає за довгою обробкою, а таймаут чи збій одного
 * не зупиняє роботу іншого (раніше таймаут перерахунку закривав спільний обробник посеред чужого кадру).
 */
class EngineWorker {
  private worker: Worker | null = null;
  private seq = 0;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private idleTimer: ReturnType<typeof setTimeout> | undefined;

  /** onStop — що скинути, коли обробник закрито; busy — чи не закривати його за бездіяльністю. */
  constructor(private readonly onStop: () => void = () => {}, private readonly busy: () => boolean = () => false) {}

  /** Закрити обробник: уся його пам'ять (база tetra3, каталог, буфери кадру) повертається системі. */
  stop(reason: string, error: ApiError = new ApiError(reason)) {
    clearTimeout(this.idleTimer);
    const waiting = [...this.pending.values()];
    this.pending.clear();
    this.worker?.terminate();
    this.worker = null;
    this.onStop();
    for (const p of waiting) p.reject(error);
  }

  /** Після IDLE_RELEASE_MS без роботи обробник закривається; наступний запит підніме його знову (дані — з кешу). */
  private armIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (!this.pending.size && !this.busy()) this.stop("", new Stopped("Обробник закрито"));
    }, IDLE_RELEASE_MS);
  }

  private spawn(): Worker {
    const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    let alive = false;
    worker.onmessage = (ev: MessageEvent<Reply>) => {
      alive = true;
      const p = this.pending.get(ev.data.seq);
      this.pending.delete(ev.data.seq);
      if (!this.pending.size) this.armIdle();
      if (p) {
        if (ev.data.ok) p.resolve(ev.data.value);
        else p.reject(new ApiError(ev.data.error));
      }
      if (!ev.data.ok && ev.data.fatal) this.stop("Обробник перезапущено після збою");
    };
    // Збій самого Worker (напр. забракло пам'яті): відхилити все, що чекає, і почати з нуля
    // Збій до першої відповіді — скрипт обробника не завантажився. Найчастіше сайт оновили, а ця вкладка
    // ще зі старою версією: файлу зі старим хешем у назві вже немає.
    worker.onerror = (ev) => {
      if (alive) this.stop(ev.message || "Обробник кадрів аварійно завершився (можливо, забракло пам'яті)");
      else this.stop("", new EngineUnavailable(OUTDATED));
    };
    return worker;
  }

  /** timeoutS — скільки чекати відповіді; тоді обробник закривається (зупинити розрахунок у Worker інакше не можна). */
  call<T>(msg: Omit<Request, "seq">, transfer: Transferable[] = [], timeoutS = 0, what = "Обробка"): Promise<T> {
    clearTimeout(this.idleTimer);
    this.worker ??= this.spawn();
    const s = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (timeoutS)
        timer = setTimeout(() => this.stop(`${what} тривала довше ${timeoutS} с і була зупинена`), timeoutS * 1000);
      this.pending.set(s, {
        resolve: (v) => (clearTimeout(timer), resolve(v as T)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      this.worker!.postMessage({ ...msg, seq: s }, transfer);
    });
  }
}

/** Обробка кадрів (по одному): після закриття рушій треба ініціалізувати наново. */
const engine = new EngineWorker(() => (ready = null), () => running);
/** Перерахунок часу й місця: каталог і tetra3 йому не потрібні, тож він легкий і не чекає за обробкою. */
const observer = new EngineWorker();

/** Корінь сайту: дані й WASM лежать поруч із index.html. */
const base = () => new URL(import.meta.env.BASE_URL, location.href).href;

const OUTDATED = "Не вдалося запустити обробник кадрів. Якщо сайт щойно оновився, перезавантажте сторінку.";

type Info = { catalog_stars: number; tetra3_stars: number };
let ready: Promise<Info> | null = null;
/** Чому рушій зараз недоступний (показує health); null — усе гаразд або ще не пробували. */
let engineError: string | null = null;
function init() {
  ready ??= engine.call<Info>({ type: "init", base: base() } as Omit<Request, "seq">).then(
    (i) => ((engineError = null), i),
    (e: Error) => {
      ready = null;
      if (e instanceof Stopped) throw e; // кадр видалили, поки рушій піднімався: рушій тут ні до чого
      engineError = e.message;
      throw e instanceof EngineUnavailable ? e : new EngineUnavailable(e.message);
    });
  return ready;
}

/** Що є в manifest.json даних (scripts/prepare_web_data.py); null — даних немає чи вони недоступні. */
async function manifestInfo(): Promise<{ catalog_stars: number } | null> {
  try {
    const r = await fetch(base() + "data/manifest.json", { cache: "no-cache" });
    if (!r.ok) return null;
    const m = (await r.json()) as { catalog_stars?: number; files?: Record<string, { bytes: number }> };
    // Старі маніфести без catalog_stars: stars.bin — 4 байти заголовка й 28 байтів на зорю
    const bytes = m.files?.["stars.bin"]?.bytes;
    return { catalog_stars: m.catalog_stars ?? (bytes ? Math.round((bytes - 4) / 28) : 0) };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- черга

let running = false;
let again = false;
async function pump() {
  again = true; // кадр, доданий поки цикл іде, не загубиться: цикл перевірить чергу ще раз
  if (running) return;
  running = true;
  try {
    while (again) {
      again = false;
      for (;;) {
        if (!leader) return; // лідерство перейшло до іншої вкладки
        const next = (await allJobs()).filter((j) => j.status === "queued").sort((a, b) => a.created.localeCompare(b.created))[0];
        if (!next) break;
        await run(next.id);
      }
    }
  } catch (e) {
    // Рушій недоступний: кадри чекають у черзі, причину видно в заголовку; наступна спроба — з новим кадром
    // чи з наступною перевіркою стану (health)
    if (!(e instanceof EngineUnavailable)) console.error(e);
  } finally {
    running = false;
  }
}

/** Задача, яку зараз обробляє ця вкладка. */
let currentJob: string | null = null;

async function run(id: string) {
  const job = await updateJob(id, (j) =>
    j.status === "queued" ? { ...j, status: "running", started: now(), attempts: (j.attempts ?? 0) + 1 } : null);
  if (!job) return; // видалили чи вже взяла інша вкладка
  currentJob = id;
  let patch: Partial<StoredJob>;
  let result: Result | undefined;
  let thumb: Blob | null = null, display: Blob | null = null;
  const keep = keepsOriginal(job);
  let fileSize = 0;
  try {
    const file = await getFile(id);
    if (!file) throw new Error("Файл кадру зник зі сховища браузера");
    fileSize = file.size;
    const t0 = performance.now();
    await init();
    const t1 = performance.now();
    const buf = await file.arrayBuffer();
    let stats: ProcessReply["stats"];
    ({ result, thumb, display, stats } = await engine.call<ProcessReply>({
      type: "process", buf, name: job.filename, mime: job.mime, params: job.params as Params, display: !keep || needsDisplay(job),
      maxMp: load<number | null>(MAX_MP_KEY, null),
    } as Omit<Request, "seq">, [buf], JOB_TIMEOUT_S));
    const secs = (ms: number) => Math.round(ms) / 1000;
    const full: FrameStats = { ...stats, engine_s: secs(t1 - t0), process_s: secs(performance.now() - t1) };
    patch = { status: "done", error: null, stats: full };
  } catch (e) {
    if (e instanceof EngineUnavailable) {
      await updateJob(id, (j) => (j.status === "running" ? { ...j, status: "queued", started: null, attempts: (j.attempts ?? 1) - 1 } : null));
      throw e;
    }
    patch = { status: "failed", error: (e as Error).message };
  } finally {
    currentJob = null;
  }
  const finish = (p: Partial<StoredJob>, x: JobExtras) =>
    updateJob(id, (j) => (j.status === "running" ? { ...j, ...p, finished: now() } : null), x);
  const original = keep ? fileSize : 0;
  try {
    // Оригінал, який не просили зберігати, зникає разом із записом результату (одна транзакція)
    const sizes: Sizes = { original, copies: (thumb?.size ?? 0) + (display?.size ?? 0), result: result ? JSON.stringify(result).length : 0 };
    await finish({ ...patch, sizes }, { result, thumb, display, dropFile: !keep });
  } catch (e) {
    // Результат не вліз у сховище — зберегти хоча б причину
    await finish({ status: "failed", error: isQuota(e) ? NO_SPACE : `Не вдалося зберегти результат: ${(e as Error).message}`,
      sizes: { original, copies: 0, result: 0 } }, { result: null, dropFile: !keep }).catch(() => {});
  }
  if (!keep) forgetUrls(id); // blob-адреса оригіналу тримала б його в пам'яті вкладки
  await prune(id).catch((e) => console.error(e));
}

// ---------------------------------------------------------------- місце в сховищі

/** Розміри кадру, збереженого до появи поля sizes: прочитати з усіх сховищ. */
function measure(id: string): Promise<Sizes> {
  return tx(["files", "thumbs", "previews", "results"], "readonly", (t) => {
    const r = ["files", "thumbs", "previews", "results"].map((s) => t.objectStore(s).get(id));
    const size = (i: number) => (r[i].result as Blob | undefined)?.size ?? 0;
    return () => ({ original: size(0), copies: size(1) + size(2), result: r[3].result ? JSON.stringify(r[3].result).length : 0 });
  });
}

const sizesOf = (j: StoredJob) => j.sizes ?? measure(j.id);

/** Видалити кадр з усіх сховищ (і зупинити обробку, якщо це він). */
async function erase(id: string) {
  await tx(ALL_STORES, "readwrite", (t) => {
    for (const s of ALL_STORES) t.objectStore(s).delete(id);
    return () => undefined;
  });
  if (currentJob === id) engine.stop("", new Stopped("Кадр видалено"));
  forgetUrls(id);
}

/**
 * Межа сховища (STORAGE_LIMIT_KEY, МБ): поки кадри разом займають більше, видаляти найстаріші оброблені.
 * Кадри в черзі й в обробці не чіпаються, як і keep — щойно оброблений (інакше великий кадр
 * зник би одразу після обробки). Повертає, скільки кадрів видалено; сторінка дізнається з події
 * skylabel:pruned (detail — кількість).
 */
async function prune(keep?: string): Promise<number> {
  const limitMb = load<number | null>(STORAGE_LIMIT_KEY, null);
  if (!limitMb) return 0;
  const jobs = await allJobs();
  const sizes = await Promise.all(jobs.map(sizesOf));
  let used = sizes.reduce((a, z) => a + total(z), 0);
  const limit = limitMb * 1024 * 1024;
  const old = jobs.map((j, i) => ({ j, size: total(sizes[i]) }))
    .filter(({ j }) => (j.status === "done" || j.status === "failed") && j.id !== keep)
    .sort((a, b) => a.j.created.localeCompare(b.j.created));
  let removed = 0;
  for (const { j, size } of old) {
    if (used <= limit) break;
    await erase(j.id);
    used -= size;
    removed++;
  }
  if (removed) {
    changed();
    dispatchEvent(new CustomEvent("skylabel:pruned", { detail: removed }));
  }
  return removed;
}

async function storageUsage(): Promise<StorageUsage> {
  const jobs = await allJobs();
  const sizes = await Promise.all(jobs.map(sizesOf));
  const sum = (k: keyof Sizes) => sizes.reduce((a, z) => a + z[k], 0);
  let usage: number | null = null, quota: number | null = null;
  try {
    const e = await navigator.storage?.estimate?.();
    usage = e?.usage ?? null;
    quota = e?.quota ?? null;
  } catch {
    /* браузер не повідомляє */
  }
  return { jobs: jobs.length, originals: sum("original"), copies: sum("copies"), results: sum("result"), usage, quota };
}

const now = () => isoUtc(new Date());

// ---------------------------------------------------------------- посилання на файли

// Кеші зберігають проміс, а не готову адресу: кілька одночасних запитів того самого кадру (список,
// відкриття кадру, відповідь upload) мають отримати одну адресу. Інакше друга затирала б першу в кеші,
// і першу вже ніхто б не звільнив — вона тримала б оригінал у пам'яті вкладки, навіть видалений зі сховища.
type UrlCache = Map<string, Promise<string>>;
const urls: UrlCache = new Map();
/** Мініатюри готових кадрів: "" — її немає (кадр оброблено до їх появи чи браузер не зробив). */
const thumbUrls: UrlCache = new Map();
const getThumb = (id: string) => one<Blob | undefined>("thumbs", "readonly", (s) => s.get(id));

/** Зменшені копії для показу (кадри без збереженого оригіналу). */
const displayUrls: UrlCache = new Map();
const getDisplay = (id: string) => one<Blob | undefined>("previews", "readonly", (s) => s.get(id));

/** blob-адреса з кешу або нова з Blob у сховищі ("" — немає). */
function blobUrl(cache: UrlCache, id: string, get: (id: string) => Promise<Blob | undefined>): Promise<string> {
  let u = cache.get(id);
  if (!u) {
    const p = get(id).then((b) => (b ? URL.createObjectURL(b) : ""));
    // Невдале читання не кешується: наступний запит спробує ще раз
    p.catch(() => cache.get(id) === p && cache.delete(id));
    cache.set(id, (u = p));
  }
  return u;
}

/** Прибрати адресу з кешу й звільнити її (і ту, що ще створюється). */
function revoke(cache: UrlCache, id: string) {
  const u = cache.get(id);
  cache.delete(id);
  u?.then((x) => x && URL.revokeObjectURL(x), () => {});
}

async function withLinks(j: StoredJob, result?: Result | null): Promise<Job> {
  const finished = j.status === "done" || j.status === "failed";
  let original = "", preview: string;
  if (finished && !keepsOriginal(j)) {
    // Оригіналу вже немає: показуємо зменшену копію. Адресу оригіналу, якщо вкладка тримала її з часу
    // обробки, звільняємо, щоб не тримати важкий файл у пам'яті
    revoke(urls, j.id);
    preview = await blobUrl(displayUrls, j.id, getDisplay);
  } else if (finished && needsDisplay(j)) {
    original = await blobUrl(urls, j.id, getFile);
    preview = await blobUrl(displayUrls, j.id, getDisplay);
  } else {
    original = preview = await blobUrl(urls, j.id, getFile);
  }
  const thumb = finished ? await blobUrl(thumbUrls, j.id, getThumb) : "";
  const { mime: _mime, keep_original: _keep, sizes: _sizes, ...rest } = j;
  return {
    ...rest, ...(result !== undefined ? { result } : {}),
    links: { self: `#/${j.id}`, preview, original, ...(thumb ? { thumb } : {}) },
  };
}

/** Кадри з адресами в кеші. Яких із них уже немає в сховищі (видалила інша вкладка чи межа сховища в ній),
 *  тих адреси звільняє jobs(): інакше вони тримали б файли в пам'яті цієї вкладки. */
const cachedIds = () => new Set([urls, thumbUrls, displayUrls].flatMap((m) => [...m.keys()]));

function forgetUrls(id: string) {
  for (const m of [urls, thumbUrls, displayUrls]) revoke(m, id);
}

// ---------------------------------------------------------------- API

// ---------------------------------------------------------------- кілька вкладок

// Черга — одна на браузер: її веде лише вкладка-лідер. Решта лише додають кадри в IndexedDB і будять
// лідера. Коли лідера закривають, лідерство переходить до іншої вкладки, і та повертає в чергу кадр,
// який лідер не встиг дообробити. Лідера обирає navigator.locks, а там, де його немає (сторінка по http
// не з localhost), — оренда в localStorage (leaseQueue).
const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("skylabel");
let leader = false;

/** Кадри змінилися: повідомити інші вкладки (BroadcastChannel) і власну сторінку (подія skylabel:changed). */
function changed() {
  channel?.postMessage("changed");
  dispatchEvent(new Event("skylabel:changed"));
}

if (channel)
  channel.onmessage = (ev) => {
    if (ev.data === "queued" && leader) void pump();
    // main.ts слухає цю подію й одразу перечитує список кадрів
    dispatchEvent(new Event("skylabel:changed"));
  };

/** Додано кадр: лідер (можливо, інша вкладка) має його підхопити. */
function kick() {
  if (leader) void pump();
  else channel?.postMessage("queued");
}

let started = false;
function startQueue() {
  if (started) return;
  started = true;
  if (navigator.locks) void navigator.locks.request("skylabel-queue", () => lead().then(() => new Promise<never>(() => {})));
  else leaseQueue();
}

async function lead() {
  leader = true;
  // Попередній лідер закрився посеред обробки: повернути ці кадри в чергу. Кадр, на якому обробка
  // обривалася вже MAX_ATTEMPTS разів, найімовірніше, сам і вбиває сторінку — його не брати.
  for (const j of await allJobs())
    if (j.status === "running")
      await updateJob(j.id, (c) => c.status !== "running" ? null
        : (c.attempts ?? 1) >= MAX_ATTEMPTS ? {
          ...c, status: "failed", error: CRASHED, finished: now(),
          // Оригінал видаляється тут же (dropFile), тож і в обліку сховища його вже немає
          ...(keepsOriginal(c) ? {} : { sizes: { original: 0, copies: c.sizes?.copies ?? 0, result: c.sizes?.result ?? 0 } }),
        }
        : { ...c, status: "queued", started: null },
      // Провалений кадр не обробиться знову, тож його оригінал (якщо не просили зберігати) більше не потрібен
      { dropFile: !keepsOriginal(j) && (j.attempts ?? 1) >= MAX_ATTEMPTS });
  await pump();
}

const LEASE_KEY = "skylabel-queue-leader";
const LEASE_RENEW_MS = 5000;
// Неактивні вкладки браузер будить раз на хвилину: оренда, не поновлена за 3 хв, означає, що лідера немає.
// Закриття вкладки звільняє оренду одразу (pagehide).
const LEASE_STALE_MS = 180_000;

/** Лідер без navigator.locks: оренда в localStorage з міткою часу, яку лідер поновлює. */
function leaseQueue() {
  const me = newId();
  type Lease = { id: string; t: number } | null;
  const read = (): Lease => JSON.parse(localStorage.getItem(LEASE_KEY) ?? "null") as Lease;
  const write = () => localStorage.setItem(LEASE_KEY, JSON.stringify({ id: me, t: Date.now() }));
  try {
    read();
  } catch {
    void lead(); // localStorage заблоковано: інших вкладок однаково не видно
    return;
  }
  let claiming = false;
  const tick = async () => {
    if (claiming) return;
    const cur = read();
    if (cur?.id === me) {
      write();
      if (!channel) void pump(); // без BroadcastChannel лідер не почує про нові кадри — перевіряє сам
      return;
    }
    leader = false;
    if (cur && Date.now() - cur.t < LEASE_STALE_MS) return;
    // Дві вкладки можуть записати оренду одночасно: перемагає записана останньою, тож перевірити ще раз згодом
    claiming = true;
    write();
    await new Promise((r) => setTimeout(r, 300 + Math.random() * 300));
    claiming = false;
    if (read()?.id === me) {
      write();
      void lead();
    }
  };
  setInterval(() => void tick(), LEASE_RENEW_MS);
  addEventListener("storage", (e) => {
    if (e.key === LEASE_KEY && !e.newValue) void tick();
  });
  addEventListener("pagehide", () => {
    if (read()?.id === me) localStorage.removeItem(LEASE_KEY);
  });
  void tick();
}

export const localApi = {
  async health(): Promise<Health> {
    startQueue();
    const queue = (await allJobs()).filter((j) => j.status === "queued" || j.status === "running").length;
    // Стан — з manifest.json (~1 КБ), а не з рушія: інакше кожна відкрита вкладка завантажувала б і
    // розпаковувала базу tetra3 лише заради напису в заголовку. Рушій піднімається з першим кадром.
    const info = await manifestInfo();
    if (queue && leader && !running) void pump(); // кадри чекали, поки рушій стане доступним
    const message = engineError ?? (info ? null : "Не вдалося завантажити дані зоряного каталогу");
    return {
      status: info && !engineError ? "ok" : "no_catalog", version: VERSION, solvers: { "tetra3 (WASM)": !!info && !engineError },
      catalog_stars: info?.catalog_stars ?? 0, ephemeris: "astronomy-engine", default_location: DEFAULT_LOCATION,
      queue_length: queue, ...(message ? { message } : {}),
    };
  },

  async jobs(): Promise<Job[]> {
    startQueue();
    const cached = cachedIds(); // до читання: кадр, доданий поки список читається, не вважається зниклим
    const list = (await allJobs()).sort((a, b) => b.created.localeCompare(a.created));
    const ids = new Set(list.map((j) => j.id));
    for (const id of cached) if (!ids.has(id)) forgetUrls(id);
    return Promise.all(list.map((j) => withLinks(j)));
  },

  async job(id: string): Promise<Job> {
    const [j, result] = await tx(["jobs", "results"], "readonly", (t) => {
      const a = t.objectStore("jobs").get(id), b = t.objectStore("results").get(id);
      return () => [a.result as StoredJob | undefined, b.result as Result | undefined] as const;
    });
    if (!j) {
      forgetUrls(id);
      throw new ApiError("Задачу не знайдено");
    }
    return withLinks(j, result ?? null);
  },

  async remove(id: string): Promise<void> {
    const j = await getJob(id);
    if (!j) throw new ApiError("Задачу не знайдено");
    // Можна видалити й кадр в обробці: результат, коли буде, просто нікуди записати (updateJob не воскрешає)
    await erase(id);
    changed();
  },

  async observe(id: string, body: ObservationUpdate): Promise<Job> {
    const j = await getJob(id);
    if (!j) throw new ApiError("Задачу не знайдено");
    const old = j.status === "done" ? await getResult(id) : undefined;
    if (!old) throw new ApiError("Кадр ще не оброблено");
    const fields: Record<string, string> = {};
    for (const k of ["time", "lat", "lon", "elevation_m"] as const) if (body[k] != null && body[k] !== "") fields[k] = String(body[k]);
    const params = parseParams(fields);
    if (!Object.keys(params).length) throw new ApiError("Вкажіть час (time) або місце (lat і lon)");
    if (!old.solved) throw new ApiError("Кадр не розв'язано: висоти й планети рахувати нема від чого");
    // Перерахунку каталог і tetra3 не потрібні (усе — з результату й WCS), тож рушій не піднімається
    const result = await observer.call<Result>({ type: "reobserve", result: old, params } as Omit<Request, "seq">, [], OBSERVE_TIMEOUT_S, "Зміна часу й місця");
    const saved = await updateJob(id, (c) => (c.status === "done" ? { ...c, params: { ...c.params, ...params } } : null), { result })
      .catch((e) => {
        throw new ApiError(isQuota(e) ? NO_SPACE : `Не вдалося зберегти результат: ${(e as Error).message}`);
      });
    if (!saved) throw new ApiError("Задачу не знайдено");
    return withLinks(saved, result);
  },

  async upload(form: FormData, onProgress: (fraction: number) => void): Promise<Job> {
    const file = form.get("file");
    if (!(file instanceof File) || !file.size) throw new ApiError("Виберіть файл");
    if (file.size > MAX_FILE_MB * 1024 * 1024)
      throw new ApiError(`Файл ${(file.size / 1024 / 1024).toFixed(0)} МБ завеликий: у браузері обробляються файли до ${MAX_FILE_MB} МБ`);
    const fields: Record<string, string> = {};
    form.forEach((v, k) => {
      if (typeof v === "string") fields[k] = v;
    });
    // Лише для статичної версії: чи лишати оригінал після обробки (за замовчуванням — ні)
    const keep = fields.keep_original === "1";
    delete fields.keep_original;
    const params = parseParams(fields);
    const id = newId();
    // Розмір кадру із заголовка: екран обробки покаже, скільки пам'яті знадобиться
    const frame = imageSize(await file.slice(0, 1 << 20).arrayBuffer().catch(() => new ArrayBuffer(0)));
    const job: StoredJob = {
      id, filename: file.name, original: file.name, mime: file.type, status: "queued", created: now(),
      started: null, finished: null, error: null, params: params as Record<string, number | string>, keep_original: keep,
      sizes: { original: file.size, copies: 0, result: 0 }, ...(frame ? { frame } : {}),
    };
    try {
      // Файл і задача — однією транзакцією: або є обидва, або жодного
      await tx(["jobs", "files"], "readwrite", (t) => {
        t.objectStore("files").put(file, id);
        t.objectStore("jobs").put(job);
        return () => undefined;
      });
    } catch (e) {
      if (isQuota(e)) throw new ApiError(NO_SPACE);
      throw new ApiError(`Не вдалося зберегти кадр у сховищі браузера: ${(e as Error).message}`);
    }
    changed();
    onProgress(1);
    kick();
    return withLinks(job);
  },

  storage: storageUsage,
  prune: () => prune(),
};

/** «@backend» статичної збірки (vite.config.js). */
export const backend: Backend = localApi;
