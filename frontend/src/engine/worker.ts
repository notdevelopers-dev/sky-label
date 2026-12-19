// Web Worker статичної версії: тримає каталог і tetra3 у пам'яті й обробляє кадри поза головним потоком.

import { DataFiles, loadCatalog } from "./catalog";
import { process, reobserve, type Engine, type Params } from "./pipeline";
import { Tetra3 } from "./tetra3";
import wasmUrl from "./tetra3.wasm?url";
import type { Result } from "../api";

export type Request =
  | { type: "init"; seq: number; base: string }
  | { type: "process"; seq: number; buf: ArrayBuffer; name: string; mime: string; params: Params }
  | { type: "reobserve"; seq: number; result: Result; params: Params };

export type Reply =
  | { seq: number; ok: true; value: unknown }
  | { seq: number; ok: false; error: string };

let engine: Promise<Engine> | null = null;

function init(base: string): Promise<Engine> {
  engine ??= (async () => {
    const files = await DataFiles.open(base + "data/");
    const [{ catalog, lines }, tetra3] = await Promise.all([
      loadCatalog(files),
      Tetra3.load(wasmUrl, () => files.fetch("tetra3.db")),
    ]);
    return { catalog, lines, tetra3 };
  })();
  engine.catch(() => (engine = null)); // наступна спроба — з нуля
  return engine;
}

async function handle(msg: Request): Promise<unknown> {
  switch (msg.type) {
    case "init": {
      const e = await init(msg.base);
      return { catalog_stars: e.catalog.length, tetra3_stars: e.tetra3.stars, lines: !!e.lines };
    }
    case "process": {
      if (!engine) throw new Error("Рушій не ініціалізовано");
      return process(await engine, msg.buf, msg.name, msg.mime, msg.params);
    }
    case "reobserve":
      return reobserve(msg.result, msg.params);
  }
}

self.onmessage = async (ev: MessageEvent<Request>) => {
  const msg = ev.data;
  try {
    const value = await handle(msg);
    (self as unknown as Worker).postMessage({ seq: msg.seq, ok: true, value } satisfies Reply);
  } catch (e) {
    (self as unknown as Worker).postMessage({ seq: msg.seq, ok: false, error: (e as Error).message ?? String(e) } satisfies Reply);
  }
};
