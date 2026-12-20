// Декодер JPEG XL у WebAssembly (wasm/jxl-web, jxl-oxide) — для плиток лінійних DNG.
// Модуль завантажується лише тоді, коли трапився такий DNG, і живе один файл: після нього
// його пам'ять (десятки МБ на плитку) віддається збирачу сміття разом з екземпляром.

import { UnsupportedImage } from "./limits";
interface Exports {
  memory: WebAssembly.Memory;
  jxl_alloc(len: number): number;
  jxl_decode(ptr: number, len: number): number;
  jxl_width(): number;
  jxl_height(): number;
  jxl_channels(): number;
  jxl_bits(): number;
  jxl_out(): number;
  jxl_err_ptr(): number;
  jxl_err_len(): number;
  jxl_release(): void;
}

export interface JxlTile {
  width: number;
  height: number;
  channels: number;
  bits: number;
  /** Цілі відліки (0…2^bits − 1), рядок за рядком, канали чергуються. Копія, не вид пам'яті модуля. */
  data: Uint16Array;
}

const modules = new Map<string, Promise<WebAssembly.Module>>();

function compile(url: string): Promise<WebAssembly.Module> {
  let m = modules.get(url);
  if (!m) {
    m = WebAssembly.compileStreaming(fetch(url, { cache: "force-cache" })).catch(async () =>
      WebAssembly.compile(await (await fetch(url, { cache: "force-cache" })).arrayBuffer()));
    m.catch(() => modules.delete(url)); // наступна спроба — з нуля
    modules.set(url, m);
  }
  return m;
}

export class JxlDecoder {
  private constructor(private x: Exports | null, private readonly mod: WebAssembly.Module) {}

  /** Найбільша пам'ять модуля за час роботи, байтів (лінійна пам'ять WASM лише росте, поки її не звільнити). */
  peakBytes = 0;

  /** url — адреса jxl.wasm (у збірці — з хешем від Vite, у Node — шлях до файлу). */
  static async load(url: string): Promise<JxlDecoder> {
    const mod = await compile(url);
    return new JxlDecoder(null, mod);
  }

  private exports(): Exports {
    this.x ??= new WebAssembly.Instance(this.mod, {}).exports as unknown as Exports;
    return this.x;
  }

  decode(bytes: Uint8Array): JxlTile {
    const x = this.exports();
    try {
      const p = x.jxl_alloc(bytes.length);
      new Uint8Array(x.memory.buffer, p, bytes.length).set(bytes);
      if (x.jxl_decode(p, bytes.length)) {
        const msg = new TextDecoder().decode(new Uint8Array(x.memory.buffer, x.jxl_err_ptr(), x.jxl_err_len()));
        throw new UnsupportedImage(`Плитка DNG: ${msg}`);
      }
      const width = x.jxl_width(), height = x.jxl_height(), channels = x.jxl_channels();
      const data = new Uint16Array(x.memory.buffer, x.jxl_out(), width * height * channels).slice();
      this.peakBytes = Math.max(this.peakBytes, x.memory.buffer.byteLength);
      return { width, height, channels, bits: x.jxl_bits(), data };
    } catch (e) {
      if (e instanceof WebAssembly.RuntimeError) {
        // Паніка в декодері (panic = "abort") лишає екземпляр у невідомому стані: наступна плитка — з новим
        this.x = null;
        // Нестача пам'яті всередині модуля теж закінчується пасткою, тож причин дві
        throw new UnsupportedImage(`Збій декодера JPEG XL (${e.message}): файл пошкоджений або завеликий для пам'яті цього пристрою.`);
      }
      throw e;
    }
  }

  /** Звільнити пам'ять модуля (наступний decode створить новий екземпляр). */
  release(): void {
    this.x = null;
  }
}
