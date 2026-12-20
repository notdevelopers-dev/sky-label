// Web Worker статичної версії: тримає каталог і tetra3 у пам'яті й обробляє кадри поза головним потоком.

import { DataFiles, loadCatalog } from "./catalog";
import { JxlDecoder } from "./jxl";
import { estimateMemoryMb, setMaxMegapixels, UnsupportedImage, type FrameKind } from "./limits";
import jxlUrl from "./jxl.wasm?url";
import { process, reobserve, type Engine, type Params } from "./pipeline";
import { Tetra3 } from "./tetra3";
import wasmUrl from "./tetra3.wasm?url";
import type { Result } from "../api";

/** Відповідь на process: результат (як result.json) і мініатюра для списку. */
export interface ProcessReply {
  result: Result;
  thumb: Blob | null;
  /** Зменшена копія для показу (лише на прохання: коли оригінал не зберігається). */
  display: Blob | null;
  /** Розмір кадру й пам'ять обробки (решту FrameStats — час — доповнює local.ts). */
  stats: { width: number; height: number; kind: FrameKind; memory_mb: number; wasm_mb: number };
}

export type Request =
  | { type: "init"; seq: number; base: string }
  | { type: "process"; seq: number; buf: ArrayBuffer; name: string; mime: string; params: Params; display: boolean; maxMp: number | null }
  | { type: "reobserve"; seq: number; result: Result; params: Params };

export type Reply =
  | { seq: number; ok: true; value: unknown }
  | { seq: number; ok: false; error: string; fatal: boolean };

let engine: Promise<Engine> | null = null;
/** Декодер JPEG XL останнього кадру (null — кадр без таких плиток): для виміру його пам'яті. */
let lastJxl: JxlDecoder | null = null;

const OUT_OF_MEMORY = /allocation failed|out of memory|invalid (typed )?array( buffer)? length|cannot allocate/i;

function init(base: string): Promise<Engine> {
  engine ??= (async () => {
    const files = await DataFiles.open(base + "data/");
    const [{ catalog, lines }, tetra3] = await Promise.all([
      loadCatalog(files),
      Tetra3.load(wasmUrl, () => files.fetch("tetra3.db"), files.tetra3Version),
    ]);
    return { catalog, lines, tetra3, fovRange: files.tetra3Fov, jxl: async () => (lastJxl = await JxlDecoder.load(jxlUrl)) };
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
      let thumb: Blob | null = null, display: Blob | null = null;
      const e = await engine;
      setMaxMegapixels(msg.maxMp);
      lastJxl = null;
      const result = await process(e, msg.buf, msg.name, msg.mime, msg.params,
        { display: msg.display, done: (t, d) => ((thumb = t), (display = d)) });
      const { width, height } = result.image;
      const kind: FrameKind = result.image.kind === "raster" ? "raster" : lastJxl ? "dng-jxl" : "dng";
      const wasm = e.tetra3.memoryBytes + ((lastJxl as JxlDecoder | null)?.peakBytes ?? 0);
      lastJxl = null;
      const stats = { width, height, kind, memory_mb: estimateMemoryMb((width * height) / 1e6, kind), wasm_mb: Math.round(wasm / 2 ** 20) };
      return { result, thumb, display, stats } satisfies ProcessReply;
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
    // Пастка WASM (паніка tetra3 — panic = "abort") лишає модуль у невідомому стані, а нестача
    // пам'яті — роздуту купу: такий обробник треба замінити новим, а не обробляти ним далі
    // RangeError — не завжди пам'ять (переповнення стеку, невірний зсув масиву — це вади коду): «пам'ять»
    // лише за відомими текстами V8, SpiderMonkey і JavaScriptCore, решта — звичайна помилка з повним текстом
    const oom = e instanceof RangeError && OUT_OF_MEMORY.test(e.message);
    const fatal = e instanceof WebAssembly.RuntimeError || oom;
    let error = (e as Error).message ?? String(e);
    if (e instanceof WebAssembly.RuntimeError) error = `Збій розв'язувача tetra3 (${error}). Обробник перезапущено, спробуйте ще раз.`;
    else if (oom) error = `Забракло пам'яті (${error}). Спробуйте менший кадр.`;
    else if (!(e instanceof UnsupportedImage)) console.error(e); // стек — у консоль: це, найімовірніше, вада
    (self as unknown as Worker).postMessage({ seq: msg.seq, ok: false, error, fatal } satisfies Reply);
  }
};
