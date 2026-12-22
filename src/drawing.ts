// Чертежи: плоские векторные изображения с параметрическими размерами, стилями линий
// и фото-подложкой. Здесь модель, загрузка изображений и экспорт в SVG/PNG;
// рисование, связи и размеры — общие с эскизом (main.ts, constraints.ts).
import { angleGeom, isDim, isValidRef, lineOf, type Constraint } from "./constraints";
import { profileCurves } from "./regions";
import { arcGeom, dist2, fmt, footOnLine, handles, outline, type LineStyle, type Profile, type RefDim, type V2 } from "./sketch";
import type { ArrayDef } from "./arrays";
import type { Dim } from "./viewport";

/** Изображение-подложка: центр, размеры и поворот — в мм чертежа */
export interface RefImage {
  id: number;
  name: string;
  /** data-URL: чертёж открывается без исходного файла */
  src: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Поворот против часовой стрелки, градусы */
  rot: number;
  opacity: number;
  hidden?: boolean;
}

export interface Drawing {
  id: number;
  name: string;
  profiles: Profile[];
  constraints: Constraint[];
  refDims: RefDim[];
  images: RefImage[];
  arrays?: ArrayDef[];
  /** Масштаб листа: сколько мм натуры в 1 мм бумаги; 0 — подобрать под A4 */
  scale: number;
}

// ---------- стили линий ----------

export const COLORS: [string, string][] = [
  ["#111827", "Чёрный"],
  ["#6b7280", "Серый"],
  ["#dc2626", "Красный"],
  ["#2563eb", "Синий"],
  ["#15803d", "Зелёный"],
  ["#ea580c", "Оранжевый"],
  ["#7c3aed", "Фиолетовый"],
];
export const WIDTHS = [0.25, 0.35, 0.5, 0.7, 1, 1.4];
export const DEFAULT_STYLE: LineStyle = { color: "#111827", width: 0.7, dash: "solid" };
/** Чередование «штрих, пробел, …» в мм на листе */
export const DASHES: Record<LineStyle["dash"], number[]> = { solid: [], dash: [4, 1.5], dashdot: [8, 1.5, 0.6, 1.5] };
/** Экранных пикселей в 1 мм листа */
export const PX_PER_MM = 4;

/** Разрезать ломаную на штрихи; pattern — длины в единицах точек */
export function dashSegments(pts: V2[], pattern: number[]): [V2, V2][] {
  const segs = pts.slice(1).map((b, i) => [pts[i], b] as [V2, V2]);
  const period = pattern.reduce((s, v) => s + v, 0);
  const total = segs.reduce((s, [a, b]) => s + dist2(a, b), 0);
  // При сильном увеличении штрихов были бы десятки тысяч — рисуем сплошной
  if (!period || (total / period) * pattern.length > 6000) return segs;
  const out: [V2, V2][] = [];
  let k = 0;
  let left = pattern[0];
  for (const [a, b] of segs) {
    const len = dist2(a, b);
    let pos = 0;
    while (len - pos > 1e-9) {
      const step = Math.min(left, len - pos);
      const at = (t: number): V2 => [a[0] + ((b[0] - a[0]) * t) / len, a[1] + ((b[1] - a[1]) * t) / len];
      if (k % 2 === 0) out.push([at(pos), at(pos + step)]);
      pos += step;
      left -= step;
      if (left <= 1e-9) {
        k = (k + 1) % pattern.length;
        left = pattern[k];
      }
    }
  }
  return out;
}

// ---------- размеры ----------

const signedArea = (pts: V2[]) => pts.reduce((s, a, i) => s + a[0] * pts[(i + 1) % pts.length][1] - pts[(i + 1) % pts.length][0] * a[1], 0) / 2;

