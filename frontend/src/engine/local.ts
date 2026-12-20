// Статична версія: той самий інтерфейс, що й HTTP API сервера (api.ts), але все в браузері.
// Кадри й результати — в IndexedDB, обробка — у Web Worker (worker.ts), по одному кадру за раз.

import type { Health, Job, ObservationUpdate, Result } from "../api";
import { ApiError } from "../errors";
import { IDLE_RELEASE_MS, JOB_TIMEOUT_S, MAX_FILE_MB, OBSERVE_TIMEOUT_S } from "./limits";
import { DEFAULT_LOCATION, isoUtc, type Params } from "./common";
import { newId } from "./support";
import type { Reply, Request } from "./worker";

const VERSION = "static";
const DB_NAME = "skylabel";

// ---------------------------------------------------------------- IndexedDB

type StoredJob = Omit<Job, "links"> & { mime: string };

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

function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return db().then((d) => new Promise<T>((resolve, reject) => {
    const req = fn(d.transaction(store, mode).objectStore(store));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));
}

const getJob = (id: string) => tx<StoredJob | undefined>("jobs", "readonly", (s) => s.get(id));
const putJob = (j: StoredJob) => tx("jobs", "readwrite", (s) => s.put(j)).then((r) => (changed(), r));
const allJobs = () => tx<StoredJob[]>("jobs", "readonly", (s) => s.getAll());
const getFile = (id: string) => tx<Blob | undefined>("files", "readonly", (s) => s.get(id));

// ---------------------------------------------------------------- Worker

let worker: Worker | null = null;
let seq = 0;
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
let idleTimer: ReturnType<typeof setTimeout> | undefined;

/** Закрити обробник: уся його пам'ять (база tetra3, каталог, буфери кадру) повертається системі. */
function stopWorker(reason: string) {
  clearTimeout(idleTimer);
  for (const p of pending.values()) p.reject(new ApiError(reason));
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
    worker.onmessage = (ev: MessageEvent<Reply>) => {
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
    worker.onerror = (ev) => stopWorker(ev.message || "Обробник кадрів аварійно завершився (можливо, забракло пам'яті)");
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

type Info = { catalog_stars: number; tetra3_stars: number };
let ready: Promise<Info> | null = null;
/** Що повідомив обробник під час останнього запуску: health не будить закритий через бездіяльність обробник. */
let lastInfo: Info | null = null;
function init() {
  ready ??= call<Info>({ type: "init", base: base() } as Omit<Request, "seq">).then((i) => (lastInfo = i));
  ready.catch(() => (ready = null));
  return ready;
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
        const next = (await allJobs()).filter((j) => j.status === "queued").sort((a, b) => a.created.localeCompare(b.created))[0];
        if (!next) break;
        await run(next);
      }
    }
  } finally {
    running = false;
  }
}

async function run(job: StoredJob) {
  job.status = "running";
  job.started = now();
  await putJob(job);
  try {
    const file = await getFile(job.id);
    if (!file) throw new Error("Файл кадру зник зі сховища браузера");
    await init();
    const buf = await file.arrayBuffer();
    job.result = await call<Result>({ type: "process", buf, name: job.filename, mime: job.mime, params: job.params as Params } as Omit<Request, "seq">, [buf], JOB_TIMEOUT_S);
    job.status = "done";
  } catch (e) {
    job.status = "failed";
    job.error = (e as Error).message;
  }
  job.finished = now();
  await putJob(job);
}

const now = () => isoUtc(new Date());

// ---------------------------------------------------------------- параметри (як _parse_params сервера)

function parseFloatIn(name: string, raw: string, lo: number, hi: number): number {
  const v = Number(raw.trim().replace(",", "."));
  if (raw.trim() === "" || !Number.isFinite(v)) throw new ApiError(`${name}: очікується число`);
  if (v < lo || v > hi) throw new ApiError(`${name}: має бути в межах ${lo}…${hi}`);
  return v;
}

