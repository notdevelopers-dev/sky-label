// Статична версія: розділ довідки «Пам'ять і сховище» — скільки пам'яті потребує кадр, межа кадру
// в мегапікселях і межа сховища для кадрів. Обидва налаштування — у localStorage (storage.ts).

import { api } from "./api";
import {
  autoMegapixels, deviceMemoryGb, estimateMemoryMb, MAX_MP_KEY, MP_CHOICES, STORAGE_CHOICES, STORAGE_LIMIT_KEY,
} from "./engine/limits";
import { help } from "./layout";
import { load, save } from "./storage";
import { h, num } from "./util";

/** Розмір у байтах — коротко, як у провіднику. */
export function fmtBytes(bytes: number): string {
  const mb = bytes / 2 ** 20;
  if (mb < 1) return `${num(bytes / 1024, 0)} КБ`;
  if (mb < 1024) return `${num(mb, mb < 10 ? 1 : 0)} МБ`;
  return `${num(mb / 1024, 1)} ГБ`;
}

const fmtMb = (mb: number) => fmtBytes(mb * 2 ** 20);

/** Межа кадру, вибрана користувачем; null — автоматична. */
export const userMegapixels = () => load<number | null>(MAX_MP_KEY, null);

function option(value: string, text: string, selected: boolean): HTMLOptionElement {
  const o = h("option", { value }, text);
  o.selected = selected;
  return o;
}

/** Вибір межі кадру й пояснення, що вона означає для пам'яті. */
function megapixelSetting(): HTMLElement[] {
  const auto = autoMegapixels();
  const gb = deviceMemoryGb();
  const user = userMegapixels();
  const select = h("select", { id: "max-mp" },
    option("", `Автоматично — ${auto} Мп`, user == null),
    ...MP_CHOICES.map((mp) => option(String(mp), `${mp} Мп${mp > auto ? " — більше за автоматичну" : ""}`, user === mp)));
  const note = h("p.setting-note");
  const render = () => {
    const mp = userMegapixels() ?? auto;
    note.replaceChildren(
      `Кадр ${mp} Мп потребує на піку обробки до ~${fmtMb(estimateMemoryMb(mp, "raster"))} пам'яті (JPG, PNG) ` +
      `чи ~${fmtMb(estimateMemoryMb(mp, "dng-jxl"))} (DNG з телефона). `,
      mp > auto
        ? h("span.warn", {}, "Це більше за автоматичну межу для цього пристрою: якщо пам'яті забракне, браузер закриє чи перезавантажить вкладку. " +
          "Після двох таких спроб кадр позначається як невдалий, а решта кадрів обробляється далі.")
        : "Більший кадр буде відхилено ще до обробки.");
  };
  select.addEventListener("change", () => {
    save(MAX_MP_KEY, select.value ? Number(select.value) : null);
    render();
  });
  render();
  return [
    h("p", {}, gb
      ? `Браузер повідомляє ~${num(gb, gb < 1 ? 1 : 0)} ГБ пам'яті пристрою (Chrome і Edge округлюють це число й обмежують зверху). `
      : "Браузер не повідомляє, скільки пам'яті в пристрою (так у Safari й Firefox). ",
    `Автоматична межа кадру — ${auto} Мп. Точно виміряти пам'ять сторінки браузер не дає, тож нижче — оцінки за розміром кадру (з запасом: так займав пам'яті Chrome); для обробленого кадру вони є на вкладці «Дані».`),
    h("label.setting", {}, h("span", {}, "Найбільший кадр"), select),
    note,
  ];
}

/** Що займають кадри, і межа сховища. */
function storageSetting(): { nodes: HTMLElement[]; refresh: () => Promise<void> } {
  const usage = h("p.storage-usage", {}, "…");
  const limit = load<number | null>(STORAGE_LIMIT_KEY, null);
  const select = h("select", { id: "storage-limit" },
    option("", "Без межі", limit == null),
    ...STORAGE_CHOICES.map((mb) => option(String(mb), fmtMb(mb), limit === mb)));
  const refresh = async () => {
    if (!api.storage) return;
    try {
      const u = await api.storage();
      const frames = u.originals + u.copies + u.results;
      usage.replaceChildren(
        `Кадрів: ${u.jobs}, разом ${fmtBytes(frames)} — оригінали ${fmtBytes(u.originals)}, копії для показу й мініатюри ${fmtBytes(u.copies)}, результати ~${fmtBytes(u.results)}. `,
        u.usage != null
          ? `Усього сайт займає ${fmtBytes(u.usage)}${u.quota ? ` із дозволених браузером ${fmtBytes(u.quota)}` : ""} (з кешем зоряного каталогу).`
          : "");
    } catch (e) {
      usage.textContent = `Не вдалося прочитати сховище: ${(e as Error).message}`;
    }
  };
  select.addEventListener("change", async () => {
    save(STORAGE_LIMIT_KEY, select.value ? Number(select.value) : null);
    await api.prune?.().catch(() => 0);
    await refresh();
  });
  return {
    refresh,
    nodes: [
      usage,
      h("label.setting", {}, h("span", {}, "Зберігати кадри до"), select),
      h("p.setting-note", {}, "Коли кадри разом займуть більше, найстаріші оброблені видаляться самі. Щойно оброблений кадр і кадри в черзі не видаляються."),
    ],
  };
}

/** Розділ довідки; дані про сховище оновлюються щоразу, як довідку відкривають. */
export function resourcesSection(): HTMLElement[] {
  const storage = storageSetting();
  // Довідку відкривають кнопкою й клавішею «?»: стежимо за самим атрибутом open
  new MutationObserver(() => {
    if (help().open) void storage.refresh();
  }).observe(help(), { attributes: true, attributeFilter: ["open"] });
  addEventListener("skylabel:changed", () => {
    if (help().open) void storage.refresh();
  });
  return [
    h("h2", {}, "Пам'ять і сховище"),
    ...megapixelSetting(),
    ...storage.nodes,
  ];
}
