// Завантаження фото: форма в лівій панелі, «+» на смужці, кнопка на головній,
// перетягування будь-куди у вікно. Підказка, яке місце візьметься для фото без GPS.

import { api, STATIC, type Health, type Job } from "./api";
import { MAX_FILE_MB } from "./engine/limits";
import { resourcesSection } from "./resources";
import { toast, uploadFormVisible } from "./layout";
import { acceptPastedPair, fillTzSelect, fmtPlace, geolocate, getHome, isoWithOffset, setHome, tzFollowsDate } from "./place";
import { load, save } from "./storage";
import { $, h, num } from "./util";

// На сенсорному екрані перетягувати нічого: там «торкніться й виберіть»
const TOUCH = matchMedia("(hover: none) and (pointer: coarse)").matches;
const DZ_TITLE = TOUCH ? "Виберіть фото неба" : "Перетягніть фото неба";
const SUPPORTED = (TOUCH ? "з галереї чи файлів · " : "або натисніть, щоб вибрати · ") +
  (STATIC ? "JPG, PNG, WebP, DNG; HEIC — у Safari" : "JPG, PNG, HEIC, RAW/DNG");

let onUploaded: (job: Job) => void = () => {};
let health: () => Health | null = () => null;
let resetTz: () => void = () => {};

const form = () => $<HTMLFormElement>("#upload");
const field = <T extends HTMLInputElement | HTMLSelectElement = HTMLInputElement>(name: string) =>
  form().elements.namedItem(name) as T;

/** Підказка у формі: яке місце візьметься для фото без GPS. */
export function renderLocHint() {
  const el = $("#default-loc");
  const home = getHome();
  if (home) {
    el.replaceChildren(`Для фото без GPS береться ваше звичне місце: ${fmtPlace(home)}. `,
      h("button.link", { type: "button", onclick: () => { setHome(null); renderLocHint(); } }, "Забути"));
  } else {
    const dl = health()?.default_location;
    el.replaceChildren(dl
      ? `Для фото без GPS зараз береться місце за замовчуванням сервера (${num(dl.lat, 4)}°, ${num(dl.lon, 4)}°). Вкажіть своє й позначте «запам'ятати» — далі воно братиметься саме.`
      : "");
  }
  field("remember").checked = !home;
  // Підказки в полях — звичне місце, а не чиєсь чуже за замовчуванням
  field("lat").placeholder = home ? String(home.lat) : "напр. 50.45";
  field("lon").placeholder = home ? String(home.lon) : "напр. 30.52";
}

/** Статична версія: чи лишати оригінал фото в браузері після обробки. За замовчуванням — ні:
 *  фото важать мегабайти, а для показу результату досить зменшеної копії. */
const KEEP_KEY = "astro-keep-originals";

/** Додати звичне місце (сервер візьме його, лише якщо в EXIF немає GPS) і вибір щодо оригіналу. */
function appendHome(fd: FormData) {
  if (STATIC && load(KEEP_KEY, false)) fd.append("keep_original", "1");
  const home = getHome();
  if (home) {
    fd.append("fallback_lat", String(home.lat));
    fd.append("fallback_lon", String(home.lon));
    if (home.elevation_m != null) fd.append("fallback_elevation_m", String(home.elevation_m));
  }
}

/** Надіслати й показати прогрес і у формі, і на «+» смужки. */
async function send(fd: FormData) {
  const bar = $("#up-progress");
  const rail = $(".rail-add");
  const progress = (p: number) => {
    bar.style.setProperty("--p", String(p));
    rail.style.setProperty("--p", String(p));
  };
  bar.hidden = false;
  rail.classList.add("busy");
  try {
    onUploaded(await api.upload(fd, progress));
  } finally {
    bar.hidden = true;
    rail.classList.remove("busy");
    progress(0);
  }
}

/** Одразу завантажити файл без форми. Час і місце, якщо треба, можна вказати
 *  вже на сторінці результату. */
export async function quickUpload(f: File) {
  const fd = new FormData();
  fd.append("file", f);
  appendHome(fd);
  toast(`Завантажую ${f.name}…`);
  try {
    await send(fd);
  } catch (err) {
    toast((err as Error).message, "error");
  }
}

/** Відкрити вибір файлу (кнопка на головній): вибране завантажиться одразу. */
export const pickAndUpload = () => $<HTMLInputElement>("#rail-file").click();

function setFile(f: File | null) {
  $("#dropzone").classList.toggle("has-file", !!f);
  $("#dz-title").textContent = f ? f.name : DZ_TITLE;
  $("#dz-sub").textContent = f ? `${num(f.size / 1048576, 1)} МБ · натисніть, щоб замінити` : SUPPORTED;
  $<HTMLButtonElement>("#btn-send").disabled = !f;
  $("#up-error").textContent = "";
}

async function submitForm(e: SubmitEvent) {
  e.preventDefault();
  const f = $<HTMLInputElement>("#file").files?.[0];
  if (!f) return;
  const fd = new FormData();
  fd.append("file", f);
  // Десяткова кома теж годиться: «49,84» → «49.84»
  const val = (n: string) => field(n).value.trim().replace(",", ".");
  if (val("time_local")) fd.append("time", isoWithOffset(val("time_local"), Number(val("tz"))));
  for (const k of ["lat", "lon", "elevation_m", "fov_deg"]) if (val(k)) fd.append(k, val(k));
  if (!!val("lat") !== !!val("lon")) {
    $("#up-error").textContent = "Вкажіть і широту, і довготу.";
    return;
  }
  appendHome(fd);
  const rememberNew = field("remember").checked && val("lat") && val("lon")
    ? { lat: Number(val("lat")), lon: Number(val("lon")), elevation_m: val("elevation_m") ? Number(val("elevation_m")) : null }
    : null;

  const btn = $<HTMLButtonElement>("#btn-send");
  btn.disabled = true;
  try {
    await send(fd);
    if (rememberNew) setHome(rememberNew);
    form().reset();
    fillTzSelect(field<HTMLSelectElement>("tz"));
    resetTz();
    renderLocHint();
    setFile(null);
  } catch (err) {
    $("#up-error").textContent = (err as Error).message;
    btn.disabled = false;
  }
}

