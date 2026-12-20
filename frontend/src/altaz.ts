// Небо → висота/азимут для живого показу під курсором (наближено: без нутації й рефракції).
// Точні значення для зір і планет рахує конвеєр. Піксель → небо — engine/sip.ts (SipWcs).

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;

/** Прецесія J2000 → епоха дати (IAU 1976), щоб висота/азимут не зсувалися на ~0,3°. */
function precess(raDeg: number, decDeg: number, date: Date): [number, number] {
  const T = (date.getTime() / 86400000 + 2440587.5 - 2451545.0) / 36525;
  const as = D2R / 3600;
  const zeta = (2306.2181 * T + 0.30188 * T * T) * as;
  const z = (2306.2181 * T + 1.09468 * T * T) * as;
  const theta = (2004.3109 * T - 0.42665 * T * T) * as;
  const ra = raDeg * D2R;
  const dec = decDeg * D2R;
  const A = Math.cos(dec) * Math.sin(ra + zeta);
  const B = Math.cos(theta) * Math.cos(dec) * Math.cos(ra + zeta) - Math.sin(theta) * Math.sin(dec);
  const C = Math.sin(theta) * Math.cos(dec) * Math.cos(ra + zeta) + Math.cos(theta) * Math.sin(dec);
  return [(Math.atan2(A, B) + z) * R2D, Math.asin(C) * R2D];
}

/** Геометрична висота й азимут (азимут від півночі через схід), градуси. */
export function altAz(raDeg: number, decDeg: number, date: Date, latDeg: number, lonDeg: number): [number, number] {
  const [ra, dec] = precess(raDeg, decDeg, date);
  const jd = date.getTime() / 86400000 + 2440587.5;
  const gmst = (280.46061837 + 360.98564736629 * (jd - 2451545.0)) % 360;
  const ha = (gmst + lonDeg - ra) * D2R;
  const lat = latDeg * D2R;
  const d = dec * D2R;
  const sinAlt = Math.sin(d) * Math.sin(lat) + Math.cos(d) * Math.cos(lat) * Math.cos(ha);
  const alt = Math.asin(Math.max(-1, Math.min(1, sinAlt)));
  const az = Math.atan2(-Math.sin(ha) * Math.cos(d), Math.sin(d) * Math.cos(lat) - Math.cos(d) * Math.sin(lat) * Math.cos(ha));
  return [alt * R2D, ((az * R2D) % 360 + 360) % 360];
}
