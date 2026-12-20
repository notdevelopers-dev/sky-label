// Типи й виклики HTTP API бекенда (див. sky_label/server.py і README).
// У статичній збірці (npm run build:static) замість сервера — engine/local.ts: усе рахується в браузері.


export type JobStatus = "queued" | "running" | "done" | "failed";

export interface Health {
  status: "ok" | "no_catalog";
  version: string;
  solvers: Record<string, boolean>;
  catalog_stars: number;
  ephemeris: string;
  default_location: { lat: number; lon: number; elevation_m: number };
  queue_length: number;
  /** Чому обробка зараз неможлива (статична версія: дані не завантажилися, сторінка застаріла). */
  message?: string;
}

export interface Job {
  id: string;
  filename: string;
  original: string;
  status: JobStatus;
  created: string;
  started: string | null;
  finished: string | null;
  error: string | null;
  params: Record<string, string | number>;
  /** thumb — мініатюра для списку (до 320 px); у статичній версії її може не бути. */
  links: { self: string; preview: string; thumb?: string; original: string };
  result?: Result | null;
  /** Лише статична версія: що коштувала обробка кадру на цьому пристрої. */
  stats?: FrameStats;
  /** Лише статична версія: розмір кадру із заголовка файлу, відомий ще до обробки (не для DNG). */
  frame?: { width: number; height: number };
}

/** Статична версія: розмір кадру, пам'ять і час його обробки в браузері. */
export interface FrameStats {
  width: number;
  height: number;
  /** raster — JPG/PNG/…; dng — лінійний DNG без JPEG XL; dng-jxl — із плитками JPEG XL. */
  kind: "raster" | "dng" | "dng-jxl";
  /** Оцінка пам'яті на піку обробки, МБ (engine/limits.ts: estimateMemoryMb). */
  memory_mb: number;
  /** Виміряна пам'ять модулів WebAssembly (tetra3 з базою і, для DNG, декодер JPEG XL), МБ. */
  wasm_mb: number;
  /** Підйом рушія (каталог і база tetra3; 0, якщо він уже працював) і сама обробка кадру, с. */
  engine_s: number;
  process_s: number;
}

/** Статична версія: що займають кадри в сховищі браузера, байтів. */
export interface StorageUsage {
  jobs: number;
  originals: number;
  /** Зменшені копії для показу й мініатюри. */
  copies: number;
  results: number;
  /** navigator.storage.estimate(): усе, що займає сайт (з кешем каталогу), і скільки дозволено. */
  usage: number | null;
  quota: number | null;
}

export interface Star {
  name: string;
  proper_name: string | null;
  designation: string | null;
  constellation: string | null;
  hip: number | null;
  hr: number | null;
  mag: number;
  x: number;
  y: number;
  ra_deg: number;
  dec_deg: number;
  /** in_fit: false — точка поруч є, але в підгонку не ввійшла (пересвічена, подвійна). */
  detection: { index: number; offset_arcsec: number; in_fit?: boolean } | null;
  alt_deg?: number;
  alt_refracted_deg?: number;
  az_deg?: number;
}

export interface Body {
  name: string;
  x: number;
  y: number;
  ra_deg: number;
  dec_deg: number;
  distance_au: number;
  alt_deg: number;
  alt_refracted_deg: number;
  az_deg: number;
  mag: number | null;
  nearest_detection: { index: number; x: number; y: number; offset_px: number; offset_arcsec: number } | null;
}

export interface GridLine {
  kind: "alt" | "az";
  value: number;
  lines: [number, number][][];
}

export interface Solution {
  solver: string;
  solve_ms: number;
  solver_info: Record<string, unknown>;
  center: { ra_deg: number; dec_deg: number };
  fov_deg: [number, number];
  scale_arcsec_per_px: number;
  up_position_angle_deg: number;
  matched_stars: number;
  residual_arcsec: { rms: number; median: number; p90: number; max: number };
  sip_order: number | null;
  /** Модель дисторсії й похибка на зорях, яких підгонка не бачила (у старих результатах немає). */
  distortion?: {
    model: string;
    cv_rms_arcsec: number | null;
    candidates: { model: string; cv_rms_arcsec: number; chosen: boolean }[];
  };
  wcs_header: Record<string, string | number | boolean>;
}

export interface Camera {
  exposure_s: number | null;
  focal_length_mm: number | null;
  focal_length_35mm: number | null;
  iso: number | null;
  make: string | null;
  model: string | null;
  gps_lat: number | null;
  gps_lon: number | null;
  gps_elevation_m: number | null;
  local_time_without_offset: string | null;
}

export interface Result {
  version: number;
  image: { width: number; height: number; kind: string };
  observation: {
    time_utc: string | null;
    time_source: "user" | "exif" | null;
    /** user — вказано вручну, exif — GPS з фото, fallback — звичне місце з браузера,
     *  default — місце за замовчуванням сервера (тобто справжнє місце невідоме). */
    location: { lat: number; lon: number; elevation_m: number; source: "user" | "exif" | "fallback" | "default" };
    /** Попередження про час і місце (вони ж є в загальному warnings). */
    warnings?: string[];
    camera: Camera;
  };
  solved: boolean;
  solution: Solution | null;
  stars: Star[];
  bodies: Body[];
  horizontal: {
    center: { alt_deg: number; alt_refracted_deg: number; az_deg: number };
    alt_range_deg: [number, number];
    zenith_direction_deg: number | null;
    grid: GridLine[];
  } | null;
  /** Лінії сузір'їв у пікселях кадру; у результатах старих версій поля немає. */
  constellations?: { id: string; lines: [number, number][][]; label: [number, number] }[];
  detections: [number, number, number][];
  warnings: string[];
  timings: Record<string, number>;
}

/** Новий час (ISO 8601 з поясом) і/або місце для готового кадру. */
export interface ObservationUpdate {
  time?: string;
  lat?: number;
  lon?: number;
  elevation_m?: number;
}

export { ApiError } from "./errors";

/** Те, що сторінка викликає в бекенда: HTTP-клієнт сервера або локальний рушій статичної версії. */
export interface Backend {
  health(): Promise<Health>;
  jobs(): Promise<Job[]>;
  job(id: string): Promise<Job>;
  remove(id: string): Promise<void>;
  observe(id: string, body: ObservationUpdate): Promise<Job>;
  upload(form: FormData, onProgress: (fraction: number) => void): Promise<Job>;
  /** Лише статична версія: скільки займають кадри в браузері. */
  storage?(): Promise<StorageUsage>;
  /** Лише статична версія: видалити найстаріші кадри понад межу сховища; повертає, скільки видалено. */
  prune?(): Promise<number>;
}

/** Статична збірка (vite --mode static) обходиться без сервера. */
export const STATIC = import.meta.env.MODE === "static";

// «@backend» підміняє Vite за режимом збірки (vite.config.js): httpApi.ts для сервера,
// engine/local.ts для статичної версії. Так у серверну збірку рушій не потрапляє взагалі,
// і не потрібен top-level await з циклом імпортів.
import { backend } from "@backend";
export const api: Backend = backend;