/** Нанесённые размеры-связи: длина, диаметр, угол, расстояние (общие для эскиза и чертежа) */
export function constraintDims(profiles: Profile[], constraints: Constraint[]): Dim[] {
  const dims: Dim[] = [];
  constraints.forEach((c, k) => {
    if (!isDim(c.kind) || !isValidRef(profiles, c.a) || !isValidRef(profiles, c.b)) return;
    const P = profiles[c.a.i];
    const id = `con:${k}`;
    if (c.kind === "angle") {
      const g = angleGeom(lineOf(profiles, c.a), lineOf(profiles, c.b));
      if (!g) return;
      let sw = g.a2 - g.a1;
      while (sw > Math.PI) sw -= 2 * Math.PI;
      while (sw <= -Math.PI) sw += 2 * Math.PI;
      dims.push({ id, kind: "angle", c: g.X, r: 46, a0: g.a1, sw, text: `${fmt(c.v ?? (g.angle * 180) / Math.PI)}°`, editable: true });
    } else if (c.kind === "distance") {
      const [a, b] = lineOf(profiles, c.a);
      const [p, q] = lineOf(profiles, c.b);
      const mid: V2 = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
      dims.push({ id, kind: "linear", a: footOnLine(mid, a, b), b: mid, side: 1, offset: 0, text: fmt(c.v ?? 0), editable: true });
    } else if (c.kind === "ptDistance") {
      const [a, b] = [handles(P)[c.a.e], handles(profiles[c.b.i])[c.b.e]];
      dims.push({ id, kind: "linear", a, b, side: 1, text: fmt(c.v ?? dist2(a, b)), editable: true });
    } else if (c.kind === "length") {
      const [a, b] = lineOf(profiles, c.a);
      const side = P.kind === "rect" || (P.kind === "poly" && signedArea(P.pts) > 0) ? -1 : 1;
      dims.push({ id, kind: "linear", a, b, side, text: fmt(c.v ?? dist2(a, b)), editable: true });
    } else if (P.kind === "circle") {
      dims.push({ id, kind: "diameter", c: [P.cx, P.cy], r: P.r, text: `Ø ${fmt(c.v ?? P.r * 2)}`, editable: true });
    } else if (P.kind === "arc") {
      const g = arcGeom(P);
      if (g) dims.push({ id, kind: "diameter", c: g.c, r: g.r, text: `Ø ${fmt(c.v ?? g.r * 2)}`, editable: true });
    }
  });
  return dims;
}

/** Размеры от точек до осей */
export function refDimsOf(profiles: Profile[], refDims: RefDim[]): Dim[] {
  return refDims.flatMap((r, k): Dim[] => {
    const P = profiles[r.i] && handles(profiles[r.i])[r.h];
    if (!P) return [];
    const Q = footOnLine(P, r.ref[0], r.ref[1]);
    const d = dist2(P, Q);
    return d > 1e-6 ? [{ id: `ref:${k}`, kind: "linear", a: Q, b: P, side: 1, offset: 0, text: fmt(d), editable: true }] : [];
  });
}

// ---------- изображения ----------

const MAX_SIDE = 2048;

/** Прочитать файл изображения; большое уменьшается, чтобы проект не разбухал */
export async function loadImage(file: File): Promise<{ src: string; w: number; h: number }> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    // У SVG без размеров natural* может быть 0
    const w0 = img.naturalWidth || 1000;
    const h0 = img.naturalHeight || 1000;
    const vector = file.type === "image/svg+xml";
    const k = vector ? MAX_SIDE / Math.max(w0, h0) : Math.min(1, MAX_SIDE / Math.max(w0, h0));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(w0 * k));
    c.height = Math.max(1, Math.round(h0 * k));
    c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
    // Прозрачность бывает только у PNG/WebP/SVG/GIF — для фото JPEG в разы компактнее
    const src = file.type === "image/jpeg" ? c.toDataURL("image/jpeg", 0.85) : c.toDataURL("image/png");
    return { src, w: c.width, h: c.height };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Попадает ли точка в изображение */
