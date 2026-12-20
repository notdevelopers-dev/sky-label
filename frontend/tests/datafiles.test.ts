// Завантаження даних: адреси з хешем, .gz, хостинг, що розпаковує сам, Cache Storage, заміна версій
// і перевірка вмісту за хешем.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { DataFiles } from "../src/engine/catalog";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  delete (globalThis as { caches?: unknown }).caches;
});

/** Підробний хостинг: шлях → байти; рахує запити. */
function host(files: Record<string, Uint8Array<ArrayBuffer> | string>, opts: { decodeGz?: boolean; modes?: string[] } = {}) {
  const hits: string[] = [];
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    hits.push(url.replace("https://x/data/", ""));
    opts.modes?.push(init?.cache ?? "default");
    const path = url.replace("https://x/data/", "").split("?")[0];
    let body = files[path];
    if (body === undefined) return new Response("нема", { status: 404 });
    if (opts.decodeGz && path.endsWith(".gz")) body = new Uint8Array(await new Response(new Blob([body as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
    return new Response(body);
  }) as typeof fetch;
  return hits;
}

/** Cache Storage у пам'яті — лише те, чим користується DataFiles. */
function memoryCaches() {
  const store = new Map<string, Response>();
  const cache = {
    match: async (url: string) => store.get(url)?.clone(),
    put: async (url: string, r: Response) => void store.set(url, new Response(await r.arrayBuffer())),
    keys: async () => [...store.keys()].map((u) => new Request(u)),
    delete: async (req: Request) => store.delete(req.url),
  };
  (globalThis as { caches?: unknown }).caches = { open: async () => cache };
  return store;
}

const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex").slice(0, 16);
const db = new TextEncoder().encode("база ".repeat(1000));
const dbGz = new Uint8Array(gzipSync(db));
/** Маніфест зі справжніми хешами: packed — стиснута база, raw — розпакована. */
const manifest = (packed: Uint8Array = dbGz, raw: Uint8Array = db) => JSON.stringify({
  tetra3: "0.14.0",
  files: { "tetra3.db": { sha256: sha(packed), raw_sha256: sha(raw), gz: true }, "names.json": { sha256: sha("{}") } },
});
const v = sha(dbGz);
/** Та сама стиснута база з одним зіпсованим байтом (gzip на повторах дуже малий, обрізання не годиться). */
const broken = Uint8Array.from(dbGz);
broken[broken.length - 5] ^= 0xff;

test("стиснутий файл розпаковується, адреса з хешем", async () => {
  const hits = host({ "manifest.json": manifest(), "tetra3.db.gz": dbGz });
  const f = await DataFiles.open("https://x/data/");
  assert.equal(f.tetra3Version, "0.14.0");
  assert.equal(f.url("tetra3.db"), `https://x/data/tetra3.db.gz?v=${v}`);
  assert.deepEqual(new Uint8Array(await (await f.fetch("tetra3.db")).arrayBuffer()), db);
  assert.deepEqual(hits, ["manifest.json", `tetra3.db.gz?v=${v}`]);
});

test("хостинг сам розпакував .gz (Content-Encoding: gzip) — байти беруться як є", async () => {
  host({ "manifest.json": manifest(), "tetra3.db.gz": dbGz }, { decodeGz: true });
  const f = await DataFiles.open("https://x/data/");
  assert.deepEqual(new Uint8Array(await (await f.fetch("tetra3.db")).arrayBuffer()), db);
});

test("без маніфесту — звичайні адреси", async () => {
  host({ "names.json": "{}" });
  const f = await DataFiles.open("https://x/data/");
  assert.equal(f.url("names.json"), "https://x/data/names.json");
  assert.equal(f.tetra3Version, undefined);
  assert.deepEqual(await (await f.fetch("names.json")).json(), {});
});

test("повторне відкриття бере дані з Cache Storage, нова версія замінює стару", async () => {
  const store = memoryCaches();
  const files: Record<string, Uint8Array<ArrayBuffer> | string> = { "manifest.json": manifest(), "tetra3.db.gz": dbGz };
  let hits = host(files);
  await (await (await DataFiles.open("https://x/data/")).fetch("tetra3.db")).arrayBuffer();
  hits = host(files);
  await (await (await DataFiles.open("https://x/data/")).fetch("tetra3.db")).arrayBuffer();
  assert.deepEqual(hits, ["manifest.json"], "вдруге — лише маніфест");
  const db2 = new TextEncoder().encode("нова база ".repeat(1000)), db2Gz = gzipSync(db2), v2 = sha(db2Gz);
  files["manifest.json"] = manifest(db2Gz, db2);
  files["tetra3.db.gz"] = db2Gz;
  hits = host(files);
  const got = await (await (await DataFiles.open("https://x/data/")).fetch("tetra3.db")).arrayBuffer();
  assert.deepEqual(new Uint8Array(got), db2);
  assert.deepEqual(hits, ["manifest.json", `tetra3.db.gz?v=${v2}`]);
  assert.deepEqual([...store.keys()], [`https://x/data/tetra3.db.gz?v=${v2}`], "стару версію видалено");
});

test("відсутній файл — зрозуміла помилка", async () => {
  host({ "manifest.json": manifest() });
  const f = await DataFiles.open("https://x/data/");
  await assert.rejects(f.fetch("tetra3.db"), /Не вдалося завантажити tetra3\.db: 404/);
});

test("пошкоджений запис у Cache Storage видаляється й завантажується знову", async () => {
  const store = memoryCaches();
  const url = `https://x/data/tetra3.db.gz?v=${v}`;
  store.set(url, new Response(dbGz.subarray(0, dbGz.length >> 1))); // обрізаний файл
  const hits = host({ "manifest.json": manifest(), "tetra3.db.gz": dbGz });
  const f = await DataFiles.open("https://x/data/");
  assert.deepEqual(new Uint8Array(await (await f.fetch("tetra3.db")).arrayBuffer()), db);
  assert.deepEqual(hits, ["manifest.json", `tetra3.db.gz?v=${v}`]);
  assert.deepEqual(new Uint8Array(await store.get(url)!.arrayBuffer()), dbGz, "у кеші тепер цілий файл");
});

test("мережа віддала зіпсований файл — друга спроба повз HTTP-кеш", async () => {
  const store = memoryCaches();
  const files: Record<string, Uint8Array<ArrayBuffer> | string> = { "manifest.json": manifest(), "tetra3.db.gz": broken };
  const modes: string[] = [];
  host(files, { modes });
  const hosted = globalThis.fetch;
  // Звичайний запит дістає зіпсовану копію (наче з HTTP-кешу), запит повз кеш — цілу
  globalThis.fetch = ((input: string | URL, init?: RequestInit) => {
    files["tetra3.db.gz"] = init?.cache === "reload" ? dbGz : broken;
    return hosted(input, init);
  }) as typeof fetch;
  const f = await DataFiles.open("https://x/data/");
  assert.deepEqual(new Uint8Array(await (await f.fetch("tetra3.db")).arrayBuffer()), db);
  assert.deepEqual(modes, ["no-cache", "default", "reload"]);
  assert.deepEqual(new Uint8Array(await store.get(`https://x/data/tetra3.db.gz?v=${v}`)!.arrayBuffer()), dbGz);
});

test("файл двічі пошкоджений — помилка, у кеш нічого не потрапляє", async () => {
  const store = memoryCaches();
  host({ "manifest.json": manifest(), "tetra3.db.gz": broken });
  const f = await DataFiles.open("https://x/data/");
  await assert.rejects(f.fetch("tetra3.db"), /tetra3\.db завантажився пошкодженим/);
  assert.equal(store.size, 0);
});

test("маніфест без хешу файлу — без перевірки", async () => {
  host({ "manifest.json": JSON.stringify({ files: { "names.json": { sha256: "" } } }), "names.json": "{\"a\":1}" });
  const f = await DataFiles.open("https://x/data/");
  assert.deepEqual(await (await f.fetch("names.json")).json(), { a: 1 });
});
