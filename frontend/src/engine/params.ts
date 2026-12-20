// Перевірка параметрів задачі — двійник server._parse_params (ті самі межі й ті самі тексти помилок).
// Окремий модуль без залежностей від браузера, щоб його можна було тестувати в Node.

import { ApiError } from "../errors";
import { isoUtc, type Params } from "./common";

function parseFloatIn(name: string, raw: string, lo: number, hi: number): number {
  const v = Number(raw.trim().replace(",", "."));
  if (raw.trim() === "" || !Number.isFinite(v)) throw new ApiError(`${name}: очікується число`);
  if (v < lo || v > hi) throw new ApiError(`${name}: має бути в межах ${lo}…${hi}`);
  return v;
}

export function parseParams(fields: Record<string, string>): Params {
  const p: Params = {};
  const has = (k: string) => !!fields[k]?.trim();
  if (has("time")) {
    const raw = fields.time.trim();
    const t = new Date(raw);
    if (!/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(raw) || Number.isNaN(t.getTime()))
      throw new ApiError("time: очікується ISO 8601, напр. 2024-11-01T22:30:01+02:00");
    if (!/(Z|[+-]\d\d:?\d\d)$/i.test(raw)) throw new ApiError("time: вкажіть часовий пояс (+02:00 або Z)");
    p.time = isoUtc(t);
  }
  if (has("lat") !== has("lon")) throw new ApiError("lat і lon передаються разом");
  if (has("lat")) {
    p.lat = parseFloatIn("lat", fields.lat, -90, 90);
    p.lon = parseFloatIn("lon", fields.lon, -180, 180);
  }
  if (has("elevation_m")) p.elevation_m = parseFloatIn("elevation_m", fields.elevation_m, -500, 9000);
  if (has("fov_deg")) p.fov_deg = parseFloatIn("fov_deg", fields.fov_deg, 1, 180);
  if (has("fallback_lat") !== has("fallback_lon")) throw new ApiError("fallback_lat і fallback_lon передаються разом");
  if (has("fallback_lat")) {
    p.fallback_lat = parseFloatIn("fallback_lat", fields.fallback_lat, -90, 90);
    p.fallback_lon = parseFloatIn("fallback_lon", fields.fallback_lon, -180, 180);
  }
  if (has("fallback_elevation_m"))
    p.fallback_elevation_m = parseFloatIn("fallback_elevation_m", fields.fallback_elevation_m, -500, 9000);
  return p;
}
