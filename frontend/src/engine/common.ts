// Те, що потрібно і обробнику (worker), і головному потоку (local.ts). Окремий модуль без
// залежностей: інакше local.ts тягнув би в головний потік увесь конвеєр разом з exifr.

/** Місце за замовчуванням (як у сервера): Львів. */
export const DEFAULT_LOCATION = { lat: 49.8397, lon: 24.0297, elevation_m: 300 };

/** Перевірені параметри задачі (як _parse_params на сервері). time — ISO UTC. */
export interface Params {
  time?: string;
  lat?: number;
  lon?: number;
  elevation_m?: number;
  fov_deg?: number;
  fallback_lat?: number;
  fallback_lon?: number;
  fallback_elevation_m?: number;
}

/** Час UTC у форматі Python isoformat: 2024-11-01T20:30:01+00:00 (дробова частина — лише якщо є). */
export function isoUtc(d: Date): string {
  const s = d.toISOString();
  const ms = d.getUTCMilliseconds();
  return (ms ? s.slice(0, 23) + "000" : s.slice(0, 19)) + "+00:00";
}

