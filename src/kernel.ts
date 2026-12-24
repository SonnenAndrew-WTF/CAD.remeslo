// Обёртка над CAD-ядром (OpenCascade через replicad).
// Весь доступ к геометрии идёт через этот модуль, чтобы позже его можно было
// перенести в Web Worker, не трогая интерфейс.
import opencascade from "replicad-opencascadejs";
import wasmUrl from "replicad-opencascadejs/wasm?url";
import {
  setOC,
  makeBaseBox,
  makeCylinder,
  makeSphere,
  makeCompound,
  exportSTEP,
  Plane,
  draw,
  drawRectangle,
  drawCircle,
  drawEllipse,
  basicFaceExtrusion,
  Vector,
  cast,
  getOC,
  deserializeShape,
  importSTEP,
  importSTL,
  assembleWire,
  genericSweep,
  makeLine,
  makeThreePointArc,
  measureVolume,
  CompoundSketch,
  Sketch,
  Sketches,
  type Edge,
  type Face,
  type Drawing,
  type Shape3D,
  type AnyShape,
  type Wire,
} from "replicad";
import { centroid, corners, outline, planeFrom, scale, toWorld, type Profile, type RSeg, type SketchPlane, type V2, type Vec3 } from "./sketch";

export type Shape = Shape3D;
export type { Vec3, Profile, SketchPlane };

export type Primitive =
  | { kind: "box"; w: number; d: number; h: number }
  | { kind: "cylinder"; r: number; h: number }
  | { kind: "sphere"; r: number };

export interface MeshData {
  vertices: Float32Array;
  normals: Float32Array;
  triangles: Uint32Array;
  edges: Float32Array;
  /** Диапазоны индексов треугольников по граням; faceId = hashCode грани */
  faceGroups: { start: number; count: number; faceId: number }[];
  /** Диапазоны вершин в edges по рёбрам; edgeId = hashCode ребра */
  edgeGroups: { start: number; count: number; edgeId: number }[];
}

export async function initKernel(): Promise<void> {
  const OC = await (opencascade as any)({ locateFile: () => wasmUrl });
  setOC(OC);
}

export function buildPrimitive(p: Primitive, offset: Vec3): Shape {
  let s: Shape;
  switch (p.kind) {
    case "box":
      s = makeBaseBox(p.w, p.d, p.h);
      break;
    case "cylinder":
      s = makeCylinder(p.r, p.h);
      break;
    case "sphere":
      s = makeSphere(p.r).translate(0, 0, p.r);
      break;
  }
  return offset.some((v) => v !== 0) ? s.translate(offset) : s;
}

// Операции replicad могут освобождать исходные объекты, а история (undo)
// хранит старые фигуры — поэтому всегда работаем с копиями.
export const translate = (s: Shape, d: Vec3): Shape => s.clone().translate(d);
export const union = (a: Shape, b: Shape): Shape => a.clone().fuse(b.clone());
export const subtract = (a: Shape, b: Shape): Shape => a.clone().cut(b.clone());
export const intersect = (a: Shape, b: Shape): Shape => a.clone().intersect(b.clone());
export const fillet = (s: Shape, r: number): Shape => s.clone().fillet(r);
export const chamfer = (s: Shape, r: number): Shape => s.clone().chamfer(r);

/** Скругление/фаска только выбранных рёбер (id = hashCode ребра) */
export function edgeOp(s: Shape, kind: "fillet" | "chamfer", edgeIds: number[], r: number): Shape {
  const ids = new Set(edgeIds);
  const pick = (e: Edge) => (ids.has(e.hashCode) ? r : null);
  return kind === "fillet" ? s.clone().fillet(pick) : s.clone().chamfer(pick);
}

/**
 * Плоская ли грань. После растяжения (GTransform) ядро переводит даже плоскости в сплайны,
 * поэтому кроме типа PLANE проверяем геометрию: нормали в нескольких точках совпадают.
 */
