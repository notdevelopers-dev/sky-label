// HTTP-клієнт API сервера (sky_label/server.py, README). Підключається як «@backend» у серверній збірці.

import type { Backend, Health, Job, ObservationUpdate } from "./api";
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

export const backend: Backend = {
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
