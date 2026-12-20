// Розділ «Дані й ліцензії» в довідці: хто автори даних і бібліотек, на яких умовах, що змінено.
// Повні тексти — у licenses.txt поруч із ресурсами (scripts/licenses.mjs, обидві збірки).

import { STATIC } from "./api";
import { help } from "./layout";
import { $, h } from "./util";

const link = (href: string, text: string) => h("a", { href, target: "_blank", rel: "noopener noreferrer" }, text);
const CC_BY_SA_4 = () => link("https://creativecommons.org/licenses/by-sa/4.0/deed.uk", "CC BY-SA 4.0");
const CC_BY_NC_3_IGO = () => link("https://creativecommons.org/licenses/by-nc/3.0/igo/deed.uk", "CC BY-NC 3.0 IGO");

/** Додає розділ у кінець довідки (перед кнопкою «Зрозуміло»). */
export function addCredits(): void {
  $("#help form").before(
    h("h2#credits", {}, "Дані й ліцензії"),
    h("ul.credits", {},
      h("li", {}, "Каталог зір і власні назви — ", link("https://github.com/astronexus/HYG-Database", "HYG Database v4.1"),
        ", © David Nash (astronexus), ", CC_BY_SA_4(), ". Змінено: лише зорі до 8-ї величини, власний формат файлів."),
      h("li", {}, "База розпізнавання tetra3 — з каталогів ", link("https://www.cosmos.esa.int/web/gaia/dr3", "Gaia DR3"),
        " (Credit: ESA, Gaia DPAC) і Hipparcos 2 (Credit: ESA), ", CC_BY_NC_3_IGO(), ". ",
        "Ця робота використовує дані місії Gaia Європейського космічного агентства (ESA), оброблені консорціумом Gaia DPAC; ",
        "DPAC фінансують національні установи, передусім учасники Багатосторонньої угоди Gaia."),
      h("li", {}, "Лінії сузір'їв — ", link("https://github.com/ofrohn/d3-celestial", "d3-celestial"),
        ", © 2015 Olaf Frohn, BSD 3-Clause. Змінено: вершини прив'язано до зір HYG."),
      STATIC
        ? h("li", {}, "У браузері працюють ", link("https://github.com/ssmichael1/tetra3rs", "tetra3"),
          " (MIT і Apache-2.0), декодер JPEG XL для DNG ", link("https://github.com/tirr-c/jxl-oxide", "jxl-oxide"),
          " (MIT; обидва у WebAssembly разом із бібліотеками Rust під MIT і BSD), ",
          link("https://github.com/cosinekitty/astronomy", "astronomy-engine"), " (© Don Cross, MIT) і ",
          link("https://github.com/MikeKovarik/exifr", "exifr"), " (© Mike Kovařík, MIT).")
        : h("li", {}, "Ефемерида JPL DE421 (NASA/JPL) через skyfield-data (MIT); розв'язувачі tetra3rs (MIT) і astrometry.net."),
    ),
    h("p.credits-note", {},
      "Файли даних цього сайту поширюються на умовах їхніх джерел: каталог — ", CC_BY_SA_4(), ", база tetra3 — ", CC_BY_NC_3_IGO(),
      " (лише некомерційне використання; на комерційне потрібен дозвіл ESA). Код SkyLabel — MIT. Автори даних і бібліотек не пов'язані з SkyLabel і не схвалювали його. ",
      link(import.meta.env.BASE_URL + "licenses.txt", "Повні тексти ліцензій"), "."),
  );
}

/** Відкриває довідку на розділі «Дані й ліцензії». */
export function openCredits(): void {
  help().showModal();
  $("#credits").scrollIntoView({ block: "start" });
}
