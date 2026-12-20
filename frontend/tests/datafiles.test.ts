// Завантаження даних: адреси з хешем, .gz, хостинг, що розпаковує сам, Cache Storage і заміна версій.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { gzipSync } from "node:zlib";
import { DataFiles } from "../src/engine/catalog";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  delete (globalThis as { caches?: unknown }).caches;
});

/** Підробний хостинг: шлях → байти; рахує запити. */
function host(files: Record<string, Uint8Array<ArrayBuffer> | string>, opts: { decodeGz?: boolean } = {}) {
  const hits: string[] = [];
  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    hits.push(url.replace("https://x/data/", ""));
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

const manifest = (v: string) => JSON.stringify({
  tetra3: "0.14.0",
  files: { "tetra3.db": { sha256: v, gz: true }, "names.json": { sha256: "n1" } },
});
const db = new TextEncoder().encode("база ".repeat(1000));

test("стиснутий файл розпаковується, адреса з хешем", async () => {
  const hits = host({ "manifest.json": manifest("a1"), "tetra3.db.gz": gzipSync(db) });
  const f = await DataFiles.open("https://x/data/");
  assert.equal(f.tetra3Version, "0.14.0");
  assert.equal(f.url("tetra3.db"), "https://x/data/tetra3.db.gz?v=a1");
  assert.deepEqual(new Uint8Array(await (await f.fetch("tetra3.db")).arrayBuffer()), db);
  assert.deepEqual(hits, ["manifest.json", "tetra3.db.gz?v=a1"]);
});

test("хостинг сам розпакував .gz (Content-Encoding: gzip) — байти беруться як є", async () => {
  host({ "manifest.json": manifest("a1"), "tetra3.db.gz": gzipSync(db) }, { decodeGz: true });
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
  const files: Record<string, Uint8Array<ArrayBuffer> | string> = { "manifest.json": manifest("a1"), "tetra3.db.gz": gzipSync(db) };
  let hits = host(files);
  await (await (await DataFiles.open("https://x/data/")).fetch("tetra3.db")).arrayBuffer();
  hits = host(files);
  await (await (await DataFiles.open("https://x/data/")).fetch("tetra3.db")).arrayBuffer();
  assert.deepEqual(hits, ["manifest.json"], "вдруге — лише маніфест");
  files["manifest.json"] = manifest("b2");
  hits = host(files);
  await (await (await DataFiles.open("https://x/data/")).fetch("tetra3.db")).arrayBuffer();
  assert.deepEqual(hits, ["manifest.json", "tetra3.db.gz?v=b2"]);
  assert.deepEqual([...store.keys()], ["https://x/data/tetra3.db.gz?v=b2"], "стару версію видалено");
});

test("відсутній файл — зрозуміла помилка", async () => {
  host({ "manifest.json": manifest("a1") });
  const f = await DataFiles.open("https://x/data/");
  await assert.rejects(f.fetch("tetra3.db"), /Не вдалося завантажити tetra3\.db: 404/);
});