function isFlat(f: Face): boolean {
  if (f.geomType === "PLANE") return true;
  if (f.geomType !== "BSPLINE_SURFACE" && f.geomType !== "BEZIER_SURFACE") return false;
  const { uMin, uMax, vMin, vMax } = f.UVBounds;
  const n0 = f.normalAt();
  const p0 = f.center;
  for (const [a, b] of [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9], [0.5, 0.3]]) {
    const p = f.pointOnSurface(uMin + (uMax - uMin) * a, vMin + (vMax - vMin) * b);
    const n = f.normalAt(p);
    // Нормаль та же и точка лежит в той же плоскости
    if (Math.abs(n.x * n0.x + n.y * n0.y + n.z * n0.z) < 0.99999) return false;
    if (Math.abs((p.x - p0.x) * n0.x + (p.y - p0.y) * n0.y + (p.z - p0.z) * n0.z) > 1e-4) return false;
  }
  return true;
}

function findFace(s: Shape, faceId: number): Face {
  const f = s.faces.find((x) => x.hashCode === faceId);
  if (!f) throw new Error("Грань не найдена");
  return f;
}

/** Нормаль и центр грани (для ручки «тяни-толкай») */
export function faceFrame(s: Shape, faceId: number): { center: Vec3; normal: Vec3; planar: boolean } {
  const f = findFace(s, faceId);
  const c = f.center;
  const n = f.normalAt();
  return { center: [c.x, c.y, c.z], normal: [n.x, n.y, n.z], planar: isFlat(f) };
}

/**
 * Грань + все гладко (касательно) примыкающие к ней грани — скругления и т.п.
 * При «тяни-толкай» они сдвигаются вместе с гранью, иначе скругление
 * осталось бы торчать «стенкой» на старом месте.
 */
function tangentChain(s: Shape, start: Face): Face[] {
  const faces = s.faces;
  const dir = start.normalAt();
  // Боковые грани (перпендикулярные сдвигу) не берём: их «заметание» вырождено,
  // и через них цепочка расползлась бы по всему телу
  const facesDir = (g: Face) => {
    const m = g.normalAt();
    return m.x * dir.x + m.y * dir.y + m.z * dir.z > 0.05;
  };
  const byEdge = new Map<number, Face[]>();
  for (const f of faces) for (const e of f.edges) byEdge.set(e.hashCode, [...(byEdge.get(e.hashCode) ?? []), f]);
  const chain = [start];
  const seen = new Set([start.hashCode]);
  for (let i = 0; i < chain.length; i++) {
    for (const e of chain[i].edges) {
      const p = e.pointAt(0.5);
      for (const g of byEdge.get(e.hashCode) ?? []) {
        if (seen.has(g.hashCode)) continue;
        const n1 = chain[i].normalAt(p);
        const n2 = g.normalAt(p);
        if (n1.x * n2.x + n1.y * n2.y + n1.z * n2.z > 0.995 && facesDir(g)) {
          seen.add(g.hashCode);
          chain.push(g);
        }
      }
    }
  }
  return chain;
}

/** Тело, «заметаемое» гранью (и её касательной цепочкой) при сдвиге вдоль нормали */
export function facePrism(s: Shape, faceId: number, distance: number): Shape {
  const f = findFace(s, faceId);
  const n = f.normalAt();
  const vec = scale([n.x, n.y, n.z], distance);
  const prisms = tangentChain(s, f).map((x) => basicFaceExtrusion(x, new Vector(vec)) as Shape);
  return prisms.slice(1).reduce((acc, p) => acc.fuse(p), prisms[0]);
}

/** Тяни-толкай: «+» наращивает материал от грани, «−» срезает внутрь */
export function pushPull(s: Shape, faceId: number, distance: number): Shape {
  const prism = facePrism(s, faceId, distance);
  return distance > 0 ? s.clone().fuse(prism) : s.clone().cut(prism);
}

/**
 * Полое тело с толщиной стенки; выбранные грани удаляются (открытые).
 * Вызываем OpenCascade напрямую: shell() из replicad не проверяет успех и на
 * сложных телах (скругления) молча возвращает исходную форму. Пробуем два способа
 * сопряжения стенок — «дугами» и «пересечением».
 */
