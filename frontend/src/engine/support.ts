// Чи вміє браузер усе, що потрібно статичній версії. Перевіряється в головному потоці при
// старті: без цього застарілий браузер показав би порожню сторінку чи вічне «завантаження».

/** Мінімальні версії, з якими є все потрібне (module workers і DecompressionStream у Firefox, OffscreenCanvas 2D у Safari). */
export const MIN_BROWSERS = "Chrome чи Edge 107+, Safari 16.4+ (iOS 16.4+), Firefox 114+";

/** Чого бракує цьому браузеру; порожній список — усе є. */
export function missingFeatures(): string[] {
  const missing: string[] = [];
  const need = (ok: () => unknown, what: string) => {
    try {
      if (!ok()) missing.push(what);
    } catch {
      missing.push(what);
    }
  };
  need(() => typeof WebAssembly === "object" && WebAssembly.compile, "WebAssembly");
  need(() => typeof indexedDB !== "undefined" && indexedDB, "IndexedDB (сховище кадрів; у приватному режимі деякі браузери його вимикають)");
  need(() => typeof DecompressionStream === "function", "DecompressionStream (розпакування даних)");
  need(() => typeof createImageBitmap === "function", "createImageBitmap (декодування фото)");
  need(() => typeof OffscreenCanvas === "function" && new OffscreenCanvas(1, 1).getContext("2d"), "OffscreenCanvas 2D (пікселі фото в окремому потоці)");
  need(moduleWorkers, "Web Worker з модулями (обробка в окремому потоці)");
  need(() => typeof BigInt === "function" && DataView.prototype.setBigUint64, "BigInt (годинник для tetra3)");
  return missing;
}

/** Module workers: браузер читає поле type з параметрів, лише якщо його підтримує (до створення самого Worker). */
function moduleWorkers(): boolean {
  if (typeof Worker !== "function") return false;
  let supported = false;
  const opts = {
    get type() {
      supported = true;
      return "module" as const;
    },
  };
  try {
    // Навмисно хибна адреса: параметри читаються до розбору адреси, тож Worker не створюється
    new Worker("http://[", opts).terminate();
  } catch {
    // очікувано
  }
  return supported;
}

/** Ідентифікатор кадру. crypto.randomUUID є лише на https і localhost, getRandomValues — скрізь. */
export function newId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}
