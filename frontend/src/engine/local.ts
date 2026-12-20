// Статична версія: той самий інтерфейс, що й HTTP API сервера (api.ts), але все в браузері.
// Кадри й результати — в IndexedDB, обробка — у Web Worker (worker.ts), по одному кадру за раз.

import type { Health, Job, ObservationUpdate, Result } from "../api";
import { ApiError } from "../errors";
import { IDLE_RELEASE_MS, JOB_TIMEOUT_S, MAX_FILE_MB, OBSERVE_TIMEOUT_S } from "./limits";
import { DEFAULT_LOCATION, isoUtc, type Params } from "./common";
import { parseParams } from "./params";
import { newId } from "./support";
import type { Reply, Request } from "./worker";

const VERSION = "static";
const DB_NAME = "skylabel";

// ---------------------------------------------------------------- IndexedDB

/** attempts — скільки разів кадр брали в обробку (див. MAX_ATTEMPTS). */
type StoredJob = Omit<Job, "links"> & { mime: string; attempts?: number };

/** Кадр, на якому обробка двічі обірвалася разом із вкладкою, більше не береться: інакше вкладка, якій
 * не вистачає на нього пам'яті, падала б при кожному відкритті сторінки. */
const MAX_ATTEMPTS = 2;
const CRASHED = "Обробку цього кадру двічі обірвано разом зі сторінкою — ймовірно, браузеру забракло пам'яті. " +
  "Спробуйте менший кадр (наприклад, зменшений до 12 Мп) або інший браузер.";
const NO_SPACE = "У сховищі браузера забракло місця: видаліть старі кадри зі списку й спробуйте ще раз";

let dbPromise: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("jobs", { keyPath: "id" });
      req.result.createObjectStore("files");
    };
    req.onsuccess = () => resolve(req.result);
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

/**
 * Прочитати задачу й записати зміну в тій самій транзакції. fn повертає нову задачу або null — нічого
 * не міняти. Задачу, яку тим часом видалили, не воскрешає: її просто немає.
 */
async function updateJob(id: string, fn: (j: StoredJob) => StoredJob | null): Promise<StoredJob | undefined> {
  const out = await tx("jobs", "readwrite", (t) => {
    const s = t.objectStore("jobs");
    let next: StoredJob | undefined;
    const g = s.get(id);
    g.onsuccess = () => {
      const j = g.result as StoredJob | undefined;
      const n = j ? fn(j) : null;
      if (n) {
        s.put(n);
        next = n;
      }
    };
    return () => next;
  });
  if (out) changed();
  return out;
}

const isQuota = (e: unknown) => (e as DOMException | null)?.name === "QuotaExceededError";

// ---------------------------------------------------------------- Worker

/** Рушій не піднявся (дані не завантажилися, сайт оновився й старих файлів уже немає…). Це не вада
 * кадру: задача лишається в черзі, а сторінка показує причину. */
class EngineUnavailable extends ApiError {}

let worker: Worker | null = null;
let seq = 0;
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
let idleTimer: ReturnType<typeof setTimeout> | undefined;

/** Закрити обробник: уся його пам'ять (база tetra3, каталог, буфери кадру) повертається системі. */
function stopWorker(reason: string, error: ApiError = new ApiError(reason)) {
  clearTimeout(idleTimer);
  for (const p of pending.values()) p.reject(error);
  pending.clear();
  worker?.terminate();
  worker = null;
  ready = null;
}

/** Після IDLE_RELEASE_MS без роботи обробник закривається; наступний кадр підніме його знову (дані — з кешу). */
function armIdle() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (!pending.size && !running) stopWorker("Обробник закрито");
  }, IDLE_RELEASE_MS);
}

function call<T>(msg: Omit<Request, "seq">, transfer: Transferable[] = [], timeoutS = 0): Promise<T> {
  clearTimeout(idleTimer);
  if (!worker) {
    worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    let alive = false;
    worker.onmessage = (ev: MessageEvent<Reply>) => {
      alive = true;
      const p = pending.get(ev.data.seq);
      pending.delete(ev.data.seq);
      if (!pending.size) armIdle();
      if (p) {
        if (ev.data.ok) p.resolve(ev.data.value);
        else p.reject(new ApiError(ev.data.error));
      }
      if (!ev.data.ok && ev.data.fatal) stopWorker("Обробник перезапущено після збою");
    };
    // Збій самого Worker (напр. забракло пам'яті): відхилити все, що чекає, і почати з нуля
    // Збій до першої відповіді — скрипт обробника не завантажився. Найчастіше сайт оновили, а ця вкладка
    // ще зі старою версією: файлу зі старим хешем у назві вже немає.
    worker.onerror = (ev) => {
      if (alive) stopWorker(ev.message || "Обробник кадрів аварійно завершився (можливо, забракло пам'яті)");
      else stopWorker("", new EngineUnavailable(OUTDATED));
    };
  }
  const s = ++seq;
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (timeoutS)
      timer = setTimeout(() => stopWorker(`Обробка тривала довше ${timeoutS} с і була зупинена`), timeoutS * 1000);
    pending.set(s, {
      resolve: (v) => (clearTimeout(timer), resolve(v as T)),
      reject: (e) => (clearTimeout(timer), reject(e)),
    });
    worker!.postMessage({ ...msg, seq: s }, transfer);
  });
}