function parseParams(fields: Record<string, string>): Params {
  const p: Params = {};
  const has = (k: string) => !!fields[k]?.trim();
  if (has("time")) {
    const raw = fields.time.trim();
    const t = new Date(raw);
    if (!/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(raw) || Number.isNaN(t.getTime()))
      throw new ApiError("time: очікується ISO 8601, напр. 2024-11-01T22:30:01+02:00");
    if (!/(Z|[+-]\d\d:?\d\d)$/i.test(raw)) throw new ApiError("time: вкажіть часовий пояс (+02:00 або Z)");
    p.time = isoUtc(t);
  }
  if (has("lat") !== has("lon")) throw new ApiError("lat і lon передаються разом");
  if (has("lat")) {
    p.lat = parseFloatIn("lat", fields.lat, -90, 90);
    p.lon = parseFloatIn("lon", fields.lon, -180, 180);
  }
  if (has("elevation_m")) p.elevation_m = parseFloatIn("elevation_m", fields.elevation_m, -500, 9000);
  if (has("fov_deg")) p.fov_deg = parseFloatIn("fov_deg", fields.fov_deg, 1, 180);
  if (has("fallback_lat") !== has("fallback_lon")) throw new ApiError("fallback_lat і fallback_lon передаються разом");
  if (has("fallback_lat")) {
    p.fallback_lat = parseFloatIn("fallback_lat", fields.fallback_lat, -90, 90);
    p.fallback_lon = parseFloatIn("fallback_lon", fields.fallback_lon, -180, 180);
  }
  if (has("fallback_elevation_m"))
    p.fallback_elevation_m = parseFloatIn("fallback_elevation_m", fields.fallback_elevation_m, -500, 9000);
  return p;
}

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

// Черга — одна на браузер: її веде лише вкладка, що тримає блокування (лідер). Решта лише
// додають кадри в IndexedDB і будять лідера. Коли лідера закривають, блокування переходить
// до іншої вкладки, і та повертає в чергу кадр, який лідер не встиг дообробити.
// Без navigator.locks (старі браузери) кожна вкладка вважає себе лідером, як раніше.
const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("skylabel");
let leader = false;

/** Повідомити інші вкладки (і власну сторінку), що кадри змінилися. */
function changed() {
  channel?.postMessage("changed");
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
  const lead = async () => {
    leader = true;
    // Попередній лідер закрився посеред обробки: повернути ці кадри в чергу
    for (const j of await allJobs())
      if (j.status === "running") {
        j.status = "queued";
        j.started = null;
        await putJob(j);
      }
    await pump();
  };
  if (navigator.locks)
    void navigator.locks.request("skylabel-queue", () => lead().then(() => new Promise<never>(() => {})));
  else void lead();
}

export const localApi = {
  async health(): Promise<Health> {
    startQueue();
    const queue = (await allJobs()).filter((j) => j.status === "queued" || j.status === "running").length;
    try {
      const info = lastInfo ?? (await init());
      return {
        status: "ok", version: VERSION, solvers: { "tetra3 (WASM)": info.tetra3_stars > 0 },
        catalog_stars: info.catalog_stars, ephemeris: "astronomy-engine", default_location: DEFAULT_LOCATION,
        queue_length: queue,
      };
    } catch (e) {
      console.error(e);
      return {
        status: "no_catalog", version: VERSION, solvers: { "tetra3 (WASM)": false }, catalog_stars: 0,
        ephemeris: "astronomy-engine", default_location: DEFAULT_LOCATION, queue_length: queue,
      };
    }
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
    if (j.status === "running") throw new ApiError("Задача зараз обробляється");
    await tx("jobs", "readwrite", (s) => s.delete(id));
    changed();
    await tx("files", "readwrite", (s) => s.delete(id));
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
    await init();
    j.result = await call<Result>({ type: "reobserve", result: j.result, params } as Omit<Request, "seq">, [], OBSERVE_TIMEOUT_S);
    Object.assign(j.params, params);
    await putJob(j);
    return withLinks(j, true);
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
      await tx("files", "readwrite", (s) => s.put(file, id));
      await putJob(job);
    } catch (e) {
      await tx("files", "readwrite", (s) => s.delete(id)).catch(() => {});
      if ((e as DOMException)?.name === "QuotaExceededError")
        throw new ApiError("У сховищі браузера забракло місця: видаліть старі кадри зі списку й спробуйте ще раз");
      throw new ApiError(`Не вдалося зберегти кадр у сховищі браузера: ${(e as Error).message}`);
    }
    onProgress(1);
    kick();
    return withLinks(job, false);
  },
};