export function inImage(im: RefImage, q: V2): boolean {
  const a = (-im.rot * Math.PI) / 180;
  const [dx, dy] = [q[0] - im.x, q[1] - im.y];
  const x = dx * Math.cos(a) - dy * Math.sin(a);
  const y = dx * Math.sin(a) + dy * Math.cos(a);
  return Math.abs(x) <= im.w / 2 && Math.abs(y) <= im.h / 2;
}

/** Углы изображения против часовой стрелки, с учётом поворота */
export function imageCorners(im: RefImage): V2[] {
  const a = (im.rot * Math.PI) / 180;
  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sy]) => {
    const [x, y] = [(sx * im.w) / 2, (sy * im.h) / 2];
    return [im.x + x * Math.cos(a) - y * Math.sin(a), im.y + x * Math.sin(a) + y * Math.cos(a)] as V2;
  });
}

/** Границы содержимого: [minX, minY, maxX, maxY] или null, если пусто */
export function bounds(profiles: Profile[], images: RefImage[] = []): [number, number, number, number] | null {
  let box: [number, number, number, number] | null = null;
  const take = ([x, y]: V2) => (box = box ? [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x), Math.max(box[3], y)] : [x, y, x, y]);
  profiles.forEach((p) => outline(p).forEach(take));
  images.filter((im) => !im.hidden).forEach((im) => imageCorners(im).forEach(take));
  return box;
}

// ---------- экспорт ----------

export const SCALES = [0.1, 0.2, 0.5, 1, 2, 2.5, 4, 5, 10, 15, 20, 25, 40, 50, 100, 200, 500];
export const scaleName = (s: number) => (s < 1 ? `${fmt(1 / s)}:1` : `1:${fmt(s)}`);
const MARGIN = 15; // мм листа вокруг чертежа — место для размеров