/** Корінь сайту: дані й WASM лежать поруч із index.html. */
const base = () => new URL(import.meta.env.BASE_URL, location.href).href;

const OUTDATED = "Не вдалося запустити обробник кадрів. Якщо сайт щойно оновився, перезавантажте сторінку.";

type Info = { catalog_stars: number; tetra3_stars: number };
let ready: Promise<Info> | null = null;
/** Чому рушій зараз недоступний (показує health); null — усе гаразд або ще не пробували. */
let engineError: string | null = null;
function init() {
  ready ??= call<Info>({ type: "init", base: base() } as Omit<Request, "seq">).then(
    (i) => ((engineError = null), i),
    (e: Error) => {
      ready = null;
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
  try {
    const file = await getFile(id);
    if (!file) throw new Error("Файл кадру зник зі сховища браузера");
    await init();
    const buf = await file.arrayBuffer();
    const result = await call<Result>({ type: "process", buf, name: job.filename, mime: job.mime, params: job.params as Params } as Omit<Request, "seq">, [buf], JOB_TIMEOUT_S);
    patch = { status: "done", result, error: null };
  } catch (e) {
    if (e instanceof EngineUnavailable) {
      await updateJob(id, (j) => (j.status === "running" ? { ...j, status: "queued", started: null, attempts: (j.attempts ?? 1) - 1 } : null));
      throw e;
    }
    patch = { status: "failed", error: (e as Error).message };
  } finally {
    currentJob = null;
  }
  const finish = (p: Partial<StoredJob>) => updateJob(id, (j) => (j.status === "running" ? { ...j, ...p, finished: now() } : null));
  try {
    await finish(patch);
  } catch (e) {
    // Результат не вліз у сховище — зберегти хоча б причину
    await finish({ status: "failed", result: undefined, error: isQuota(e) ? NO_SPACE : `Не вдалося зберегти результат: ${(e as Error).message}` })
      .catch(() => {});
  }
}

const now = () => isoUtc(new Date());

// ---------------------------------------------------------------- посилання на файли

const urls = new Map<string, string>();
async function withLinks(j: StoredJob, withResult: boolean): Promise<Job> {
  let url = urls.get(j.id);
  if (!url) {
    const f = await getFile(j.id);
    url = f ? URL.createObjectURL(f) : "";
    urls.set(j.id, url);
  }
  const { mime: _mime, result, ...rest } = j;
  return { ...rest, ...(withResult ? { result: result ?? null } : {}), links: { self: `#/${j.id}`, preview: url, original: url } };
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
        : (c.attempts ?? 1) >= MAX_ATTEMPTS ? { ...c, status: "failed", error: CRASHED, finished: now() }
        : { ...c, status: "queued", started: null });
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
    const list = (await allJobs()).sort((a, b) => b.created.localeCompare(a.created));
    return Promise.all(list.map((j) => withLinks(j, false)));
  },

  async job(id: string): Promise<Job> {
    const j = await getJob(id);
    if (!j) throw new ApiError("Задачу не знайдено");
    return withLinks(j, true);
  },

  async remove(id: string): Promise<void> {
    const j = await getJob(id);
    if (!j) throw new ApiError("Задачу не знайдено");
    // Можна видалити й кадр в обробці: результат, коли буде, просто нікуди записати (updateJob не воскрешає)
    await tx(["jobs", "files"], "readwrite", (t) => {
      t.objectStore("jobs").delete(id);
      t.objectStore("files").delete(id);
      return () => undefined;
    });
    changed();
    if (currentJob === id) stopWorker("Кадр видалено");
    const url = urls.get(id);
    if (url) URL.revokeObjectURL(url);
    urls.delete(id);
  },

  async observe(id: string, body: ObservationUpdate): Promise<Job> {
    const j = await getJob(id);
    if (!j) throw new ApiError("Задачу не знайдено");
    if (j.status !== "done" || !j.result) throw new ApiError("Кадр ще не оброблено");
    const fields: Record<string, string> = {};
    for (const k of ["time", "lat", "lon", "elevation_m"] as const) if (body[k] != null && body[k] !== "") fields[k] = String(body[k]);
    const params = parseParams(fields);
    if (!Object.keys(params).length) throw new ApiError("Вкажіть час (time) або місце (lat і lon)");
    if (!j.result.solved) throw new ApiError("Кадр не розв'язано: висоти й планети рахувати нема від чого");
    // Перерахунку каталог і tetra3 не потрібні (усе — з результату й WCS), тож рушій не піднімається
    const result = await call<Result>({ type: "reobserve", result: j.result, params } as Omit<Request, "seq">, [], OBSERVE_TIMEOUT_S);
    const saved = await updateJob(id, (c) => (c.status === "done" ? { ...c, result, params: { ...c.params, ...params } } : null))
      .catch((e) => {
        throw new ApiError(isQuota(e) ? NO_SPACE : `Не вдалося зберегти результат: ${(e as Error).message}`);
      });
    if (!saved) throw new ApiError("Задачу не знайдено");
    return withLinks(saved, true);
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
    const params = parseParams(fields);
    const id = newId();
    const job: StoredJob = {
      id, filename: file.name, original: file.name, mime: file.type, status: "queued", created: now(),
      started: null, finished: null, error: null, params: params as Record<string, number | string>,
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
    return withLinks(job, false);
  },
};