async function fillMyPlace() {
  const btn = $<HTMLButtonElement>("#btn-geo");
  const set = (n: string, v: number | null | undefined) => v != null && (field(n).value = String(v));
  btn.disabled = true;
  try {
    const p = await geolocate();
    set("lat", p.lat);
    set("lon", p.lon);
    set("elevation_m", p.elevation_m != null ? Math.round(p.elevation_m) : null);
  } catch (err) {
    $("#up-error").textContent = `Не вдалося отримати місце: ${(err as Error).message}`;
  } finally {
    btn.disabled = false;
  }
}

/** Перетягування файлу будь-куди у вікно. */
function bindDrop() {
  let depth = 0;
  const overlay = $("#drop-overlay");
  window.addEventListener("dragenter", (e) => {
    if (!e.dataTransfer?.types.includes("Files")) return;
    depth++;
    overlay.hidden = false;
  });
  window.addEventListener("dragleave", () => {
    if (--depth <= 0) {
      depth = 0;
      overlay.hidden = true;
    }
  });
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    depth = 0;
    overlay.hidden = true;
    const f = e.dataTransfer?.files[0];
    if (!f) return;
    // Форму не видно — завантажити одразу; інакше покласти файл у форму, щоб дописати час і місце
    if (!uploadFormVisible()) {
      quickUpload(f);
      return;
    }
    const dt = new DataTransfer();
    dt.items.add(f);
    $<HTMLInputElement>("#file").files = dt.files;
    setFile(f);
  });
}

export function initUpload(opts: { onUploaded: (job: Job) => void; health: () => Health | null }) {
  ({ onUploaded, health } = opts);
  $("#dz-title").textContent = DZ_TITLE;
  $("#dz-sub").textContent = SUPPORTED;
  const fileInput = $<HTMLInputElement>("#file");
  fileInput.addEventListener("change", () => setFile(fileInput.files?.[0] ?? null));
  form().addEventListener("submit", submitForm);
  const railFile = $<HTMLInputElement>("#rail-file");
  railFile.addEventListener("change", () => {
    const f = railFile.files?.[0];
    railFile.value = "";
    if (f) quickUpload(f);
  });
  $("#btn-geo").addEventListener("click", fillMyPlace);
  acceptPastedPair(field("lat"), field("lon"));
  bindDrop();
  fillTzSelect(field<HTMLSelectElement>("tz"));
  resetTz = tzFollowsDate(field<HTMLInputElement>("time_local"), field<HTMLSelectElement>("tz"));
  renderLocHint();
  if (STATIC) staticNotes();
}

/** Галочка «Зберігати оригінали»: у формі й у довідці (форма буває згорнута), обидві — одне налаштування.
 *  Діє на кадри, завантажені після зміни. */
function keepToggle(): HTMLElement {
  const box = h("input", { type: "checkbox" });
  // defaultChecked — щоб reset() форми після завантаження не скидав вибір
  box.checked = box.defaultChecked = load(KEEP_KEY, false);
  box.addEventListener("change", () => {
    save(KEEP_KEY, box.checked || null);
    for (const b of document.querySelectorAll<HTMLInputElement>(".keep-original input")) b.checked = b.defaultChecked = box.checked;
  });
  return h("label.check.keep-original", { title: "Інакше після обробки лишаються результат і зменшена копія кадру (до 2048 px)" },
    box, "Зберігати оригінали фото в браузері");
}

/** Розширення, які відкриває статична версія (лінійні DNG — dng.ts; інші RAW — лише сервер). */
export const STATIC_ACCEPT = ".jpg,.jpeg,.png,.webp,.heic,.heif,.avif,.bmp,.dng";

/** Статична версія: що файл не покидає пристрій, які формати й межі. */
function staticNotes() {
  $("#dz-sub").textContent = SUPPORTED;
  // Обидва поля вибору (форма й «+» на смужці): лише те, що браузерна версія читає, — щоб вибір файлу
  // на телефоні показував DNG, але не CR2/NEF/TIFF, які тут однаково не відкриються
  for (const id of ["#file", "#rail-file"]) $<HTMLInputElement>(id).accept = STATIC_ACCEPT;
  $("#up-error").before(
    h("p.hint.local-hint", {}, "🔒 Фото не покидає пристрій: обробка — у вашому браузері."),
    keepToggle());
  $("#help form").before(
    h("h2", {}, "Де обробляються фото"),
    h("p", {}, "Усе — у цьому браузері, на вашому пристрої. Фото нікуди не надсилається. Після обробки тут лишаються результат і зменшена копія кадру (до 2048 px); сам оригінал — лише якщо ввімкнено «Зберігати оригінали фото». Усе видаляється кнопкою в списку кадрів."),
    keepToggle(),
    h("p", {}, `Файл — до ${MAX_FILE_MB} МБ, обробка одного кадру — до 3 хв. `,
      "Кадри обробляються по одному в окремому потоці, тож сторінка не підвисає; за 2 хв без роботи обробник закривається й звільняє пам'ять."),
    ...resourcesSection());
}
