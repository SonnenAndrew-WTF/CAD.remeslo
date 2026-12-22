// Массивы фигур эскиза и чертежа: по прямой, по окружности, вдоль кривой.
// Массив хранится описанием, копии строятся из образца заново после каждой правки —
// поэтому изменённый образец сразу меняет все копии.
import { bounds } from "./drawing";
import { arcGeom, closestOnSegment, dist2, handles, isClosed, metaOf, outline, transformProfile, type Profile, type V2 } from "./sketch";

export interface ArrayDef {
  id: number;
  kind: "line" | "circle" | "curve";
  /** uid фигур-образцов */
  src: number[];
  count: number;
  /** Прямая: шаг и направление (градусы); ряды — поперёк */
  step: number;
  angle: number;
  rows: number;
  rowStep: number;
  /** Окружность: центр (или точка фигуры, за которой он следует) и дуга охвата, градусы */
  center: V2;
  centerRef?: { uid: number; h: number };
  sweep: number;
  /** Кривая: uid линии и шаг вдоль неё (0 — равномерно по всей длине) */
  path?: number;
  pathStep: number;
  /** Поворачивать копии по ходу окружности или кривой */
  rotate: boolean;
}

/** Дальше — тысячи фигур: планшет не справится */
export const MAX_ITEMS = 200;

/** Кривая с параметром-длиной: точка и направление касательной */
function curve(p: Profile): { len: number; closed: boolean; at: (s: number) => { q: V2; a: number }; near: (q: V2) => number } {
  // Окружность и дуга — точно: по ломаной копии стояли бы чуть внутри
  const g = p.kind === "circle" ? { c: [p.cx, p.cy] as V2, r: p.r, a0: 0, sw: 2 * Math.PI } : p.kind === "arc" ? arcGeom(p) : null;
  if (g) {
    const len = g.r * Math.abs(g.sw);
    const sg = Math.sign(g.sw);
    return {
      len,
      closed: p.kind === "circle",
      at: (s) => {
        const t = g.a0 + (sg * s) / g.r;
        return { q: [g.c[0] + g.r * Math.cos(t), g.c[1] + g.r * Math.sin(t)], a: t + (sg * Math.PI) / 2 };
      },
      near: (q) => {
        const t = (Math.atan2(q[1] - g.c[1], q[0] - g.c[0]) - g.a0) * sg;
        const s = (((t % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) * g.r;
        // Мимо дуги — ближайший её конец
        return s <= len + 1e-9 ? s : s - len < 2 * Math.PI * g.r - s ? len : 0;
      },
    };
  }
  const o = outline(p);
  const pts = isClosed(p) ? [...o, o[0]] : o;
  const acc = [0];
  for (let i = 1; i < pts.length; i++) acc.push(acc[i - 1] + dist2(pts[i - 1], pts[i]));
  const len = acc[acc.length - 1];
  return {
    len,
    closed: isClosed(p),
    at: (s) => {
      let i = 1;
      while (i < pts.length - 1 && acc[i] < s - 1e-9) i++;
      const [a, b] = [pts[i - 1], pts[i]];
      const t = (s - acc[i - 1]) / (acc[i] - acc[i - 1] || 1);
      return { q: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], a: Math.atan2(b[1] - a[1], b[0] - a[0]) };
    },
    near: (q) => {
      let [best, bestD] = [0, Infinity];
      for (let i = 1; i < pts.length; i++) {
        const f = closestOnSegment(q, pts[i - 1], pts[i]);
        const d = dist2(f, q);
        if (d < bestD) [best, bestD] = [acc[i - 1] + dist2(pts[i - 1], f), d];
      }
      return best;
    },
  };
}

export const byUid = (profiles: Profile[], uid: number | undefined) => (uid === undefined ? -1 : profiles.findIndex((p) => p.uid === uid));

export function centerOfShapes(ps: Profile[]): V2 {
  const b = bounds(ps) ?? [0, 0, 0, 0];
  return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
}

/** Центр кругового массива: своя точка или точка фигуры, к которой он привязан */
export function arrayCenter(def: ArrayDef, profiles: Profile[]): V2 {
  const i = byUid(profiles, def.centerRef?.uid);
  return (i >= 0 && handles(profiles[i])[def.centerRef!.h]) || def.center;
}

/** Копии массива по порядку (без самого образца) */
export function arrayCopies(def: ArrayDef, profiles: Profile[]): Profile[] {
  const src = def.src.map((u) => profiles[byUid(profiles, u)]);
  const c = centerOfShapes(src);
  const out: Profile[] = [];
  const put = (a: number, about: V2, d: V2) => {
    for (const p of src) out.push({ ...transformProfile(p, a, about, d), ...metaOf(p), group: undefined, uid: undefined, arr: { id: def.id, k: out.length } });
  };
  const rad = Math.PI / 180;
  if (def.kind === "line") {
    const u: V2 = [Math.cos(def.angle * rad), Math.sin(def.angle * rad)];
    for (let r = 0; r < def.rows; r++)
      for (let k = 0; k < def.count; k++) {
        if (!r && !k) continue;
        put(0, c, [u[0] * k * def.step - u[1] * r * def.rowStep, u[1] * k * def.step + u[0] * r * def.rowStep]);
      }
  } else if (def.kind === "circle") {
    const o = arrayCenter(def, profiles);
    const full = Math.abs(def.sweep) >= 360 - 1e-9;
    const da = (def.sweep * rad) / Math.max(1, full ? def.count : def.count - 1);
    for (let k = 1; k < def.count; k++) {
      const a = da * k;
      if (def.rotate) put(a, o, [0, 0]);
      else {
        const [x, y] = [c[0] - o[0], c[1] - o[1]];
        put(0, c, [x * Math.cos(a) - y * Math.sin(a) - x, x * Math.sin(a) + y * Math.cos(a) - y]);
      }
    }
  } else {
    const path = profiles[byUid(profiles, def.path)];
    if (!path) return out;
    const cv = curve(path);
    const s0 = cv.near(c);
    const from = cv.at(s0);
    // От образца — в ту сторону, где кривой осталось больше
    const dir = cv.closed || s0 <= cv.len / 2 ? 1 : -1;
    const room = cv.closed ? cv.len : dir > 0 ? cv.len - s0 : s0;
    const step = def.pathStep > 0 ? def.pathStep : room / Math.max(1, cv.closed ? def.count : def.count - 1);
    for (let k = 1; k < def.count; k++) {
      const s = k * step;
      if (s > room + 1e-6 || (cv.closed && s > room - 1e-6)) break; // кривая кончилась
      const to = cv.at(cv.closed ? (s0 + s) % cv.len : s0 + dir * s);
      put(def.rotate ? to.a - from.a : 0, c, [to.q[0] - from.q[0], to.q[1] - from.q[1]]);
    }
  }
  return out;
}