/** Масштаб листа: заданный или наименьшее стандартное уменьшение, при котором чертёж входит в A4 */
export function sheetScale(d: Pick<Drawing, "profiles" | "scale">): number {
  if (d.scale > 0) return d.scale;
  const b = bounds(d.profiles);
  if (!b) return 1;
  const [w, h] = [b[2] - b[0], b[3] - b[1]];
  const long = 297 - 2 * MARGIN;
  const short = 210 - 2 * MARGIN;
  const need = Math.max(Math.max(w, h) / long, Math.min(w, h) / short);
  // Мельче натуры — подбираем уменьшение, увеличиваем только совсем мелкое
  return SCALES.find((s) => s >= need - 1e-9) ?? Math.ceil(need / 100) * 100;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const n = (v: number) => String(+v.toFixed(3) + 0);

export interface SvgOptions {
  dims: boolean;
  images: boolean;
}

/** SVG в миллиметрах листа: контуры — точными кривыми, толщина — как задана */
export function drawingToSvg(d: Drawing, opts: SvgOptions): { svg: string; w: number; h: number } | null {
  const images = opts.images ? d.images.filter((im) => !im.hidden) : [];
  const b = bounds(d.profiles, images);
  if (!b) return null;
  const S = sheetScale(d);
  // Координаты листа: мм, ось Y вниз
  const at = ([x, y]: V2): V2 => [x / S, -y / S];
  const xy = (q: V2) => `${n(q[0])} ${n(q[1])}`;
  const body: string[] = [];
  let [x0, y0, x1, y1] = [b[0] / S, -b[3] / S, b[2] / S, -b[1] / S];
  const take = ([x, y]: V2, pad = 0) => {
    [x0, y0, x1, y1] = [Math.min(x0, x - pad), Math.min(y0, y - pad), Math.max(x1, x + pad), Math.max(y1, y + pad)];
  };

  for (const im of images) {
    const c = at([im.x, im.y]);
    const [w, h] = [im.w / S, im.h / S];
    body.push(
      `<image href="${im.src}" x="${n(c[0] - w / 2)}" y="${n(c[1] - h / 2)}" width="${n(w)}" height="${n(h)}" opacity="${n(im.opacity)}" preserveAspectRatio="none"${im.rot ? ` transform="rotate(${n(-im.rot)} ${xy(c)})"` : ""}/>`,
    );
  }

  for (const p of d.profiles) {
    const st = p.style ?? DEFAULT_STYLE;
    const dash = DASHES[st.dash].length ? ` stroke-dasharray="${DASHES[st.dash].join(" ")}"` : "";
    const attr = `stroke="${esc(st.color)}" stroke-width="${n(st.width)}"${dash}`;
    if (p.kind === "circle") {
      const c = at([p.cx, p.cy]);
      body.push(`<circle cx="${n(c[0])}" cy="${n(c[1])}" r="${n(p.r / S)}" ${attr}/>`);
    } else if (p.kind === "ellipse") {
      const c = at([p.cx, p.cy]);
      body.push(`<ellipse cx="${n(c[0])}" cy="${n(c[1])}" rx="${n(p.rx / S)}" ry="${n(p.ry / S)}" ${attr}/>`);
    } else if (p.kind === "axis") {
      body.push(`<path d="M${xy(at(p.a))}L${xy(at(p.b))}" ${attr}/>`);
    } else {
      let path = "";
      for (const c of profileCurves(p)) {
        if (c.k === "line") path += `${path ? "" : `M${xy(at(c.a))}`}L${xy(at(c.b))}`;
        else if (c.k === "arc") {
          const pt = (a: number) => xy(at([c.c[0] + c.r * Math.cos(a), c.c[1] + c.r * Math.sin(a)]));
          // Ось Y перевёрнута — против часовой на чертеже это sweep = 0
          path += `${path ? "" : `M${pt(c.a0)}`}A${n(c.r / S)} ${n(c.r / S)} 0 ${Math.abs(c.sw) > Math.PI ? 1 : 0} ${c.sw > 0 ? 0 : 1} ${pt(c.a0 + c.sw)}`;
        }
      }
      if (p.kind !== "path" && p.kind !== "arc") path += "Z";
      body.push(`<path d="${path}" ${attr}/>`);
    }
  }

  if (opts.dims) {
    const lines: string[] = [];
    const arrows: string[] = [];
    const texts: string[] = [];
    /** Стрелка с остриём в p, смотрит по направлению u */
    const arrow = (p: V2, u: V2) => {
      const [L, W] = [2.5, 0.45];
      const back: V2 = [p[0] - u[0] * L, p[1] - u[1] * L];
      arrows.push(`M${xy(p)}L${xy([back[0] - u[1] * W, back[1] + u[0] * W])}L${xy([back[0] + u[1] * W, back[1] - u[0] * W])}Z`);
    };
    /** Число над линией направления u, читается слева направо или снизу вверх */
    const text = (p: V2, u: V2, s: string) => {
      let a = (Math.atan2(u[1], u[0]) * 180) / Math.PI;
      if (a > 89.9) a -= 180;
      if (a <= -90.1) a += 180;
      take(p, 1 + s.length);
      texts.push(`<text x="${n(p[0])}" y="${n(p[1])}" dy="-1"${Math.abs(a) > 0.01 ? ` transform="rotate(${n(a)} ${xy(p)})"` : ""}>${esc(s)}</text>`);
    };
    for (const dim of [...constraintDims(d.profiles, d.constraints), ...refDimsOf(d.profiles, d.refDims)]) {
      if (dim.kind === "linear") {
        const [a, b2] = [at(dim.a), at(dim.b)];
        const len = dist2(a, b2);
        if (len < 1e-6) continue;
        const u: V2 = [(b2[0] - a[0]) / len, (b2[1] - a[1]) / len];
        // Нормаль чертежа [-uy, ux]·side после переворота оси Y
        const m: V2 = [u[1] * dim.side, -u[0] * dim.side];
        const off = dim.offset === 0 ? 0 : 8;
        const [A, B] = [a, b2].map((q) => [q[0] + m[0] * off, q[1] + m[1] * off] as V2);
        if (off)
          for (const [q, Q] of [[a, A], [b2, B]]) lines.push(`M${xy([q[0] + m[0], q[1] + m[1]])}L${xy([Q[0] + m[0] * 1.5, Q[1] + m[1] * 1.5])}`);
        if (len >= 7) {
          lines.push(`M${xy(A)}L${xy(B)}`);
          arrow(A, [-u[0], -u[1]]);
          arrow(B, u);
        } else {
          // Тесно: стрелки снаружи, размерная линия продлена
          lines.push(`M${xy([A[0] - u[0] * 5, A[1] - u[1] * 5])}L${xy([B[0] + u[0] * 5, B[1] + u[1] * 5])}`);
          arrow(A, u);
          arrow(B, [-u[0], -u[1]]);
        }
        take(A, 2);
        take(B, 2);
        text([(A[0] + B[0]) / 2, (A[1] + B[1]) / 2], u, dim.text);
      } else if (dim.kind === "diameter") {
        const c = at(dim.c);
        const r = dim.r / S;
        const u: V2 = [Math.SQRT1_2, -Math.SQRT1_2];
        const P = (k: number): V2 => [c[0] + u[0] * k, c[1] + u[1] * k];
        lines.push(`M${xy(P(-r))}L${xy(P(r + 12))}`);
        arrow(P(r), r >= 4 ? u : [-u[0], -u[1]]);
        if (r >= 4) arrow(P(-r), [-u[0], -u[1]]);
        take(P(r + 12));
        text(P(r + 7), u, dim.text);
      } else if (dim.kind === "angle") {
        const c = at(dim.c);
        const R = 14;
        const pt = (a: number, rr = R): V2 => [c[0] + rr * Math.cos(a), c[1] - rr * Math.sin(a)];
        const a1 = dim.a0 + dim.sw;
        lines.push(`M${xy(pt(dim.a0))}A${R} ${R} 0 0 ${dim.sw > 0 ? 0 : 1} ${xy(pt(a1))}`);
        lines.push(`M${xy(c)}L${xy(pt(dim.a0, R + 1.5))}M${xy(c)}L${xy(pt(a1, R + 1.5))}`);
        const mid = pt(dim.a0 + dim.sw / 2, R + 4);
        take(mid, 3);
        text([mid[0], mid[1] + 1], [1, 0], dim.text);
      }
    }
    if (lines.length) body.push(`<path d="${lines.join("")}" stroke="#111827" stroke-width="0.25"/>`);
    if (arrows.length) body.push(`<path d="${arrows.join("")}" fill="#111827" stroke="none"/>`);
    if (texts.length) body.push(`<g fill="#111827" stroke="none" font-family="Arial, sans-serif" font-size="3.5" text-anchor="middle">${texts.join("")}</g>`);
  }

  const pad = 5;
  const [w, h] = [x1 - x0 + 2 * pad, y1 - y0 + 2 * pad];
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${n(w)}mm" height="${n(h)}mm" viewBox="${n(x0 - pad)} ${n(y0 - pad)} ${n(w)} ${n(h)}">` +
    `<title>${esc(d.name)} (${scaleName(S)})</title><g fill="none" stroke-linecap="round" stroke-linejoin="round">${body.join("\n")}</g></svg>`;
  return { svg, w, h };
}

/** Растр из SVG на белом листе: 300 точек на дюйм, не больше 6000 px по стороне */
export async function svgToPng({ svg, w, h }: { svg: string; w: number; h: number }): Promise<Blob> {
  const k = Math.min(300 / 25.4, 6000 / Math.max(w, h));
  const c = document.createElement("canvas");
  c.width = Math.round(w * k);
  c.height = Math.round(h * k);
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const g = c.getContext("2d")!;
    g.fillStyle = "#ffffff";
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, 0, 0, c.width, c.height);
  } finally {
    URL.revokeObjectURL(url);
  }
  return new Promise((ok, fail) => c.toBlob((b) => (b ? ok(b) : fail(new Error("Не удалось создать PNG"))), "image/png"));
}