export function shell(s: Shape, faceIds: number[], thickness: number): Shape {
  const oc = getOC();
  const faces = s.faces.filter((f) => faceIds.includes(f.hashCode));
  for (const join of [oc.GeomAbs_JoinType.GeomAbs_Arc, oc.GeomAbs_JoinType.GeomAbs_Intersection]) {
    const list = new oc.NCollection_List_TopoDS_Shape();
    const builder = new oc.BRepOffsetAPI_MakeThickSolid();
    try {
      for (const f of faces) list.Append(f.wrapped);
      builder.MakeThickSolidByJoin(s.wrapped, list, -thickness, 1e-3, oc.BRepOffset_Mode.BRepOffset_Skin, false, false, join, false);
      if (!builder.IsDone()) continue;
      const result = cast(builder.Shape()) as Shape;
      // Успешная оболочка всегда добавляет внутренние грани
      if (result.faces.length > s.faces.length) return result;
    } catch {
      // OpenCascade бросает исключение на неудачной геометрии — пробуем следующий способ
    } finally {
      list.delete();
      builder.delete();
    }
  }
  throw new Error("Не удалось построить оболочку");
}

/**
 * Точность сетки зависит от размера тела: у крупных тел фиксированные 0.05 мм
 * давали миллионы треугольников и долгую триангуляцию в ядре.
 */
function meshTolerance(s: Shape): number {
  const [[x0, y0, z0], [x1, y1, z1]] = s.boundingBox.bounds;
  const diag = Math.hypot(x1 - x0, y1 - y0, z1 - z0);
  return Math.min(0.5, Math.max(0.01, diag * 0.0006));
}

export function mesh(s: Shape): MeshData {
  const opts = { tolerance: meshTolerance(s), angularTolerance: 0.2 };
  const m = s.mesh(opts);
  const e = s.meshEdges(opts);
  return {
    vertices: Float32Array.from(m.vertices),
    normals: Float32Array.from(m.normals),
    triangles: Uint32Array.from(m.triangles),
    edges: Float32Array.from(e.lines),
    faceGroups: m.faceGroups,
    edgeGroups: e.edgeGroups,
  };
}

/** Скругление выбранных углов контура: радиусы группируем, каждый — одним вызовом ядра */
function filletCorners(d: Drawing, pts: V2[], radii?: number[]): Drawing {
  const byRadius = new Map<number, V2[]>();
  radii?.forEach((r, i) => r > 0 && byRadius.set(r, [...(byRadius.get(r) ?? []), pts[i]]));
  for (const [r, list] of byRadius) d = d.fillet(r, (c) => c.inList(list));
  return d;
}

/** Замкнутая граница авто-области из точных отрезков и дуг */
function loopDrawing(segs: RSeg[]): Drawing {
  let pen = draw(segs[0].a);
  for (const sg of segs) {
    if (sg.k === "line") pen = pen.lineTo(sg.b);
    else if (sg.k === "arc") pen = pen.threePointsArcTo(sg.b, sg.m);
    else {
      // Участок эллипса (не длиннее четверти): направление обхода — по средней точке
      const ccw = (sg.m[0] - sg.a[0]) * (sg.b[1] - sg.m[1]) - (sg.m[1] - sg.a[1]) * (sg.b[0] - sg.m[0]) > 0;
      pen = pen.ellipseTo(sg.b, sg.rx, sg.ry, 0, false, ccw);
    }
  }
  return pen.close();
}

/** Область: внешняя граница минус отверстия; несколько соседних областей сливаются */
function regionDrawing(p: Extract<Profile, { kind: "region" }>): Drawing {
  let all: Drawing | null = null;
  for (const part of p.parts) {
    let d = loopDrawing(part.outer);
    for (const h of part.holes) d = d.cut(loopDrawing(h));
    all = all ? all.fuse(d) : d;
  }
  if (!all) throw new Error("Пустая область");
  return all;
}

