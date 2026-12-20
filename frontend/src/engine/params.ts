// Перевірка параметрів задачі — двійник server._parse_params (ті самі межі й ті самі тексти помилок).
// Окремий модуль без залежностей від браузера, щоб його можна було тестувати в Node.

import { ApiError } from "../errors";
import { inEphemeris, isoUtc, type Params } from "./common";

// Числа й час — тими самими регулярними виразами, що й server.py (не Number() і не new Date(): ті
// приймають «0x10», «1 березня» з «30 лютого» і формати, що різняться між браузерами).
// Спільні випадки — tests/params_cases.json, їх проганяють обидві мови.
const NUMBER = /^[+-]?(?:\d+(?:[.,]\d*)?|[.,]\d+)(?:[eE][+-]?\d+)?$/;
const TIME = /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::(\d\d)(?:[.,](\d+))?)?\s*(Z|[+-]\d\d(?::?\d\d)?)?$/i;
export const TIME_RANGE_ERROR = "підтримуються дати з 1900-01-01 до 2053-09-30 (межі ефемериди)";

function parseFloatIn(name: string, raw: string, lo: number, hi: number): number {
  const t = raw.trim();
  if (!NUMBER.test(t)) throw new ApiError(`${name}: очікується число`);
  const v = Number(t.replace(",", "."));
  if (!Number.isFinite(v) || v < lo || v > hi) throw new ApiError(`${name}: має бути в межах ${lo}…${hi}`);
  return v;
}

/** ISO 8601 з часовим поясом → момент часу (мс), як server.parse_time. */
export function parseTime(raw: string): Date {
  const m = TIME.exec(raw.trim());
  if (!m) throw new ApiError("time: очікується ISO 8601, напр. 2024-11-01T22:30:01+02:00");
  if (m[8] === undefined) throw new ApiError("time: вкажіть часовий пояс (+02:00 або Z)");
  const [y, mo, d, hh, mi, ss] = [1, 2, 3, 4, 5, 6].map((i) => Number(m[i] ?? 0));
  const ms = Number((m[7] ?? "0").slice(0, 3).padEnd(3, "0"));
  const tz = m[8].toUpperCase();
  const off = tz.replace(/^[+-]/, "").replace(":", "");
  const [oh, om] = tz === "Z" ? [0, 0] : [Number(off.slice(0, 2)), Number(off.slice(2) || 0)];
  const local = new Date(0); // не Date.UTC: той роки 0–99 перетворює на 1900–1999
  local.setUTCFullYear(y, mo - 1, d);
  local.setUTCHours(hh, mi, ss, ms);
  // Date переносить 30 лютого на 1 березня, а 25:00 — на завтра: такі дати відкидаємо, як Python
  if (local.getUTCFullYear() !== y || local.getUTCMonth() !== mo - 1 || local.getUTCDate() !== d ||
    local.getUTCHours() !== hh || local.getUTCMinutes() !== mi || local.getUTCSeconds() !== ss || y < 1 || oh > 23 || om > 59)
    throw new ApiError("time: такої дати чи часу не буває");
  const t = local.getTime() - (tz.startsWith("-") ? -1 : 1) * (oh * 60 + om) * 60_000;
  if (!inEphemeris(t)) throw new ApiError(`time: ${TIME_RANGE_ERROR}`);
  return new Date(t);
}

export function parseParams(fields: Record<string, string>): Params {
  const p: Params = {};
  const has = (k: string) => !!fields[k]?.trim();
  if (has("time")) p.time = isoUtc(parseTime(fields.time));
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
