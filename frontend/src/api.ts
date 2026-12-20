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
  links: { self: string; preview: string; original: string };
  result?: Result | null;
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

// Окремим модулем, бо його імпортує й engine/local.ts (цикл з await import() завис би)
export { ApiError } from "./errors";
import { ApiError } from "./errors";

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init);
  if (!r.ok) {
    let msg = `${r.status} ${r.statusText}`;
    try {
      msg = (await r.json()).error ?? msg;
    } catch {
      /* не JSON */
    }
    throw new ApiError(msg);
  }
  return (r.status === 204 ? undefined : await r.json()) as T;
}

const httpApi = {
  health: () => call<Health>("/api/health"),
  jobs: () => call<Job[]>("/api/jobs"),
  job: (id: string) => call<Job>(`/api/jobs/${id}`),
  remove: (id: string) => call<void>(`/api/jobs/${id}`, { method: "DELETE" }),
  observe: (id: string, body: ObservationUpdate) =>
    call<Job>(`/api/jobs/${id}/observation`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),

  /** Завантаження через XHR, бо fetch не повідомляє про прогрес відправлення. */
  upload(form: FormData, onProgress: (fraction: number) => void): Promise<Job> {
    const file = form.get("file");
    const size = file instanceof File ? file.size : 0;
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/jobs");
      xhr.responseType = "json";
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
      xhr.onload = () => {
        if (xhr.status === 202) resolve(xhr.response as Job);
        else if (xhr.response?.error) reject(new ApiError(xhr.response.error));
        else if (xhr.status === 413)
          // Сам SkyLabel відповідає на завеликий файл кодом 400 з поясненням,
          // тож 413 без тіла JSON приходить від проксі перед ним (у nginx за замовчуванням 1 МБ)
          reject(new ApiError(`Файл (${(size / 1048576).toFixed(1)} МБ) відхилив проксі перед SkyLabel (413). ` +
            "Збільште в ньому ліміт тіла запиту, напр. для nginx: client_max_body_size 300m;"));
        else reject(new ApiError(`Помилка сервера: ${xhr.status} ${xhr.statusText}`.trim()));
      };
      xhr.onerror = () => reject(new ApiError("Сервер недоступний"));
      xhr.send(form);
    });
  },
};

/** Статична збірка (vite --mode static) обходиться без сервера. */
export const STATIC = import.meta.env.MODE === "static";
// У серверній збірці гілка з import() вирізається разом з усім рушієм
export const api: typeof httpApi = STATIC ? (await import("./engine/local")).localApi : httpApi;