function profileDrawing(p: Profile): Drawing {
  switch (p.kind) {
    case "rect":
      return filletCorners(drawRectangle(p.w, p.h).translate(p.x + p.w / 2, p.y + p.h / 2), corners(p), p.radii);
    case "circle":
      return drawCircle(p.r).translate(p.cx, p.cy);
    case "ellipse": {
      // Большая полуось ядра — вдоль X; для «высокого» эллипса поворачиваем
      const e = p.rx >= p.ry ? drawEllipse(p.rx, p.ry) : drawEllipse(p.ry, p.rx).rotate(90);
      return e.translate(p.cx, p.cy);
    }
    case "slot": {
      const len = Math.hypot(p.b[0] - p.a[0], p.b[1] - p.a[1]);
      if (len < 1e-9) return drawCircle(p.r).translate(p.a[0], p.a[1]);
      const d: V2 = [(p.b[0] - p.a[0]) / len, (p.b[1] - p.a[1]) / len];
      const n: V2 = [-d[1] * p.r, d[0] * p.r];
      const at = (c: V2, k: V2, s = 1): V2 => [c[0] + k[0] * s, c[1] + k[1] * s];
      return draw(at(p.a, n))
        .lineTo(at(p.b, n))
        .threePointsArcTo(at(p.b, n, -1), at(p.b, d, p.r))
        .lineTo(at(p.a, n, -1))
        .threePointsArcTo(at(p.a, n), at(p.a, d, -p.r))
        .close();
    }
    case "poly": {
      let pen = draw(p.pts[0]);
      for (const q of p.pts.slice(1)) pen = pen.lineTo(q);
      return filletCorners(pen.close(), p.pts, p.radii);
    }
    case "region":
      return regionDrawing(p);
    case "path":
    case "axis":
    case "arc":
      throw new Error("Контур не замкнут — его нельзя вытянуть или повернуть");
  }
}

/** Середина ребра и направление «внутрь» тела (биссектриса против нормалей смежных граней) */
export function edgeFrame(s: Shape, edgeId: number): { mid: Vec3; dir: Vec3 } {
  const e = s.edges.find((x) => x.hashCode === edgeId);
  if (!e) throw new Error("Ребро не найдено");
  const p = e.pointAt(0.5);
  const n = [0, 0, 0] as Vec3;
  for (const f of s.faces) {
    if (!f.edges.some((x) => x.hashCode === edgeId)) continue;
    const m = f.normalAt(p);
    n[0] += m.x;
    n[1] += m.y;
    n[2] += m.z;
  }
  const len = Math.hypot(...n) || 1;
  return { mid: [p.x, p.y, p.z], dir: [-n[0] / len, -n[1] / len, -n[2] / len] };
}

/** Равномерный масштаб относительно точки */
export const scaleUniform = (s: Shape, k: number, center: Vec3): Shape => s.clone().scale(k, center);

/**
 * Растяжение по осям относительно точки (своя сборка ядра с BRepBuilderAPI_GTransform).
 * Аналитические поверхности при неравномерном масштабе ядро переводит в сплайны:
 * цилиндр становится эллиптическим, поэтому последующие скругления на таком теле медленнее.
 */
export function scaleAxes(s: Shape, [sx, sy, sz]: Vec3, c: Vec3): Shape {
  if (Math.abs(sx - sy) < 1e-9 && Math.abs(sy - sz) < 1e-9) return scaleUniform(s, sx, c);
  const oc = getOC();
  const g = new oc.gp_GTrsf();
  // x' = s·(x − c) + c  →  матрица diag(s) и перенос c − s·c
  const t = new oc.gp_XYZ(c[0] * (1 - sx), c[1] * (1 - sy), c[2] * (1 - sz));
  g.SetValue(1, 1, sx);
  g.SetValue(2, 2, sy);
  g.SetValue(3, 3, sz);
  g.SetTranslationPart(t);
  const builder = new oc.BRepBuilderAPI_GTransform(s.wrapped, g, true);
  try {
    if (!builder.IsDone()) throw new Error("Растяжение не удалось");
    return cast(builder.Shape()) as Shape;
  } finally {
    builder.delete();
    t.delete();
    g.delete();
  }
}

/** Поворот на угол (градусы) вокруг оси, проходящей через точку */
export const rotate = (s: Shape, angle: number, center: Vec3, axis: Vec3): Shape => s.clone().rotate(angle, center, axis);

/**
 * Вытянуть профиль вдоль нормали плоскости; отрицательное расстояние — в обратную сторону.
 * symmetric — на distance в обе стороны от плоскости эскиза (всего 2·distance).
 */
export function extrudeProfile(plane: SketchPlane, p: Profile, distance: number, symmetric = false): Shape {
  const d = Math.abs(distance);
  if (symmetric) {
    // Сдвигаем плоскость назад на d и вытягиваем на 2d вперёд
    const origin: Vec3 = [plane.origin[0] - plane.normal[0] * d, plane.origin[1] - plane.normal[1] * d, plane.origin[2] - plane.normal[2] * d];
    const pl = new Plane(origin, plane.xDir, plane.normal);
    return profileDrawing(p).sketchOnPlane(pl).extrude(2 * d, { extrusionDirection: plane.normal }) as Shape;
  }
  const pl = new Plane(plane.origin, plane.xDir, plane.normal);
  const dir = scale(plane.normal, Math.sign(distance) || 1);
  return profileDrawing(p).sketchOnPlane(pl).extrude(d, { extrusionDirection: dir }) as Shape;
}

/**
 * Тело вращения: профиль поворачивается вокруг оси эскиза (точки a→b в координатах эскиза).
 * Если ось пересекает профиль, ядро построит самопересекающееся тело — проверяем заранее.
 */
export function revolveProfile(plane: SketchPlane, p: Profile, a: V2, b: V2, angle: number): Shape {
  const pl = new Plane(plane.origin, plane.xDir, plane.normal);
  const o = toWorld(plane, a);
  const e = toWorld(plane, b);
  const dir: Vec3 = [e[0] - o[0], e[1] - o[1], e[2] - o[2]];
  return profileDrawing(p).sketchOnPlane(pl).revolve(dir, { origin: o, angle }) as Shape;
}

// ---------- протягивание по траектории ----------

/** Кусок траектории: ребро тела или линия эскиза */
export type PathPart = { k: "edge"; shape: Shape; edgeId: number } | { k: "sketch"; plane: SketchPlane; p: Profile };

export interface SweepOpts {
  /** Скруглять наружные углы на изломах траектории (иначе — острые, «на ус») */
  round?: boolean;
  /** Сдвинуть траекторию так, чтобы она проходила через центр профиля */
  shift?: boolean;
}

export interface SweepResult {
  shape: Shape;
  length: number;
  /** На траектории есть изломы */
  corners: boolean;
  /** Поворот круче, чем позволяет профиль: тело может пересечь само себя */
  tight: boolean;
}

/** Траектория не проходит через плоскость профиля — её можно сдвинуть (SweepOpts.shift) */
export class PathOffPlane extends Error {}

/** Концы, расходящиеся меньше этого, считаем соединёнными, мм */
const JOIN_TOL = 0.02;

const vsub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const vdot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const vcross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const vlen = (a: Vec3) => Math.hypot(...a);
const vunit = (a: Vec3): Vec3 => scale(a, 1 / (vlen(a) || 1));
const tuple = (v: Vector): Vec3 => [v.x, v.y, v.z];

/** Точные рёбра траектории по порядку, каждое — с направлением обхода */
function pathEdges(parts: PathPart[]): { e: Edge; flip: boolean }[] {
  const known: Vec3[] = [];
  // Концы разных линий эскиза сходятся с точностью решателя, а ядру нужны совпадающие точки
  const snap = (q: Vec3): Vec3 => {
    const hit = known.find((k) => vlen(vsub(k, q)) < JOIN_TOL);
    if (!hit) known.push(q);
    return hit ?? q;
  };
  const edges: Edge[] = [];
  for (const part of parts) {
    if (part.k !== "edge") continue;
    const e = part.shape.edges.find((x) => x.hashCode === part.edgeId);
    if (!e) throw new Error("Ребро траектории не найдено");
    snap(tuple(e.startPoint));
    snap(tuple(e.endPoint));
    edges.push(e);
  }
  for (const part of parts) {
    if (part.k !== "sketch") continue;
    const { plane, p } = part;
    const at = (q: V2) => toWorld(plane, q);
    if (p.kind === "path" || p.kind === "axis") {
      const pts = (p.kind === "path" ? p.pts : [p.a, p.b]).map(at).map(snap);
      for (let i = 0; i + 1 < pts.length; i++) if (vlen(vsub(pts[i], pts[i + 1])) > 1e-6) edges.push(makeLine(pts[i], pts[i + 1]));
    } else if (p.kind === "arc") edges.push(makeThreePointArc(snap(at(p.a)), at(p.m), snap(at(p.b))));
    else {
      const sk = profileDrawing(p).sketchOnPlane(new Plane(plane.origin, plane.xDir, plane.normal));
      if (!(sk instanceof Sketch)) throw new Error("Такой контур не подходит как траектория");
      edges.push(...sk.wire.edges);
    }
  }
  if (!edges.length) throw new Error("Траектория не выбрана");

  const left = edges.map((e) => ({ e, a: tuple(e.startPoint), b: tuple(e.endPoint) }));
  const near = (p: Vec3, q: Vec3) => vlen(vsub(p, q)) < JOIN_TOL;
  const first = left.shift()!;
  const chain = [{ e: first.e, flip: false }];
  let head = first.a;
  let tail = first.b;
  while (left.length) {
    let i = left.findIndex((x) => near(x.a, tail) || near(x.b, tail));
    if (i >= 0) {
      const x = left.splice(i, 1)[0];
      const flip = !near(x.a, tail);
      chain.push({ e: x.e, flip });
      tail = flip ? x.a : x.b;
      continue;
    }
    i = left.findIndex((x) => near(x.a, head) || near(x.b, head));
    if (i < 0) throw new Error("В траектории разрыв — выбирайте линии, соединённые концами");
    const x = left.splice(i, 1)[0];
    const flip = !near(x.b, head);
    chain.unshift({ e: x.e, flip });
    head = flip ? x.b : x.a;
  }
  return chain;
}

/**
 * Протянуть профиль по траектории. Профиль может стоять в любом её месте: тело строится
 * по всей длине, а положение профиля относительно линии сохраняется.
 */
export function sweepProfile(plane: SketchPlane, p: Profile, parts: PathPart[], opts: SweepOpts = {}): SweepResult {
  const chain = pathEdges(parts);
  const samples: { at: Vec3; tan: Vec3; k: Vec3 }[] = [];
  let corners = false;
  for (const { e, flip } of chain) {
    const n = e.geomType === "LINE" ? 1 : 32;
    const pts = Array.from({ length: n + 1 }, (_, i) => {
      const t = flip ? 1 - i / n : i / n;
      return { at: tuple(e.pointAt(t)), tan: scale(vunit(tuple(e.tangentAt(t))), flip ? -1 : 1), k: [0, 0, 0] as Vec3 };
    });
    pts.forEach((s, i) => {
      const q = pts[i + 1] ?? pts[i - 1];
      if (n > 1) s.k = scale(vsub(q.tan, s.tan), (pts[i + 1] ? 1 : -1) / (vlen(vsub(q.at, s.at)) || 1));
    });
    const last = samples.at(-1);
    if (last && vdot(last.tan, pts[0].tan) < 0.9998) corners = true;
    samples.push(...pts);
  }
  const closed = vlen(vsub(samples[0].at, samples.at(-1)!.at)) < JOIN_TOL;
  if (closed && vdot(samples[0].tan, samples.at(-1)!.tan) < 0.9998) corners = true;

  // Где траектория проходит через плоскость профиля
  const c = toWorld(plane, centroid(p));
  const n = plane.normal;
  let spine = assembleWire(chain.map((x) => x.e));
  if (opts.shift) {
    const ends = closed ? samples : [samples[0], samples.at(-1)!];
    const from = ends.reduce((a, b) => (vlen(vsub(b.at, c)) < vlen(vsub(a.at, c)) ? b : a)).at;
    const d = vsub(c, from);
    if (vlen(d) > 1e-9) spine = spine.translate(d);
    for (const s of samples) s.at = [s.at[0] + d[0], s.at[1] + d[1], s.at[2] + d[2]];
  }
  let touch: { at: Vec3; tan: Vec3 } | null = null;
  const offer = (at: Vec3, tan: Vec3) => {
    if (!touch || vlen(vsub(at, c)) < vlen(vsub(touch.at, c))) touch = { at, tan };
  };
  samples.forEach((s, i) => {
    const d = vdot(vsub(s.at, plane.origin), n);
    if (Math.abs(d) < JOIN_TOL) return offer(s.at, s.tan);
    const q = samples[i + 1];
    if (!q) return;
    const e = vdot(vsub(q.at, plane.origin), n);
    if (d * e >= 0) return;
    const t = d / (d - e);
    offer([s.at[0] + (q.at[0] - s.at[0]) * t, s.at[1] + (q.at[1] - s.at[1]) * t, s.at[2] + (q.at[2] - s.at[2]) * t], s.tan);
  });
  if (!touch) throw new PathOffPlane("Траектория не доходит до плоскости профиля");
  const { at, tan } = touch as { at: Vec3; tan: Vec3 };
  if (Math.abs(vdot(tan, n)) < 0.05) throw new Error("Траектория идёт вдоль плоскости профиля — она должна выходить из неё");

  // Радиус поворота меньше, чем профиль выступает внутрь поворота, — тело пересечёт себя
  const rim = outline(p).map((q) => vsub(toWorld(plane, q), at));
  const reach = Math.max(...rim.map(vlen));
  const tight = samples.some((s) => {
    const k = vlen(s.k);
    if (k * reach <= 1) return false;
    const bin = vunit(vcross(s.tan, s.k));
    if (Math.abs(vdot(bin, tan)) > 0.05) return true; // пространственная кривая — оценка с запасом
    const side = vcross(bin, tan);
    return Math.max(...rim.map((q) => vdot(q, side))) * k > 1.001;
  });

  // Отверстия протягиваются отдельно и вычитаются: ядро принимает по одному контуру
  const outlineSketch = profileDrawing(p).sketchOnPlane(new Plane(plane.origin, plane.xDir, plane.normal));
  const sweep = (w: Wire) => solidSweep(w, spine, !!opts.round && corners);
  const one = (s: Sketch | CompoundSketch) =>
    s instanceof CompoundSketch ? s.innerSketches.reduce((acc: Shape, h) => acc.cut(sweep(h.wire)), sweep(s.outerSketch.wire)) : sweep(s.wire);
  const list = outlineSketch instanceof Sketches ? outlineSketch.sketches : [outlineSketch as Sketch | CompoundSketch];
  const shape = list.map(one).reduce((a, b) => a.fuse(b));
  return { shape, length: chain.reduce((l, x) => l + x.e.length, 0), corners, tight };
}

function solidSweep(wire: Wire, spine: Wire, round: boolean): Shape {
  const shape = genericSweep(wire, spine, { transitionMode: round ? "round" : "right" });
  const oc = getOC();
  const check = new oc.BRepCheck_Analyzer(shape.wrapped, true, false, false);
  const ok = check.IsValid();
  check.delete();
  const v = measureVolume(shape);
  if (!ok || !(Math.abs(v) > 1e-9)) throw new Error("Ядро не смогло построить тело — попробуйте профиль меньше или поворот плавнее");
  // Вывернутое наизнанку тело ломало бы булевы операции
  return v < 0 ? (cast(shape.wrapped.Reversed()) as Shape) : shape;
}

/** Ось вращения/массива по ребру: прямое — вдоль ребра, круговое — через центр по нормали */
export function edgeAxis(s: Shape, edgeId: number): { origin: Vec3; dir: Vec3; kind: "line" | "circle" } {
  const e = s.edges.find((x) => x.hashCode === edgeId);
  if (!e) throw new Error("Ребро не найдено");
  const P = (t: number): Vec3 => {
    const v = e.pointAt(t);
    return [v.x, v.y, v.z];
  };
  if (e.geomType === "LINE") {
    const [a, b] = [P(0), P(1)];
    const d: Vec3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const l = Math.hypot(...d);
    return { origin: a, dir: [d[0] / l, d[1] / l, d[2] / l], kind: "line" };
  }
  if (e.geomType !== "CIRCLE") throw new Error("Нужно прямое или круговое ребро");
  // Центр окружности по трём точкам дуги
  const [a, b, c] = [P(0), P(0.33), P(0.66)];
  const sub = (u: Vec3, v: Vec3): Vec3 => [u[0] - v[0], u[1] - v[1], u[2] - v[2]];
  const cross = (u: Vec3, v: Vec3): Vec3 => [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  const dot = (u: Vec3, v: Vec3) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
  const ab = sub(b, a);
  const ac = sub(c, a);
  const n = cross(ab, ac);
  const n2 = dot(n, n);
  const t1 = cross(n, ab).map((x) => x * dot(ac, ac));
  const t2 = cross(ac, n).map((x) => x * dot(ab, ab));
  const center: Vec3 = [a[0] + (t1[0] + t2[0]) / (2 * n2), a[1] + (t1[1] + t2[1]) / (2 * n2), a[2] + (t1[2] + t2[2]) / (2 * n2)];
  const l = Math.sqrt(n2);
  return { origin: center, dir: [n[0] / l, n[1] / l, n[2] / l], kind: "circle" };
}

/** Ось цилиндрической грани — по её круговому ребру */
export function faceAxis(s: Shape, faceId: number): { origin: Vec3; dir: Vec3 } | null {
  const f = s.faces.find((x) => x.hashCode === faceId);
  if (!f || f.geomType !== "CYLINDRE") return null;
  const e = f.edges.find((x) => x.geomType === "CIRCLE");
  return e ? edgeAxis(s, e.hashCode) : null;
}

/** Вершины тела (концы рёбер) — для плоскости по трём точкам */
export function vertices(s: Shape): Vec3[] {
  const out: Vec3[] = [];
  for (const e of s.edges) {
    for (const t of [0, 1]) {
      const p = e.pointAt(t);
      const v: Vec3 = [p.x, p.y, p.z];
      if (!out.some((q) => Math.hypot(q[0] - v[0], q[1] - v[1], q[2] - v[2]) < 1e-6)) out.push(v);
    }
  }
  return out;
}

/** Концы ребра — ось для плоскости «под углом» */
export function edgeEnds(s: Shape, edgeId: number): [Vec3, Vec3] {
  const e = s.edges.find((x) => x.hashCode === edgeId);
  if (!e) throw new Error("Ребро не найдено");
  const a = e.pointAt(0);
  const b = e.pointAt(1);
  return [
    [a.x, a.y, a.z],
    [b.x, b.y, b.z],
  ];
}

/** Плоскость эскиза на грани тела (только для плоских граней) */
export function facePlane(s: Shape, faceId: number): SketchPlane | null {
  const face = s.faces.find((f) => f.hashCode === faceId);
  if (!face || !isFlat(face)) return null;
  const n = face.normalAt();
  const c = face.center;
  return planeFrom([c.x, c.y, c.z], [n.x, n.y, n.z]);
}

/** Точная геометрия в текстовом формате BREP (OpenCascade) — для сохранения проекта */
export const toBrep = (s: Shape): string => s.serialize();
export const fromBrep = (data: string): Shape => deserializeShape(data) as Shape;

/** Импорт STEP/STL; несколько тел в файле разбиваются на отдельные */
export async function importFile(file: File): Promise<Shape[]> {
  const ext = file.name.split(".").pop()!.toLowerCase();
  const shape = ext === "stl" ? await importSTL(file) : await importSTEP(file);
  const solids = (shape as Shape).solids ?? [];
  return solids.length > 1 ? (solids as Shape[]) : [shape as Shape];
}

function combined(shapes: Shape[]): AnyShape {
  // makeCompound удаляет переданные фигуры — отдаём копии, иначе экспорт портит открытый проект
  return shapes.length === 1 ? shapes[0] : makeCompound(shapes.map((s) => s.clone()));
}

export function exportSTL(shapes: Shape[]): Blob {
  return combined(shapes).blobSTL({ binary: true, tolerance: 0.02, angularTolerance: 0.1 });
}

export function exportSTEPFile(items: { shape: Shape; name: string }[]): Blob {
  return exportSTEP(items.map((i) => ({ shape: i.shape, name: i.name })));
}
