import "./style.css";
import { Doc, type Body, type RefPlane, type Sketch } from "./doc";
import {
  CONSTRAINTS,
  ORIGIN,
  angleGeom,
  isDim,
  lines as conLines,
  entName,
  entityAnchor,
  isValidRef,
  lineOf,
  pickEntity,
  prepareProfiles,
  sameEnt,
  solve,
  definedProfiles,
  type Constraint,
  type ConstraintKind,
  type EntRef,
} from "./constraints";
import { sketchRegions } from "./regions";
import { MAX_ITEMS, arrayCenter, arrayCopies, byUid, centerOfShapes, type ArrayDef } from "./arrays";
import { recognize } from "./recognize";
import { trimAt } from "./trim";
import {
  COLORS,
  DEFAULT_STYLE,
  SCALES,
  WIDTHS,
  bounds,
  constraintDims,
  drawingToSvg,
  imageCorners,
  inImage,
  loadImage,
  refDimsOf,
  scaleName,
  sheetScale,
  svgToPng,
  type Drawing,
  type RefImage,
} from "./drawing";
import { Viewport, type CurveSrc, type Dim, type Pick, type PickMode, type ProfileRef, type SubSelection } from "./viewport";
import * as K from "./kernel";
import type { Primitive } from "./kernel";
import * as S from "./storage";
import { evalExpr, haptic, installNumpad, installPressAnimation, isTouchLike, uiConfirm, uiPrompt } from "./ui";
import { Capacitor } from "@capacitor/core";
import { Directory, Filesystem } from "@capacitor/filesystem";
import { Share } from "@capacitor/share";
import { deserialize, serialize } from "./project";
import {
  STD_PLANES,
  PROFILE_NAMES,
  arcGeom,
  anglePlane,
  offsetPlane,
  planeFrom,
  plane3,
  centroid,
  closestOnSegment,
  corners,
  deleteHandle,
  dist2,
  fmt,
  footOnLine,
  handles,
  isCorner,
  moveHandle,
  outline,
  rectFrom,
  rectFromCenter,
  setCornerRadius,
  isClosed,
  segments,
  snapPointsTyped,
  toWorld,
  translateProfile,
  type LineStyle,
  type Profile,
  type RefDim,
  type SketchPlane,
  type V2,
  type Vec3,
} from "./sketch";

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;

const doc = new Doc();
const view = new Viewport($("#viewport"));

type Mode = "normal" | "pickPlane" | "sketch" | "plane" | "pickAxis";
let mode: Mode = "normal";
let selection: number[] = [];
let selProfile: ProfileRef | null = null;
let multi = false;
let pickMode: PickMode = (["auto", "body", "face", "edge"].includes(getPref("pick") ?? "") ? getPref("pick") : "auto") as PickMode;
/** Выбранные грани/рёбра одного тела; body — версия тела, к которой относятся id */
let sub: (SubSelection & { body: Body }) | null = null;
/** Выбранная вспомогательная плоскость */
let selPlane: number | null = null;

// ---------- уведомления ----------
let toastTimer = 0;
function toast(msg: string, error = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "show" + (error ? " error" : "");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.className = ""), error ? 4000 : 1800);
}

/** Предупреждение о пределах ядра — дольше на экране и отдельного цвета */
function warn(msg: string) {
  const t = $("#toast");
  t.textContent = `⚠ ${msg}`;
  t.className = "show warn";
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.className = ""), 6000);
}

function status(msg: string) {
  $("#status").textContent = msg;
}

/** Выполнить операцию ядра с перехватом ошибок OpenCascade */
const SLOW_OP_MS = 2000;

function run(label: string, fn: () => void, failHint?: string) {
  const t0 = performance.now();
  // Название операции — подпись шага на шкале истории
  doc.action = label;
  try {
    fn();
  } catch (err) {
    console.error(err);
    toast(`${label}: операция не удалась${failHint ? ". " + failHint : ""}`, true);
    return;
  } finally {
    doc.action = undefined;
  }
  // Медленная операция — признак того, что геометрия сложна для ядра в браузере
  const dt = performance.now() - t0;
  if (dt > SLOW_OP_MS) warn(`${label} заняла ${(dt / 1000).toFixed(1)} с — геометрия сложная для ядра, дальше операции будут медленнее`);
}

// Отладка в режиме разработки: window.__view.renderer.info — расход видеопамяти
if (import.meta.env.DEV) (window as unknown as { __view: Viewport }).__view = view;

view.onContextLost = () => toast("Видеопамять переполнена — восстанавливаю картинку…", true);
view.onContextRestored = () => {
  refresh();
  if (draft) drawDraft();
  toast("Картинка восстановлена");
};

view.onHeavyMesh = (name, tris) =>
  warn(`«${name}»: ${Math.round(tris / 1000)} тыс. треугольников — тело тяжёлое для планшета; упростите скругления или разбейте на части`);

// ---------- выбор ----------
function select(id: number | null) {
  selProfile = null;
  sub = null;
  selPlane = null;
  if (id === null) selection = multi ? selection : [];
  else if (multi) selection = selection.includes(id) ? selection.filter((s) => s !== id) : [...selection, id];
  else selection = selection.length === 1 && selection[0] === id ? [] : [id];
  refresh();
}

function selectProfile(ref: ProfileRef) {
  selection = [];
  sub = null;
  selPlane = null;
  selProfile = ref;
  ex.mode = "auto";
  refresh();
}

/** Касание грани/ребра переключает его в выборе; другое тело — новый выбор */
function toggleSub(bodyId: number, kind: "faces" | "edges", id: number) {
  const body = doc.get(bodyId)!;
  if (!sub || sub.bodyId !== bodyId || sub.body !== body) sub = { bodyId, body, faces: [], edges: [] };
  sub[kind] = sub[kind].includes(id) ? sub[kind].filter((x) => x !== id) : [...sub[kind], id];
  if (!sub.faces.length && !sub.edges.length) sub = null;
  selection = [];
  selProfile = null;
  refresh();
}

const DOUBLE_TAP_MS = 380;
let lastTap: { t: number; bodyId: number } | null = null;

function selectWholeBody(id: number) {
  if (doc.get(id)?.locked) return toast("Тело заблокировано");
  sub = null;
  selProfile = null;
  selPlane = null;
  selection = multi ? [...new Set([...selection, id])] : [id];
  haptic("tick");
  refresh();
}

function setPickMode(m: PickMode) {
  pickMode = m;
  setPref("pick", m);
  sub = null;
  if (m !== "body") selection = [];
  refresh();
}

function selectPlane(id: number) {
  selection = [];
  sub = null;
  selProfile = null;
  selPlane = selPlane === id ? null : id;
  refresh();
}

view.onTap = (pick: Pick) => {
  if (mode === "pickPlane") return pickPlane(pick);
  if (mode === "pickAxis") return pickArrayAxis(pick);
  if (mode === "plane") return planeToolTap(pick);
  if (sweepCtx()) return sweepTap(pick);
  if (!pick) return select(null);
  if (pick.kind === "profile") {
    if (pick.region === undefined) return selectProfile({ sketchId: pick.sketchId, index: pick.index });
    // Авто-области одного эскиза набираются касаниями (повторное касание — убрать)
    const cur = selProfile?.sketchId === pick.sketchId ? (selProfile.regions ?? []) : [];
    const regions = cur.includes(pick.region) ? cur.filter((r) => r !== pick.region) : [...cur, pick.region];
    haptic("tick");
    if (!regions.length) {
      selProfile = null;
      return refresh();
    }
    return selectProfile({ sketchId: pick.sketchId, index: -1, regions });
  }
  if (pick.kind === "plane") return selectPlane(pick.id);
  if (pick.kind === "vertex" || pick.kind === "curve") return;
  // Двойное касание одного тела — выбрать тело целиком (вместо грани/ребра)
  const now = performance.now();
  const twice = lastTap && lastTap.bodyId === pick.id && now - lastTap.t < DOUBLE_TAP_MS;
  lastTap = { t: now, bodyId: pick.id };
  if (twice && (pick.kind === "face" || pick.kind === "edge")) {
    lastTap = null;
    return selectWholeBody(pick.id);
  }
  if (pick.kind === "face") return toggleSub(pick.id, "faces", pick.faceId);
  if (pick.kind === "edge") return toggleSub(pick.id, "edges", pick.edgeId);
  select(pick.id);
};

view.onGesture = (g) => {
  if (!$("#projects").classList.contains("hidden") || document.querySelector(".modal")) return;
  if (mode === "sketch") {
    if (g === "undo") {
      stepBack();
      toast("↶ Шаг назад");
    } else {
      stepForward();
      toast("↷ Шаг вперёд");
    }
    return;
  }
  if (mode !== "normal") return;
  if (g === "undo" ? !doc.canUndo() : !doc.canRedo()) return toast(g === "undo" ? "Нечего отменять" : "Нечего повторять");
  if (g === "undo") doc.undo();
  else doc.redo();
  haptic("confirm");
  toast(g === "undo" ? "↶ Отменено" : "↷ Повторено");
};

view.onBoxSelect = (ids, additive) => {
  selProfile = null;
  sub = null;
  selPlane = null;
  if (pickMode !== "body") pickMode = "body";
  selection = additive || multi ? [...new Set([...selection, ...ids])] : ids;
  if (ids.length) toast(`Выбрано тел: ${selection.length}`);
  refresh();
};

function selectAll() {
  selProfile = null;
  sub = null;
  selPlane = null;
  selection = doc.bodies.filter((b) => !b.hidden && !b.locked).map((b) => b.id);
  refresh();
}

// ---------- тела ----------
const DEFAULTS: Record<Primitive["kind"], Primitive> = {
  box: { kind: "box", w: 40, d: 40, h: 40 },
  cylinder: { kind: "cylinder", r: 20, h: 40 },
  sphere: { kind: "sphere", r: 20 },
};
const KIND_NAMES = { box: "Куб", cylinder: "Цилиндр", sphere: "Сфера" };

function addPrimitive(kind: Primitive["kind"]) {
  const prim = { ...DEFAULTS[kind] };
  // Новые тела ставим чуть в стороне, чтобы не прятались друг в друге
  const n = doc.bodies.length;
  const offset: Vec3 = [n * 15, n * 15, 0];
  run("Создание", () => {
    const body = doc.newBody({ shape: K.buildPrimitive(prim, offset), prim, offset });
    body.name = `${KIND_NAMES[kind]} ${body.id}`;
    selection = [body.id];
    selProfile = null;
    doc.replace([body]);
  });
}

function selectedBodies(): Body[] {
  return selection.map((id) => doc.get(id)).filter(Boolean) as Body[];
}

function boolean(op: "union" | "subtract" | "intersect") {
  const [target, ...tools] = selectedBodies();
  if (!target || tools.length === 0) return toast("Выберите минимум 2 тела (включите «Мультивыбор»)");
  if ([target, ...tools].some((b) => b.locked)) return toast("Среди выбранных есть заблокированные тела", true);
  const fn = { union: K.union, subtract: K.subtract, intersect: K.intersect }[op];
  run("Булева операция", () => {
    const shape = tools.reduce((acc, t) => fn(acc, t.shape), target.shape);
    const result: Body = { ...target, shape, prim: undefined };
    selection = [target.id];
    doc.replace([result], tools.map((t) => t.id));
  });
}

function moveBody(id: number, d: Vec3) {
  const b = doc.get(id);
  if (!b) return;
  run("Перемещение", () => {
    const offset: Vec3 = [b.offset[0] + d[0], b.offset[1] + d[1], b.offset[2] + d[2]];
    // У примитива пересобираем из параметров — так числа остаются «чистыми»
    const shape = b.prim ? K.buildPrimitive(b.prim, offset) : K.translate(b.shape, d);
    doc.replace([{ ...b, shape, offset }]);
  });
}

function updatePrimitive(b: Body, prim: Primitive) {
  run("Изменение размеров", () => doc.replace([{ ...b, prim, shape: K.buildPrimitive(prim, b.offset) }]));
}

// ---------- масштаб ----------
let gizmoMode: "translate" | "scale" = "translate";

/**
 * Своя сборка ядра умеет растягивать любые тела (BRepBuilderAPI_GTransform),
 * поэтому все оси свободны. Ограничение оставлено как точка расширения.
 */
function scaleRuleOf(_b: Body): "free" | "xy" | "uniform" {
  return "free";
}

const uniform = (sx: number, sy: number, sz: number) => Math.abs(sx - sy) < 1e-9 && Math.abs(sy - sz) < 1e-9;

view.scaleRule = (id) => {
  const b = doc.get(id);
  return b ? scaleRuleOf(b) : "uniform";
};

/** Масштаб относительно центра тела; примитивы сохраняют редактируемые размеры */
function scaleBody(id: number, [sx, sy, sz]: Vec3) {
  const b = doc.get(id);
  const c = view.centerOf(id);
  if (!b || !c) return;
  run("Масштаб", () => {
    const p = b.prim;
    let prim: Primitive | undefined;
    let offset: Vec3 = b.offset;
    // У примитивов основание в offset, центр по Z — выше на половину высоты (у сферы — на радиус)
    // Округляем, чтобы в полях размеров не появлялись «хвосты» вроде 114.00000000000001
    const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
    if (p?.kind === "box") {
      prim = { ...p, w: r6(p.w * sx), d: r6(p.d * sy), h: r6(p.h * sz) };
      offset = [c[0], c[1], c[2] - prim.h / 2];
    } else if (p?.kind === "cylinder" && Math.abs(sx - sy) < 1e-9) {
      prim = { ...p, r: r6(p.r * sx), h: r6(p.h * sz) };
      offset = [c[0], c[1], c[2] - prim.h / 2];
    } else if (p?.kind === "sphere" && uniform(sx, sy, sz)) {
      prim = { ...p, r: r6(p.r * sx) };
      offset = [c[0], c[1], c[2] - prim.r];
    }
    // Остальное (эллиптический цилиндр, эллипсоид, любые тела) — растяжение в ядре
    const shape = prim ? K.buildPrimitive(prim, offset) : K.scaleAxes(b.shape, [sx, sy, sz], c);
    if (!prim && !uniform(sx, sy, sz) && b.shape.faces.some((f) => f.geomType !== "PLANE"))
      warn("Растяжение превратило кривые грани в сплайны — скругления и оболочка на этом теле будут медленнее");
    doc.replace([{ ...b, shape, prim, offset }]);
  });
}

view.onScaleEnd = scaleBody;

// ---------- массивы ----------
const arr = {
  kind: "linear" as "linear" | "circular",
  count: 3,
  /** X / Y / Z, "pick" — выбранное ребро/цилиндр, "sk:<эскиз>:<профиль>" — ось эскиза */
  axis: "X" as string,
  /** Ось, взятая с ребра или цилиндра */
  picked: null as { origin: Vec3; dir: Vec3; label: string } | null,
  /** Тело, для которого выбирается ось (чтобы вернуться к нему) */
  forBody: null as number | null,
  step: 50,
  angle: 360,
  center: [0, 0, 0] as Vec3,
  merge: false,
};
const AXES: Record<"X" | "Y" | "Z", Vec3> = { X: [1, 0, 0], Y: [0, 1, 0], Z: [0, 0, 1] };

/** Копии тела: по прямой с шагом или по окружности вокруг оси через центр */
/** Ось массива: стандартная, выбранная на теле или ось эскиза (в мировых координатах) */
function arrayAxis(): { origin: Vec3; dir: Vec3 } | null {
  if (arr.axis === "X" || arr.axis === "Y" || arr.axis === "Z") return { origin: arr.center, dir: AXES[arr.axis] };
  if (arr.axis === "pick") return arr.picked;
  const [, skId, pi] = arr.axis.split(":");
  const sk = doc.getSketch(Number(skId));
  const p = sk?.profiles[Number(pi)];
  if (!sk || p?.kind !== "axis") return null;
  const a = toWorld(sk.plane, p.a);
  const b = toWorld(sk.plane, p.b);
  const d: Vec3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const l = Math.hypot(...d);
  return { origin: a, dir: [d[0] / l, d[1] / l, d[2] / l] };
}

function beginPickAxis(b: Body) {
  mode = "pickAxis";
  arr.forBody = b.id;
  refresh();
  status("Коснитесь ребра (прямого — вдоль него, круглого — вокруг его центра) или цилиндра");
}

function pickArrayAxis(pick: Pick) {
  const finish = () => {
    mode = "normal";
    selection = arr.forBody !== null && doc.get(arr.forBody) ? [arr.forBody] : [];
    status("");
    refresh();
  };
  if (!pick) return finish();
  try {
    if (pick.kind === "edge") {
      const ax = cached(doc.get(pick.id)!.shape, `ax${pick.edgeId}`, () => K.edgeAxis(doc.get(pick.id)!.shape, pick.edgeId));
      arr.picked = { origin: ax.origin, dir: ax.dir, label: ax.kind === "circle" ? "ось круглого ребра" : "прямое ребро" };
    } else if (pick.kind === "face") {
      const ax = K.faceAxis(doc.get(pick.id)!.shape, pick.faceId);
      if (!ax) return toast("Коснитесь ребра или цилиндрической грани");
      arr.picked = { ...ax, label: "ось цилиндра" };
    } else return toast("Коснитесь ребра или цилиндрической грани");
  } catch (err) {
    return warn(`${(err as Error).message} — ядро определяет оси только у прямых и круговых рёбер`);
  }
  arr.axis = "pick";
  finish();
}

function applyArray(b: Body) {
  const n = Math.round(arr.count);
  if (!(n >= 2)) return toast("Количество — минимум 2", true);
  const ax = arrayAxis();
  if (!ax) return toast("Выберите ось массива", true);
  const axis = ax.dir;
  const full = Math.abs(arr.angle) >= 360 - 1e-6;
  const stepA = full ? arr.angle / n : arr.angle / (n - 1);
  run("Массив", () => {
    const copies: { shape: K.Shape; prim?: Primitive; offset: Vec3 }[] = [];
    for (let k = 1; k < n; k++) {
      if (arr.kind === "linear") {
        const d: Vec3 = [axis[0] * arr.step * k, axis[1] * arr.step * k, axis[2] * arr.step * k];
        const offset: Vec3 = [b.offset[0] + d[0], b.offset[1] + d[1], b.offset[2] + d[2]];
        copies.push(b.prim ? { shape: K.buildPrimitive(b.prim, offset), prim: b.prim, offset } : { shape: K.translate(b.shape, d), offset: [0, 0, 0] });
      } else {
        copies.push({ shape: K.rotate(b.shape, stepA * k, ax.origin, axis), offset: [0, 0, 0] });
      }
    }
    if (arr.merge) {
      const shape = copies.reduce((acc, c) => K.union(acc, c.shape), b.shape);
      doc.replace([{ ...b, shape, prim: undefined }]);
      return;
    }
    const bodies = copies.map((c, k) => {
      const nb = doc.newBody({ ...c, color: b.color });
      nb.name = `${b.name} · ${k + 2}`;
      return nb;
    });
    selection = [b.id];
    doc.replace(bodies);
    toast(`Создано копий: ${bodies.length}`);
  });
}

function renderArraySection(root: HTMLElement, b: Body) {
  root.append(
    el("h3", { textContent: "Массив" }),
    segmented(
      [["linear", "По прямой"], ["circular", "По кругу"]],
      arr.kind,
      (v) => {
        arr.kind = v as typeof arr.kind;
        renderProps();
      },
    ),
    numberField("Количество", arr.count, (v) => (arr.count = v)),
  );
  const axisOpts: [string, string][] = [["X", "Ось X"], ["Y", "Ось Y"], ["Z", "Ось Z"]];
  if (arr.picked) axisOpts.push(["pick", `Выбранная: ${arr.picked.label}`]);
  for (const sk of doc.sketches) sketchAxes(sk).forEach((x, k) => axisOpts.push([`sk:${sk.id}:${x.i}`, `Ось ${k + 1} — ${sk.name}`]));
  root.append(
    selectField(arr.kind === "linear" ? "Направление" : "Ось вращения", axisOpts, arr.axis, (v) => {
      arr.axis = v;
      renderProps();
    }),
    buttonRow([arr.kind === "linear" ? "Вдоль ребра…" : "Ось по ребру / цилиндру…", () => beginPickAxis(b)]),
  );
  if (arr.kind === "linear") root.append(numberField("Шаг, мм", arr.step, (v) => (arr.step = v)));
  else {
    root.append(numberField("Угол всего, °", arr.angle, (v) => (arr.angle = v)));
    if (["X", "Y", "Z"].includes(arr.axis)) (["X", "Y", "Z"] as const).forEach((a, i) => root.append(numberField(`Центр оси ${a}`, arr.center[i], (v) => (arr.center[i] = v))));
  }
  root.append(
    selectField("Результат", [["sep", "Отдельные тела"], ["merge", "Одно тело"]], arr.merge ? "merge" : "sep", (v) => (arr.merge = v === "merge")),
    buttonRow(["Создать массив", () => applyArray(b)]),
  );
}

function edgeOp(b: Body, kind: "fillet" | "chamfer", r: number) {
  if (!(r > 0)) return toast("Укажите радиус больше нуля");
  run(kind === "fillet" ? "Скругление" : "Фаска", () => {
    const shape = kind === "fillet" ? K.fillet(b.shape, r) : K.chamfer(b.shape, r);
    doc.replace([{ ...b, shape, prim: undefined }]);
  });
}

function duplicate() {
  copyBodies(selection);
}

/** Копии тел со сдвигом; копия не наследует блокировку и скрытие */
function copyBodies(ids: number[]) {
  const src = ids.map((id) => doc.get(id)).filter(Boolean) as Body[];
  const copies = src.map((b) => {
    const d: Vec3 = [20, 20, 0];
    const offset: Vec3 = [b.offset[0] + d[0], b.offset[1] + d[1], b.offset[2]];
    const shape = b.prim ? K.buildPrimitive(b.prim, offset) : K.translate(b.shape, d);
    const copy = doc.newBody({ shape, prim: b.prim, offset, color: b.color });
    copy.name = `${b.name} (копия)`;
    return copy;
  });
  if (!copies.length) return;
  selection = copies.map((c) => c.id);
  selProfile = null;
  sub = null;
  doc.replace(copies);
}

async function renameBody(id: number) {
  const b = doc.get(id);
  const v = b && (await uiPrompt("Название тела", b.name));
  const cur = doc.get(id);
  if (cur && v && v !== cur.name) doc.replace([{ ...cur, name: v }]);
}

async function renameSketch(id: number) {
  const sk = doc.getSketch(id);
  const v = sk && (await uiPrompt("Название эскиза", sk.name));
  const cur = doc.getSketch(id);
  if (cur && v && v !== cur.name) doc.change({ sketches: [{ ...cur, name: v }] });
}

function deleteBodies(ids: number[]) {
  const locked = ids.filter((id) => doc.get(id)?.locked);
  const del = ids.filter((id) => !locked.includes(id));
  if (locked.length) toast(`Заблокированные тела не удаляются: ${locked.length}`, true);
  if (!del.length) return;
  selection = selection.filter((id) => !del.includes(id));
  doc.replace([], del);
}

function setBodyFlag(ids: number[], flag: "hidden" | "locked", value: boolean) {
  const changed = ids.map((id) => doc.get(id)).filter((b): b is Body => !!b && !!b[flag] !== value).map((b) => ({ ...b, [flag]: value }));
  if (!changed.length) return;
  // Скрытое или заблокированное тело не должно оставаться выбранным для правки
  if (value) selection = selection.filter((id) => !ids.includes(id) || flag === "locked");
  doc.replace(changed);
  toast(`${flag === "hidden" ? (value ? "Скрыто" : "Показано") : value ? "Заблокировано" : "Разблокировано"}: ${changed.length}`);
}

function remove() {
  if (selProfile?.regions) return toast("Область — часть пересекающихся контуров; удалите линии в эскизе");
  if (selProfile) return deleteProfile(selProfile);
  if (selPlane !== null) return deletePlane(selPlane);
  if (sub) return toast("Удалять можно тела и профили; для граней используйте «Тяни-толкай» или «Оболочку»");
  if (!selection.length) return;
  deleteBodies(selection);
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve((r.result as string).split(",")[1]);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

/**
 * В браузере — обычное скачивание. В APK скачивание через <a download> не работает:
 * пишем в «Документы/CAD.remeslo», а если нет доступа — открываем меню «Поделиться».
 */
async function download(blob: Blob, name: string, doneMsg = "") {
  if (!Capacitor.isNativePlatform()) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    if (doneMsg) toast(doneMsg);
    return;
  }
  const data = await blobToBase64(blob);
  const path = `CAD.remeslo/${name}`;
  try {
    await Filesystem.writeFile({ path, data, directory: Directory.Documents, recursive: true });
    toast(`${doneMsg ? doneMsg + ". " : ""}Сохранено: Документы/${path}`);
  } catch (err) {
    console.error(err);
    try {
      const { uri } = await Filesystem.writeFile({ path: name, data, directory: Directory.Cache });
      await Share.share({ title: name, files: [uri] });
    } catch (err2) {
      console.error(err2);
      toast("Не удалось сохранить файл", true);
    }
  }
}

function exportFile(fmt: "stl" | "step") {
  const bodies = selectedBodies().length ? selectedBodies() : doc.bodies.filter((b) => !b.hidden);
  if (!bodies.length) return toast("Нечего экспортировать");
  run("Экспорт", () => {
    const blob =
      fmt === "stl" ? K.exportSTL(bodies.map((b) => b.shape)) : K.exportSTEPFile(bodies.map((b) => ({ shape: b.shape, name: b.name })));
    download(blob, `${fileSafe(projectName)}.${fmt}`, `Экспортировано тел: ${bodies.length}`);
  });
}

// ---------- эскиз ----------
type Tool = "select" | "line" | "free" | "arc" | "trim" | "pick" | "array" | "calib" | "rect" | "crect" | "circle" | "ellipse" | "slot" | "axis" | "dim" | "constraint";
/** Авто-связь отрезка ломаной, которая ещё рисуется (i = -1 — эта же ломаная) */
interface PendCon {
  kind: ConstraintKind;
  seg: number;
  ref?: EntRef;
}
type HandleRef = { i: number; h: number };
interface Draft {
  sketchId?: number;
  name: string;
  plane: SketchPlane;
  hostBodyId?: number;
  profiles: Profile[];
  /** Размеры от точек эскиза до рёбер тела/осей */
  refDims: RefDim[];
  /** Опорные линии для размеров — считаются один раз при входе в эскиз */
  refLines: [V2, V2][];
  tool: Tool;
  /** Первая точка фигуры */
  start: V2 | null;
  /** start поставлен этим же нажатием (если палец не сдвинулся — ждём второе касание) */
  pressStarted: boolean;
  /** Паз: задана осевая линия, ждём ширину */
  slotLine: [V2, V2] | null;
  /** Точки незамкнутой ломаной */
  poly: V2[];
  cursor: V2 | null;
  cursorHot: boolean;
  /** Что сработало при привязке курсора (для строки состояния) */
  snapKind: string | null;
  /** Элемент под курсором — подсвечивается */
  hoverEnt: { pts: V2[]; lines: V2[][] } | null;
  /** Ортогональный режим: отрезки строго горизонтально/вертикально */
  ortho: boolean;
  /** Привязки к телу в плоскости эскиза (считаются один раз) */
  bodySnaps: { points: V2[]; kinds: string[]; lines: [V2, V2][] };
  /** Выбранная точка (инструмент «Точки») */
  sel: HandleRef | null;
  drag: (HandleRef & { orig: Profile; /** Остальные фигуры макроэлемента — едут вместе */ mates?: Map<number, Profile> }) | null;
  /** Первая точка размера (инструмент «Размер») */
  dimFirst: HandleRef | null;
  /** Режим панели эскиза: рисование или связи и размеры */
  panel: "draw" | "rel";
  /** Последний инструмент рисования — к нему возвращается режим «Рисование» */
  lastDraw: Tool;
  /** Отрезок, которому только что поставлен размер: касание другого отрезка — угол между ними */
  dimLine: { ent: EntRef; k: number } | null;
  /** Геометрические связи и их создание */
  constraints: Constraint[];
  conKind: ConstraintKind;
  conFirst: EntRef | null;
  /** Авто-связи при рисовании: горизонталь/вертикаль, параллельность, совпадение точек */
  autoCon: boolean;
  pend: PendCon[];
  autoHint: { p: V2; kind: ConstraintKind; ref?: EntRef } | null;
  /** Штрих инструмента «От руки» */
  stroke: V2[] | null;
  /** Снимки черновика для «шага назад»: геометрия, связи и размеры вместе */
  undo: string[];
  /** Отменённые шаги — «Повторить» вернёт их, пока не сделана новая правка */
  redo: string[];
  /** Массивы: копии в profiles помечены arr и строятся заново в syncArrays */
  arrays: ArrayDef[];
  /** Массив, который настраивается (инструмент «Массив») */
  array: number | null;
  /** Опорный элемент новой связи: остаётся на месте, подстраивается второй */
  hold: EntRef[];
  /** Выбор и перетаскивание фигур — и в эскизе, и на чертеже */
  ed: DrawingDraft;
  /** Правится чертёж, а не эскиз: стили линий, подложки, лист. То же, что ed; null — эскиз */
  drawing: DrawingDraft | null;
}
interface DrawingDraft {
  id: number;
  images: RefImage[];
  scale: number;
  /** Стиль для новых линий */
  style: LineStyle;
  /** Выбранные фигуры (инструмент «Выбор») и их перетаскивание */
  picked: number[];
  /** Касания добавляют к выбору, а не заменяют его */
  multi: boolean;
  /** Только что нарисованная фигура — у неё сразу видны размеры для ввода */
  fresh: number;
  /** Рамка выбора */
  box: { a: V2; b: V2 } | null;
  /** Растягивание фото за угол */
  imageScale: { k: number; orig: RefImage; moved: boolean } | null;
  /** Экран «С чего начнём?» больше не нужен */
  started: boolean;
  move: { from: V2; orig: Map<number, Profile>; hit: number; moved: boolean; /** Круговой массив тянут за копию — едет и его центр */ center?: { def: ArrayDef; at: V2 } } | null;
  /** Выбранная подложка */
  image: number | null;
  imageMove: { from: V2; x: number; y: number; moved: boolean } | null;
  /** Точки калибровки подложки */
  calib: V2[];
}
let draft: Draft | null = null;

const TOOLS: { id: Tool; ico: string; label: string; hint: string }[] = [
  { id: "pick", ico: "➤", label: "Выбор", hint: "Коснитесь фигуры или проведите рамку. Над выбранным — копия, массив и объединение в макроэлемент." },
  { id: "select", ico: "⬚", label: "Точки", hint: "Тяните точку, чтобы переместить её. Касание точки — выбор: её можно удалить или скруглить угол." },
  { id: "line", ico: "╱", label: "Линия", hint: "Касайтесь точек по очереди. Коснитесь первой точки, чтобы замкнуть контур. Незамкнутые линии сохраняются при смене инструмента. Почти горизонтальный, вертикальный или параллельный отрезок выравнивается сам (значок у отрезка)." },
  { id: "free", ico: "✍", label: "От руки", hint: "Нарисуйте фигуру одним движением — она распознается: линия, ломаная, окружность, эллипс, прямоугольник, треугольник или многоугольник. Концы прилипают к точкам эскиза." },
  { id: "rect", ico: "▭", label: "Прямоуг.", hint: "Проведите от угла до угла (или два касания)." },
  { id: "crect", ico: "⊡", label: "Из центра", hint: "Проведите от центра до угла (или два касания)." },
  { id: "circle", ico: "◯", label: "Круг", hint: "Проведите от центра до края (или два касания)." },
  { id: "ellipse", ico: "⬭", label: "Эллипс", hint: "Проведите от центра до угла описанного прямоугольника." },
  { id: "slot", ico: "⊂⊃", label: "Паз", hint: "Проведите осевую линию паза, затем отведите палец, задавая ширину, и коснитесь." },
  { id: "trim", ico: "✂", label: "Обрезка", hint: "Коснитесь участка линии, окружности или дуги — он удалится до ближайших пересечений (без пересечений — целиком)." },
  { id: "arc", ico: "◠", label: "Дуга", hint: "Проведите от начала до конца дуги (или два касания), затем отведите палец, задавая изгиб, и коснитесь." },
  { id: "axis", ico: "┆", label: "Ось", hint: "Проведите ось (или два касания). Ось нужна для тел вращения и массивов по кругу." },
  { id: "constraint", ico: "∥", label: "Связи", hint: "Выберите тип связи и коснитесь элементов эскиза. Начало координат и оси X/Y тоже можно выбрать — они неподвижны." },
  { id: "dim", ico: "↔", label: "Размер", hint: "Коснитесь отрезка — длина, окружности или дуги — диаметр. Сразу коснитесь второго отрезка — будет угол между ними (у параллельных — расстояние). Точка, затем ребро тела или ось (зелёные линии) — размер до ребра. Касание числа — изменить, пустое поле — удалить." },
];

/** Подсказка инструмента: на чертеже нет тел, к которым можно ставить размер */
const toolHint = (t: Tool) =>
  t === "dim"
    ? draft?.drawing
      ? "Коснитесь отрезка — длина, окружности или дуги — диаметр. Сразу второй отрезок — угол, у параллельных — расстояние. Две точки по очереди — расстояние между ними, точка и зелёная ось — размер до оси. Касание числа — изменить, пустое поле — удалить."
      : `${TOOLS.find((x) => x.id === t)!.hint} Две точки по очереди — расстояние между ними.`
    : TOOLS.find((x) => x.id === t)!.hint;
const refHint = () => `Теперь коснитесь второй точки${draft?.drawing ? " или оси X/Y (зелёные линии)" : ", ребра тела или оси (зелёные линии)"}`;

function beginSketch() {
  mode = "pickPlane";
  selection = [];
  selProfile = null;
  refresh();
}

function pickPlane(pick: Pick) {
  if (!pick) return;
  if (pick.kind === "plane") return startSketch(doc.getPlane(pick.id)!.plane);
  if (pick.kind === "profile") {
    const sk = doc.getSketch(pick.sketchId)!;
    return startSketch(sk.plane, sk.hostBodyId);
  }
  if (pick.kind === "edge" || pick.kind === "vertex" || pick.kind === "curve") return;
  const body = doc.get(pick.id)!;
  const plane = K.facePlane(body.shape, pick.faceId);
  if (!plane) return toast("Эскиз можно рисовать только на плоской грани", true);
  startSketch(plane, body.id);
}

/** drawing — открыть чертёж (белый лист, стили, подложки) вместо эскиза на плоскости */
function startSketch(plane: SketchPlane, hostBodyId?: number, existing?: Pick2D, drawing?: Drawing) {
  mode = "sketch";
  imageSrc.clear();
  const ed: DrawingDraft = {
    id: drawing?.id ?? 0,
    images: drawing?.images ?? [],
    scale: drawing?.scale ?? 0,
    style: savedStyle(),
    picked: [],
    multi: false,
    fresh: -1,
    box: null,
    imageScale: null,
    started: false,
    move: null,
    image: null,
    imageMove: null,
    calib: [],
  };
  view.enterSketch(plane, !!drawing);
  draft = {
    sketchId: existing?.id,
    name: existing?.name ?? "",
    plane,
    hostBodyId,
    profiles: existing ? [...existing.profiles] : [],
    refDims: existing?.refDims ? [...existing.refDims] : [],
    constraints: existing?.constraints ? [...existing.constraints] : [],
    conKind: "parallel",
    conFirst: null,
    autoCon: getPref("autoCon") !== "0",
    undo: [],
    redo: [],
    ed,
    drawing: drawing ? ed : null,
    pend: [],
    arrays: existing?.arrays ? structuredClone(existing.arrays) : [],
    array: null,
    hold: [],
    autoHint: null,
    stroke: null,
    snapKind: null,
    hoverEnt: null,
    ortho: draft?.ortho ?? false,
    bodySnaps: { points: [], kinds: [], lines: [] },
    refLines: view.refLines(),
    // Готовый чертёж открывают, чтобы что-то поправить, новый — чтобы рисовать
    tool: drawing ? (drawing.profiles.length ? "pick" : "line") : "rect",
    start: null,
    pressStarted: false,
    slotLine: null,
    poly: [],
    cursor: null,
    cursorHot: false,
    sel: null,
    drag: null,
    dimFirst: null,
    dimLine: null,
    panel: "draw",
    lastDraw: drawing ? "line" : "rect",
  };
  // Вершины и рёбра тела в плоскости эскиза — для привязки (после sync: тела уже в сцене)
  refresh();
  draft.bodySnaps = view.planeSnaps();
  status(drawing ? "" : "Эскиз: рисуйте пальцем или стилусом");
  if (drawing) {
    renderDrawbar();
    fitDrawing();
  }
  drawDraft();
}

/** Запомнить состояние черновика перед правкой — «шаг назад» вернёт его целиком */
function keepStep(d: Draft) {
  d.undo.push(snapshot(d));
  d.redo = [];
  if (d.undo.length > 150) d.undo.shift();
  // Чертёж — долгая работа: сохраняется вместе с проектом, не дожидаясь «Готово»
  if (d.drawing) scheduleSave();
}

function snapshot(d: Draft): string {
  // Сами картинки (мегабайты) в снимки не кладём — только их положение
  const images = d.drawing?.images.map(({ src: _, ...im }) => im);
  if (d.drawing) d.drawing.images.forEach((im) => imageSrc.set(im.id, im.src));
  return JSON.stringify({ profiles: d.profiles, constraints: d.constraints, refDims: d.refDims, poly: d.poly, pend: d.pend, arrays: d.arrays, images, scale: d.drawing?.scale });
}
/** Содержимое подложек по id — для «шага назад» */
const imageSrc = new Map<number, string>();

function restoreSnap(d: Draft, json: string) {
  const st = JSON.parse(json);
  // Фигуры те же — выделение остаётся; добавились или пропали — номера уже не те
  if (st.profiles.length !== d.profiles.length) d.ed.picked = [];
  d.arrays = st.arrays;
  if (!d.arrays.some((a) => a.id === d.array)) {
    d.array = null;
    if (d.tool === "array") d.tool = "pick";
  }
  d.profiles = st.profiles;
  d.constraints = st.constraints;
  d.refDims = st.refDims;
  d.poly = st.poly;
  d.pend = st.pend;
  if (d.drawing) {
    d.drawing.images = st.images.map((im: Omit<RefImage, "src">) => ({ ...im, src: imageSrc.get(im.id)! }));
    d.drawing.scale = st.scale;
    d.drawing.calib = [];
    d.drawing.fresh = -1;
    if (!activeImage(d.drawing)) d.drawing.image = null;
    scheduleSave();
  }
  d.sel = d.dimFirst = d.conFirst = d.drag = null;
  if (d.poly.length && d.tool !== "line") d.tool = "line";
}

/** Незаконченная ломаная становится отдельным элементом «Линии» */
function keepOpenPoly(d: Draft) {
  if (d.poly.length >= 2) {
    keepStep(d);
    d.profiles.push(withStyle(d, { kind: "path", pts: d.poly }));
    flushPending(d, d.profiles.length - 1, false);
    autoAttach(d, d.profiles.length - 1);
    if (d.drawing) d.drawing.fresh = d.profiles.length - 1;
  }
  d.poly = [];
  d.pend = [];
}

/** Авто-связи отрезков законченной ломаной получают номер её профиля */
function flushPending(d: Draft, i: number, closed: boolean) {
  const n = d.poly.length;
  const fix = (r: EntRef): EntRef => (r.i === -1 ? { ...r, i } : r);
  for (const pc of d.pend) {
    if (pc.seg >= (closed ? n : n - 1)) continue;
    const me: EntRef = { i, e: pc.seg, t: "line" };
    d.constraints.push(pc.ref ? { kind: pc.kind, a: fix(pc.ref), b: me, auto: true } : { kind: pc.kind, a: me, b: me, auto: true });
  }
  d.pend = [];
}

/**
 * Точки нового профиля, попавшие (привязкой) в точку или на отрезок другого профиля,
 * связываются с ним — при правке размеров фигуры остаются соединёнными
 */
function autoAttach(d: Draft, i: number) {
  if (!d.autoCon) return;
  const P = d.profiles[i];
  handles(P).forEach((q, h) => {
    if (P.kind === "rect" && h === 4) return; // центр прямоугольника
    if (Math.hypot(q[0], q[1]) < 1e-6) {
      d.constraints.push({ kind: "coincident", a: { i: ORIGIN, e: 0, t: "pt" }, b: { i, e: h, t: "pt" }, auto: true });
      return;
    }
    for (let j = 0; j < d.profiles.length; j++) {
      // К копиям массива не привязываемся: они строятся заново из образца
      if (j === i || d.profiles[j].arr) continue;
      const Q = d.profiles[j];
      const k = handles(Q).findIndex((x, kk) => !(Q.kind === "rect" && kk === 4) && dist2(x, q) < 1e-6);
      if (k >= 0) {
        d.constraints.push({ kind: "coincident", a: { i: j, e: k, t: "pt" }, b: { i, e: h, t: "pt" }, auto: true });
        return;
      }
    }
    for (let j = 0; j < d.profiles.length; j++) {
      const Q = d.profiles[j];
      // Стороны прямоугольника не трогаем: связь «на линии» превратила бы его в многоугольник
      if (j === i || Q.arr || (Q.kind !== "poly" && Q.kind !== "path" && Q.kind !== "axis")) continue;
      const e = conLines(Q).findIndex(([a, b]) => dist2(q, closestOnSegment(q, a, b)) < 1e-6 && dist2(q, a) > 1e-6 && dist2(q, b) > 1e-6);
      if (e >= 0) {
        d.constraints.push({ kind: "onLine", a: { i, e: h, t: "pt" }, b: { i: j, e, t: "line" }, auto: true });
        return;
      }
    }
  });
}

const AUTO_DEG = 3;
/** Почти горизонтальный/вертикальный/параллельный отрезок ломаной — выровнять (мягкая привязка) */
function autoAlign(d: Draft, p: V2, snapped: boolean): Draft["autoHint"] {
  if (!d.autoCon || d.ortho || snapped || d.tool !== "line" || !d.poly.length) return null;
  const last = d.poly[d.poly.length - 1];
  const v: V2 = [p[0] - last[0], p[1] - last[1]];
  if (Math.hypot(...v) * view.pxPerUnit() < 24) return null;
  const tol = (AUTO_DEG * Math.PI) / 180;
  const ang = Math.atan2(v[1], v[0]);
  const err = (dir: number) => {
    const x = (((ang - dir) % Math.PI) + Math.PI) % Math.PI;
    return Math.min(x, Math.PI - x);
  };
  const r4 = (q: V2): V2 => [+q[0].toFixed(4), +q[1].toFixed(4)];
  if (err(0) < tol) return { p: r4([p[0], last[1]]), kind: "horizontal" };
  if (err(Math.PI / 2) < tol) return { p: r4([last[0], p[1]]), kind: "vertical" };
  const cands: { ref: EntRef; a: V2; b: V2; adjacent: boolean }[] = [];
  d.profiles.forEach((q, i) => {
    if (q.arr) return;
    if (q.kind === "poly" || q.kind === "path" || q.kind === "axis") conLines(q).forEach(([a, b], e) => cands.push({ ref: { i, e, t: "line" }, a, b, adjacent: false }));
  });
  for (let e = 0; e + 1 < d.poly.length; e++) cands.push({ ref: { i: -1, e, t: "line" }, a: d.poly[e], b: d.poly[e + 1], adjacent: e === d.poly.length - 2 });
  let best: { kind: ConstraintKind; ref: EntRef; dir: number } | null = null;
  let bestErr = tol;
  for (const c of cands) {
    const la = Math.atan2(c.b[1] - c.a[1], c.b[0] - c.a[0]);
    // Горизонтальные и вертикальные линии уже учтены выше
    if (Math.abs(Math.sin(la * 2)) < 1e-6) continue;
    for (const [kind, off] of [["parallel", 0], ["perpendicular", Math.PI / 2]] as const) {
      if (kind === "parallel" && c.adjacent) continue; // продолжение того же отрезка
      const e = err(la + off);
      if (e < bestErr) [best, bestErr] = [{ kind, ref: c.ref, dir: la + off }, e];
    }
  }
  if (!best) return null;
  const b = best as { kind: ConstraintKind; ref: EntRef; dir: number };
  const dx = Math.cos(b.dir);
  const dy = Math.sin(b.dir);
  const t = v[0] * dx + v[1] * dy;
  return { p: r4([last[0] + dx * t, last[1] + dy * t]), kind: b.kind, ref: b.ref };
}

/** Привязка точки фигуры, распознанной из штриха: к точкам эскиза, иначе к сетке */
function snapFree(d: Draft, q: V2): V2 {
  const lim = 16 / view.pxPerUnit();
  let best: V2 | null = null;
  let bd = lim;
  for (const t of [...d.profiles.flatMap(snapPointsTyped).map((x) => x.p), ...d.bodySnaps.points, [0, 0] as V2]) {
    const dd = dist2(t, q);
    if (dd < bd) [best, bd] = [t, dd];
  }
  if (best) return [...(best as V2)] as V2;
  const s = view.gridSnap ? view.snapStep() : 0.01;
  return [+(Math.round(q[0] / s) * s).toFixed(4), +(Math.round(q[1] / s) * s).toFixed(4)];
}

function setTool(t: Tool) {
  const d = draft!;
  d.panel = t === "constraint" || t === "dim" ? "rel" : "draw";
  if (t !== "array") d.array = null;
  {
    const dr = d.ed;
    if (t !== "pick" && t !== "array") dr.picked = [];
    if (t !== "pick" && t !== "calib") dr.image = null;
    dr.move = dr.imageMove = dr.imageScale = dr.box = null;
    dr.calib = [];
    dr.fresh = -1;
    dr.started = true;
  }
  if (d.panel === "draw") d.lastDraw = t;
  if (t !== "line") keepOpenPoly(d);
  d.stroke = null;
  d.autoHint = null;
  d.tool = t;
  d.start = d.slotLine = d.sel = d.dimFirst = d.conFirst = d.dimLine = null;
  renderProps();
  drawDraft();
}

function commitProfile(p: Profile, fromPoly = false) {
  const d = draft!;
  // Ломаная уже запомнена по точкам — её замыкание отменяется вместе с последней точкой
  if (!fromPoly) keepStep(d);
  d.profiles.push(withStyle(d, p));
  const i = d.profiles.length - 1;
  if (d.drawing) d.drawing.fresh = i;
  if (fromPoly) flushPending(d, i, p.kind === "poly");
  autoAttach(d, i);
  haptic("confirm");
  renderProps();
}

/** Удалить профиль i; размеры до граней сдвигают номера профилей */
function removeProfileAt(i: number) {
  const d = draft!;
  d.profiles.splice(i, 1);
  d.refDims = d.refDims.filter((r) => r.i !== i).map((r) => (r.i > i ? { ...r, i: r.i - 1 } : r));
  const shift = (r: EntRef) => (r.i > i ? { ...r, i: r.i - 1 } : r);
  d.constraints = d.constraints.filter((c) => c.a.i !== i && c.b.i !== i).map((c) => ({ ...c, a: shift(c.a), b: shift(c.b) }));
  d.sel = d.dimFirst = d.conFirst = null;
  d.ed.picked = [];
  d.ed.fresh = -1;
}

function deleteSelectedPoint() {
  const d = draft;
  if (!d?.sel) return;
  const { i, h } = d.sel;
  keepStep(d);
  const res = deleteHandle(d.profiles[i], h);
  if (res) {
    d.profiles[i] = res;
    // Номера точек профиля изменились — его размеры до граней и связи теряют смысл
    d.refDims = d.refDims.filter((r) => r.i !== i);
    d.constraints = d.constraints.filter((c) => c.a.i !== i && c.b.i !== i);
    d.sel = null;
  } else removeProfileAt(i);
  renderProps();
  drawDraft();
}

const isValid = (p: Profile) =>
  p.kind === "rect" ? p.w > 0 && p.h > 0
  : p.kind === "circle" ? p.r > 0
  : p.kind === "ellipse" ? p.rx > 0 && p.ry > 0
  : p.kind === "slot" ? p.r > 0 && dist2(p.a, p.b) > 0
  : p.kind === "axis" ? dist2(p.a, p.b) > 0
  : p.kind === "arc" ? dist2(p.a, p.b) > 0 && !!arcGeom(p)
  : true;

/** Профиль, который сейчас «тянется» пальцем (для предпросмотра и размеров) */
function pendingProfile(d: Draft): Profile | null {
  if (!d.cursor) return null;
  if (d.tool === "arc" && d.slotLine) return { kind: "arc", a: d.slotLine[0], b: d.slotLine[1], m: d.cursor };
  if (d.tool === "slot" && d.slotLine) {
    const [a, b] = d.slotLine;
    return { kind: "slot", a, b, r: dist2(d.cursor, footOnLine(d.cursor, a, b)) };
  }
  if (!d.start) return null;
  const s = d.start;
  const c = d.cursor;
  switch (d.tool) {
    case "rect":
      return rectFrom(s, c);
    case "crect":
      return rectFromCenter(s, c);
    case "circle":
      return { kind: "circle", cx: s[0], cy: s[1], r: dist2(s, c) };
    case "ellipse":
      return { kind: "ellipse", cx: s[0], cy: s[1], rx: Math.abs(c[0] - s[0]), ry: Math.abs(c[1] - s[1]) };
    case "axis":
      return { kind: "axis", a: s, b: c };
    default:
      return null;
  }
}

const signedArea = (pts: V2[]) =>
  pts.reduce((s, a, i) => {
    const b = pts[(i + 1) % pts.length];
    return s + a[0] * b[1] - b[0] * a[1];
  }, 0) / 2;

/** Ближайшая к пальцу точка-ручка в пределах px пикселей */
function nearestHandle(d: Draft, raw: V2, px = 18): HandleRef | null {
  const lim = px / view.pxPerUnit();
  let best: HandleRef | null = null;
  let bestD = lim;
  d.profiles.forEach((p, i) =>
    (p.arr ? [] : handles(p)).forEach((q, h) => {
      const dd = dist2(q, raw);
      if (dd < bestD) [best, bestD] = [{ i, h }, dd];
    }),
  );
  return best;
}

function nearestRefLine(d: Draft, raw: V2, px = 20): [V2, V2] | null {
  const lim = px / view.pxPerUnit();
  let best: [V2, V2] | null = null;
  let bestD = lim;
  for (const l of d.refLines) {
    const dd = dist2(raw, closestOnSegment(raw, l[0], l[1]));
    if (dd < bestD) [best, bestD] = [l, dd];
  }
  return best;
}

/** Точка размера до грани и основание перпендикуляра на опорной линии */
function refDimGeom(d: Draft, r: RefDim) {
  const p = d.profiles[r.i];
  const P = p && handles(p)[r.h];
  if (!P) return null;
  const Q = footOnLine(P, r.ref[0], r.ref[1]);
  return { P, Q, dist: dist2(P, Q) };
}

/** Размеры черновика: у готовых профилей — редактируемые, у рисуемого — только показ */
function sketchDims(d: Draft): Dim[] {
  const dims: Dim[] = [];
  const ppu = view.pxPerUnit();
  const add = (p: Profile, key: string, editable: boolean) => {
    switch (p.kind) {
      case "rect":
        dims.push({ id: `${key}:w`, kind: "linear", a: [p.x, p.y], b: [p.x + p.w, p.y], side: -1, text: fmt(p.w), editable });
        dims.push({ id: `${key}:h`, kind: "linear", a: [p.x, p.y], b: [p.x, p.y + p.h], side: 1, text: fmt(p.h), editable });
        break;
      case "circle":
        dims.push({ id: `${key}:d`, kind: "diameter", c: [p.cx, p.cy], r: p.r, text: `Ø ${fmt(p.r * 2)}`, editable });
        break;
      case "ellipse":
        dims.push({ id: `${key}:w`, kind: "linear", a: [p.cx - p.rx, p.cy - p.ry], b: [p.cx + p.rx, p.cy - p.ry], side: -1, text: fmt(p.rx * 2), editable });
        dims.push({ id: `${key}:h`, kind: "linear", a: [p.cx - p.rx, p.cy - p.ry], b: [p.cx - p.rx, p.cy + p.ry], side: 1, text: fmt(p.ry * 2), editable });
        break;
      case "slot":
        // Длина между центрами — сбоку от паза, ширина — у второго конца
        dims.push({ id: `${key}:L`, kind: "linear", a: p.a, b: p.b, side: 1, offset: p.r * ppu + 22, text: fmt(dist2(p.a, p.b)), editable });
        dims.push({ id: `${key}:W`, kind: "diameter", c: p.b, r: p.r, text: `Ш ${fmt(p.r * 2)}`, editable });
        break;
      case "poly": {
        // Размер снаружи контура: для обхода против часовой стрелки «наружу» — справа
        const side = signedArea(p.pts) > 0 ? -1 : 1;
        p.pts.forEach((a, j) => {
          const b = p.pts[(j + 1) % p.pts.length];
          dims.push({ id: `${key}:s${j}`, kind: "linear", a, b, side, text: fmt(dist2(a, b)), editable });
        });
        break;
      }
      case "path":
      case "axis":
        segments(p).forEach(([a, b], j) => dims.push({ id: `${key}:s${j}`, kind: "linear", a, b, side: 1, text: fmt(dist2(a, b)), editable }));
        break;
      case "arc": {
        const g = arcGeom(p);
        if (g) dims.push({ id: `${key}:d`, kind: "diameter", c: g.c, r: g.r, text: `Ø ${fmt(g.r * 2)}`, editable });
      }
    }
  };
  // Размеры готовых фигур не показываем — только нанесённые инструментом «Размер» (это связи)
  dims.push(...constraintDims(d.profiles, d.constraints), ...refDimsOf(d.profiles, d.refDims));
  // У выбранной или только что нарисованной фигуры видны все её размеры: коснитесь числа и введите своё
  const gi = ghostShape(d);
  if (gi >= 0) {
    const from = dims.length;
    add(d.profiles[gi], "sel", true);
    const extra = dims.splice(from).filter((x) => !hasOwnDim(d, gi, x.id.split(":")[1]));
    // У длинной обводки десятки отрезков — подсказки закрыли бы чертёж
    if (extra.length <= 8) dims.push(...extra.map((x) => ({ ...x, ghost: true })));
  }
  const pend = pendingProfile(d);
  if (pend) add(pend, "pending", false);
  const chain = d.cursor && d.poly.length ? [...d.poly, d.cursor] : d.poly;
  for (let j = 0; j + 1 < chain.length; j++) {
    dims.push({ id: `chain:${j}`, kind: "linear", a: chain[j], b: chain[j + 1], side: 1, text: fmt(dist2(chain[j], chain[j + 1])), editable: false });
  }
  if (d.autoHint && d.cursor && d.poly.length) {
    const a = d.poly[d.poly.length - 1];
    const glyph = CONSTRAINTS.find((x) => x.kind === d.autoHint!.kind)!.glyph;
    const o = 16 / ppu;
    dims.push({ id: "autohint", kind: "label", at: [(a[0] + d.cursor[0]) / 2 - o, (a[1] + d.cursor[1]) / 2 + o], text: glyph, editable: false });
  }
  // Значки связей у обоих элементов, со сдвигом, чтобы не закрывать точку
  const off = 14 / ppu;
  d.constraints.forEach((c, k) => {
    // Авто-совпадения точек не подписываем — их много, и они очевидны
    if (c.auto && (c.kind === "coincident" || c.kind === "onLine")) return;
    if (isDim(c.kind)) return; // это размеры — показаны числом
    const glyph = CONSTRAINTS.find((x) => x.kind === c.kind)!.glyph;
    for (const [tag, r] of (sameEnt(c.a, c.b) ? [["a", c.a]] : [["a", c.a], ["b", c.b]]) as [string, EntRef][]) {
      const at = entityAnchor(d.profiles, r);
      if (at) dims.push({ id: `con:${k}:${tag}`, kind: "label", at: [at[0] + off, at[1] + off], text: glyph, editable: false });
    }
  });
  return dims;
}

/** Фигура, у которой показываем размеры-подсказки: выбранная одна или последняя нарисованная */
function ghostShape(d: Draft): number {
  const dr = d.ed;
  if (d.tool === "array" || (!d.drawing && d.tool !== "pick") || d.drag || dr.move?.moved || dr.box || d.poly.length || d.start || d.slotLine) return -1;
  const i = dr.picked.length === 1 ? dr.picked[0] : dr.picked.length ? -1 : dr.fresh;
  return d.profiles[i] ? i : -1;
}

/** Часть фигуры («w», «h», «s2», «d») как элемент связи; null — у эллипса и паза таких связей нет */
function partEntity(p: Profile, i: number, part: string): EntRef | null {
  if (part.startsWith("s")) return { i, e: Number(part.slice(1)), t: "line" };
  if (p.kind === "rect") return { i, e: part === "w" ? 0 : 3, t: "line" };
  return p.kind === "circle" || p.kind === "arc" ? { i, e: 0, t: "circle" } : null;
}

function hasOwnDim(d: Draft, i: number, part: string): boolean {
  const p = d.profiles[i];
  const ent = partEntity(p, i, part);
  return !!ent && d.constraints.some((c) => (c.kind === "length" || c.kind === "diameter") && c.a.i === i && (p.kind === "rect" ? c.a.e % 2 === ent.e % 2 : c.a.e === ent.e));
}

/** Текущее значение размера и функция, строящая профиль с новым значением */
function dimTarget(p: Profile, part: string): { value: number; apply: (v: number) => Profile } | null {
  if (p.kind === "rect" && part === "w") return { value: p.w, apply: (v) => ({ ...p, w: v }) };
  if (p.kind === "rect" && part === "h") return { value: p.h, apply: (v) => ({ ...p, h: v }) };
  if (p.kind === "circle") return { value: p.r * 2, apply: (v) => ({ ...p, r: v / 2 }) };
  if (p.kind === "ellipse" && part === "w") return { value: p.rx * 2, apply: (v) => ({ ...p, rx: v / 2 }) };
  if (p.kind === "ellipse" && part === "h") return { value: p.ry * 2, apply: (v) => ({ ...p, ry: v / 2 }) };
  if (p.kind === "slot" && part === "W") return { value: p.r * 2, apply: (v) => ({ ...p, r: v / 2 }) };
  if (p.kind === "slot" && part === "L") {
    const len = dist2(p.a, p.b);
    return { value: len, apply: (v) => ({ ...p, b: [p.a[0] + ((p.b[0] - p.a[0]) / len) * v, p.a[1] + ((p.b[1] - p.a[1]) / len) * v] }) };
  }
  if (p.kind === "poly" && part.startsWith("s")) {
    const j = Number(part.slice(1));
    const k = (j + 1) % p.pts.length;
    const [a, b] = [p.pts[j], p.pts[k]];
    const len = dist2(a, b);
    // Меняем длину отрезка, сдвигая его конечную точку вдоль направления
    return {
      value: len,
      apply: (v) => {
        const pts = [...p.pts];
        pts[k] = [a[0] + ((b[0] - a[0]) / len) * v, a[1] + ((b[1] - a[1]) / len) * v];
        return { ...p, pts };
      },
    };
  }
  return null;
}

/** Размер «точка — грань»: изменение сдвигает весь профиль перпендикулярно опорной линии */
function refDimTarget(d: Draft, k: number): { i: number; value: number; apply: (v: number) => Profile; allowZero: true } | null {
  const r = d.refDims[k];
  const g = r && refDimGeom(d, r);
  if (!g) return null;
  const [a, b] = r.ref;
  const len = dist2(a, b) || 1;
  const dir: V2 = g.dist > 1e-9 ? [(g.P[0] - g.Q[0]) / g.dist, (g.P[1] - g.Q[1]) / g.dist] : [-(b[1] - a[1]) / len, (b[0] - a[0]) / len];
  return {
    i: r.i,
    value: g.dist,
    apply: (v) => translateProfile(d.profiles[r.i], dir[0] * (v - g.dist), dir[1] * (v - g.dist)),
    allowZero: true,
  };
}

/** Расстояние между двумя точками — связь со значением */
function addPointDim(d: Draft, a: HandleRef, b: HandleRef) {
  const [ra, rb] = [a, b].map((r): EntRef => ({ i: r.i, e: r.h, t: "pt" }));
  if (d.constraints.some((c) => c.kind === "ptDistance" && ((sameEnt(c.a, ra) && sameEnt(c.b, rb)) || (sameEnt(c.a, rb) && sameEnt(c.b, ra))))) return toast("Этот размер уже нанесён");
  const v = dist2(handles(d.profiles[a.i])[a.h], handles(d.profiles[b.i])[b.h]);
  if (v < 1e-6) return toast("Точки совпадают — расстояние между ними равно нулю");
  keepStep(d);
  d.constraints.push({ kind: "ptDistance", a: ra, b: rb, v: +v.toFixed(4) });
  haptic("tick");
}

/** Размеры «точка — грань» держат своё значение: профиль сдвигается обратно */
function applyRefDims(d: Draft) {
  d.refDims.forEach((r, k) => {
    if (r.v === undefined) return;
    const t = refDimTarget(d, k);
    if (t && Math.abs(t.value - r.v) > 1e-6) d.profiles[t.i] = t.apply(r.v);
  });
}

/** Касание подписи размера — поле ввода на её месте; пустое значение удаляет размер */
view.onDimEdit = (id, label) => {
  const d = draft;
  if (!d) return;
  const [key, part] = id.split(":");
  const k = Number(part);
  let value: number;
  let allowZero = false;
  let commit: (v: number | null) => void;
  if (key === "sel") {
    const i = ghostShape(d);
    const p = d.profiles[i];
    if (!p) return;
    const ent = partEntity(p, i, part);
    const t = ent ? null : dimTarget(p, part);
    const now = ent ? (ent.t === "line" ? dist2(...lineOf(d.profiles, ent)) : (p.kind === "arc" ? (arcGeom(p)?.r ?? 0) : p.kind === "circle" ? p.r : 0) * 2) : t?.value;
    if (!now) return;
    value = now;
    commit = (v) => {
      if (v === null) return;
      keepStep(d);
      if (ent) d.constraints.push({ kind: ent.t === "line" ? "length" : "diameter", a: ent, b: ent, v });
      else d.profiles[i] = t!.apply(v);
      haptic("confirm");
    };
  } else if (key === "con") {
    const c = d.constraints[k];
    if (!c) return;
    value = c.v ?? 0;
    allowZero = c.kind === "distance";
    commit = (v) => {
      if (c.kind === "angle" && v !== null && v >= 180) return toast("Угол должен быть меньше 180°", true);
      keepStep(d);
      if (v === null) d.constraints.splice(k, 1);
      else c.v = v;
      // Угол или расстояние: первый отрезок на месте, подстраивается второй
      if (c.kind === "angle" || c.kind === "distance") d.hold = [c.a];
    };
  } else if (key === "ref") {
    const r = d.refDims[k];
    const g = r && refDimGeom(d, r);
    if (!g) return;
    value = g.dist;
    allowZero = true;
    commit = (v) => {
      keepStep(d);
      if (v === null) d.refDims.splice(k, 1);
      else {
        r.v = v;
        applyRefDims(d);
      }
    };
  } else return;
  const input = el("input", { type: "text", inputMode: isTouchLike() ? "none" : "decimal", autocomplete: "off", className: "dim-input", value: fmt(value) });
  input.dataset.num = "";
  input.style.transform = label.style.transform;
  label.style.visibility = "hidden";
  label.parentElement!.append(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (ok: boolean) => {
    if (done) return;
    done = true;
    input.remove();
    label.style.visibility = "";
    if (ok) {
      if (!input.value.trim()) {
        commit(null);
        if (key !== "sel") toast("Размер удалён");
      } else {
        const v = evalExpr(input.value) ?? NaN;
        if (allowZero ? v >= 0 : v > 0) commit(v);
        else toast("Размер должен быть больше нуля", true);
      }
    }
    renderProps();
    drawDraft();
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") finish(true);
    if (e.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
};

/** Удержание подписи размера — меню: изменить или удалить */
view.onDimMenu = (id, label) => {
  const d = draft;
  if (!d) return;
  const [key, part] = id.split(":");
  const k = Number(part);
  const list = key === "con" ? d.constraints : key === "ref" ? d.refDims : null;
  if (!list || !list[k]) return;
  showMenu(label, [
    ["✎ Изменить значение", () => view.onDimEdit(id, label)],
    [
      "🗑 Удалить размер",
      () => {
        if (draft !== d || !list[k]) return;
        keepStep(d);
        list.splice(k, 1);
        if (key === "ref") applyRefDims(d);
        haptic("tick");
        toast("Размер удалён");
        renderProps();
        drawDraft();
      },
      "danger",
    ],
  ]);
};

/** Размер элемента (длина отрезка или диаметр окружности) — связь со значением */
function addDim(d: Draft, ent: EntRef): number {
  const kind: ConstraintKind = ent.t === "line" ? "length" : "diameter";
  if (d.constraints.some((c) => c.kind === kind && sameEnt(c.a, ent))) {
    toast(ent.t === "line" ? "Длина уже нанесена. Коснитесь второго отрезка — будет угол" : "Размер уже нанесён — коснитесь числа, чтобы изменить");
    return -1;
  }
  const P = d.profiles[ent.i];
  const ag = P.kind === "arc" ? arcGeom(P) : null;
  const v = ent.t === "line" ? dist2(...lineOf(d.profiles, ent)) : P.kind === "circle" ? P.r * 2 : ag ? ag.r * 2 : 0;
  if (!(v > 0)) return -1;
  keepStep(d);
  d.constraints.push({ kind, a: ent, b: ent, v: +v.toFixed(4) });
  haptic("tick");
  renderProps();
  return d.constraints.length - 1;
}

/**
 * Второй отрезок после первого: непараллельные — угловой размер, параллельные — расстояние
 * между ними. Длина, поставленная первым касанием, заменяется (её снимок уже в «шаге назад»)
 */
/**
 * Отрезки, нарисованные пером «почти параллельно», считаем параллельными: в «Размере» —
 * до 5°, а явная кнопка «Расстояние» (пользователь сам сказал, что нужно) — до 20°
 */
const PAR_DEG = 5;
const PAR_DEG_EXPLICIT = 20;

function addPairDim(d: Draft, first: { ent: EntRef; k: number }, ent: EntRef, want?: "angle" | "distance") {
  const l1 = lineOf(d.profiles, first.ent);
  const l2 = lineOf(d.profiles, ent);
  const g = angleGeom(l1, l2);
  const deg = g ? (g.angle * 180) / Math.PI : 0;
  const lim = want === "distance" ? PAR_DEG_EXPLICIT : PAR_DEG;
  const nearPar = !g || deg < lim || deg > 180 - lim;
  const mid: V2 = [(l2[0][0] + l2[1][0]) / 2, (l2[0][1] + l2[1][1]) / 2];
  const dist = dist2(mid, footOnLine(mid, l1[0], l1[1]));
  const kind: ConstraintKind = want ?? (nearPar ? "distance" : "angle");
  if (kind === "distance" && !nearPar) return toast(`Отрезки не параллельны (угол ${fmt(deg)}°) — для них угловой размер`);
  if (kind === "angle" && !g) return toast("Отрезки параллельны — угла между ними нет; нужен размер «Расстояние»");
  if (kind === "distance" && dist < 1e-6) return toast("Отрезки на одной прямой — расстояние между ними равно нулю");
  const pair = (c: Constraint, k: ConstraintKind) => c.kind === k && ((sameEnt(c.a, first.ent) && sameEnt(c.b, ent)) || (sameEnt(c.a, ent) && sameEnt(c.b, first.ent)));
  if (d.constraints.some((c) => pair(c, kind))) return toast("Этот размер уже нанесён");
  if (first.k >= 0 && d.constraints[first.k]?.kind === "length") d.constraints.splice(first.k, 1);
  else keepStep(d);
  // Почти параллельные делаем параллельными — иначе расстояние между ними не определено
  if (kind === "distance" && g && !d.constraints.some((c) => pair(c, "parallel"))) d.constraints.push(...prepareProfiles(d.profiles, { kind: "parallel", a: first.ent, b: ent }), { kind: "parallel", a: first.ent, b: ent, auto: true });
  const v = kind === "angle" ? +deg.toFixed(2) : +dist.toFixed(4);
  d.constraints.push({ kind, a: first.ent, b: ent, v });
  d.hold = [first.ent];
  toast(kind === "angle" ? `∠ ${fmt(v)}° — угол между отрезками` : `↕ ${fmt(v)} мм — расстояние между параллельными отрезками`);
  haptic("tick");
  renderProps();
}

/**
 * Точка, перетащенная на точку или линию другой фигуры (или на другой конец своей линии),
 * соединяется с ней связью — так «Точками» можно соединять фигуры
 */
function attachDropped(d: Draft, i: number, h: number) {
  const P = d.profiles[i];
  const q = handles(P)[h];
  if (!q || (P.kind === "rect" && h === 4)) return;
  const linked = (r: EntRef) => d.constraints.some((c) => c.kind === "coincident" && ((sameEnt(c.a, r) && c.b.i === i && c.b.e === h) || (sameEnt(c.b, r) && c.a.i === i && c.a.e === h)));
  for (let j = 0; j < d.profiles.length; j++) {
    const Q = d.profiles[j];
    if (Q.arr) continue;
    const hs = handles(Q);
    for (let k = 0; k < hs.length; k++) {
      if ((j === i && k === h) || (Q.kind === "rect" && k === 4)) continue;
      // В своей фигуре — только концы открытой линии
      if (j === i && !(Q.kind === "path" && (k === 0 || k === hs.length - 1) && (h === 0 || h === hs.length - 1))) continue;
      if (dist2(hs[k], q) > 1e-6) continue;
      const r: EntRef = { i: j, e: k, t: "pt" };
      if (linked(r)) return;
      d.constraints.push({ kind: "coincident", a: r, b: { i, e: h, t: "pt" } });
      toast("● Точки соединены (связь «Совпадение»)");
      haptic("confirm");
      return;
    }
  }
}

/** Связи эскиза нельзя выполнить все сразу */
let sketchConflict = false;
/** Какие фигуры черновика полностью определены (кэш по состоянию эскиза) */
let definedMemo: { key: string; defined: boolean[] } = { key: "", defined: [] };

function drawDraft() {
  const d = draft;
  if (!d) return;
  // Связи восстанавливаются после любой правки; точка под пальцем остаётся на месте
  // Все связи и размеры решаются вместе; точка под пальцем следует за ним, насколько позволяют связи
  sketchConflict = !solve(d.profiles, d.constraints, d.drag ? { i: d.drag.i, h: d.drag.h } : null, d.refDims, d.drag ? dragHold(d) : d.hold);
  d.hold = [];
  syncArrays(d);
  // Определённость пересчитываем, когда геометрия или связи изменились (не на каждое движение пальца)
  if (!d.drag) {
    const key = JSON.stringify([d.profiles, d.constraints, d.refDims]);
    if (key !== definedMemo.key) definedMemo = { key, defined: d.constraints.length || d.refDims.length ? definedProfiles(d.profiles, d.constraints, d.refDims) : [] };
    // Копии массива определены ровно настолько, насколько их образец
    d.profiles.forEach((p, i) => p.arr && (definedMemo.defined[i] = !!arrayById(d, p.arr.id)?.src.every((u) => definedMemo.defined[byUid(d.profiles, u)])));
  }
  const defined = definedMemo.defined;
  const allDefined = d.profiles.length > 0 && d.profiles.every((_, i) => defined[i]);
  const open: V2[][] = [];
  if (d.poly.length) open.push(d.cursor ? [...d.poly, d.cursor] : d.poly);
  if (d.stroke && d.stroke.length > 1) open.push(d.stroke);
  if ((d.tool === "slot" || d.tool === "arc") && d.start && d.cursor && !d.slotLine) open.push([d.start, d.cursor]);
  const pend = pendingProfile(d);
  if (pend) {
    const pts = outline(pend);
    open.push(isClosed(pend) ? [...pts, pts[0]] : pts);
  }
  const showHandles = d.tool === "select" || d.tool === "dim" || d.tool === "constraint";
  // «Выбор» на чертеже показывает точки только у выбранных фигур
  const dots = showHandles ? d.profiles.flatMap((p) => handles(p)) : d.ed.picked.flatMap((i) => (d.tool === "pick" && !d.profiles[i].group ? handles(d.profiles[i]) : []));
  const hl = [d.sel, d.dimFirst].filter(Boolean).map((r) => handles(d.profiles[r!.i])[r!.h]);
  // Первый выбранный элемент связи подсвечиваем
  const cf = d.conFirst;
  if (cf && cf.i === ORIGIN) {
    const L = 2000;
    if (cf.t === "pt") hl.push([0, 0]);
    else open.push(cf.e === 0 ? [[-L, 0], [L, 0]] : [[0, -L], [0, L]]);
  } else if (cf && isValidRef(d.profiles, cf)) {
    if (cf.t === "pt") hl.push(handles(d.profiles[cf.i])[cf.e]);
    else if (cf.t === "line") open.push(lineOf(d.profiles, cf));
    else {
      const o = outline(d.profiles[cf.i]);
      open.push([...o, o[0]]);
    }
  }
  const dr = d.drawing;
  if (dr) {
    view.setImages(dr.images);
    view.fineSnap = dr.images.some((x) => !x.hidden);
    const im = activeImage(dr);
    if (im && d.tool === "pick") {
      const c = imageCorners(im);
      open.push([...c, c[0]]);
      dots.push(...c);
    }
    if (dr.calib.length) {
      hl.push(...dr.calib);
      if (d.cursor) open.push([dr.calib[0], dr.calib[1] ?? d.cursor]);
    }
  }
  if (d.ed.box) {
    const [[x0, y0], [x1, y1]] = [d.ed.box.a, d.ed.box.b];
    open.push([[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]);
  }
  const ad = arrayById(d, d.array);
  if (ad && ad.kind !== "curve") {
    const c = centerOfShapes(arraySrc(d, ad).map((i) => d.profiles[i]));
    if (ad.kind === "circle") hl.push(arrayCenter(ad, d.profiles));
    else {
      const a = (ad.angle * Math.PI) / 180;
      open.push([c, [c[0] + ad.step * Math.cos(a), c[1] + ad.step * Math.sin(a)]]);
      hl.push(open[open.length - 1][1]);
    }
  }
  drawnScale = view.pxPerUnit();
  view.setDraft({
    closed: d.profiles,
    open,
    marker: d.tool === "pick" || d.tool === "array" ? null : d.cursor,
    markerHot: d.cursorHot,
    dims: sketchDims(d),
    handles: dots,
    selected: hl,
    refLines: d.tool === "dim" ? d.refLines : [],
    hover: d.hoverEnt ?? undefined,
    // На чертеже цвет выбирает пользователь — бордовым не красим, определённость видна в строке состояния
    defined: dr ? undefined : defined,
    styled: !!dr,
    picked: d.ed.picked,
  });
  // Перетаскиваемый профиль не должен прилипать сам к себе
  const snapFrom = d.profiles.filter((_, i) => i !== d.drag?.i && !d.ed.move?.orig.has(i) && !((d.drag || d.ed.move) && d.profiles[i].arr));
  const SNAP_NAMES = { end: "конец", mid: "середина", center: "центр", quad: "квадрант" } as const;
  const typed = snapFrom.flatMap(snapPointsTyped);
  const curves = snapFrom.flatMap((q) => (q.kind === "circle" || q.kind === "ellipse" || q.kind === "slot" ? [outline(q)] : []));
  const curveSegs = curves.flatMap((o) => o.map((a, i) => [a, o[(i + 1) % o.length]] as [V2, V2]));
  // Дуги — без замыкающей хорды
  for (const q of snapFrom) if (q.kind === "arc") outline(q).forEach((a, i, o) => i + 1 < o.length && curveSegs.push([a, o[i + 1]]));
  view.setSnapTargets(
    [[0, 0], ...typed.map((t) => t.p), ...d.poly, ...d.bodySnaps.points],
    ["начало координат", ...typed.map((t) => SNAP_NAMES[t.k]), ...d.poly.map(() => "точка линии"), ...d.bodySnaps.kinds],
    [...snapFrom.flatMap(segments), ...curveSegs, ...d.bodySnaps.lines],
  );

  updateDrawingUi(d);
  $<HTMLButtonElement>('[data-cmd="undo"]').disabled = !d.undo.length && !d.poly.length && !d.start && !d.slotLine;
  $<HTMLButtonElement>('[data-cmd="redo"]').disabled = !d.redo.length;

  // Живые размеры в строке состояния
  const autoName: Record<string, string> = { horizontal: "горизонтально", vertical: "вертикально", parallel: "параллельно", perpendicular: "перпендикулярно" };
  if (sketchConflict) status("⚠ Связи или размеры противоречат друг другу — уберите лишнюю (последнюю — «Шаг назад»)");
  else if (d.tool === "dim" && d.dimFirst) status(refHint());
  else if (allDefined && !pend && !d.poly.length && !d.start && !d.slotLine) status(`✓ ${d.drawing ? "Чертёж" : "Эскиз"} полностью определён — у точек нет степеней свободы`);
  else if (d.autoHint && d.poly.length && d.cursor)
    status(`Авто: ${autoName[d.autoHint.kind]} · отрезок ${fmt(dist2(d.poly[d.poly.length - 1], d.cursor))} мм`);
  else if (d.snapKind && d.cursor && !pend) status(`Привязка: ${d.snapKind} · X ${fmt(d.cursor[0])} Y ${fmt(d.cursor[1])}`);
  else if (pend?.kind === "rect") status(`Прямоугольник ${fmt(pend.w)} × ${fmt(pend.h)} мм`);
  else if (pend?.kind === "circle") status(`Окружность R ${fmt(pend.r)} мм (Ø ${fmt(pend.r * 2)})`);
  else if (pend?.kind === "ellipse") status(`Эллипс ${fmt(pend.rx * 2)} × ${fmt(pend.ry * 2)} мм`);
  else if (pend?.kind === "arc") {
    const g = arcGeom(pend);
    status(g ? `Дуга R ${fmt(g.r)} мм, ${fmt((Math.abs(g.sw) * 180) / Math.PI)}°` : "Дуга: отведите палец в сторону");
  } else if (pend?.kind === "slot") status(`Паз: длина ${fmt(dist2(pend.a, pend.b))}, ширина ${fmt(pend.r * 2)} мм`);
  else if (d.poly.length && d.cursor) status(`Отрезок ${fmt(dist2(d.poly[d.poly.length - 1], d.cursor))} мм`);
  else if (d.cursor) status(`X ${fmt(d.cursor[0])}  Y ${fmt(d.cursor[1])}`);
}

/** Элемент эскиза под курсором: точка, отрезок или кривая (окружность, эллипс, паз) */
function entityUnder(d: Draft, raw: V2): { pts: V2[]; lines: V2[][] } | null {
  const tol = 14 / view.pxPerUnit();
  const h = nearestHandle(d, raw, 14);
  if (h) return { pts: [handles(d.profiles[h.i])[h.h]], lines: [] };
  let best: V2[] | null = null;
  let bestD = tol;
  for (const p of d.profiles) {
    if (p.kind === "circle" || p.kind === "ellipse" || p.kind === "slot" || p.kind === "arc") {
      const o = outline(p);
      const loop = p.kind === "arc" ? o : [...o, o[0]];
      for (let i = 0; i + 1 < loop.length; i++) {
        const dd = dist2(raw, closestOnSegment(raw, loop[i], loop[i + 1]));
        if (dd < bestD) [best, bestD] = [loop, dd];
      }
    } else {
      for (const [a, b] of conLines(p)) {
        const dd = dist2(raw, closestOnSegment(raw, a, b));
        if (dd < bestD) [best, bestD] = [[a, b], dd];
      }
    }
  }
  return best ? { pts: [], lines: [best] } : null;
}

/** Ортогональный режим: от предыдущей точки — строго по горизонтали или вертикали */
function orthoSnap(d: Draft, p: V2): V2 {
  const anchor = d.tool === "line" ? d.poly[d.poly.length - 1] : (d.tool === "axis" || d.tool === "slot" || d.tool === "arc") && !d.slotLine ? d.start : null;
  if (!d.ortho || !anchor) return p;
  return Math.abs(p[0] - anchor[0]) >= Math.abs(p[1] - anchor[1]) ? [p[0], anchor[1]] : [anchor[0], p[1]];
}

let lastSnapKey = "";

view.onSketch = (type, p0, hot, raw, snap) => {
  const d = draft;
  if (!d) return;
  let p = orthoSnap(d, p0);
  const auto = autoAlign(d, p, hot);
  if (auto) p = auto.p;
  d.autoHint = auto;
  d.cursor = p;
  d.cursorHot = hot;
  // Отклик пером: новая точка привязки
  const snapKey = snap ? `${snap}:${p[0]}:${p[1]}` : "";
  if (snapKey && snapKey !== lastSnapKey) haptic("tick");
  lastSnapKey = snapKey;
  d.snapKind = snap;
  d.hoverEnt = type === "hover" || type === "move" ? (d.drag ? null : entityUnder(d, raw)) : null;
  const pickHandle = d.tool === "pick" ? handleOfPicked(d, d.ed, raw) : null;
  {
    if (type === "down") {
      d.ed.started = true;
      d.ed.fresh = -1;
    }
    if (d.tool === "pick" && d.hoverEnt) {
      const i = profileNear(d, raw);
      const o = i < 0 ? [] : outline(d.profiles[i]);
      d.hoverEnt = pickHandle || i < 0 ? null : { pts: [], lines: [isClosed(d.profiles[i]) ? [...o, o[0]] : o] };
    }
  }
  if (type === "cancel") {
    cancelDrawingMove(d, d.ed);
    if (d.drag) d.profiles[d.drag.i] = d.drag.orig;
    d.drag?.mates?.forEach((p, i) => (d.profiles[i] = p));
    d.drag = null;
    d.stroke = null;
    d.start = null;
    d.pressStarted = false;
  } else if (d.tool === "select" || (d.tool === "pick" && (d.drag || (type === "down" && pickHandle)))) {
    if (type === "down") {
      const hit = pickHandle ?? nearestHandle(d, raw);
      d.sel = hit;
      if (hit && isFixedPoint(d, hit)) {
        d.drag = null;
        toast("⚓ Точка закреплена — снимите закрепление, чтобы двигать");
      } else {
        if (hit) keepStep(d);
        d.drag = hit && { ...hit, orig: d.profiles[hit.i] };
        const mates = hit ? sameGroup(d, hit.i) : [];
        if (d.drag && mates.length > 1) d.drag.mates = new Map(mates.map((i) => [i, d.profiles[i]]));
      }
      renderProps();
    } else if (type === "move" && d.drag) {
      const { orig, h, mates } = d.drag;
      if (mates) {
        // Макроэлемент за точку едет целиком
        const q = handles(orig)[h];
        mates.forEach((m, i) => (d.profiles[i] = translateProfile(m, p[0] - q[0], p[1] - q[1])));
      } else d.profiles[d.drag.i] = moveHandle(orig, h, p);
    } else if (type === "up" && d.drag) {
      // Касание без движения — не шаг истории
      const moved = JSON.stringify(d.profiles[d.drag.i]) !== JSON.stringify(d.drag.orig);
      if (!moved && d.undo.length && JSON.parse(d.undo[d.undo.length - 1]).profiles[d.drag.i]) d.undo.pop();
      if (moved) attachDropped(d, d.drag.i, d.drag.h);
      d.drag = null;
      renderProps();
    }
  } else if (d.tool === "pick" || d.tool === "calib") {
    drawingPointer(d, d.ed, type, raw);
  } else if (d.tool === "array") {
    arrayPointer(d, type, p, raw);
  } else if (d.tool === "free") {
    const unit = 1 / view.pxPerUnit();
    if (type === "down") d.stroke = [raw];
    else if (type === "move" && d.stroke) {
      if (dist2(raw, d.stroke[d.stroke.length - 1]) > unit * 1.5) d.stroke.push(raw);
    } else if (type === "up" && d.stroke) {
      d.stroke.push(raw);
      const step = view.gridSnap ? view.snapStep() : 0.01;
      const rec = recognize(d.stroke, unit, (q) => snapFree(d, q), (v) => Math.max(step, Math.round(v / step) * step));
      d.stroke = null;
      if (rec && isValid(rec.profile)) {
        commitProfile(rec.profile);
        toast(`✍ ${rec.name}`);
      } else toast("Не распознал фигуру — нарисуйте крупнее одним движением");
    }
  } else if (d.tool === "trim") {
    if (type === "up") trimTap(d, raw);
  } else if (d.tool === "constraint") {
    if (type === "up") addConstraintTap(d, raw);
  } else if (d.tool === "dim") {
    if (type === "up") {
      const hit = nearestHandle(d, raw, 14);
      const line = !hit && d.dimFirst ? nearestRefLine(d, raw) : null;
      if (hit && d.dimFirst && (hit.i !== d.dimFirst.i || hit.h !== d.dimFirst.h)) {
        addPointDim(d, d.dimFirst, hit);
        d.dimFirst = d.dimLine = null;
      } else if (hit) {
        d.dimFirst = hit;
        d.dimLine = null;
        status(refHint());
      } else if (line && d.dimFirst) {
        keepStep(d);
        const r: RefDim = { ...d.dimFirst, ref: line };
        r.v = +(refDimGeom(d, r)?.dist ?? 0).toFixed(4);
        d.refDims.push(r);
        d.dimFirst = null;
      } else {
        d.dimFirst = null;
        const ent = pickEntity(noCopies(d), raw, 18 / view.pxPerUnit(), ["line", "circle"]);
        if (ent && ent.t === "line" && d.dimLine && !sameEnt(d.dimLine.ent, ent)) {
          addPairDim(d, d.dimLine, ent);
          d.dimLine = null;
        } else if (ent) {
          const k = addDim(d, ent);
          d.dimLine = ent.t === "line" ? { ent, k } : null;
        } else d.dimLine = null;
        if (!ent) toast("Коснитесь отрезка или окружности — появится размер. Точка, затем зелёная линия — размер до ребра");
      }
    }
  } else if (d.tool === "line") {
    if (type === "up") {
      const first = d.poly[0];
      const last = d.poly[d.poly.length - 1];
      if (first && d.poly.length >= 3 && dist2(p, first) < 1e-9) {
        commitProfile({ kind: "poly", pts: d.poly }, true);
        d.poly = [];
      } else if (!last || dist2(p, last) > 1e-9) {
        keepStep(d);
        if (auto && last) d.pend.push({ kind: auto.kind, seg: d.poly.length - 1, ref: auto.ref });
        d.poly.push(p);
      } else if (d.poly.length >= 2) {
        // Ещё одно касание последней точки — линия закончена
        keepOpenPoly(d);
        haptic("confirm");
      }
    }
  } else if ((d.tool === "slot" || d.tool === "arc") && d.slotLine) {
    // Третий шаг паза/дуги: касание фиксирует ширину или изгиб
    if (type === "up") {
      const prof = pendingProfile(d)!;
      if (isValid(prof)) commitProfile(prof);
      d.slotLine = null;
    }
  } else if (type === "down") {
    d.pressStarted = !d.start;
    if (!d.start) d.start = p;
  } else if (type === "up" && d.start) {
    // Касание без движения поставило только первую точку — ждём второе касание
    if (!(d.pressStarted && dist2(p, d.start) < 1e-9)) {
      if (d.tool === "slot" || d.tool === "arc") {
        if (dist2(d.start, p) > 1e-9) {
          d.slotLine = [d.start, p];
          status(d.tool === "arc" ? "Отведите палец, задавая изгиб дуги, и коснитесь" : "Отведите палец, задавая ширину паза, и коснитесь");
        }
      } else {
        const prof = pendingProfile(d);
        if (prof && isValid(prof)) commitProfile(prof);
      }
      d.start = null;
    }
    d.pressStarted = false;
  }
  drawDraft();
  // Решатель мог сдвинуть фигуры — числа в панели должны совпадать с картинкой
  if (type === "up") renderProps();
};

/** Касание в инструменте «Обрезка» */
function trimTap(d: Draft, raw: V2) {
  const res = trimAt(d.profiles, raw, 16 / view.pxPerUnit());
  if (!res) return toast("Коснитесь линии, окружности или дуги");
  keepStep(d);
  // Обрезанная фигура уже не повторяет остальные — массив становится обычными фигурами
  const inArray = arrayOf(d, res.index);
  if (inArray) explodeArray(d, inArray);
  const { style } = d.profiles[res.index];
  // Номера точек фигуры меняются — её связи и размеры снимаются; остатки — новые фигуры
  removeProfileAt(res.index);
  for (const part of res.parts) {
    d.profiles.push(style ? { ...part, style } : part);
    autoAttach(d, d.profiles.length - 1);
  }
  haptic("tick");
  renderProps();
}

/** Касание в инструменте «Связи»: первый элемент, затем второй — связь создаётся */
function addConstraintTap(d: Draft, raw: V2) {
  const def = CONSTRAINTS.find((c) => c.kind === d.conKind)!;
  const tol = 18 / view.pxPerUnit();
  let kinds = d.conFirst ? def.second : def.first;
  // Касание: к отрезку — окружность, к окружности — отрезок или окружность
  if (d.conKind === "tangent" && d.conFirst) kinds = d.conFirst.t === "line" ? ["circle"] : ["circle", "line"];
  // Равенство: отрезок — с отрезком, окружность — с окружностью
  if (d.conKind === "equal" && d.conFirst) kinds = [d.conFirst.t];
  // Начало координат и оси — для связей, где второй элемент может быть опорным
  const withOrigin = ["parallel", "perpendicular", "collinear", "tangent", "coincident", "onLine"].includes(d.conKind);
  const hit = pickEntity(noCopies(d), raw, tol, kinds, withOrigin, d.conFirst);
  if (!hit) return toast(d.profiles[profileNear(d, raw)]?.arr ? "Это копия массива — поставьте связь на образец или разберите массив" : def.hint);
  if (!def.second.length) {
    if (hit.i === ORIGIN) return toast(def.hint);
    // Связь одного элемента (горизонталь, вертикаль, закрепление)
    if (d.conKind === "fix" && isFixedPoint(d, { i: hit.i, h: hit.e })) return toast("Точка уже закреплена");
    keepStep(d);
    const c: Constraint = { kind: d.conKind, a: hit, b: hit };
    if (c.kind === "fix") c.p = [...handles(d.profiles[hit.i])[hit.e]] as V2;
    d.constraints.push(...prepareProfiles(d.profiles, c), c);
    haptic("tick");
    return renderProps();
  }
  if (!d.conFirst) {
    d.conFirst = hit;
    status("Теперь коснитесь второго элемента");
    return;
  }
  const a = d.conFirst;
  d.conFirst = null;
  if (a.i === hit.i && a.e === hit.e && a.t === hit.t) return toast("Нужны два разных элемента");
  if (a.i === ORIGIN && hit.i === ORIGIN) return toast("Нужен хотя бы один элемент эскиза");
  if (d.conKind === "distance" || d.conKind === "angle") return addPairDim(d, { ent: a, k: -1 }, hit, d.conKind);
  const dup = d.constraints.some((c) => c.kind === d.conKind && ((sameEnt(c.a, a) && sameEnt(c.b, hit)) || (sameEnt(c.a, hit) && sameEnt(c.b, a))));
  if (dup) return toast(d.conKind === "coincident" ? "Эти точки уже соединены" : "Такая связь уже есть");
  keepStep(d);
  const c: Constraint = { kind: d.conKind, a, b: hit };
  d.constraints.push(...prepareProfiles(d.profiles, c), c);
  d.hold = [holdOf(c)];
  haptic("tick");
  renderProps();
}

/** Точка закреплена связью «Закрепить» */
function isFixedPoint(d: Draft, r: { i: number; h: number }) {
  return d.constraints.some((c) => c.kind === "fix" && c.a.i === r.i && c.a.e === r.h);
}

function toggleFix(d: Draft, i: number, h: number) {
  keepStep(d);
  const k = d.constraints.findIndex((c) => c.kind === "fix" && c.a.i === i && c.a.e === h);
  if (k >= 0) d.constraints.splice(k, 1);
  else d.constraints.push({ kind: "fix", a: { i, e: h, t: "pt" }, b: { i, e: h, t: "pt" }, p: [...handles(d.profiles[i])[h]] as V2 });
  renderProps();
  drawDraft();
}

function stepBack() {
  const d = draft;
  if (!d) return;
  if (d.slotLine) d.slotLine = null;
  else if (d.start) d.start = null;
  else if (d.undo.length) {
    d.redo.push(snapshot(d));
    restoreSnap(d, d.undo.pop()!);
  }
  else if (d.poly.length) {
    d.poly.pop();
    d.pend = d.pend.filter((pc) => pc.seg < d.poly.length - 1);
  } else return toast("Нечего отменять");
  renderProps();
  drawDraft();
}

function stepForward() {
  const d = draft;
  if (!d) return;
  if (!d.redo.length) return toast("Нечего повторять");
  d.undo.push(snapshot(d));
  restoreSnap(d, d.redo.pop()!);
  renderProps();
  drawDraft();
}

function endLine() {
  const d = draft;
  if (!d) return;
  keepOpenPoly(d);
  renderProps();
  drawDraft();
}

function closePoly() {
  const d = draft;
  if (!d || d.poly.length < 3) return toast("Нужно минимум 3 точки");
  commitProfile({ kind: "poly", pts: d.poly }, true);
  d.poly = [];
  drawDraft();
}

function finishSketch() {
  const d = draft!;
  keepOpenPoly(d);
  if (d.drawing) return finishDrawing();
  exitSketchMode();
  if (!d.profiles.length) {
    if (d.sketchId) doc.change({ removeSketches: [d.sketchId] });
    else refresh();
    return;
  }
  const id = d.sketchId ?? doc.newId();
  const sk: Sketch = {
    id,
    name: d.name || `Эскиз ${id}`,
    plane: d.plane,
    profiles: d.profiles,
    hostBodyId: d.hostBodyId,
    refDims: d.refDims,
    constraints: d.constraints.filter((c) => isValidRef(d.profiles, c.a) && isValidRef(d.profiles, c.b)),
    arrays: d.arrays,
  };
  // Сразу выбираем последний профиль — можно тянуть стрелку. Если он разрезан
  // пересечениями на области — пусть пользователь сам коснётся нужных
  const last = d.profiles.length - 1;
  const regions = sketchRegions(d.profiles);
  const whole = regions.some((r) => r.profile === last);
  selProfile = whole ? { sketchId: id, index: last } : null;
  ex.mode = "auto";
  doc.action = d.sketchId ? "Правка эскиза" : "Эскиз";
  doc.change({ sketches: [sk] });
  doc.action = undefined;
  if (!whole && regions.some((r) => r.profile === undefined))
    status("Контуры пересекаются — коснитесь областей, которые нужно вытянуть (можно несколько)");
}

async function cancelSketch() {
  const d = draft;
  if (d?.drawing) {
    if (d.undo.length && !(await uiConfirm("Закрыть чертёж без сохранения? Все изменения с момента открытия пропадут.", "Не сохранять", true))) return;
    if (draft !== d) return;
    exitSketchMode();
    // Автосохранение могло записать черновик — возвращаем прежнюю версию
    scheduleSave();
    return refresh();
  }
  exitSketchMode();
  refresh();
}

function exitSketchMode() {
  mode = "normal";
  draft = null;
  ctxBelow = null;
  view.fineSnap = false;
  closePopover();
  for (const id of ["#draw-hint", "#draw-start"]) $(id).style.display = "none";
  view.exitSketch();
  status("");
}

function deleteProfile(ref: ProfileRef) {
  const sk = doc.getSketch(ref.sketchId);
  if (!sk) return;
  selProfile = null;
  const profiles = sk.profiles.filter((_, i) => i !== ref.index);
  const refDims = (sk.refDims ?? []).filter((r) => r.i !== ref.index).map((r) => (r.i > ref.index ? { ...r, i: r.i - 1 } : r));
  if (profiles.length) doc.change({ sketches: [{ ...sk, profiles, refDims }] });
  else doc.change({ removeSketches: [sk.id] });
}

// ---------- чертежи ----------
/** Общее у эскиза и чертежа: с чего начинается черновик */
type Pick2D = { id?: number; name: string; profiles: Profile[]; refDims?: RefDim[]; constraints?: Constraint[]; arrays?: ArrayDef[] };
/** Масштаб вида, при котором нарисован черновик: штрихи и размеры зависят от него */
let drawnScale = 0;

function savedStyle(): LineStyle {
  try {
    return { ...DEFAULT_STYLE, ...JSON.parse(getPref("lineStyle") ?? "{}") };
  } catch {
    return { ...DEFAULT_STYLE };
  }
}

/** Новая фигура чертежа получает текущий стиль; ось — тонкая штрихпунктирная, как принято на чертежах */
function withStyle(d: Draft, p: Profile): Profile {
  if (!d.drawing || p.style) return p;
  const st = d.drawing.style;
  return { ...p, style: p.kind === "axis" ? { color: st.color, width: 0.25, dash: "dashdot" } : { ...st } };
}

function startDrawing(existing?: Drawing) {
  const dr: Drawing = existing ?? { id: doc.newId(), name: `Чертёж ${doc.drawings.length + 1}`, profiles: [], constraints: [], refDims: [], images: [], scale: 0 };
  startSketch(STD_PLANES.XY, undefined, dr, dr);
}

/** Команда «Чертёж»: первый создаётся сразу, дальше — выбор из списка */
function openDrawings() {
  if (!doc.drawings.length) return startDrawing();
  showMenu($("[data-cmd=drawing]"), [...doc.drawings.map((dr): [string, () => void] => [`📐 ${dr.name}`, () => startDrawing(dr)]), ["＋ Новый чертёж", () => startDrawing()]]);
}

/** Чертёж в текущем состоянии черновика; null — чертёж не открыт или пуст */
function currentDrawing(): Drawing | null {
  const d = draft;
  if (!d?.drawing) return null;
  if (!d.profiles.length && !d.drawing.images.length && !doc.getDrawing(d.drawing.id)) return null;
  return {
    id: d.drawing.id,
    name: d.name,
    profiles: d.profiles,
    constraints: d.constraints.filter((c) => isValidRef(d.profiles, c.a) && isValidRef(d.profiles, c.b)),
    refDims: d.refDims,
    arrays: d.arrays,
    images: d.drawing.images,
    scale: d.drawing.scale,
  };
}

function finishDrawing() {
  const dr = currentDrawing();
  const old = dr && doc.getDrawing(dr.id);
  if (dr) lastDrawingThumb = view.thumbnail();
  exitSketchMode();
  if (!dr) return refresh();
  if (old && JSON.stringify(old) === JSON.stringify(dr)) return refresh();
  doc.action = old ? "Правка чертежа" : "Чертёж";
  doc.change({ drawings: [dr] });
  doc.action = undefined;
  toast(`Чертёж «${dr.name}» сохранён`);
}

async function renameDrawing(id: number) {
  const v = await uiPrompt("Название чертежа", doc.getDrawing(id)?.name ?? "");
  const cur = doc.getDrawing(id);
  if (cur && v && v !== cur.name) doc.change({ drawings: [{ ...cur, name: v }] });
}

function fitDrawing() {
  const d = draft;
  if (!d?.drawing) return;
  // Пустой лист — примерно A4 в натуральную величину
  view.fitRect(...(bounds(d.profiles, d.drawing.images) ?? [-150, -105, 150, 105]));
}

/** Ближайшая к точке фигура чертежа */
function profileNear(d: Draft, raw: V2, px = 16): number {
  let best = -1;
  let bestD = px / view.pxPerUnit();
  d.profiles.forEach((p, i) => {
    const o = outline(p);
    const loop = isClosed(p) ? [...o, o[0]] : o;
    for (let k = 0; k + 1 < loop.length; k++) {
      const dd = dist2(raw, closestOnSegment(raw, loop[k], loop[k + 1]));
      if (dd < bestD) [best, bestD] = [i, dd];
    }
  });
  return best;
}

/** Точка выбранной фигуры под пером: за неё тянут, меняя форму */
function handleOfPicked(d: Draft, dr: DrawingDraft, raw: V2): HandleRef | null {
  let best: HandleRef | null = null;
  let bestD = 18 / view.pxPerUnit();
  for (const i of dr.picked.filter((x) => !d.profiles[x].group))
    handles(d.profiles[i]).forEach((q, h) => {
      const dd = dist2(q, raw);
      if (dd < bestD) [best, bestD] = [{ i, h }, dd];
    });
  return best;
}

const activeImage = (dr: DrawingDraft) => dr.images.find((im) => im.id === dr.image);
function patchImage(dr: DrawingDraft, id: number, patch: Partial<RefImage>) {
  dr.images = dr.images.map((im) => (im.id === id ? { ...im, ...patch } : im));
}

function cancelDrawingMove(d: Draft, dr: DrawingDraft) {
  dr.move?.orig.forEach((p, i) => (d.profiles[i] = p));
  if (dr.move?.center) dr.move.center.def.center = dr.move.center.at;
  const im = activeImage(dr);
  if (dr.imageMove && im) patchImage(dr, im.id, { x: dr.imageMove.x, y: dr.imageMove.y });
  if (dr.imageScale) patchImage(dr, dr.imageScale.orig.id, dr.imageScale.orig);
  if (dr.move?.moved || dr.imageMove?.moved || dr.imageScale?.moved) d.undo.pop();
  dr.move = dr.imageMove = dr.imageScale = dr.box = null;
}

/**
 * «Выбор» делает то, на что указывает перо: линия — выбрать или передвинуть, точка выбранной
 * фигуры — изменить форму (в onSketch), фото — выбрать, передвинуть, растянуть за угол,
 * пустое место — рамка. И калибровка фото
 */
function drawingPointer(d: Draft, dr: DrawingDraft, type: string, raw: V2) {
  const slop = 6 / view.pxPerUnit();
  if (d.tool === "calib") {
    if (type !== "up") return;
    dr.calib.push(raw);
    if (dr.calib.length === 2) finishCalib(d, dr);
    return;
  }
  if (type === "down") {
    const im = activeImage(dr);
    const corner = im && !im.hidden ? imageCorners(im).findIndex((q) => dist2(q, raw) < 18 / view.pxPerUnit()) : -1;
    const hit = profileNear(d, raw);
    if (corner >= 0) dr.imageScale = { k: corner, orig: im!, moved: false };
    else if (hit >= 0) {
      const own = expandPick(d, hit);
      const set = own.every((i) => dr.picked.includes(i)) ? dr.picked : own;
      dr.move = { from: raw, hit, moved: false, orig: new Map(set.map((i) => [i, d.profiles[i]])) };
      const def = arrayById(d, d.profiles[hit].arr?.id);
      if (def?.kind === "circle" && !def.centerRef) dr.move.center = { def, at: def.center };
    } else if (im && !im.hidden && inImage(im, raw)) dr.imageMove = { from: raw, x: im.x, y: im.y, moved: false };
    else dr.box = { a: raw, b: raw };
  } else if (type === "move") {
    if (dr.move) {
      const m = dr.move;
      if (!m.moved && dist2(raw, m.from) < slop) return;
      if (!m.moved) {
        keepStep(d);
        m.moved = true;
        dr.picked = [...m.orig.keys()];
        dr.image = d.sel = null;
      }
      const s = view.gridSnap ? view.snapStep() : 0.01;
      const [dx, dy] = [0, 1].map((k) => Math.round((raw[k] - m.from[k]) / s) * s);
      m.orig.forEach((q, i) => (d.profiles[i] = translateProfile(q, dx, dy)));
      if (m.center) m.center.def.center = [m.center.at[0] + dx, m.center.at[1] + dy];
    } else if (dr.imageMove) {
      const m = dr.imageMove;
      if (!m.moved && dist2(raw, m.from) < slop) return;
      if (!m.moved) keepStep(d);
      m.moved = true;
      patchImage(dr, dr.image!, { x: m.x + raw[0] - m.from[0], y: m.y + raw[1] - m.from[1] });
    } else if (dr.imageScale) {
      // Противоположный угол на месте, пропорции сохраняются
      const { k, orig } = dr.imageScale;
      const c = imageCorners(orig);
      const o = c[(k + 2) % 4];
      const f = Math.max(0.01, dist2(raw, o) / dist2(c[k], o));
      if (!dr.imageScale.moved) keepStep(d);
      dr.imageScale.moved = true;
      patchImage(dr, orig.id, { w: orig.w * f, h: orig.h * f, x: o[0] + (orig.x - o[0]) * f, y: o[1] + (orig.y - o[1]) * f });
    } else if (dr.box) dr.box = { a: dr.box.a, b: raw };
  } else if (type === "up") {
    const { move, imageMove, imageScale, box } = dr;
    dr.move = dr.imageMove = dr.imageScale = dr.box = null;
    if (move?.moved || imageMove?.moved || imageScale?.moved) return;
    d.sel = null;
    if (move) {
      dr.image = null;
      const own = expandPick(d, move.hit);
      dr.picked = !dr.multi ? own : own.every((i) => dr.picked.includes(i)) ? dr.picked.filter((i) => !own.includes(i)) : [...new Set([...dr.picked, ...own])];
      return haptic("tick");
    }
    if (box && dist2(box.a, box.b) > slop) {
      const [x0, x1] = [box.a[0], box.b[0]].sort((a, b) => a - b);
      const [y0, y1] = [box.a[1], box.b[1]].sort((a, b) => a - b);
      const inside = d.profiles.flatMap((p, i) => (outline(p).every(([x, y]) => x >= x0 && x <= x1 && y >= y0 && y <= y1) ? expandPick(d, i) : []));
      dr.picked = dr.multi ? [...new Set([...dr.picked, ...inside])] : [...new Set(inside)];
      dr.image = null;
      if (!inside.length) toast("Рамка выбирает фигуры, которые вошли в неё целиком");
      return;
    }
    if (dr.multi && dr.picked.length) return;
    dr.picked = [];
    dr.image = [...dr.images].reverse().find((im) => !im.hidden && inImage(im, raw))?.id ?? null;
  }
}

/** Подложка масштабируется так, чтобы отрезок между двумя точками получил заданную длину */
async function finishCalib(d: Draft, dr: DrawingDraft) {
  const [a, b] = dr.calib;
  const len = dist2(a, b);
  const answer = len > 1e-6 ? await uiPrompt("Длина этого отрезка в жизни, мм", "", "Задать масштаб", true) : null;
  if (draft !== d) return;
  dr.calib = [];
  const real = answer === null ? null : evalExpr(answer);
  const im = activeImage(dr);
  if (real && real > 0 && im) {
    keepStep(d);
    const k = real / len;
    // Первая точка остаётся на месте
    patchImage(dr, im.id, { w: im.w * k, h: im.h * k, x: a[0] + (im.x - a[0]) * k, y: a[1] + (im.y - a[1]) * k });
    setTool("line");
    fitDrawing();
    toast("Масштаб задан — обводите фото, размеры будут настоящими");
    return;
  }
  if (answer !== null) toast("Не понял число — пример: 1200, 2.5м", true);
  drawDraft();
}

function addReferenceImage() {
  const input = el("input", { type: "file", accept: "image/*" });
  input.addEventListener("change", async () => {
    const f = input.files?.[0];
    const d = draft;
    if (!f || !d?.drawing) return;
    try {
      const { src, w, h } = await loadImage(f);
      if (draft !== d) return;
      const dr = d.drawing;
      const v = view.visibleRect();
      const k = Math.min((v.w * 0.7) / w, (v.h * 0.7) / h);
      keepStep(d);
      const id = Math.max(0, ...imageSrc.keys(), ...dr.images.map((im) => im.id)) + 1;
      imageSrc.set(id, src);
      dr.images = [...dr.images, { id, name: f.name.replace(/\.[^.]+$/, ""), src, x: v.x, y: v.y, w: w * k, h: h * k, rot: 0, opacity: 0.6 }];
      dr.image = id;
      // Фото без масштаба бесполезно для размеров — сразу предлагаем его задать
      setTool("calib");
    } catch (err) {
      console.error(err);
      toast("Не удалось прочитать изображение", true);
    }
  });
  input.click();
}

/** Сменить стиль: у выбранных фигур, а если ничего не выбрано — у следующих линий */
function setLineStyle(patch: Partial<LineStyle>) {
  const d = draft;
  if (!d?.drawing) return;
  const dr = d.drawing;
  if (!dr.picked.length) {
    dr.style = { ...dr.style, ...patch };
    setPref("lineStyle", JSON.stringify(dr.style));
  } else {
    keepStep(d);
    for (const i of dr.picked) d.profiles[i] = { ...d.profiles[i], style: { ...(d.profiles[i].style ?? DEFAULT_STYLE), ...patch } };
  }
  renderProps();
  drawDraft();
  refreshPopover();
}

/** Копия выбранных фигур рядом, вместе с их размерами и связями между собой */
function duplicatePicked() {
  const d = draft;
  const dr = d?.ed;
  if (!d || !dr?.picked.length) return;
  keepStep(d);
  const base = d.profiles.length;
  const map = new Map(dr.picked.map((i, k) => [i, base + k]));
  const step = view.snapStep() * 2;
  const regroup = groupRenamer(d);
  for (const i of dr.picked) d.profiles.push({ ...translateProfile(d.profiles[i], step, -step), uid: undefined, arr: undefined, group: regroup(d.profiles[i].group) });
  for (const c of [...d.constraints]) {
    const [a, b] = [map.get(c.a.i), map.get(c.b.i)];
    if (a !== undefined && b !== undefined && c.kind !== "fix") d.constraints.push({ ...c, a: { ...c.a, i: a }, b: { ...c.b, i: b } });
  }
  dr.picked = [...map.values()];
  d.sel = null;
  renderProps();
  drawDraft();
}

function deleteImage(id: number) {
  const d = draft;
  if (!d?.drawing) return;
  keepStep(d);
  d.drawing.images = d.drawing.images.filter((x) => x.id !== id);
  if (d.drawing.image === id) d.drawing.image = null;
  renderProps();
  drawDraft();
}

function deletePicked() {
  const d = draft;
  if (d?.drawing?.image != null) return deleteImage(d.drawing.image);
  if (!d?.ed.picked.length) return;
  keepStep(d);
  // Вместе с образцом уходит и весь массив
  const gone = new Set(d.arrays.filter((a) => arraySrc(d, a).some((i) => d.ed.picked.includes(i))).map((a) => a.id));
  const del = d.profiles.flatMap((p, i) => (d.ed.picked.includes(i) || (p.arr && gone.has(p.arr.id)) ? [i] : []));
  d.arrays = d.arrays.filter((a) => !gone.has(a.id));
  for (const i of del.reverse()) removeProfileAt(i);
  renderProps();
  drawDraft();
}

async function exportDrawing(dr: Drawing, kind: "svg" | "png") {
  const out = drawingToSvg(dr, { dims: getPref("svgDims") !== "0", images: getPref("svgImages") === "1" });
  if (!out) return toast("Чертёж пуст — нечего экспортировать");
  try {
    const blob = kind === "svg" ? new Blob([out.svg], { type: "image/svg+xml" }) : await svgToPng(out);
    await download(blob, `${fileSafe(dr.name)}.${kind}`, `${kind.toUpperCase()}, масштаб ${scaleName(sheetScale(dr))}`);
  } catch (err) {
    console.error(err);
    toast("Не удалось экспортировать чертёж", true);
  }
}

/** Цвет, толщина и тип линии */
function renderStyleBox(d: Draft, dr: DrawingDraft): HTMLElement {
  const box = el("div");
  const st = dr.picked.length ? (d.profiles[dr.picked[0]]?.style ?? DEFAULT_STYLE) : dr.style;
  const colors = el("div", { className: "swatches" });
  for (const [c, name] of COLORS) {
    const b = el("button", { className: st.color === c ? "on" : "", title: name });
    b.setAttribute("aria-label", name);
    b.style.setProperty("--c", c);
    b.addEventListener("click", () => setLineStyle({ color: c }));
    colors.append(b);
  }
  const custom = el("label", { className: COLORS.some(([c]) => c === st.color) ? "custom" : "custom on", title: "Свой цвет" });
  const picker = el("input", { type: "color", value: st.color });
  picker.setAttribute("aria-label", "Свой цвет");
  picker.addEventListener("change", () => setLineStyle({ color: picker.value }));
  custom.style.setProperty("--c", st.color);
  custom.append(picker);
  colors.append(custom);

  const widths = el("div", { className: "widths" });
  for (const w of WIDTHS) {
    const b = el("button", { className: st.width === w ? "on" : "", title: `Толщина ${fmt(w)} мм` }, el("i"), fmt(w));
    b.style.setProperty("--w", `${Math.max(1, w * 4)}px`);
    b.addEventListener("click", () => setLineStyle({ width: w }));
    widths.append(b);
  }
  box.append(
    colors,
    widths,
    numberField("Толщина, мм", st.width, (v) => (v > 0 && v <= 20 ? setLineStyle({ width: v }) : (toast("Толщина — от 0 до 20 мм", true), renderProps()))),
    segmented([["solid", "Сплошная"], ["dash", "Штрих"], ["dashdot", "Осевая"]], st.dash, (v) => setLineStyle({ dash: v as LineStyle["dash"] })),
  );
  return box;
}

/** Поля выбранного фото */
function imageCard(d: Draft, dr: DrawingDraft, im: RefImage): HTMLElement {
  const set = (patch: Partial<RefImage>) => {
    keepStep(d);
    patchImage(dr, im.id, patch);
    renderProps();
    drawDraft();
  };
  const size = (v: number, k: number) => (v > 0 ? set({ w: im.w * k, h: im.h * k }) : (toast("Размер должен быть больше нуля", true), renderProps()));
  const op = el("input", { type: "range", min: "5", max: "100", value: String(Math.round(im.opacity * 100)) });
  op.setAttribute("aria-label", "Непрозрачность фото");
  let kept = false;
  op.addEventListener("input", () => {
    // Всё движение ползунка — один шаг отмены
    if (!kept) keepStep(d);
    kept = true;
    patchImage(dr, im.id, { opacity: Number(op.value) / 100 });
    drawDraft();
  });
  op.addEventListener("change", () => (kept = false));
  return el(
    "div",
    {},
    buttonRow(["⤡ Масштаб по двум точкам", () => setTool("calib")]),
    el("div", { className: "field" }, el("label", { textContent: "Непрозрачность" }), op),
    numberField("Ширина, мм", im.w, (v) => size(v, v / im.w)),
    numberField("Высота, мм", im.h, (v) => size(v, v / im.h)),
    numberField("Поворот, °", im.rot, (v) => set({ rot: v })),
  );
}

/** Панель чертежа: сверху то, что выбрано, ниже — свёрнутые разделы */
function renderDrawingPanel(root: HTMLElement, d: Draft, dr: DrawingDraft) {
  if (renderArrayPanel(root, d)) return;
  const save = (kind: "svg" | "png") => () => {
    const cur = currentDrawing();
    if (cur) exportDrawing(cur, kind);
    else toast("Чертёж пуст — нечего сохранять");
  };
  const top = buttonRow(["✓ Готово", finishSketch, "primary"], ["⇩ Файл", () => {}]);
  const fileBtn = top.lastElementChild as HTMLElement;
  fileBtn.addEventListener("click", () =>
    showMenu(fileBtn, [
      ["Векторный файл SVG", save("svg")],
      ["Картинка PNG", save("png")],
      ["Закрыть без сохранения", cancelSketch, "danger"],
    ]),
  );
  root.append(el("div", { className: "sticky-actions" }, top));

  const title = (t: string) => el("h3", { className: "draw-title", textContent: t });
  const im = activeImage(dr);
  if (im) root.append(title(`Фото «${im.name}»`), imageCard(d, dr, im));
  else {
    const one = dr.picked.length === 1 ? d.profiles[dr.picked[0]] : null;
    root.append(title(wholeGroup(d) !== null ? `Макроэлемент · фигур: ${dr.picked.length}` : one ? PROFILE_NAMES[one.kind] : dr.picked.length ? `Выбрано фигур: ${dr.picked.length}` : "Новые линии"), renderStyleBox(d, dr));
    if (d.sel && d.profiles[d.sel.i]) {
      const box = el("div");
      renderPointSection(box, d);
      root.append(box);
    }
  }

  const rel = el("div");
  renderConstraintSection(rel, d);
  renderDimSection(rel, d);
  root.append(section("dr-rel", `Связи и размеры (${d.constraints.length + d.refDims.length})`, false, rel));

  const photos = el("div");
  photos.append(buttonRow(["🖼 Добавить фото", addReferenceImage]));
  for (const p of dr.images) {
    const eye = el("button", { textContent: p.hidden ? "◌" : "👁", title: p.hidden ? "Показать" : "Скрыть" });
    eye.addEventListener("click", (e) => {
      e.stopPropagation();
      keepStep(d);
      patchImage(dr, p.id, { hidden: !p.hidden });
      renderProps();
      drawDraft();
    });
    const del = el("button", { textContent: "✕", title: "Удалить фото" });
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      deleteImage(p.id);
    });
    const head = el("div", { className: "prof-head" }, el("span", { className: "img-name", textContent: p.name }), eye, del);
    head.addEventListener("click", () => {
      setTool("pick");
      dr.image = p.id;
      renderProps();
      drawDraft();
    });
    photos.append(el("div", { className: `prof${p.id === dr.image ? " sel" : ""}` }, head));
  }
  root.append(section("dr-photos", `Фото (${dr.images.length})`, false, photos));

  const auto = sheetScale({ profiles: d.profiles, scale: 0 });
  const check = (label: string, pref: string, on: boolean) => {
    const c = el("input", { type: "checkbox", checked: on });
    c.addEventListener("change", () => setPref(pref, c.checked ? "1" : "0"));
    return el("label", { className: "check" }, c, label);
  };
  const sheet = el(
    "div",
    {},
    selectField("Масштаб", [["0", `Авто (${scaleName(auto)})`], ...SCALES.map((x): [string, string] => [String(x), scaleName(x)])], String(dr.scale), (v) => {
      keepStep(d);
      dr.scale = Number(v);
      renderProps();
    }),
    check("Размеры в файле", "svgDims", getPref("svgDims") !== "0"),
    check("Фото в файле", "svgImages", getPref("svgImages") === "1"),
    el("p", { className: "hint", textContent: "Толщина линий и цифры — в миллиметрах листа. «Авто» подбирает масштаб под A4." }),
  );
  root.append(section("dr-sheet", "Лист для печати", false, sheet));
}

// ---------- макроэлементы и массивы ----------

const arrayById = (d: Draft, id: number | null | undefined) => d.arrays.find((a) => a.id === id);
const arraySrc = (d: Draft, def: ArrayDef) => def.src.map((u) => byUid(d.profiles, u)).filter((i) => i >= 0);
/** Массив, которому принадлежит фигура (образец или копия) */
const arrayOf = (d: Draft, i: number) => arrayById(d, d.profiles[i]?.arr?.id) ?? d.arrays.find((a) => arraySrc(d, a).includes(i));

/** Фигуры без копий массивов: номера те же, но связь или размер на копию не поставить */
const noCopies = (d: Draft): Profile[] => d.profiles.map((p) => (p.arr ? { kind: "region", parts: [], pts: [] } : p));

const sameGroup = (d: Draft, i: number): number[] => {
  const g = d.profiles[i].group?.[0];
  return g === undefined ? [i] : d.profiles.flatMap((p, j) => (!p.arr && p.group?.[0] === g ? [j] : []));
};

/** Касание части выбирает целое: макроэлемент — весь, копия массива — его образец */
function expandPick(d: Draft, i: number): number[] {
  const def = arrayById(d, d.profiles[i].arr?.id);
  return [...new Set((def ? arraySrc(d, def) : [i]).flatMap((j) => sameGroup(d, j)))];
}

/** Номер макроэлемента, если выбран ровно он */
function wholeGroup(d: Draft): number | null {
  const [first] = d.ed.picked;
  const g = first === undefined ? undefined : d.profiles[first]?.group?.[0];
  return g !== undefined && sameGroup(d, first).length === d.ed.picked.length && d.ed.picked.every((i) => d.profiles[i]?.group?.[0] === g) ? g : null;
}

/** Массив, образец которого выбран */
function arrayOfPicked(d: Draft): ArrayDef | undefined {
  const set = d.ed.picked;
  return d.arrays.find((a) => {
    const src = arraySrc(d, a);
    return src.length === set.length && src.every((i) => set.includes(i));
  });
}

const nextGroup = (d: Draft) => Math.max(0, ...d.profiles.flatMap((p) => p.group ?? [])) + 1;
/** Копии макроэлемента — отдельные макроэлементы: номера заменяются новыми, вложенность та же */
function groupRenamer(d: Draft) {
  const map = new Map<number, number>();
  let next = nextGroup(d);
  return (g?: number[]) =>
    g?.map((x) => {
      if (!map.has(x)) map.set(x, next++);
      return map.get(x)!;
    });
}

function groupPicked() {
  const d = draft;
  if (!d || d.ed.picked.length < 2) return toast("Выберите рамкой хотя бы две фигуры");
  if (wholeGroup(d) !== null) return toast("Это уже макроэлемент");
  keepStep(d);
  const g = nextGroup(d);
  for (const i of d.ed.picked) d.profiles[i] = { ...d.profiles[i], group: [g, ...(d.profiles[i].group ?? [])] };
  d.sel = null;
  haptic("confirm");
  toast(`⬡ Макроэлемент из ${d.ed.picked.length} фигур`);
  renderProps();
  drawDraft();
}

/** Разобрать: сначала массив на отдельные фигуры, затем макроэлемент — на один уровень */
function splitPicked() {
  const d = draft;
  if (!d) return;
  const def = arrayOfPicked(d);
  if (!def && wholeGroup(d) === null) return toast("Выберите макроэлемент или массив");
  keepStep(d);
  if (def) explodeArray(d, def);
  else for (const i of d.ed.picked) d.profiles[i] = { ...d.profiles[i], group: d.profiles[i].group!.length > 1 ? d.profiles[i].group!.slice(1) : undefined };
  haptic("confirm");
  toast(def ? "Массив разобран на отдельные фигуры" : "Макроэлемент разобран");
  if (d.tool === "array") return setTool("pick");
  renderProps();
  drawDraft();
}

function explodeArray(d: Draft, def: ArrayDef) {
  const src = arraySrc(d, def);
  const rename = new Map<number, ReturnType<typeof groupRenamer>>();
  d.profiles.forEach((p, i) => {
    if (p.arr?.id !== def.id) return;
    const item = Math.floor(p.arr.k / def.src.length);
    const group = d.profiles[src[p.arr.k % def.src.length]]?.group;
    // Каждая копия макроэлемента становится своим макроэлементом
    if (group && !rename.has(item)) rename.set(item, groupRenamer(d));
    d.profiles[i] = { ...p, arr: undefined, group: group && rename.get(item)!(group) };
  });
  d.arrays = d.arrays.filter((a) => a !== def);
  if (d.array === def.id) d.array = null;
}

/** Привести копии в соответствие с образцами — после каждой правки */
function syncArrays(d: Draft) {
  for (const def of [...d.arrays]) {
    // Образец или кривая удалены — остаются обычные фигуры
    if (arraySrc(d, def).length !== def.src.length || (def.path !== undefined && byUid(d.profiles, def.path) < 0)) {
      explodeArray(d, def);
      continue;
    }
    const want = arrayCopies(def, d.profiles);
    const have = d.profiles.flatMap((p, i) => (p.arr?.id === def.id ? [i] : []));
    want.forEach((p, k) => (k < have.length ? (d.profiles[have[k]] = p) : d.profiles.push(p)));
    if (have.length > want.length) {
      // Образцы стоят в списке раньше копий — номера выбранных не сдвинутся
      const { picked } = d.ed;
      for (const i of have.slice(want.length).reverse()) removeProfileAt(i);
      d.ed.picked = picked;
    }
  }
}

/** Опорный элемент связи: первый выбранный; у «точки на линии» и касания — линия */
function holdOf(c: Constraint): EntRef {
  return (c.kind === "onLine" || c.kind === "tangent") && c.b.t === "line" ? c.b : c.a;
}

/** При перетаскивании подстроенного отрезка опорный тоже остаётся на месте */
function dragHold(d: Draft): EntRef[] {
  const g = d.drag!;
  const touches = (r: EntRef) => r.i === g.i && (r.t !== "line" || r.e === g.h || (r.e + 1) % handles(d.profiles[r.i]).length === g.h);
  return d.constraints.filter((c) => ["parallel", "perpendicular", "collinear", "equal"].includes(c.kind) && !sameEnt(c.a, c.b) && touches(c.b) && !touches(c.a)).map((c) => c.a);
}

function uidOf(d: Draft, i: number): number {
  const p = d.profiles[i];
  if (p.uid !== undefined) return p.uid;
  const uid = Math.max(0, ...d.profiles.map((x) => x.uid ?? 0)) + 1;
  d.profiles[i] = { ...p, uid };
  return uid;
}

/** Массив из выбранного: сразу виден на листе, дальше настраивается касаниями и числами */
function beginArray() {
  const d = draft;
  if (!d) return;
  if (!d.ed.picked.length) {
    setTool("pick");
    return toast("Сначала выберите, что размножить");
  }
  const picked = [...d.ed.picked].sort((a, b) => a - b);
  const same = arrayOfPicked(d);
  if (!same && picked.some((i) => arrayOf(d, i))) return toast("Часть выбранного уже в массиве — сначала разберите его");
  let def = same;
  if (!def) {
    keepStep(d);
    const src = picked.map((i) => uidOf(d, i));
    const b = bounds(picked.map((i) => d.profiles[i]))!;
    const [w, h] = [b[2] - b[0], b[3] - b[1]];
    const c = centerOfShapes(picked.map((i) => d.profiles[i]));
    const nice = (v: number) => {
      const s = view.snapStep();
      return Math.max(s, Math.ceil(v / s) * s);
    };
    def = {
      id: Math.max(0, ...d.arrays.map((a) => a.id), ...d.profiles.map((p) => p.arr?.id ?? 0)) + 1,
      kind: "line",
      src,
      count: 3,
      step: nice(w * 1.25),
      angle: 0,
      rows: 1,
      rowStep: nice(h * 1.25),
      center: [c[0], +(c[1] - nice(Math.max(w, h) * 2)).toFixed(4)],
      sweep: 360,
      pathStep: 0,
      rotate: true,
    };
    d.arrays.push(def);
  }
  d.array = def.id;
  setTool("array");
}

function patchArray(d: Draft, def: ArrayDef, patch: Partial<ArrayDef>, step = true) {
  const next = { ...def, ...patch };
  const total = next.kind === "line" ? next.count * next.rows : next.count;
  if (next.count < 2 && next.rows < 2) return toast("В массиве хотя бы два элемента");
  if (total * def.src.length > MAX_ITEMS) return toast(`Слишком много: не больше ${MAX_ITEMS} фигур в массиве`, true);
  if (step) keepStep(d);
  d.arrays = d.arrays.map((a) => (a.id === def.id ? next : a));
  renderProps();
  drawDraft();
}

/** Касания в инструменте «Массив»: следующий элемент, центр окружности или кривая */
function arrayPointer(d: Draft, type: string, p: V2, raw: V2) {
  const def = arrayById(d, d.array);
  if (!def) return;
  if (def.kind === "line") {
    if (type === "down") keepStep(d);
    if (type !== "down" && type !== "move" && type !== "up") return;
    const c = centerOfShapes(arraySrc(d, def).map((i) => d.profiles[i]));
    const v: V2 = [p[0] - c[0], p[1] - c[1]];
    const step = Math.hypot(...v);
    if (step < 1e-6) return;
    let angle = (Math.atan2(v[1], v[0]) * 180) / Math.PI;
    // Почти по оси — ровно по оси
    const near = Math.round(angle / 45) * 45;
    if (Math.abs(angle - near) < 3) angle = near;
    d.arrays = d.arrays.map((a) => (a.id === def.id ? { ...def, step: +step.toFixed(2), angle: +angle.toFixed(2) } : a));
  } else if (type === "up" && def.kind === "circle") {
    // Центр, поставленный в точку фигуры, следует за ней
    const src = arraySrc(d, def);
    const at = d.profiles.findIndex((q, i) => !q.arr && !src.includes(i) && handles(q).some((h) => dist2(h, p) < 1e-6));
    const h = at < 0 ? -1 : handles(d.profiles[at]).findIndex((q) => dist2(q, p) < 1e-6);
    keepStep(d);
    const centerRef = at < 0 ? undefined : { uid: uidOf(d, at), h };
    d.arrays = d.arrays.map((a) => (a.id === def.id ? { ...def, center: p, centerRef } : a));
    haptic("confirm");
  } else if (type === "up") {
    const i = profileNear(d, raw, 24);
    if (i < 0 || d.profiles[i].arr || arraySrc(d, def).includes(i)) return toast("Коснитесь другой линии, окружности или дуги");
    keepStep(d);
    const path = uidOf(d, i);
    d.arrays = d.arrays.map((a) => (a.id === def.id ? { ...def, path } : a));
    haptic("confirm");
  }
}

function arrayHint(d: Draft): Hint {
  const def = arrayById(d, d.array);
  if (!def) return { text: "" };
  const done: [string, () => void] = ["✓ Готово", () => setTool("pick")];
  const text = def.kind === "line" ? "Коснитесь, где стоять второму" : def.kind === "circle" ? "Коснитесь центра окружности" : def.path === undefined ? "Коснитесь линии, вдоль которой расставить" : "Другая линия — касанием";
  const n = (k: number) => () => {
    const cur = arrayById(d, d.array);
    if (cur) patchArray(d, cur, { count: cur.count + k });
  };
  return { text: `${def.count} шт. · ${text}`, actions: [done, ["−", n(-1)], ["+", n(1)]] };
}

/** Пока настраивается массив, вся панель — его: «Готово» завершает массив, а не чертёж */
function renderArrayPanel(root: HTMLElement, d: Draft): boolean {
  const def = arrayById(d, d.array);
  if (!def) return false;
  root.append(
    el("div", { className: "sticky-actions" }, buttonRow(["✓ Массив готов", () => setTool("pick"), "primary"])),
    el("h3", { textContent: "Массив" }),
    renderArrayBox(d, def),
  );
  return true;
}

/** Числа массива — на панели справа */
function renderArrayBox(d: Draft, def: ArrayDef): HTMLElement {
  const set = (patch: Partial<ArrayDef>) => patchArray(d, def, patch);
  const int = (v: number) => Math.max(1, Math.round(v));
  const turn = el("input", { type: "checkbox", checked: def.rotate });
  turn.addEventListener("change", () => set({ rotate: turn.checked }));
  const rotate = el("label", { className: "check" }, turn, def.kind === "circle" ? "Поворачивать к центру" : "Поворачивать по линии");
  const shown = def.kind === "curve" ? arrayCopies(def, d.profiles).length / def.src.length + 1 : def.count;
  return el(
    "div",
    {},
    segmented([["line", "Прямая"], ["circle", "Окружн."], ["curve", "Кривая"]], def.kind, (v) => set({ kind: v as ArrayDef["kind"] })),
    numberField("Количество", def.count, (v) => set({ count: int(v) })),
    ...(def.kind === "line"
      ? [
          numberField("Шаг, мм", def.step, (v) => set({ step: v })),
          numberField("Направление, °", def.angle, (v) => set({ angle: v })),
          numberField("Рядов", def.rows, (v) => set({ rows: int(v) })),
          ...(def.rows > 1 ? [numberField("Между рядами, мм", def.rowStep, (v) => set({ rowStep: v }))] : []),
        ]
      : def.kind === "circle"
        ? [numberField("Охват, °", def.sweep, (v) => (v && Math.abs(v) <= 360 ? set({ sweep: v }) : (toast("Охват — от −360 до 360°", true), renderProps()))), rotate]
        : [
            numberField("Шаг, мм (0 — поровну)", def.pathStep, (v) => (v >= 0 ? set({ pathStep: v }) : renderProps())),
            rotate,
            ...(def.path !== undefined && shown < def.count ? [el("p", { className: "hint", textContent: `На линии поместилось ${shown} из ${def.count} — уменьшите шаг.` })] : []),
          ]),
    buttonRow(["Разобрать на фигуры", splitPicked]),
  );
}

// ---------- чертёж: колонка инструментов, подсказка, действия у выделения ----------
type RailTool = [tool: Tool | "photo", ico: string, label: string];
const RAIL: RailTool[] = [
  ["pick", "➤", "Выбор"],
  ["line", "╱", "Линия"],
  ["free", "✍", "От руки"],
  ["rect", "▭", "Прямоуг."],
  ["circle", "◯", "Круг"],
  ["arc", "◠", "Дуга"],
];
/** Реже нужные фигуры — под кнопкой «Ещё» */
const RAIL_MORE: RailTool[] = [
  ["ellipse", "⬭", "Эллипс"],
  ["slot", "⊂⊃", "Паз"],
  ["axis", "┆", "Ось"],
  ["crect", "⊡", "Из центра"],
];
const RAIL_EDIT: RailTool[] = [
  ["dim", "↔", "Размер"],
  ["trim", "✂", "Обрезка"],
  ["photo", "🖼", "Фото"],
];

function railButton([tool, ico, label]: RailTool): HTMLButtonElement {
  const b = el("button", { title: label }, el("span", { className: "ico", textContent: ico }), el("span", { className: "lbl", textContent: label }));
  b.dataset.tool = tool;
  b.addEventListener("click", () => {
    closePopover();
    if (tool === "photo") addReferenceImage();
    else setTool(tool);
  });
  return b;
}

function renderDrawbar() {
  const more = el("button", { id: "rail-more", title: "Другие фигуры" }, el("span", { className: "ico", textContent: "⋯" }), el("span", { className: "lbl", textContent: "Ещё" }));
  more.addEventListener("click", () => showPopover(more, () => el("div", { className: "rail-more" }, ...RAIL_MORE.map(railButton)), true));
  $("#drawbar").replaceChildren(...RAIL.map(railButton), more, el("hr"), ...RAIL_EDIT.map(railButton));
}

/** Всплывающая карточка у кнопки; содержимое перестраивается после изменений */
let popover: { box: HTMLElement; build: () => HTMLElement; off: () => void } | null = null;
function closePopover() {
  popover?.off();
  popover?.box.remove();
  popover = null;
}
function refreshPopover() {
  popover?.box.replaceChildren(popover.build());
}
function showPopover(anchor: HTMLElement, build: () => HTMLElement, beside = false) {
  if (popover) return closePopover();
  const box = el("div", { className: "popover" }, build());
  document.body.append(box);
  const r = anchor.getBoundingClientRect();
  const [w, h] = [box.offsetWidth, box.offsetHeight];
  const x = beside ? (r.right + w + 12 < innerWidth ? r.right + 10 : r.left - w - 10) : r.left + r.width / 2 - w / 2;
  // Вверх, если есть место: под кнопкой обычно сама фигура, её стиль и меняют
  const y = beside ? r.top : r.top - h - 10 >= 8 ? r.top - h - 10 : r.bottom + 10;
  box.style.left = `${Math.max(8, Math.min(x, innerWidth - w - 8))}px`;
  box.style.top = `${Math.max(8, Math.min(y, innerHeight - h - 8))}px`;
  const close = (e: Event) => {
    const t = e.target as Element;
    // Цифровая клавиатура открывается из карточки, но живёт отдельно
    if (!box.contains(t) && !anchor.contains(t) && !t.closest?.(".numpad")) closePopover();
  };
  document.addEventListener("pointerdown", close, true);
  popover = { box, build, off: () => document.removeEventListener("pointerdown", close, true) };
}

/** Действия с выбранным — прямо над ним */
function drawingCtxItems(d: Draft, dr: DrawingDraft): CtxItem[] {
  if (d.tool !== "pick" || d.drag || dr.move?.moved || dr.imageMove?.moved || dr.imageScale || dr.box) return [];
  const im = activeImage(dr);
  if (im)
    return [
      ["⤡", "Масштаб", () => setTool("calib")],
      ["╱", "Обвести", () => setTool("line")],
      ["✕", "Удалить", () => deleteImage(im.id)],
    ];
  if (!dr.picked.length) return [];
  const whole = wholeGroup(d);
  const inArr = arrayOfPicked(d);
  const items: CtxItem[] = [
    ...(d.drawing ? [["◐", "Стиль", (b: HTMLElement) => showPopover(b, () => renderStyleBox(d, dr))] as CtxItem] : []),
    ["⎘", "Копия", duplicatePicked],
    ["⁙", "Массив", beginArray, !!inArr],
    ...(whole === null && dr.picked.length > 1 ? [["⬡", "Объединить", groupPicked] as CtxItem] : []),
    ...(inArr || whole !== null ? [["⬢", "Разобрать", splitPicked] as CtxItem] : []),
    [
      "⧉",
      "Ещё",
      () => {
        dr.multi = !dr.multi;
        toast(dr.multi ? "Касайтесь других фигур, чтобы добавить их" : "Касание выбирает одну фигуру");
        drawDraft();
      },
      dr.multi,
    ],
    ["✕", "Удалить", deletePicked],
  ];
  const s = d.sel;
  if (s && isCorner(d.profiles[s.i], s.h))
    items.unshift([
      "◜",
      "Скруглить",
      async () => {
        const v = evalExpr((await uiPrompt("Радиус скругления угла, мм", "", "Скруглить", true)) ?? "");
        if (v === null || v < 0 || draft !== d || !d.profiles[s.i]) return;
        keepStep(d);
        d.profiles[s.i] = setCornerRadius(d.profiles[s.i], s.h, v);
        renderProps();
        drawDraft();
      },
    ]);
  return items;
}

function drawingAnchor(d: Draft, dr: DrawingDraft): Vec3 | null {
  const im = activeImage(dr);
  const b = im ? bounds([], [{ ...im, hidden: false }]) : bounds(dr.picked.map((i) => d.profiles[i]));
  if (!b) return null;
  ctxBelow = toWorld(d.plane, [(b[0] + b[2]) / 2, b[1]]);
  return toWorld(d.plane, [(b[0] + b[2]) / 2, b[3]]);
}

type Hint = { text: string; actions?: [string, () => void][]; warn?: boolean };
/** Что сделать прямо сейчас — одной фразой над листом */
function drawingHint(d: Draft, dr: DrawingDraft): Hint {
  if (sketchConflict) return { text: "Размеры противоречат друг другу", actions: [["Отменить последний", stepBack]], warn: true };
  if (d.tool !== "pick" && ghostShape(d) >= 0) return { text: "Коснитесь голубого числа, чтобы задать размер, — или рисуйте дальше" };
  switch (d.tool) {
    case "array":
      return arrayHint(d);
    case "calib":
      return {
        text: dr.calib.length ? "Теперь коснитесь второго конца" : "Коснитесь двух концов отрезка, длину которого знаете",
        actions: [["Пропустить", () => setTool("line")]],
      };
    case "line":
      if (!d.poly.length) return { text: "Касайтесь углов по очереди" };
      if (d.poly.length === 1) return { text: "Коснитесь следующей точки" };
      return { text: "Дальше — или закончите", actions: [["✓ Закончить", endLine], ...(d.poly.length >= 3 ? [["⬠ Замкнуть", closePoly] as [string, () => void]] : [])] };
    case "free":
      return { text: "Нарисуйте фигуру одним движением — она выровняется" };
    case "rect":
    case "crect":
      return { text: d.start ? "Коснитесь противоположного угла" : d.tool === "rect" ? "Проведите от угла до угла" : "Проведите от центра до угла" };
    case "circle":
      return { text: d.start ? "Коснитесь края окружности" : "Проведите от центра до края" };
    case "ellipse":
      return { text: "Проведите от центра наружу" };
    case "axis":
      return { text: "Проведите ось от начала до конца" };
    case "arc":
      return { text: d.slotLine ? "Отведите перо, задавая изгиб, и коснитесь" : "Проведите от начала дуги до её конца" };
    case "slot":
      return { text: d.slotLine ? "Отведите перо, задавая ширину, и коснитесь" : "Проведите вдоль паза" };
    case "trim":
      return { text: "Коснитесь лишнего куска линии" };
    case "dim":
      if (d.dimFirst) return { text: "Теперь вторая точка — или зелёная ось" };
      return { text: d.dimLine ? "Число можно изменить касанием. Вторая линия — угол или расстояние" : "Коснитесь линии, окружности или двух точек" };
    case "constraint": {
      const def = CONSTRAINTS.find((c) => c.kind === d.conKind)!;
      return { text: d.conFirst ? "Теперь коснитесь второго элемента" : `${def.glyph} ${def.hint}` };
    }
    default:
      if (activeImage(dr)) return { text: "Тяните фото, чтобы сдвинуть, за угол — изменить размер" };
      if (d.sel) return { text: "Тяните точку, чтобы изменить форму" };
      if (arrayOfPicked(d)) return { text: "Это образец массива: измените его — изменятся все копии" };
      if (wholeGroup(d) !== null) return { text: "Макроэлемент движется и копируется как одно целое" };
      if (dr.picked.length > 1) return { text: "Тяните, чтобы передвинуть, или объедините в макроэлемент" };
      if (dr.picked.length) return { text: dr.picked.length === 1 ? "Коснитесь голубого числа, чтобы задать размер" : "Тяните, чтобы передвинуть всё вместе" };
      return { text: d.drawing ? "Коснитесь линии или фото. По пустому месту — рамка" : "Коснитесь фигуры. По пустому месту — рамка" };
  }
}

let drawUiKey = "";
/** Подсказка, стартовый экран, отметка инструмента и панель у выделения — после каждой перерисовки */
function updateDrawingUi(d: Draft) {
  const dr = d.ed;
  // В эскизе подсказка нужна только там, где без неё не понять следующий шаг
  const quiet = !d.drawing && d.tool !== "pick" && d.tool !== "array";
  const empty = !!d.drawing && !dr.started && !d.profiles.length && !dr.images.length;
  $("#draw-start").style.display = empty ? "" : "none";
  const hint = drawingHint(d, dr);
  const box = $("#draw-hint");
  box.style.display = empty || quiet ? "none" : "";
  // Перестраиваем только при смене: иначе кнопка исчезала бы под пером
  const key = JSON.stringify([d.tool, hint.text, hint.actions?.map(([t]) => t)]);
  if (box.dataset.key !== key) {
    box.dataset.key = key;
    box.classList.toggle("warn", !!hint.warn);
    box.replaceChildren(el("span", { textContent: hint.text }));
    for (const [text, fn] of hint.actions ?? []) {
      const b = el("button", { textContent: text });
      b.addEventListener("click", fn);
      box.append(b);
    }
  }
  document.querySelectorAll<HTMLElement>("#drawbar [data-tool]").forEach((b) => b.classList.toggle("on", b.dataset.tool === d.tool));
  const more = RAIL_MORE.find(([t]) => t === d.tool);
  const mb = document.querySelector("#rail-more");
  if (mb) {
    mb.classList.toggle("on", !!more);
    mb.querySelector(".ico")!.textContent = more?.[1] ?? "⋯";
    mb.querySelector(".lbl")!.textContent = more?.[2] ?? "Ещё";
  }
  const ctxKey = JSON.stringify([d.tool, dr.picked, dr.image, dr.multi, d.sel, drawingCtxItems(d, dr).map((x) => x[1])]);
  if (ctxKey !== drawUiKey) {
    drawUiKey = ctxKey;
    closePopover();
    renderCtxBar();
  } else if (ctxAnchor) ctxAnchor = drawingAnchor(d, dr);
}

/** Клавиши чертежа; true — клавиша обработана */
function drawingKey(d: Draft, dr: DrawingDraft, k: string): boolean {
  const tools: Record<string, Tool> = { v: "pick", l: "line", r: "rect", c: "circle", a: "arc", d: "dim", t: "trim" };
  if (k === "m") beginArray();
  else if (tools[k]) setTool(tools[k]);
  else if (k === "enter") endLine();
  else if (k === "delete" || k === "backspace") d.sel ? deleteSelectedPoint() : deletePicked();
  else if (k === "escape") {
    // Шаг за шагом: незаконченная фигура → инструмент → выделение. Чертёж клавишей не закрывается
    if (d.poly.length) endLine();
    else if (d.start || d.slotLine) stepBack();
    else if (d.tool !== "pick") setTool("pick");
    else {
      dr.picked = [];
      dr.image = d.sel = null;
      renderProps();
      drawDraft();
    }
  } else return false;
  return true;
}

// ---------- вытягивание ----------
interface ExtrudeOpts {
  /** Вытягивание, тело вращения вокруг оси эскиза или протягивание по траектории */
  op?: "extrude" | "revolve" | "sweep";
  angle?: number;
  /** Номер оси (профиля kind:"axis") в эскизе */
  axisIndex?: number;
  distance: number;
  /** В обе стороны от плоскости эскиза на distance */
  symmetric?: boolean;
  mode: "auto" | "new" | "add" | "cut";
  targetId?: number;
}
const ex: ExtrudeOpts = { distance: 20, mode: "auto" };
let distInput: HTMLInputElement | null = null;
let opBox: HTMLElement | null = null;

function profileRefValid(ref: ProfileRef) {
  const sk = doc.getSketch(ref.sketchId);
  if (!sk) return false;
  if (!ref.regions) return !!sk.profiles[ref.index];
  const n = sketchRegions(sk.profiles).length;
  return ref.regions.length > 0 && ref.regions.every((r) => r < n);
}

/** Выбранные авто-области как один профиль (соседние сольются в ядре) */
let regionMemo: { key: string; profiles: Profile[]; prof: Profile } | null = null;
function regionProfile(sk: Sketch, regions: number[]): Profile | null {
  const key = `${sk.id}:${regions.join(",")}`;
  if (regionMemo && regionMemo.key === key && regionMemo.profiles === sk.profiles) return regionMemo.prof;
  const all = sketchRegions(sk.profiles);
  const chosen = regions.map((r) => all[r]).filter(Boolean);
  if (!chosen.length) return null;
  const prof: Profile = {
    kind: "region",
    parts: chosen.map((r) => ({ outer: r.outer.segs, holes: r.holes.map((h) => h.segs) })),
    pts: chosen.flatMap((r) => r.outer.pts),
  };
  regionMemo = { key, profiles: sk.profiles, prof };
  return prof;
}

function extrudeCtx() {
  if (mode !== "normal" || !selProfile) return null;
  const sk = doc.getSketch(selProfile.sketchId);
  if (!sk) return null;
  const prof = selProfile.regions ? regionProfile(sk, selProfile.regions) : sk.profiles[selProfile.index];
  return prof ? { sk, prof } : null;
}

/** Оси эскиза (для вращения) */
function sketchAxes(sk: Sketch) {
  return sk.profiles.map((p, i) => ({ p, i })).filter((x): x is { p: Extract<Profile, { kind: "axis" }>; i: number } => x.p.kind === "axis");
}

/**
 * Ось не должна пересекать профиль: ядро тогда строит самопересекающееся тело
 * (это ограничение OpenCascade) — проверяем заранее.
 */
function axisCrossesProfile(prof: Profile, a: V2, b: V2): boolean {
  const side = (q: V2) => (b[0] - a[0]) * (q[1] - a[1]) - (b[1] - a[1]) * (q[0] - a[0]);
  const signs = outline(prof).map(side);
  const eps = 1e-6;
  return signs.some((v) => v > eps) && signs.some((v) => v < -eps);
}

function revolveShape(sk: Sketch, prof: Profile): K.Shape {
  const axes = sketchAxes(sk);
  const ax = axes.find((x) => x.i === ex.axisIndex) ?? axes[0];
  if (!ax) throw new Error("В эскизе нет оси");
  if (axisCrossesProfile(prof, ax.p.a, ax.p.b)) throw new Error("Ось пересекает профиль");
  return K.revolveProfile(sk.plane, prof, ax.p.a, ax.p.b, ex.angle ?? 360);
}

/** Во что превратится вытягивание: новое тело, добавление к телу или вырез */
function resolveOp(sk: Sketch): { kind: "new" | "add" | "cut"; target?: Body } {
  if (ex.mode === "auto") {
    const host = sk.hostBodyId !== undefined ? doc.get(sk.hostBodyId) : undefined;
    if (!host || host.locked || host.hidden) return { kind: "new" };
    return { kind: ex.op === "sweep" || ex.distance >= 0 ? "add" : "cut", target: host };
  }
  if (ex.mode === "new") return { kind: "new" };
  const editable = doc.bodies.filter((b) => !b.locked && !b.hidden);
  const chosen = doc.get(ex.targetId ?? sk.hostBodyId ?? -1);
  const target = chosen && !chosen.locked && !chosen.hidden ? chosen : editable[0];
  return target ? { kind: ex.mode, target } : { kind: "new" };
}

// ---------- по траектории ----------
/** Куски траектории. Эскиз и тело запоминаются версией: после их правки номера линий и рёбер уже другие */
type PathItem = { src: CurveSrc; owner: Sketch | Body };
const sweepOpts = { path: [] as PathItem[], round: false, shift: false };
let sweepMemo: { sk: Sketch; prof: Profile; key: string; path: PathItem[]; res?: K.SweepResult; err?: Error } | null = null;

const samePath = (a: CurveSrc, b: CurveSrc) =>
  a.k === "edge" ? b.k === "edge" && a.id === b.id && a.edgeId === b.edgeId : b.k === "sketch" && a.sketchId === b.sketchId && a.index === b.index;

/** Касания сейчас выбирают траекторию, а не тела и профили */
function sweepCtx() {
  if (ex.op !== "sweep") return null;
  const ctx = extrudeCtx();
  return ctx && isClosed(ctx.prof) ? ctx : null;
}

/** Линия эскиза вместе с продолжающими её линиями и дугами — пока продолжение однозначно */
function pathChain(sk: Sketch, index: number): number[] {
  const ends = (i: number): V2[] => {
    const p = sk.profiles[i];
    return p.kind === "path" ? [p.pts[0], p.pts[p.pts.length - 1]] : p.kind === "arc" ? [p.a, p.b] : [];
  };
  const chain = [index];
  const queue = ends(index);
  while (queue.length) {
    const q = queue.pop()!;
    const next = sk.profiles.flatMap((_, i) => (!chain.includes(i) && ends(i).some((e) => dist2(e, q) < 0.02) ? [i] : []));
    if (next.length !== 1) continue; // развилка — пусть выберет пользователь
    chain.push(next[0]);
    queue.push(...ends(next[0]).filter((e) => dist2(e, q) >= 0.02));
  }
  return chain;
}

function sweepTap(pick: Pick) {
  if (pick?.kind !== "curve") return toast("Коснитесь линии эскиза или ребра тела");
  const { src } = pick;
  haptic("tick");
  sweepOpts.shift = false;
  if (src.k === "edge") {
    const had = sweepOpts.path.some((x) => samePath(x.src, src));
    sweepOpts.path = had ? sweepOpts.path.filter((x) => !samePath(x.src, src)) : [...sweepOpts.path, { src, owner: doc.get(src.id)! }];
    return refresh();
  }
  const sk = doc.getSketch(src.sketchId)!;
  const items = pathChain(sk, src.index).map((index): PathItem => ({ src: { ...src, index }, owner: sk }));
  const had = sweepOpts.path.some((x) => samePath(x.src, src));
  const rest = sweepOpts.path.filter((x) => !items.some((y) => samePath(x.src, y.src)));
  sweepOpts.path = had ? rest : [...rest, ...items];
  refresh();
}

/** Перестать протягивать: касания снова выбирают тела и профили */
function leaveSweep() {
  ex.op = "extrude";
  sweepOpts.path = [];
  sweepOpts.shift = false;
}

/** Результат протягивания; считается один раз на каждый набор исходных данных */
function sweepResult(sk: Sketch, prof: Profile): K.SweepResult {
  const { path, round, shift } = sweepOpts;
  const key = `${round}:${shift}`;
  if (!sweepMemo || sweepMemo.sk !== sk || sweepMemo.prof !== prof || sweepMemo.key !== key || sweepMemo.path !== path) {
    sweepMemo = { sk, prof, key, path };
    try {
      const parts = path.map(({ src, owner }): K.PathPart =>
        src.k === "edge" ? { k: "edge", shape: (owner as Body).shape, edgeId: src.edgeId } : { k: "sketch", plane: (owner as Sketch).plane, p: (owner as Sketch).profiles[src.index] },
      );
      sweepMemo.res = K.sweepProfile(sk.plane, prof, parts, { round, shift });
    } catch (err) {
      sweepMemo.err = err instanceof Error && /[а-я]/i.test(err.message) ? err : new Error("Ядро не смогло построить тело — попробуйте профиль меньше или поворот плавнее");
    }
  }
  if (sweepMemo.err) throw sweepMemo.err;
  return sweepMemo.res!;
}

function syncSweep() {
  const ctx = sweepCtx();
  if (ctx) {
    const alive = sweepOpts.path.filter(({ src, owner }) => (src.k === "edge" ? doc.get(src.id) === owner && !(owner as Body).hidden : doc.getSketch(src.sketchId) === owner));
    if (alive.length !== sweepOpts.path.length) sweepOpts.path = alive;
  } else if (sweepOpts.path.length) sweepOpts.path = [];
  view.curveSkipSketch = ctx ? ctx.sk.id : null;
}

const OP_TEXT = { new: "Новое тело", add: "Добавить к", cut: "Вырезать из" };

let previewQueued = false;
let lastPreview = 0;
const HEAVY_PREVIEW_MS = 90;

function schedulePreview() {
  if (previewQueued) return;
  previewQueued = true;
  // Скругление и вращение в ядре дороже вытягивания — пересчитываем реже
  const heavy = !!edgeCtx() || !!faceCtx() || ex.op === "revolve" || ex.op === "sweep";
  const wait = heavy ? Math.max(0, HEAVY_PREVIEW_MS - (performance.now() - lastPreview)) : 0;
  setTimeout(
    () =>
      requestAnimationFrame(() => {
        previewQueued = false;
        lastPreview = performance.now();
        updatePreview();
      }),
    wait,
  );
}

function updatePreview() {
  const ectx = edgeCtx();
  if (ectx) return updateEdgePreview(ectx);
  const fctx = faceCtx();
  if (fctx) return updateFacePreview(fctx);
  const ctx = extrudeCtx();
  if (!ctx) return view.setPreview(null);
  const op = resolveOp(ctx.sk);
  if (distInput && document.activeElement !== distInput) distInput.value = fmt(ex.distance);
  if (opBox) {
    opBox.className = `op ${op.kind}`;
    opBox.textContent = `→ ${OP_TEXT[op.kind]}${op.target ? " «" + op.target.name + "»" : ""}`;
  }
  if (!isClosed(ctx.prof)) return view.setPreview(null);
  if (ex.op === "sweep") {
    if (!sweepOpts.path.length) {
      if (opBox) opBox.style.display = "none";
      return view.setPreview(null);
    }
    try {
      const r = sweepResult(ctx.sk, ctx.prof);
      view.setPreview(r.shape, op.kind === "cut" ? 0xff5d5d : 0x5dd39e);
      if (r.tight && opBox) opBox.textContent += " · ⚠ крутой поворот: тело может пересечь само себя";
    } catch (err) {
      view.setPreview(null);
      if (opBox) {
        opBox.className = "op cut";
        opBox.textContent = `⚠ ${(err as Error).message}`;
      }
    }
    return;
  }
  if (ex.op === "revolve") {
    try {
      view.setPreview(revolveShape(ctx.sk, ctx.prof), op.kind === "cut" ? 0xff5d5d : 0x5dd39e);
    } catch (err) {
      view.setPreview(null);
      if (opBox) {
        opBox.className = "op cut";
        opBox.textContent = (err as Error).message === "Ось пересекает профиль" ? "⚠ Ось пересекает профиль — ядро не построит такое тело. Отодвиньте ось или профиль." : `⚠ ${(err as Error).message}`;
      }
    }
    return;
  }
  if (Math.abs(ex.distance) < 1e-6) return view.setPreview(null);
  try {
    view.setPreview(K.extrudeProfile(ctx.sk.plane, ctx.prof, ex.distance, ex.symmetric), op.kind === "cut" ? 0xff5d5d : 0x5dd39e);
  } catch {
    view.setPreview(null);
  }
}

/** Что делать с числом, введённым в подпись у стрелки, — задаётся текущим контекстом */
let handleSetter: ((v: number) => void) | null = null;

view.onHandleEdit = (label, value) => {
  if (handleSetter) editValueAt(label, value, handleSetter);
};

/** Поле ввода поверх подписи на холсте; своя клавиатура на пальце/пере */
function editValueAt(label: HTMLElement, value: number, onCommit: (v: number) => void) {
  const input = el("input", { type: "text", inputMode: isTouchLike() ? "none" : "decimal", autocomplete: "off", className: "dim-input", value: fmt(value) });
  input.dataset.num = "";
  input.style.transform = label.style.transform;
  label.style.visibility = "hidden";
  label.parentElement!.append(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (commit: boolean) => {
    if (done) return;
    done = true;
    input.remove();
    label.style.visibility = "";
    const v = evalExpr(input.value);
    if (commit && v !== null) onCommit(v);
    else if (commit) toast("Не понял число — пример: 40, 40+5, 4см", true);
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") finish(true);
    if (e.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
}

function syncExtrude() {
  handleSetter = null;
  if (mode === "plane") return syncPlaneTool();
  view.setPlanePreview(null);
  // Скругление/фаска: стрелка на середине ребра, направлена внутрь тела
  const ectx = edgeCtx();
  if (ectx) {
    handleSetter = (v) => {
      if (!(v > 0)) return toast("Размер должен быть больше нуля", true);
      edgeSize = v;
      view.setHandleDistance(v);
      refresh();
    };
    view.showExtrudeHandle(
      ectx.frame.mid,
      ectx.frame.dir,
      edgeSize,
      (d) => {
        edgeSize = Math.max(0.1, Math.round(d * 10) / 10);
        schedulePreview();
      },
      () => (edgeKind === "fillet" ? `R ${fmt(edgeSize)}` : `Фаска ${fmt(edgeSize)}`),
    );
    schedulePreview();
    return;
  }
  const fctx = faceCtx();
  if (fctx) {
    handleSetter = (v) => {
      pp.distance = v;
      view.setHandleDistance(v);
      refresh();
    };
    view.showExtrudeHandle(
      fctx.frame.center,
      fctx.frame.normal,
      pp.distance,
      (d) => {
        pp.distance = Math.round(d * 100) / 100;
        schedulePreview();
      },
      (d) => `${d >= 0 ? "+" : ""}${fmt(d)} мм`,
    );
    schedulePreview();
    return;
  }
  const ctx = extrudeCtx();
  if (!ctx) {
    view.hideExtrudeHandle();
    view.setPreview(null);
    return;
  }
  // Для вращения и незамкнутых элементов стрелка не нужна
  if (ex.op === "revolve" || ex.op === "sweep" || !isClosed(ctx.prof)) {
    view.hideExtrudeHandle();
    schedulePreview();
    return;
  }
  const origin = toWorld(ctx.sk.plane, centroid(ctx.prof));
  handleSetter = (v) => {
    ex.distance = v;
    view.setHandleDistance(v);
    refresh();
  };
  view.showExtrudeHandle(
    origin,
    ctx.sk.plane.normal,
    ex.distance,
    (d) => {
      ex.distance = Math.round(d * 100) / 100;
      schedulePreview();
    },
    (d) => (ex.symmetric ? `± ${fmt(Math.abs(d))} мм` : `${fmt(d)} мм`),
  );
  schedulePreview();
}

function applyExtrude() {
  const ctx = extrudeCtx();
  if (!ctx) return;
  if (!isClosed(ctx.prof)) return toast("Это не замкнутый контур — его нельзя вытянуть или повернуть", true);
  const revolve = ex.op === "revolve";
  const sweep = ex.op === "sweep";
  if (sweep) {
    if (!sweepOpts.path.length) return toast("Коснитесь линии эскиза или ребра тела — по ней пройдёт профиль");
    try {
      sweepResult(ctx.sk, ctx.prof);
    } catch (err) {
      return warn((err as Error).message);
    }
  }
  if (!revolve && !sweep && Math.abs(ex.distance) < 1e-6) return toast("Расстояние не может быть нулевым");
  if (revolve) {
    const ax = sketchAxes(ctx.sk);
    if (!ax.length) return toast("Добавьте в эскиз ось (инструмент «Ось»)", true);
    const a = ax.find((x) => x.i === ex.axisIndex) ?? ax[0];
    if (axisCrossesProfile(ctx.prof, a.p.a, a.p.b)) return warn("Ось пересекает профиль — OpenCascade не строит самопересекающиеся тела вращения. Отодвиньте ось.");
  }
  const op = resolveOp(ctx.sk);
  const title = sweep ? "По траектории" : revolve ? "Вращение" : "Вытягивание";
  run(title, () => {
    const tool = sweep ? sweepResult(ctx.sk, ctx.prof).shape : revolve ? revolveShape(ctx.sk, ctx.prof) : K.extrudeProfile(ctx.sk.plane, ctx.prof, ex.distance, ex.symmetric);
    let result: Body;
    if (op.kind === "new" || !op.target) {
      result = doc.newBody({ shape: tool, offset: [0, 0, 0] });
      result.name = `${title} ${result.id}`;
    } else {
      const shape = op.kind === "add" ? K.union(op.target.shape, tool) : K.subtract(op.target.shape, tool);
      result = { ...op.target, shape, prim: undefined };
    }
    selProfile = null;
    selection = [result.id];
    if (sweep) leaveSweep();
    doc.replace([result]);
  });
}

// ---------- грани и рёбра ----------
const pp = { distance: 10 };
let edgeSize = 3;
let edgeKind: "fillet" | "chamfer" = "fillet";
let shellThickness = 2;

/** Выбраны только рёбра — доступно скругление/фаска со стрелкой */
/**
 * Запросы к ядру о гранях/рёбрах (нормали, середины) вызываются на каждое обновление
 * интерфейса — кэшируем по фигуре: фигуры неизменяемы, id граней в них стабильны.
 */
const frameCache = new WeakMap<K.Shape, Map<string, unknown>>();
function cached<T>(shape: K.Shape, key: string, fn: () => T): T {
  let m = frameCache.get(shape);
  if (!m) frameCache.set(shape, (m = new Map()));
  if (!m.has(key)) m.set(key, fn());
  return m.get(key) as T;
}

function edgeCtx() {
  if (mode !== "normal" || !sub || !sub.edges.length || sub.faces.length) return null;
  try {
    const frame = cached(sub.body.shape, `e${sub.edges[0]}`, () => K.edgeFrame(sub!.body.shape, sub!.edges[0]));
    return { body: sub.body, edges: sub.edges, frame };
  } catch {
    return null;
  }
}

/** Предпросмотр скругления: результат показывается вместо тела */
function updateEdgePreview(e: NonNullable<ReturnType<typeof edgeCtx>>) {
  if (distInput && document.activeElement !== distInput) distInput.value = fmt(edgeSize);
  try {
    const shape = K.edgeOp(e.body.shape, edgeKind, e.edges, edgeSize);
    view.setPreview(shape, parseInt(e.body.color.slice(1), 16), { opaque: true, hideBodyId: e.body.id });
    if (opBox) {
      opBox.className = "op add";
      opBox.textContent = `→ ${edgeKind === "fillet" ? "Скругление R" : "Фаска"} ${fmt(edgeSize)} мм`;
    }
  } catch {
    view.setPreview(null);
    if (opBox) {
      opBox.className = "op cut";
      opBox.textContent = "Размер слишком большой для этих рёбер";
    }
  }
}

/** Ровно одна плоская грань выбрана — доступен «тяни-толкай» со стрелкой */
function faceCtx() {
  if (mode !== "normal" || !sub || sub.faces.length !== 1 || sub.edges.length) return null;
  try {
    const frame = cached(sub.body.shape, `f${sub.faces[0]}`, () => K.faceFrame(sub!.body.shape, sub!.faces[0]));
    return frame.planar ? { body: sub.body, faceId: sub.faces[0], frame } : null;
  } catch {
    return null;
  }
}

function updateFacePreview(f: NonNullable<ReturnType<typeof faceCtx>>) {
  const kind = pp.distance >= 0 ? "add" : "cut";
  if (distInput && document.activeElement !== distInput) distInput.value = fmt(pp.distance);
  if (opBox) {
    opBox.className = `op ${kind}`;
    opBox.textContent = kind === "add" ? "→ Нарастить материал" : "→ Срезать материал";
  }
  if (Math.abs(pp.distance) < 1e-6) return view.setPreview(null);
  try {
    view.setPreview(K.facePrism(f.body.shape, f.faceId, pp.distance), kind === "cut" ? 0xff5d5d : 0x5dd39e);
  } catch {
    view.setPreview(null);
  }
}

/** Применить операцию к телу из выбора граней/рёбер; выбор сбрасывается — id меняются */
function applySub(label: string, fn: (b: Body) => K.Shape, failHint?: string) {
  const b = sub?.body;
  if (!b) return;
  run(
    label,
    () => {
      const shape = fn(b);
      sub = null;
      doc.replace([{ ...b, shape, prim: undefined }]);
    },
    failHint,
  );
}

function applyPushPull() {
  const f = faceCtx();
  if (!f) return;
  if (Math.abs(pp.distance) < 1e-6) return toast("Расстояние не может быть нулевым");
  applySub("Тяни-толкай", (b) => K.pushPull(b.shape, f.faceId, pp.distance));
}

function applyEdgeOp(kind: "fillet" | "chamfer" = edgeKind) {
  if (!(edgeSize > 0)) return toast("Укажите размер больше нуля");
  const edges = sub!.edges;
  applySub(kind === "fillet" ? "Скругление" : "Фаска", (b) => K.edgeOp(b.shape, kind, edges, edgeSize));
}

function applyShell() {
  if (!(shellThickness > 0)) return toast("Толщина должна быть больше нуля");
  const faces = sub!.faces;
  applySub(
    "Оболочка",
    (b) => K.shell(b.shape, faces, shellThickness),
    "Частично скруглённые тела ядро не обрабатывает — сделайте оболочку до скругления или уменьшите толщину",
  );
}

// ---------- вспомогательные плоскости ----------
type PlaneMethod = "offset" | "angle" | "points" | "point" | "curve";
const planeTool = {
  method: "offset" as PlaneMethod,
  /** XY / XZ / YZ, "p:<id>" — своя плоскость, "face" — грань тела */
  base: "XY",
  facePlane: null as SketchPlane | null,
  dist: 20,
  angle: 45,
  axis: "x" as "x" | "y" | "edge",
  edge: null as [Vec3, Vec3] | null,
  pts: [] as Vec3[],
  /** Точка, через которую проходит плоскость (способ «Через точку») */
  through: null as Vec3 | null,
  /** Кривая (ломаная в мире) и положение точки на ней — доля длины 0…1 */
  curve: null as Vec3[] | null,
  curveAt: 0.5,
};

/** Точка на ломаной по доле длины и касательная в ней */
function curveFrame(pts: Vec3[], s: number): { at: Vec3; tan: Vec3 } | null {
  const lens = pts.slice(1).map((q, i) => Math.hypot(q[0] - pts[i][0], q[1] - pts[i][1], q[2] - pts[i][2]));
  const total = lens.reduce((a, b) => a + b, 0);
  if (!(total > 1e-9)) return null;
  const pointAt = (L: number): Vec3 => {
    L = Math.max(0, Math.min(total, L));
    for (let i = 0; i < lens.length; i++) {
      if (L <= lens[i] || i === lens.length - 1) {
        const t = lens[i] ? Math.min(1, L / lens[i]) : 0;
        const [a, b] = [pts[i], pts[i + 1]];
        return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
      }
      L -= lens[i];
    }
    return pts[pts.length - 1];
  };
  const L = Math.max(0, Math.min(1, s)) * total;
  const tan = curveTangent(pts, L);
  return tan && { at: pointAt(L), tan };
}

/**
 * Касательная ломаной на расстоянии L от начала. Кривое ребро приходит отрезками, и направление
 * самого отрезка отличается от касательной дуги на градусы. Поэтому берём касательные в вершинах
 * (биссектриса соседних отрезков) и плавно переходим от одной к другой. На изломе не сглаживаем.
 */
function curveTangent(pts: Vec3[], L: number): Vec3 | null {
  const unit = (v: Vec3): Vec3 => {
    const n = Math.hypot(...v) || 1;
    return [v[0] / n, v[1] / n, v[2] / n];
  };
  const p = pts.filter((q, i) => !i || Math.hypot(q[0] - pts[i - 1][0], q[1] - pts[i - 1][1], q[2] - pts[i - 1][2]) > 1e-9);
  const n = p.length - 1;
  if (n < 1) return null;
  const vec = (i: number): Vec3 => [p[i + 1][0] - p[i][0], p[i + 1][1] - p[i][1], p[i + 1][2] - p[i][2]];
  const lens = p.slice(1).map((_, i) => Math.hypot(...vec(i)));
  const dirs = lens.map((_, i) => unit(vec(i)));
  const closed = n > 2 && Math.hypot(p[n][0] - p[0][0], p[n][1] - p[0][1], p[n][2] - p[0][2]) < 1e-6;
  let i = 0;
  while (i < n - 1 && L > lens[i]) L -= lens[i++];
  const d = dirs[i];
  const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const joint = (j: number): Vec3 | null => {
    const o = dirs[closed ? (j + n) % n : j];
    // Излом больше 20° — это угол, а не гладкая кривая
    return o && dot(o, d) > 0.94 ? unit([o[0] + d[0], o[1] + d[1], o[2] + d[2]]) : null;
  };
  // У конца кривой соседа нет — продолжаем её с той же кривизной
  const mirror = (t: Vec3): Vec3 => {
    const k = 2 * dot(d, t);
    return [k * d[0] - t[0], k * d[1] - t[1], k * d[2] - t[2]];
  };
  const [a, b] = [joint(i - 1), joint(i + 1)];
  const from = a ?? (b ? mirror(b) : d);
  const to = b ?? (a ? mirror(a) : d);
  const t = Math.max(0, Math.min(1, L / lens[i]));
  return unit([from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t, from[2] + (to[2] - from[2]) * t]);
}

const curveLength = (pts: Vec3[]) => pts.slice(1).reduce((acc, q, i) => acc + Math.hypot(q[0] - pts[i][0], q[1] - pts[i][1], q[2] - pts[i][2]), 0);

function beginPlane() {
  if (mode === "sketch") return;
  mode = "plane";
  selection = [];
  selProfile = null;
  sub = null;
  selPlane = null;
  planeTool.pts = [];
  planeTool.through = null;
  planeTool.curve = null;
  refresh();
}

function exitPlaneTool() {
  mode = "normal";
  view.setPlanePreview(null);
  view.hideExtrudeHandle();
  status("");
}

function basePlane(): SketchPlane | null {
  const b = planeTool.base;
  if (b === "XY" || b === "XZ" || b === "YZ") return STD_PLANES[b];
  if (b === "face") return planeTool.facePlane;
  return doc.getPlane(Number(b.slice(2)))?.plane ?? null;
}

/** Плоскость, которая получится при текущих настройках */
function computePlane(): SketchPlane | null {
  const t = planeTool;
  if (t.method === "points") return t.pts.length === 3 ? plane3(t.pts[0], t.pts[1], t.pts[2]) : null;
  if (t.method === "curve") {
    const f = t.curve && curveFrame(t.curve, t.curveAt);
    return f ? planeFrom(f.at, f.tan) : null;
  }
  const base = basePlane();
  if (!base) return null;
  if (t.method === "offset") return offsetPlane(base, t.dist);
  if (t.method === "point") {
    if (!t.through) return null;
    const n = base.normal;
    const p = t.through;
    const o = base.origin;
    return offsetPlane(base, (p[0] - o[0]) * n[0] + (p[1] - o[1]) * n[1] + (p[2] - o[2]) * n[2]);
  }
  if (t.axis === "edge") {
    if (!t.edge) return null;
    const [a, b] = t.edge;
    return anglePlane(base, a, [b[0] - a[0], b[1] - a[1], b[2] - a[2]], t.angle);
  }
  return anglePlane(base, base.origin, t.axis === "x" ? base.xDir : base.yDir, t.angle);
}

/** Что выбирается касанием в режиме создания плоскости */
function planeToolPickMode(): PickMode {
  const t = planeTool;
  if (t.method === "points") return "vertex";
  if (t.method === "curve") return "curve";
  // Через точку: сначала вершина, потом (по желанию) грань — базовая плоскость
  if (t.method === "point") return t.through ? "face" : "vertex";
  if (t.method === "angle" && t.axis === "edge") return "edge";
  return "face";
}

function syncPlaneTool() {
  const t = planeTool;
  const base = basePlane();
  // Для смещения — стрелка от базовой плоскости, тянется как вытягивание
  if (t.method === "offset" && base) {
    handleSetter = (v) => {
      t.dist = v;
      refresh();
    };
    view.showExtrudeHandle(
      base.origin,
      base.normal,
      t.dist,
      (d) => {
        t.dist = Math.round(d * 100) / 100;
        if (distInput && document.activeElement !== distInput) distInput.value = fmt(t.dist);
        view.setPlanePreview(computePlane());
      },
      (d) => `${fmt(d)} мм`,
    );
  } else view.hideExtrudeHandle();
  view.setPlanePreview(computePlane());
}

function planeToolTap(pick: Pick) {
  const t = planeTool;
  if (t.method === "points") {
    if (pick?.kind !== "vertex") return toast("Коснитесь вершины тела или точки эскиза");
    t.pts = t.pts.length >= 3 ? [pick.at] : [...t.pts, pick.at];
    return refresh();
  }
  if (t.method === "curve") {
    if (pick?.kind !== "curve") return toast("Коснитесь ребра тела или линии эскиза");
    t.curve = pick.pts;
    t.curveAt = Math.round(pick.s * 1000) / 1000;
    return refresh();
  }
  if (t.method === "point" && !t.through) {
    if (pick?.kind !== "vertex") return toast("Коснитесь вершины тела или точки эскиза");
    t.through = pick.at;
    return refresh();
  }
  if (t.method === "angle" && t.axis === "edge") {
    if (pick?.kind !== "edge") return toast("Коснитесь прямого ребра тела");
    try {
      t.edge = K.edgeEnds(doc.get(pick.id)!.shape, pick.edgeId);
    } catch {
      return toast("Не удалось взять ребро", true);
    }
    return refresh();
  }
  if (pick?.kind === "plane") {
    t.base = `p:${pick.id}`;
    return refresh();
  }
  if (pick?.kind !== "face") return;
  const pl = K.facePlane(doc.get(pick.id)!.shape, pick.faceId);
  if (!pl) return toast("Нужна плоская грань", true);
  t.facePlane = pl;
  t.base = "face";
  refresh();
}

function createPlane() {
  const pl = computePlane();
  if (!pl) return toast("Плоскость ещё не задана", true);
  const id = doc.newId();
  exitPlaneTool();
  selPlane = id;
  doc.change({ planes: [{ id, name: `Плоскость ${doc.planes.length + 1}`, plane: pl }] });
}

function deletePlane(id: number) {
  if (selPlane === id) selPlane = null;
  doc.change({ removePlanes: [id] });
}

function renderPlaneTool(root: HTMLElement) {
  const t = planeTool;
  root.append(
    el("h3", { textContent: "Новая плоскость" }),
    segmented(
      [["offset", "Смещение"], ["angle", "Под углом"], ["point", "Через точку"], ["curve", "На кривой"], ["points", "3 точки"]],
      t.method,
      (v) => {
        t.method = v as PlaneMethod;
        t.pts = [];
        t.through = null;
        t.curve = null;
        refresh();
      },
    ),
  );
  root.lastElementChild?.classList.add("grid3");
  if (t.method !== "points" && t.method !== "curve") {
    const opts: [string, string][] = [["XY", "Плоскость XY"], ["XZ", "Плоскость XZ"], ["YZ", "Плоскость YZ"], ...doc.planes.map((p) => [`p:${p.id}`, p.name] as [string, string])];
    if (t.facePlane) opts.push(["face", "Грань тела"]);
    root.append(
      selectField("От плоскости", opts, t.base, (v) => {
        t.base = v;
        refresh();
      }),
      el("p", { className: "hint", textContent: "Или коснитесь плоской грани тела / своей плоскости." }),
    );
  }
  if (t.method === "offset") {
    const f = numberField("Расстояние, мм", t.dist, (v) => {
      t.dist = v;
      refresh();
    });
    distInput = f.querySelector("input");
    root.append(f, el("p", { className: "hint", textContent: "Можно тянуть стрелку." }));
  }
  if (t.method === "angle") {
    root.append(
      selectField("Ось поворота", [["x", "Ось X базовой плоскости"], ["y", "Ось Y базовой плоскости"], ["edge", "Ребро тела"]], t.axis, (v) => {
        t.axis = v as typeof t.axis;
        refresh();
      }),
      numberField("Угол, °", t.angle, (v) => {
        t.angle = v;
        refresh();
      }),
    );
    if (t.axis === "edge") root.append(el("p", { className: "hint", textContent: t.edge ? "Ребро выбрано. Можно коснуться другого." : "Коснитесь прямого ребра тела — оно станет осью." }));
  }
  if (t.method === "curve") {
    if (!t.curve) root.append(el("p", { className: "hint", textContent: "Коснитесь ребра тела или линии эскиза — плоскость встанет в этой точке перпендикулярно кривой." }));
    else {
      const L = curveLength(t.curve);
      root.append(
        numberField("Положение, %", +(t.curveAt * 100).toFixed(1), (v) => {
          t.curveAt = Math.max(0, Math.min(100, v)) / 100;
          refresh();
        }),
        numberField("От начала, мм", +(t.curveAt * L).toFixed(2), (v) => {
          t.curveAt = L > 0 ? Math.max(0, Math.min(L, v)) / L : 0;
          refresh();
        }),
        el("p", { className: "hint", textContent: `Длина кривой ${fmt(L)} мм. Коснитесь другого места кривой — плоскость переедет туда.` }),
      );
    }
  }
  if (t.method === "point") {
    const p = t.through;
    root.append(el("p", { className: "hint", textContent: p ? `Точка: ${p.map((v) => fmt(v)).join("; ")}. Плоскость пройдёт через неё параллельно выбранной.` : "Коснитесь вершины тела или точки эскиза — через неё пройдёт плоскость." }));
    if (p)
      root.append(
        buttonRow([
          "Другая точка",
          () => {
            t.through = null;
            refresh();
          },
        ]),
      );
  }
  if (t.method === "points") {
    root.append(el("p", { className: "hint", textContent: `Коснитесь трёх вершин тел или точек эскизов. Выбрано: ${t.pts.length} из 3.` }));
    if (t.pts.length === 3 && !computePlane()) root.append(el("p", { className: "hint", textContent: "Точки лежат на одной прямой — выберите другие." }));
  }
  root.append(
    buttonRow(["Создать", createPlane, "primary"], [
      "Отмена",
      () => {
        exitPlaneTool();
        refresh();
      },
    ]),
  );
}

function renderPlanePanel(root: HTMLElement, rp: RefPlane) {
  root.append(
    el("h3", { textContent: rp.name }),
    el("p", { className: "hint", textContent: "Вспомогательная плоскость для эскизов." }),
    buttonRow(["Эскиз на плоскости", () => startSketch(rp.plane), "primary"]),
    buttonRow(
      [
        "Переименовать",
        async () => {
          const v = await uiPrompt("Название плоскости", rp.name);
          const cur = doc.getPlane(rp.id);
          if (v && cur) doc.change({ planes: [{ ...cur, name: v }] });
        },
      ],
      ["Скрыть", () => ((selPlane = null), doc.change({ planes: [{ ...rp, hidden: true }] }))],
    ),
    buttonRow(["Удалить", () => deletePlane(rp.id)]),
  );
}

// ---------- команды ----------
const commands: Record<string, () => void> = {
  projects: () => showProjects(),
  "close-projects": closeProjects,
  rename: renameProject,
  "open-file": pickFile,
  import: pickFile,
  "save-file": () => saveFile(),
  theme: () => applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"),
  settings: () => showSettings($("[data-cmd=settings]")),
  panel: () => setPanelCollapsed(!$("#app").classList.contains("panel-collapsed")),
  history: () => setTimelineOpen($("#timeline").style.display === "none"),
  snap: () => applySnap(!view.gridSnap),
  "pick-auto": () => setPickMode("auto"),
  "pick-body": () => setPickMode("body"),
  "pick-face": () => setPickMode("face"),
  "pick-edge": () => setPickMode("edge"),
  sketch: beginSketch,
  drawing: openDrawings,
  plane: beginPlane,
  box: () => {
    view.setBoxSelect(!view.boxSelect);
    refresh();
    if (view.boxSelect) toast("Проведите рамку вокруг тел. Два пальца — сдвиг и масштаб вида");
  },
  "select-all": selectAll,
  cube: () => addPrimitive("box"),
  cylinder: () => addPrimitive("cylinder"),
  sphere: () => addPrimitive("sphere"),
  union: () => boolean("union"),
  subtract: () => boolean("subtract"),
  intersect: () => boolean("intersect"),
  multi: () => {
    multi = !multi;
    refresh();
  },
  duplicate,
  delete: remove,
  undo: () => (mode === "sketch" ? stepBack() : doc.undo()),
  redo: () => (mode === "sketch" ? stepForward() : doc.redo()),
  "draw-photo": () => addReferenceImage(),
  "draw-blank": () => setTool("line"),
  fit: () => (draft?.drawing ? fitDrawing() : view.fit()),
  stl: () => exportFile("stl"),
  step: () => exportFile("step"),
};

// Делегирование: кнопки панели инструментов создаются и пересоздаются динамически
document.addEventListener("click", (e) => {
  const btn = (e.target as Element).closest<HTMLButtonElement>("button[data-cmd]");
  if (!btn || btn.disabled) return;
  if (suppressClick) {
    suppressClick = false;
    return;
  }
  const cmd = btn.dataset.cmd!;
  const group = btn.dataset.group;
  // Инструмент из группы становится её «лицом» — повторный вызов в одно касание
  if (group && getPref(`tool:${group}`) !== cmd) {
    setPref(`tool:${group}`, cmd);
    renderToolbar();
  }
  closeFlyout();
  commands[cmd]?.();
  updateToolbarState();
});

window.addEventListener("keydown", (e) => {
  if ((e.target as HTMLElement).tagName === "INPUT") return;
  const k = e.key.toLowerCase();
  const mod = e.ctrlKey || e.metaKey;
  if (!$("#projects").classList.contains("hidden")) {
    if (k === "escape") closeProjects();
    return;
  }
  if (!mod && k === "g") return applySnap(!view.gridSnap);
  if (mod && k === "s") {
    e.preventDefault();
    dirty = dirty || !!projectId;
    saveNow();
    return;
  }
  if (mode === "sketch") {
    if (mod && k === "z") e.shiftKey ? stepForward() : stepBack();
    else if (mod && k === "y") stepForward();
    else if (mod && k === "g") {
      e.preventDefault();
      if (e.shiftKey) splitPicked();
      else groupPicked();
    } else if (mod) return;
    else if (draft?.drawing && drawingKey(draft, draft.drawing, k)) return;
    else if (k === "o") toggleOrtho();
    else if ((k === "delete" || k === "backspace") && draft?.sel) deleteSelectedPoint();
    else if ((k === "delete" || k === "backspace") && draft?.ed.picked.length) deletePicked();
    else if (k === "escape" && (draft?.tool === "pick" || draft?.tool === "array") && draft.ed.picked.length) {
      if (draft.tool === "pick") draft.ed.picked = [];
      setTool("pick");
    }
    else if (k === "escape") draft?.start || draft?.poly.length ? stepBack() : cancelSketch();
    else if (k === "enter") finishSketch();
    return;
  }
  if (mode === "pickPlane") {
    if (k === "escape") cancelSketch();
    return;
  }
  if (mode === "pickAxis") {
    if (k === "escape") pickArrayAxis(null);
    return;
  }
  if (mode === "plane") {
    if (k === "escape") {
      exitPlaneTool();
      refresh();
    }
    if (k === "enter") createPlane();
    return;
  }
  if (!mod && k === "h") return setTimelineOpen($("#timeline").style.display === "none");
  if (mod && k === "a") {
    e.preventDefault();
    return selectAll();
  }
  if (mod && k === "z") e.shiftKey ? doc.redo() : doc.undo();
  else if (mod && k === "y") doc.redo();
  else if (k === "delete" || k === "backspace") remove();
  else if (k === "escape" && sweepCtx()) (leaveSweep(), refresh());
  else if (k === "escape") select(null);
  else if (k === "enter" && selProfile) applyExtrude();
  else if (k === "enter" && faceCtx()) applyPushPull();
  else if (k === "a" || k === "b" || k === "f" || k === "e") setPickMode(({ a: "auto", b: "body", f: "face", e: "edge" } as const)[k]);
});

view.onMoveEnd = moveBody;

// ---------- панель свойств ----------
function numberField(label: string, value: number, onCommit: (v: number) => void) {
  const row = document.createElement("div");
  row.className = "field";
  // Текст, а не number: можно вводить выражения «40+5», «4см»; data-num — своя клавиатура на планшете
  row.innerHTML = `<label></label><input type="text" inputmode="decimal" data-num autocomplete="off">`;
  row.querySelector("label")!.textContent = label;
  const input = row.querySelector("input")!;
  input.value = fmt(value);
  const commit = () => {
    const v = evalExpr(input.value);
    if (v === null) {
      input.value = fmt(value);
      return toast("Не понял число — пример: 40, 40+5, 4см", true);
    }
    input.value = fmt(v);
    if (v !== value) onCommit(v);
  };
  input.addEventListener("change", commit);
  input.addEventListener("keydown", (e) => e.key === "Enter" && input.blur());
  return row;
}

/** Создать элемент со свойствами (style можно передать строкой) и детьми */
function el<T extends keyof HTMLElementTagNameMap>(tag: T, props: Record<string, unknown> = {}, ...children: (Node | string)[]) {
  const e: HTMLElementTagNameMap[T] = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
}

/** Переключатель из нескольких вариантов (один активный) */
function segmented(options: [string, string][], value: string, onChange: (v: string) => void) {
  const wrap = el("div", { className: "segmented" });
  for (const [v, text] of options) {
    const b = el("button", { textContent: text, className: v === value ? "on" : "" });
    b.addEventListener("click", () => v !== value && onChange(v));
    wrap.append(b);
  }
  return wrap;
}

function selectField(label: string, options: [string, string][], value: string, onChange: (v: string) => void) {
  const sel = el("select");
  for (const [v, t] of options) sel.append(el("option", { value: v, textContent: t, selected: v === value }));
  sel.addEventListener("change", () => onChange(sel.value));
  return el("div", { className: "field" }, el("label", { textContent: label }), sel);
}

function buttonRow(...btns: [string, () => void, string?][]) {
  return el(
    "div",
    { className: "row" },
    ...btns.map(([text, fn, cls]) => {
      const b = el("button", { textContent: text, className: cls ?? "" });
      b.addEventListener("click", fn);
      return b;
    }),
  );
}

function renderPickPlane(root: HTMLElement) {
  root.append(
    el("h3", { textContent: "Новый эскиз" }),
    el("p", { className: "hint", textContent: "Коснитесь плоской грани тела или выберите стандартную плоскость:" }),
    buttonRow(
      ["XY", () => startSketch(STD_PLANES.XY)],
      ["XZ", () => startSketch(STD_PLANES.XZ)],
      ["YZ", () => startSketch(STD_PLANES.YZ)],
    ),
  );
  const own = doc.planes.filter((pl) => !pl.hidden);
  if (own.length) {
    root.append(el("h3", { textContent: "Вспомогательные плоскости" }));
    for (const pl of own) root.append(buttonRow([pl.name, () => startSketch(pl.plane)]));
  }
  root.append(buttonRow(["Отмена", cancelSketch]));
}

/** Поля размеров профиля; изменение пересоздаёт профиль в черновике */
function profileFields(p: Profile, update: (p: Profile) => void): HTMLElement[] {
  const pos = (v: number) => v > 0 || (toast("Размер должен быть больше нуля", true), false);
  // Общий радиус скругления углов (для прямоугольника и многоугольника)
  const cornerField = (q: Profile & { radii?: number[] }) =>
    numberField("R всех углов", Math.max(0, ...(q.radii ?? [0])), (v) => v >= 0 && update(setCornerRadius(q, "all", v)));
  switch (p.kind) {
    case "rect":
      return [
        numberField("Ширина", p.w, (v) => pos(v) && update({ ...p, w: v })),
        numberField("Высота", p.h, (v) => pos(v) && update({ ...p, h: v })),
        numberField("X угла", p.x, (v) => update({ ...p, x: v })),
        numberField("Y угла", p.y, (v) => update({ ...p, y: v })),
        cornerField(p),
      ];
    case "circle":
      return [
        numberField("Радиус", p.r, (v) => pos(v) && update({ ...p, r: v })),
        numberField("X центра", p.cx, (v) => update({ ...p, cx: v })),
        numberField("Y центра", p.cy, (v) => update({ ...p, cy: v })),
      ];
    case "ellipse":
      return [
        numberField("Ширина", p.rx * 2, (v) => pos(v) && update({ ...p, rx: v / 2 })),
        numberField("Высота", p.ry * 2, (v) => pos(v) && update({ ...p, ry: v / 2 })),
        numberField("X центра", p.cx, (v) => update({ ...p, cx: v })),
        numberField("Y центра", p.cy, (v) => update({ ...p, cy: v })),
      ];
    case "slot":
      return [
        numberField("Ширина", p.r * 2, (v) => pos(v) && update({ ...p, r: v / 2 })),
        numberField("X1", p.a[0], (v) => update({ ...p, a: [v, p.a[1]] })),
        numberField("Y1", p.a[1], (v) => update({ ...p, a: [p.a[0], v] })),
        numberField("X2", p.b[0], (v) => update({ ...p, b: [v, p.b[1]] })),
        numberField("Y2", p.b[1], (v) => update({ ...p, b: [p.b[0], v] })),
      ];
    case "region":
      return [];
    case "arc": {
      const g = arcGeom(p);
      return g ? [el("div", { className: "hint", textContent: `R ${fmt(g.r)} мм, угол ${fmt((Math.abs(g.sw) * 180) / Math.PI)}°` })] : [];
    }
    case "poly":
      return [el("div", { className: "hint", textContent: `${p.pts.length} точек` }), cornerField(p)];
    case "path":
      return [el("div", { className: "hint", textContent: `Незамкнутые линии: ${p.pts.length - 1} отр. Не вытягиваются — замкните контур инструментом «Линия».` })];
    case "axis":
      return [
        numberField("X1", p.a[0], (v) => update({ ...p, a: [v, p.a[1]] })),
        numberField("Y1", p.a[1], (v) => update({ ...p, a: [p.a[0], v] })),
        numberField("X2", p.b[0], (v) => update({ ...p, b: [v, p.b[1]] })),
        numberField("Y2", p.b[1], (v) => update({ ...p, b: [p.b[0], v] })),
      ];
  }
}

/** Раздел выбранной точки: координаты, удаление, скругление угла */
function renderPointSection(root: HTMLElement, d: Draft) {
  const { i, h } = d.sel!;
  const p = d.profiles[i];
  const q = handles(p)[h];
  if (!q) return;
  const set = (np: Profile) => {
    keepStep(d);
    d.profiles[i] = np;
    renderProps();
    drawDraft();
  };
  const fixed = isFixedPoint(d, { i, h });
  root.append(
    el("h3", { textContent: `Точка — ${PROFILE_NAMES[p.kind].toLowerCase()} ${i + 1}` }),
    numberField("X", q[0], (v) => set(moveHandle(p, h, [v, q[1]]))),
    numberField("Y", q[1], (v) => set(moveHandle(p, h, [q[0], v]))),
    buttonRow(
      [fixed ? "⚓ Открепить" : "⚓ Закрепить", () => toggleFix(d, i, h)],
      [p.kind === "poly" || (p.kind === "rect" && h < 4) ? "Удалить точку" : "Удалить фигуру", deleteSelectedPoint],
    ),
  );
  if (isCorner(p, h)) {
    const cur = (p.kind === "rect" || p.kind === "poly" ? p.radii?.[h] : 0) ?? 0;
    const rField = numberField("Радиус скругления", cur || 3, () => {});
    const r = () => parseFloat(rField.querySelector("input")!.value.replace(",", ".")) || 0;
    root.append(
      rField,
      buttonRow(["Скруглить угол", () => set(setCornerRadius(p, h, r()))], ["Все углы", () => set(setCornerRadius(p, "all", r()))]),
    );
    if (corners(p).length && cur > 0) root.append(buttonRow(["Убрать скругление", () => set(setCornerRadius(p, h, 0))]));
  }
}

function toggleOrtho() {
  if (!draft) return;
  draft.ortho = !draft.ortho;
  toast(draft.ortho ? "Ортогональный режим включён" : "Ортогональный режим выключен");
  renderProps();
}

function renderConstraintSection(root: HTMLElement, d: Draft) {
  const grid = el("div", { className: "con-grid" });
  for (const c of CONSTRAINTS.filter((x) => !x.dim || x.kind === "distance" || x.kind === "angle")) {
    const b = el("button", { className: d.conKind === c.kind ? "on" : "", title: c.hint }, el("span", { className: "ico", textContent: c.glyph }), c.label);
    if (d.tool !== "constraint") b.classList.remove("on");
    b.addEventListener("click", () => {
      d.conKind = c.kind;
      d.conFirst = null;
      // Выбор типа связи сразу включает инструмент «Связи»
      if (d.tool !== "constraint") setTool("constraint");
      renderProps();
      drawDraft();
    });
    grid.append(b);
  }
  // Размер элемента (длина, диаметр) и до ребра — инструмент «Размер»
  const dimBtn = el("button", { className: d.tool === "dim" ? "on" : "", title: "Длина отрезка, диаметр, размер до ребра" }, el("span", { className: "ico", textContent: "↔" }), "Размер");
  dimBtn.addEventListener("click", () => setTool("dim"));
  grid.append(dimBtn);
  root.append(grid);
  if (d.tool === "dim") root.append(el("p", { className: "hint", textContent: toolHint("dim") }));
  else if (d.tool === "constraint") root.append(el("p", { className: "hint", textContent: CONSTRAINTS.find((c) => c.kind === d.conKind)!.hint }));
  else root.append(el("p", { className: "hint", textContent: "Выберите тип связи и коснитесь элементов эскиза." }));
  d.constraints.forEach((c, k) => {
    const def = CONSTRAINTS.find((x) => x.kind === c.kind)!;
    if (def.dim) return; // размеры — в своём разделе
    const del = el("button", { textContent: "✕", title: "Удалить связь" });
    del.addEventListener("click", () => {
      keepStep(d);
      d.constraints.splice(k, 1);
      renderProps();
      drawDraft();
    });
    const who = sameEnt(c.a, c.b) ? entName(c.a) : `${entName(c.a)} и ${entName(c.b)}`;
    const val = c.v !== undefined ? ` = ${c.kind === "diameter" ? "Ø" : ""}${fmt(c.v)}` : "";
    root.append(el("div", { className: "prof" }, el("div", { className: "prof-head" }, `${def.glyph} ${def.label}${val}: ${who}${c.auto ? " · авто" : ""}`, del)));
  });
}

/** Нанесённые размеры с удалением */
function renderDimSection(root: HTMLElement, d: Draft) {
  const list = d.constraints.map((c, k) => ({ c, k })).filter(({ c }) => isDim(c.kind));
  if (!list.length) return;
  for (const { c, k } of list) {
    const del = el("button", { textContent: "✕", title: "Удалить размер" });
    del.addEventListener("click", () => {
      keepStep(d);
      d.constraints.splice(k, 1);
      renderProps();
      drawDraft();
    });
    const text =
      c.kind === "length" ? `↔ ${fmt(c.v ?? 0)} мм — отрезок, ${entName(c.a)}`
      : c.kind === "angle" ? `∠ ${fmt(c.v ?? 0)}° — ${entName(c.a)} и ${entName(c.b)}`
      : c.kind === "ptDistance" ? `↔ ${fmt(c.v ?? 0)} мм — между точками, ${entName(c.a)} и ${entName(c.b)}`
      : c.kind === "distance" ? `↕ ${fmt(c.v ?? 0)} мм — ${entName(c.a)} и ${entName(c.b)}`
      : `Ø ${fmt(c.v ?? 0)} мм — ${entName(c.a)}`;
    root.append(el("div", { className: "prof" }, el("div", { className: "prof-head" }, text, del)));
  }
}

/** Сворачиваемый раздел панели; открыт/закрыт — запоминается */
function section(id: string, title: string, defaultOpen: boolean, ...children: (Node | null | false)[]): HTMLDetailsElement {
  const saved = getPref(`sect:${id}`);
  const det = el("details", { className: "sect" }) as HTMLDetailsElement;
  det.open = saved ? saved === "1" : defaultOpen;
  det.append(el("summary", { textContent: title }), ...(children.filter(Boolean) as Node[]));
  det.addEventListener("toggle", () => setPref(`sect:${id}`, det.open ? "1" : "0"));
  return det;
}

function renderSketchPanel(root: HTMLElement) {
  const d = draft!;
  if (renderArrayPanel(root, d)) return;
  // «Готово» и «Отмена» — всегда наверху, не прокручиваются
  root.append(el("div", { className: "sticky-actions" }, buttonRow(["✓ Готово", finishSketch, "primary"], ["Отмена", cancelSketch])));
  // Два режима: рисование фигур или связи и размеры (у каждого свои инструменты)
  root.append(
    segmented(
      [
        ["draw", "✎ Рисование"],
        ["rel", "∥ Связи и размеры"],
      ],
      d.panel,
      (v) => setSketchPanel(d, v as Draft["panel"]),
    ),
  );
  if (d.panel === "rel") return renderRelPanel(root, d);
  const tools = el("div", { className: "tools" });
  for (const t of TOOLS.filter((x) => x.id !== "constraint" && x.id !== "dim")) {
    const b = el("button", { className: d.tool === t.id ? "on" : "", title: t.label }, el("span", { className: "ico", textContent: t.ico }), t.label);
    b.addEventListener("click", () => setTool(t.id));
    tools.append(b);
  }
  const toolsBox = el("div");
  toolsBox.append(tools, el("p", { className: "hint", textContent: toolHint(d.tool) }));
  const orthoBtn = el("button", { className: d.ortho ? "on" : "", textContent: "⊾ Орто", title: "Ортогональный режим (O): отрезки строго по горизонтали/вертикали" });
  orthoBtn.addEventListener("click", () => toggleOrtho());
  const autoBtn = el("button", {
    className: d.autoCon ? "on" : "",
    textContent: "⚡ Авто-связи",
    title: "При рисовании: горизонталь, вертикаль, параллельность и соединение точек ставятся сами",
  });
  autoBtn.addEventListener("click", () => {
    d.autoCon = !d.autoCon;
    setPref("autoCon", d.autoCon ? "1" : "0");
    toast(d.autoCon ? "Авто-связи включены" : "Авто-связи выключены");
    renderProps();
  });
  toolsBox.append(el("div", { className: "row" }, orthoBtn, autoBtn));
  if (d.tool === "line") toolsBox.append(buttonRow(["Замкнуть", closePoly], ["↶ Шаг назад", stepBack]));
  else toolsBox.append(buttonRow(["↶ Шаг назад", stepBack]));
  if (d.tool === "select" && d.sel && d.profiles[d.sel.i]) renderPointSection(toolsBox, d);
  root.append(section("sk-tools", "Инструменты", true, toolsBox));
  const profBox = el("div");
  d.profiles.forEach((p, i) => {
    if (p.arr) return; // копии массива правятся через образец
    const del = el("button", { textContent: "✕", title: "Удалить" });
    del.addEventListener("click", () => {
      keepStep(d);
      removeProfileAt(i);
      renderProps();
      drawDraft();
    });
    const box = el("div", { className: "prof" }, el("div", { className: "prof-head" }, `${PROFILE_NAMES[p.kind]} ${i + 1}`, del));
    box.append(
      ...profileFields(p, (np) => {
        keepStep(d);
        d.profiles[i] = np;
        renderProps();
        drawDraft();
      }),
    );
    profBox.append(box);
  });
  if (!d.profiles.length) profBox.append(el("p", { className: "hint", textContent: "Нарисуйте контур пальцем или стилусом. Два пальца — сдвиг и масштаб вида." }));
  root.append(section("sk-profiles", `Фигуры (${d.profiles.length})`, false, profBox));
}

/** Переключить режим панели эскиза; инструмент меняется вместе с ним */
function setSketchPanel(d: Draft, v: Draft["panel"]) {
  if (d.panel === v) return;
  d.panel = v;
  setTool(v === "rel" ? "constraint" : d.lastDraw);
}

/** Режим «Связи и размеры»: типы связей, размеры, их списки */
function renderRelPanel(root: HTMLElement, d: Draft) {
  const conBox = el("div");
  renderConstraintSection(conBox, d);
  conBox.append(buttonRow(["↶ Шаг назад", stepBack]));
  const nCon = d.constraints.filter((c) => !CONSTRAINTS.find((x) => x.kind === c.kind)?.dim).length;
  root.append(section("sk-cons", `Связи (${nCon})`, true, conBox));
  const dimBox = el("div");
  renderDimSection(dimBox, d);
  const nDim = d.constraints.filter((c) => CONSTRAINTS.find((x) => x.kind === c.kind)?.dim).length + d.refDims.length;
  if (d.refDims.length)
    dimBox.append(
      buttonRow([
        `Убрать размеры до граней (${d.refDims.length})`,
        () => {
          keepStep(d);
          d.refDims = [];
          renderProps();
          drawDraft();
        },
      ]),
    );
  if (!dimBox.childNodes.length) dimBox.append(el("p", { className: "hint", textContent: "Размеров нет. «Размер»: касание отрезка — длина, двух отрезков — угол или расстояние. «Расстояние» — между параллельными отрезками." }));
  root.append(section("sk-dims", `Размеры (${nDim})`, true, dimBox));
}

function renderExtrudePanel(root: HTMLElement, sk: Sketch, prof: Profile) {
  if (!isClosed(prof)) {
    root.append(
      el("h3", { textContent: `${PROFILE_NAMES[prof.kind]} — эскиз «${sk.name}»` }),
      el("p", { className: "hint", textContent: prof.kind === "axis" ? "Ось эскиза: используется для тел вращения и массивов по кругу (выберите её в разделе «Массив» тела)." : "Незамкнутые линии нельзя вытянуть. Замкните контур в эскизе инструментом «Линия»." }),
      buttonRow(["Изменить эскиз", () => startSketch(sk.plane, sk.hostBodyId, sk)], ["Удалить", () => deleteProfile(selProfile!)]),
    );
    return;
  }
  root.append(
    segmented(
      [["extrude", "Вытягивание"], ["revolve", "Вращение"], ["sweep", "По траектории"]],
      ex.op ?? "extrude",
      (v) => {
        ex.op = v as ExtrudeOpts["op"];
        refresh();
      },
    ),
  );
  if (ex.op === "revolve") return renderRevolvePanel(root, sk, prof);
  if (ex.op === "sweep") return renderSweepPanel(root, sk, prof);
  root.append(
    el("h3", { textContent: `Вытягивание — ${PROFILE_NAMES[prof.kind].toLowerCase()}` }),
    el("p", { className: "hint", textContent: "Тяните стрелку или введите расстояние. Отрицательное — в другую сторону." }),
  );
  root.append(
    segmented(
      [["one", "В одну сторону"], ["sym", "Симметрично"]],
      ex.symmetric ? "sym" : "one",
      (v) => {
        ex.symmetric = v === "sym";
        renderProps();
        schedulePreview();
      },
    ),
  );
  const field = numberField(ex.symmetric ? "В каждую сторону, мм" : "Расстояние, мм", ex.distance, (v) => {
    ex.distance = v;
    view.setHandleDistance(v);
    schedulePreview();
  });
  distInput = field.querySelector("input");
  root.append(field);
  if (ex.symmetric) root.append(el("p", { className: "hint", textContent: `Всего ${fmt(Math.abs(ex.distance) * 2)} мм — поровну от плоскости эскиза.` }));

  renderTargetFields(root, sk);

  opBox = el("div", { className: "op" });
  root.append(opBox);
  root.append(buttonRow(["Вытянуть", applyExtrude, "primary"]));
}

/** Что сделать с результатом: новое тело, добавить к телу или вырезать из него */
function renderTargetFields(root: HTMLElement, sk: Sketch) {
  const modeSel = el("select");
  for (const [v, t] of [["auto", "Авто"], ["new", "Новое тело"], ["add", "Добавить к телу"], ["cut", "Вырезать из тела"]] as const)
    modeSel.append(el("option", { value: v, textContent: t, selected: ex.mode === v }));
  modeSel.addEventListener("change", () => {
    ex.mode = modeSel.value as ExtrudeOpts["mode"];
    renderProps();
    schedulePreview();
  });
  root.append(el("div", { className: "field" }, el("label", { textContent: "Режим" }), modeSel));

  if ((ex.mode === "add" || ex.mode === "cut") && doc.bodies.length) {
    const cur = resolveOp(sk).target?.id;
    const tSel = el("select");
    for (const b of doc.bodies.filter((x) => !x.locked && !x.hidden)) tSel.append(el("option", { value: String(b.id), textContent: b.name, selected: b.id === cur }));
    tSel.addEventListener("change", () => {
      ex.targetId = Number(tSel.value);
      schedulePreview();
    });
    root.append(el("div", { className: "field" }, el("label", { textContent: "Тело" }), tSel));
  }
}

function renderSweepPanel(root: HTMLElement, sk: Sketch, prof: Profile) {
  root.append(el("h3", { textContent: `По траектории — ${PROFILE_NAMES[prof.kind].toLowerCase()}` }));
  const cancel: [string, () => void] = ["Отмена", () => (leaveSweep(), refresh())];
  if (!sweepOpts.path.length) {
    root.append(
      el("p", { className: "note", textContent: "Коснитесь линии другого эскиза (зелёные) или ребра тела — по ней пройдёт профиль. Линия должна выходить из плоскости профиля." }),
      buttonRow(cancel),
    );
    return;
  }
  let res: K.SweepResult | null = null;
  let err: unknown = null;
  try {
    res = sweepResult(sk, prof);
  } catch (e) {
    err = e;
  }
  root.append(
    el("p", { className: "note", textContent: `${res ? `Длина пути ${fmt(res.length)} мм. ` : ""}Касание соседней линии продолжит путь, повторное — уберёт её.` }),
  );
  if (res?.corners || (sweepOpts.round && !res)) {
    root.append(
      segmented([["right", "Острые углы"], ["round", "Скруглённые"]], sweepOpts.round ? "round" : "right", (v) => {
        sweepOpts.round = v === "round";
        refresh();
      }),
    );
  }
  renderTargetFields(root, sk);
  opBox = el("div", { className: "op" });
  root.append(opBox);
  if (err instanceof K.PathOffPlane) root.append(buttonRow(["Сдвинуть путь к профилю", () => ((sweepOpts.shift = true), refresh())]));
  root.append(res ? buttonRow(["Создать", applyExtrude, "primary"], cancel) : buttonRow(cancel));
}

function renderRevolvePanel(root: HTMLElement, sk: Sketch, prof: Profile) {
  const axes = sketchAxes(sk);
  root.append(el("h3", { textContent: `Вращение — ${PROFILE_NAMES[prof.kind].toLowerCase()}` }));
  if (!axes.length) {
    root.append(
      el("p", { className: "hint", textContent: "В эскизе нет оси. Откройте эскиз и проведите её инструментом «Ось» сбоку от профиля." }),
      buttonRow(["Изменить эскиз", () => startSketch(sk.plane, sk.hostBodyId, sk), "primary"]),
    );
    return;
  }
  if (axes.length > 1) {
    root.append(
      selectField(
        "Ось",
        axes.map((x, k) => [String(x.i), `Ось ${k + 1}`] as [string, string]),
        String(axes.find((x) => x.i === ex.axisIndex)?.i ?? axes[0].i),
        (v) => {
          ex.axisIndex = Number(v);
          schedulePreview();
        },
      ),
    );
  }
  root.append(
    numberField("Угол, °", ex.angle ?? 360, (v) => {
      if (!(v > 0 && v <= 360)) return toast("Угол — от 0 до 360°", true);
      ex.angle = v;
      schedulePreview();
    }),
  );
  const modeSel = selectField("Режим", [["auto", "Авто"], ["new", "Новое тело"], ["add", "Добавить к телу"], ["cut", "Вырезать из тела"]], ex.mode, (v) => {
    ex.mode = v as ExtrudeOpts["mode"];
    schedulePreview();
  });
  opBox = el("div", { className: "op" });
  root.append(modeSel, opBox, buttonRow(["Повернуть", applyExtrude, "primary"]), buttonRow(["Изменить эскиз", () => startSketch(sk.plane, sk.hostBodyId, sk)]));
}

function renderBodyPanel(root: HTMLElement, b: Body) {
  root.append(el("h3", { textContent: b.name }));

  if (b.prim) {
    const p = b.prim;
    const set = (patch: Partial<Primitive>) => (v: number) => {
      if (v <= 0) return toast("Размер должен быть больше нуля", true);
      updatePrimitive(b, { ...p, ...patch } as Primitive);
    };
    if (p.kind === "box") root.append(numberField("Ширина X", p.w, (v) => set({ w: v })(v)), numberField("Глубина Y", p.d, (v) => set({ d: v })(v)), numberField("Высота Z", p.h, (v) => set({ h: v })(v)));
    if (p.kind === "cylinder") root.append(numberField("Радиус", p.r, (v) => set({ r: v })(v)), numberField("Высота", p.h, (v) => set({ h: v })(v)));
    if (p.kind === "sphere") root.append(numberField("Радиус", p.r, (v) => set({ r: v })(v)));
  }

  const c = view.centerOf(b.id) ?? [0, 0, 0];
  root.append(el("h3", { textContent: "Положение центра, мм" }));
  (["X", "Y", "Z"] as const).forEach((axis, i) => {
    root.append(
      numberField(axis, c[i], (v) => {
        const d: Vec3 = [0, 0, 0];
        d[i] = v - c[i];
        moveBody(b.id, d);
      }),
    );
  });

  root.append(
    el("h3", { textContent: "Манипулятор" }),
    segmented(
      [["translate", "Перемещение"], ["scale", "Масштаб"]],
      gizmoMode,
      (v) => {
        gizmoMode = v as typeof gizmoMode;
        view.setGizmoMode(gizmoMode);
        renderProps();
      },
    ),
  );
  if (gizmoMode === "scale") {
    const rule = scaleRuleOf(b);
    root.append(
      el("p", { className: "hint", textContent: rule === "free" ? "Тяните кубики на осях — растяжение по оси, центральный — общий масштаб." : rule === "xy" ? "У цилиндра X и Y масштабируются вместе, высота — отдельно." : "Это тело масштабируется только равномерно." }),
      ...(["X", "Y", "Z"] as const).map((a, i) =>
        numberField(`Растяжение по ${a}, %`, 100, (v) => {
          if (!(v > 0)) return toast("Масштаб должен быть больше нуля", true);
          const f: Vec3 = [1, 1, 1];
          f[i] = v / 100;
          scaleBody(b.id, f);
        }),
      ),
      numberField("Общий масштаб, %", 100, (v) => (v > 0 ? scaleBody(b.id, [v / 100, v / 100, v / 100]) : toast("Масштаб должен быть больше нуля", true))),
    );
  }

  renderArraySection(root, b);

  root.append(el("h3", { textContent: "Рёбра (все)" }));
  const rField = numberField("Радиус / размер", 3, () => {});
  root.append(rField);
  const radius = () => parseFloat(rField.querySelector("input")!.value.replace(",", ".")) || 0;
  root.append(buttonRow(["Скруглить", () => edgeOp(b, "fillet", radius())], ["Фаска", () => edgeOp(b, "chamfer", radius())]));
}

function renderProps() {
  const root = $("#props");
  root.innerHTML = "";
  distInput = opBox = null;
  if (mode !== "normal") renderOpPanel(null);
  if (mode === "pickPlane") return renderPickPlane(root);
  if (mode === "sketch" && draft?.drawing) return renderDrawingPanel(root, draft, draft.drawing);
  if (mode === "sketch") return renderSketchPanel(root);
  const ctx = extrudeCtx();
  renderOpPanel(ctx);
  if (ctx) {
    root.append(
      el("h3", { textContent: `${PROFILE_NAMES[ctx.prof.kind]} — эскиз «${ctx.sk.name}»` }),
      el("p", { className: "hint", textContent: isClosed(ctx.prof) ? "Вытягивание и вращение — на панели над моделью. Тяните стрелку или введите число." : "Этот элемент не замкнут — его нельзя вытянуть." }),
    );
    if (ctx.prof.kind === "region")
      root.append(
        el("p", { className: "hint", textContent: `Выбрано областей: ${selProfile?.regions?.length ?? 1}. Касайтесь других областей эскиза, чтобы добавить или убрать их.` }),
        buttonRow(["Изменить эскиз", () => startSketch(ctx.sk.plane, ctx.sk.hostBodyId, ctx.sk)]),
      );
    else root.append(buttonRow(["Изменить эскиз", () => startSketch(ctx.sk.plane, ctx.sk.hostBodyId, ctx.sk)], ["Удалить", () => deleteProfile(selProfile!)]));
    return;
  }
  if (mode === "plane") return renderPlaneTool(root);
  if (mode === "pickAxis") {
    root.append(
      el("h3", { textContent: "Ось массива" }),
      el("p", { className: "hint", textContent: "Коснитесь прямого ребра (массив вдоль него / вокруг него) или круглого ребра цилиндра (вокруг его оси). Касание пустого места — отмена." }),
      buttonRow(["Отмена", () => pickArrayAxis(null)]),
    );
    return;
  }
  if (sub) return renderSubPanel(root, sub);
  const rp = selPlane !== null ? doc.getPlane(selPlane) : undefined;
  if (rp) return renderPlanePanel(root, rp);
  const sel = selectedBodies();
  if (sel.length === 1 && sel[0].locked) return renderLockedPanel(root, sel[0]);
  if (sel.length === 1) return renderBodyPanel(root, sel[0]);
  if (sel.length > 1) return renderMultiPanel(root, sel);
  root.innerHTML = `<h3>Подсказки</h3><p class="hint">${PICK_HINTS[pickMode]}<br><br>«Эскиз» — нарисовать контур на плоскости или грани, затем вытянуть его.<br><br>Перо — выбор и рисование.<br>Один палец — вращать вид (вокруг точки под пальцем).<br>Два пальца — масштаб и сдвиг.<br>Касание двумя пальцами — отменить, тремя — повторить.</p>`;
}

/** Панель операции над моделью: вытягивание/вращение выбранного профиля */
let opPanelKey = "";
function renderOpPanel(ctx: ReturnType<typeof extrudeCtx>) {
  const box = $("#op-panel");
  if (!ctx) {
    box.style.display = "none";
    box.replaceChildren();
    opPanelKey = "";
    return;
  }
  // Поле, в котором сейчас вводят число, не пересоздаём — иначе пропадает клавиатура
  if (box.contains(document.activeElement) && document.activeElement instanceof HTMLInputElement) {
    distInput = box.querySelector<HTMLInputElement>(".field input");
    opBox = box.querySelector<HTMLElement>(".op");
    return;
  }
  const key = `${ctx.sk.id}:${selProfile?.index}:${selProfile?.regions?.join(",")}`;
  box.replaceChildren();
  renderExtrudePanel(box, ctx.sk, ctx.prof);
  box.style.display = "";
  // Появление — с анимацией, только когда выбран другой профиль
  if (key !== opPanelKey) {
    box.classList.remove("enter");
    void box.offsetWidth;
    box.classList.add("enter");
  }
  opPanelKey = key;
}

function renderLockedPanel(root: HTMLElement, b: Body) {
  root.append(
    el("h3", { textContent: `${b.name} 🔒` }),
    el("p", { className: "hint", textContent: "Тело заблокировано: его нельзя выбрать в 3D-окне, переместить или изменить. Его грани можно использовать как плоскость эскиза." }),
    buttonRow(["Разблокировать", () => setBodyFlag([b.id], "locked", false), "primary"]),
  );
}

function renderMultiPanel(root: HTMLElement, sel: Body[]) {
  const ids = sel.map((b) => b.id);
  root.append(
    el("h3", { textContent: `Выбрано тел: ${sel.length}` }),
    el("p", { className: "hint", textContent: "Первое выбранное тело (синее) — основа для булевых операций, остальные (оранжевые) — инструменты." }),
    buttonRow(["∪ Объединить", () => boolean("union")], ["∖ Вычесть", () => boolean("subtract")]),
    buttonRow(["∩ Пересечь", () => boolean("intersect")], ["Копировать", () => copyBodies(ids)]),
    buttonRow(["Скрыть", () => setBodyFlag(ids, "hidden", true)], ["Заблокировать", () => setBodyFlag(ids, "locked", true)]),
    buttonRow(["Удалить", () => deleteBodies(ids)], ["Снять выбор", () => ((selection = []), refresh())]),
  );
}

const PICK_HINTS: Record<PickMode, string> = {
  auto: "Касание пером — грань, у самого ребра — ребро; двойное касание — тело целиком. Удержание пера на плоской грани — эскиз на ней.",
  vertex: "Касайтесь вершин тел.",
  curve: "Касайтесь ребра тела или линии эскиза.",
  body: "Касание — выбрать тело или профиль эскиза. «Рамка» — выбрать несколько тел.",
  face: "Касайтесь граней, чтобы выбрать их. Одна плоская грань — можно тянуть стрелкой (тяни-толкай).",
  edge: "Касайтесь рёбер, чтобы выбрать их для скругления или фаски. Повторное касание снимает выбор.",
};

function renderSubPanel(root: HTMLElement, s: NonNullable<typeof sub>) {
  if (s.edges.length) {
    root.append(
      el("h3", { textContent: `Рёбра: ${s.edges.length} — ${s.body.name}` }),
      el("p", { className: "hint", textContent: s.faces.length ? "Касайтесь других рёбер, чтобы добавить их в выбор." : "Тяните стрелку на ребре или введите размер. Касайтесь других рёбер, чтобы добавить их." }),
      segmented(
        [["fillet", "Скругление"], ["chamfer", "Фаска"]],
        edgeKind,
        (v) => {
          edgeKind = v as typeof edgeKind;
          renderProps();
          schedulePreview();
        },
      ),
    );
    const field = numberField(edgeKind === "fillet" ? "Радиус, мм" : "Размер фаски, мм", edgeSize, (v) => {
      if (!(v > 0)) return toast("Укажите размер больше нуля");
      edgeSize = v;
      view.setHandleDistance(v);
      schedulePreview();
    });
    distInput = field.querySelector("input");
    opBox = el("div", { className: "op" });
    root.append(field, opBox, buttonRow(["Применить", () => applyEdgeOp(), "primary"]));
  }
  if (!s.faces.length) return;
  const f = faceCtx();
  root.append(el("h3", { textContent: `Грани: ${s.faces.length} — ${s.body.name}` }));
  if (f) {
    root.append(el("p", { className: "hint", textContent: "Тяните стрелку: наружу — нарастить, внутрь — срезать." }));
    const field = numberField("Расстояние, мм", pp.distance, (v) => {
      pp.distance = v;
      view.setHandleDistance(v);
      schedulePreview();
    });
    distInput = field.querySelector("input");
    opBox = el("div", { className: "op" });
    root.append(
      field,
      opBox,
      buttonRow(["Применить", applyPushPull, "primary"]),
      buttonRow(["Эскиз на грани", () => startSketch(K.facePlane(f.body.shape, f.faceId)!, f.body.id)]),
    );
  } else if (s.faces.length === 1 && !s.edges.length) {
    root.append(el("p", { className: "hint", textContent: "Тяни-толкай доступен только для плоских граней." }));
  }
  root.append(
    el("h3", { textContent: "Оболочка" }),
    el("p", { className: "hint", textContent: "Сделать тело полым; выбранные грани станут открытыми." }),
    numberField("Толщина стенки, мм", shellThickness, (v) => (shellThickness = v)),
    buttonRow(["Сделать полым", applyShell]),
  );
}

/** Всплывающее меню действий у кнопки «⋯» */
function showMenu(anchor: HTMLElement, items: [string, () => void, string?][]) {
  document.querySelector(".menu")?.remove();
  const menu = el("div", { className: "menu" });
  for (const [text, fn, cls] of items) {
    const b = el("button", { textContent: text, className: cls ?? "" });
    b.addEventListener("click", () => {
      menu.remove();
      fn();
    });
    menu.append(b);
  }
  document.body.append(menu);
  const r = anchor.getBoundingClientRect();
  const w = menu.offsetWidth;
  const h = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(r.right - w, innerWidth - w - 8))}px`;
  menu.style.top = `${r.bottom + h + 8 > innerHeight ? r.top - h - 6 : r.bottom + 6}px`;
  // Закрыть по касанию вне меню
  setTimeout(() => {
    const close = (e: Event) => {
      if (!menu.contains(e.target as Node)) {
        menu.remove();
        document.removeEventListener("pointerdown", close, true);
      }
    };
    document.addEventListener("pointerdown", close, true);
  });
}

function rowMenuButton(items: () => [string, () => void, string?][]) {
  const btn = el("button", { className: "row-menu", textContent: "⋯", title: "Действия" });
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    showMenu(btn, items());
  });
  return btn;
}

function renderTree() {
  const n = doc.bodies.length + doc.sketches.length + doc.planes.length + doc.drawings.length;
  $("#tree-count").textContent = n ? `(${n})` : "";
  const ul = $("#body-list");
  ul.innerHTML = "";
  if (!doc.bodies.length) ul.append(el("li", { className: "empty", textContent: "Пусто — создайте тело или эскиз" }));
  for (const b of doc.bodies) {
    const order = selection.indexOf(b.id);
    const li = el(
      "li",
      { className: [order >= 0 ? "sel" : "", b.hidden ? "is-hidden" : "", b.locked ? "is-locked" : ""].join(" ") },
      el("span", { className: "swatch", style: `background:${b.color}` }),
      el("span", { className: "name", textContent: b.name }),
    );
    if (order >= 0 && selection.length > 1) li.append(el("span", { className: "order", textContent: order === 0 ? "основа" : "инстр." }));
    if (b.locked) li.append(el("span", { className: "flag", textContent: "🔒", title: "Заблокировано" }));
    if (b.hidden) li.append(el("span", { className: "flag", textContent: "◌", title: "Скрыто" }));
    li.append(
      rowMenuButton(() => [
        ["Переименовать", () => renameBody(b.id)],
        ["Копировать", () => copyBodies([b.id])],
        [b.hidden ? "Показать" : "Скрыть", () => setBodyFlag([b.id], "hidden", !b.hidden)],
        [b.locked ? "Разблокировать" : "Заблокировать", () => setBodyFlag([b.id], "locked", !b.locked)],
        ["Удалить", () => deleteBodies([b.id]), "danger"],
      ]),
    );
    li.addEventListener("click", () => {
      if (b.hidden) return toast("Тело скрыто — покажите его через «⋯»");
      select(b.id);
    });
    ul.append(li);
  }

  const pl = $("#plane-list");
  pl.innerHTML = "";
  $("#plane-head").style.display = doc.planes.length ? "" : "none";
  for (const rp of doc.planes) {
    const li = el(
      "li",
      { className: [selPlane === rp.id ? "sel" : "", rp.hidden ? "is-hidden" : ""].join(" ") },
      el("span", { className: "swatch plane-swatch" }),
      el("span", { className: "name", textContent: rp.name }),
    );
    if (rp.hidden) li.append(el("span", { className: "flag", textContent: "◌" }));
    li.append(
      rowMenuButton(() => [
        ["Эскиз на плоскости", () => startSketch(rp.plane)],
        [rp.hidden ? "Показать" : "Скрыть", () => doc.change({ planes: [{ ...rp, hidden: !rp.hidden }] })],
        ["Удалить", () => deletePlane(rp.id), "danger"],
      ]),
    );
    li.addEventListener("click", () => !rp.hidden && selectPlane(rp.id));
    pl.append(li);
  }

  const dl = $("#drawing-list");
  dl.innerHTML = "";
  $("#drawing-head").style.display = doc.drawings.length ? "" : "none";
  for (const dr of doc.drawings) {
    const li = el(
      "li",
      {},
      el("span", { textContent: "📐" }),
      el("span", { className: "name", textContent: dr.name }),
      rowMenuButton(() => [
        ["Открыть", () => startDrawing(dr)],
        ["Переименовать", () => renameDrawing(dr.id)],
        ["Копировать", () => doc.change({ drawings: [{ ...dr, id: doc.newId(), name: `${dr.name} (копия)` }] })],
        ["Сохранить SVG", () => exportDrawing(dr, "svg")],
        ["Сохранить PNG", () => exportDrawing(dr, "png")],
        ["Удалить", () => doc.change({ removeDrawings: [dr.id] }), "danger"],
      ]),
    );
    li.addEventListener("click", () => startDrawing(dr));
    dl.append(li);
  }

  const sl = $("#sketch-list");
  sl.innerHTML = "";
  $("#sketch-head").style.display = doc.sketches.length ? "" : "none";
  for (const sk of doc.sketches) {
    const li = el(
      "li",
      { className: selProfile?.sketchId === sk.id ? "sel" : "" },
      el("span", { className: "swatch", style: "border:2px solid #9fc0ff" }),
      el("span", { className: "name", textContent: `${sk.name} · ${sk.profiles.length}` }),
      rowMenuButton(() => [
        ["Переименовать", () => renameSketch(sk.id)],
        ["Изменить эскиз", () => startSketch(sk.plane, sk.hostBodyId, sk)],
        ["Удалить", () => doc.change({ removeSketches: [sk.id] }), "danger"],
      ]),
    );
    li.addEventListener("click", () => {
      // Сначала замкнутый профиль: оси и линии вытянуть нельзя
      const i = sk.profiles.findIndex(isClosed);
      selectProfile({ sketchId: sk.id, index: Math.max(0, i) });
    });
    sl.append(li);
  }
}

function refresh() {
  selection = selection.filter((id) => doc.get(id) && !doc.get(id)!.hidden);
  // Плоскость выбирается отдельно от тел, профилей и граней — новый выбор её снимает
  if (selPlane !== null && (!doc.getPlane(selPlane) || selection.length || selProfile || sub || mode !== "normal")) selPlane = null;
  if (selProfile && !profileRefValid(selProfile)) selProfile = null;
  // id граней/рёбер относятся к конкретной версии тела (после undo/операции — сброс)
  if (sub && doc.get(sub.bodyId) !== sub.body) sub = null;
  $("#app").classList.toggle("sketching", mode !== "normal");
  $("#app").classList.toggle("drawing", !!draft?.drawing);
  syncSweep();
  const toolPick = mode === "plane" ? planeToolPickMode() : mode === "pickAxis" ? "edge" : sweepCtx() ? "curve" : null;
  view.pickMode = toolPick ?? (mode === "pickPlane" ? "face" : pickMode);
  view.lockedPickable = mode === "pickPlane" || mode === "plane" || mode === "pickAxis" || toolPick === "curve";
  view.hoverBody = mode === "normal" && pickMode === "body";
  // Подсветка под курсором: плоские грани при выборе плоскости, иначе — по режиму выбора
  const hoverPick = toolPick ?? (mode === "pickPlane" ? "face" : mode === "normal" ? pickMode : "body");
  view.hoverMode = hoverPick === "face" || hoverPick === "edge" || hoverPick === "auto" ? hoverPick : hoverPick === "curve" ? "edge" : null;
  view.hoverFilter = mode === "pickPlane" || (mode === "plane" && toolPick === "face") ? isPlanar : null;
  // Сначала ручка вытягивания: от неё зависит, к чему sync прикрепит манипулятор
  syncExtrude();
  const visible = doc.bodies.filter((b) => !b.hidden);
  const gizmoSel = mode === "normal" ? selection.filter((id) => !doc.get(id)?.locked) : [];
  view.sync(visible, gizmoSel, doc.sketches, selProfile, draft?.sketchId, doc.planes.filter((p) => !p.hidden), selPlane);
  view.setHighlight(mode === "normal" ? sub : null);
  const curves = sweepCtx() ? view.curves() : [];
  const inPath = curves.filter((x) => sweepOpts.path.some((y) => samePath(x.src, y.src)));
  view.setPath(inPath.map((x) => x.pts), curves.filter((x) => x.src.k === "sketch" && !inPath.includes(x)).map((x) => x.pts));
  for (const m of ["auto", "body", "face", "edge"] as const) $(`[data-cmd="pick-${m}"]`)?.classList.toggle("on", pickMode === m);
  renderTree();
  renderProps();
  renderCtxBar();
  updateToolbarState();
  $("#empty-state").style.display = mode === "normal" && !doc.bodies.length && !doc.sketches.length ? "" : "none";
  $<HTMLButtonElement>('[data-cmd="undo"]').disabled = mode === "pickPlane" || (mode === "normal" && !doc.canUndo());
  $<HTMLButtonElement>('[data-cmd="redo"]').disabled = mode !== "normal" || !doc.canRedo();
  if (mode === "pickPlane") status("Выберите плоскость эскиза");
}

doc.onChange(refresh);
doc.onChange(renderTimeline);

// ---------- шкала истории ----------
function setTimelineOpen(open: boolean) {
  $("#timeline").style.display = open ? "" : "none";
  $('[data-cmd="history"]').classList.toggle("on", open);
  setPref("timeline", open ? "1" : "0");
  renderTimeline();
}

/** Шаги истории; касание — вернуться к шагу (все шаги после него можно снова вернуть) */
function renderTimeline() {
  const box = $("#timeline");
  if (box.style.display === "none") return;
  const { steps, current } = doc.history();
  box.replaceChildren(
    ...steps.map((st, i) => {
      const b = el("button", { className: `step${i === current ? " cur" : ""}${st.undone ? " undone" : ""}`, title: st.label });
      b.append(el("span", { className: "n", textContent: String(i) }), el("span", { className: "t", textContent: st.label }));
      b.addEventListener("click", () => {
        if (mode !== "normal") return toast("Сначала завершите эскиз или инструмент");
        if (i === current) return;
        doc.goto(i);
        haptic("tick");
        toast(i < current ? `↶ К шагу ${i}` : `↷ К шагу ${i}`);
      });
      return b;
    }),
  );
  // Текущий шаг — в видимой части полосы
  (box.children[current] as HTMLElement | undefined)?.scrollIntoView({ inline: "center", block: "nearest" });
}

// Плоская ли грань — запрос к ядру дорогой, а подсветка зовёт его на каждое движение мыши
const planarCache = new WeakMap<K.Shape, Map<number, boolean>>();
function isPlanar(bodyId: number, faceId: number): boolean {
  const b = doc.get(bodyId);
  if (!b) return false;
  let m = planarCache.get(b.shape);
  if (!m) planarCache.set(b.shape, (m = new Map()));
  if (!m.has(faceId)) {
    let planar = false;
    try {
      planar = K.faceFrame(b.shape, faceId).planar;
    } catch {
      // грань без нормали (вырожденная) — не плоская
    }
    m.set(faceId, planar);
  }
  return m.get(faceId)!;
}

// ---------- панель инструментов: группы с выдвижным меню ----------
type Tool3 = [cmd: string, ico: string, label: string, need?: number];
const TOOL_GROUPS: { id: string; label: string; tools: Tool3[] }[] = [
  { id: "sketch", label: "Эскиз", tools: [["sketch", "✎", "Эскиз"], ["plane", "▱", "Плоскость"]] },
  { id: "drawing", label: "Чертёж", tools: [["drawing", "📐", "Чертёж"]] },
  { id: "bodies", label: "Тела", tools: [["cube", "▣", "Куб"], ["cylinder", "⬭", "Цилиндр"], ["sphere", "●", "Сфера"]] },
  { id: "bool", label: "Булевы", tools: [["union", "∪", "Объединить", 2], ["subtract", "∖", "Вычесть", 2], ["intersect", "∩", "Пересечь", 2]] },
  {
    id: "edit",
    label: "Правка",
    tools: [["multi", "⧉", "Мультивыбор"], ["box", "⬚", "Рамка"], ["select-all", "☰", "Все"], ["duplicate", "⎘", "Копия", 1], ["delete", "✕", "Удалить", 1]],
  },
  { id: "file", label: "Файл", tools: [["import", "⇧", "Импорт"], ["stl", "⇩", "STL"], ["step", "⇩", "STEP"], ["save-file", "⇩", "Проект"]] },
];
/** Касание после долгого нажатия на кнопку группы не должно запускать инструмент */
let suppressClick = false;

function toolButton([cmd, ico, label, need]: Tool3, group: string) {
  const b = el("button", { title: label }, el("span", { className: "ico", textContent: ico }), el("span", { className: "lbl", textContent: label }));
  b.dataset.cmd = cmd;
  b.dataset.group = group;
  if (need) b.dataset.need = String(need);
  return b;
}

function renderToolbar() {
  const box = $("#tool-groups");
  box.replaceChildren();
  for (const g of TOOL_GROUPS) {
    const face = g.tools.find((t) => t[0] === getPref(`tool:${g.id}`)) ?? g.tools[0];
    const btn = toolButton(face, g.id);
    btn.classList.add("group-face");
    // Кнопка группы не отключается — иначе недоступна и стрелка меню; команда сама подскажет, что выбрать
    delete btn.dataset.need;
    if (g.tools.length > 1) {
      // «›» в углу или долгое нажатие — все инструменты группы
      const more = el("span", { className: "more", textContent: "›", title: `Все: ${g.label}` });
      more.addEventListener("click", (e) => {
        e.stopPropagation();
        openFlyout(g, btn);
      });
      btn.append(more);
      let timer = 0;
      btn.addEventListener("pointerdown", () => {
        timer = window.setTimeout(() => {
          suppressClick = true;
          haptic("tick");
          openFlyout(g, btn);
        }, 450);
      });
      for (const ev of ["pointerup", "pointerleave", "pointercancel"]) btn.addEventListener(ev, () => clearTimeout(timer));
    }
    box.append(el("div", { className: "group-label", textContent: g.label }), btn);
  }
  updateToolbarState();
}

function openFlyout(g: (typeof TOOL_GROUPS)[number], anchor: HTMLElement) {
  closeFlyout();
  const fly = el("div", { className: "flyout" }, ...g.tools.map((t) => toolButton(t, g.id)));
  document.body.append(fly);
  const r = anchor.getBoundingClientRect();
  const tb = $("#toolbar").getBoundingClientRect();
  const left = $("#app").classList.contains("left-hand");
  fly.style.top = `${Math.min(r.top, innerHeight - fly.offsetHeight - 8)}px`;
  fly.style.left = `${left ? tb.left - fly.offsetWidth - 10 : tb.right + 10}px`;
  updateToolbarState();
  setTimeout(() => {
    const close = (e: Event) => {
      if (!fly.contains(e.target as Node) && !anchor.contains(e.target as Node)) {
        closeFlyout();
        document.removeEventListener("pointerdown", close, true);
      }
    };
    document.addEventListener("pointerdown", close, true);
  });
}

function closeFlyout() {
  document.querySelector(".flyout")?.remove();
}

/** Включённые/недоступные кнопки — и на панели, и в открытом выдвижном меню */
function updateToolbarState() {
  document.querySelectorAll<HTMLButtonElement>("button[data-need]").forEach((btn) => {
    btn.disabled = selection.length < Number(btn.dataset.need);
  });
  document.querySelectorAll('[data-cmd="multi"]').forEach((b) => b.classList.toggle("on", multi));
  document.querySelectorAll('[data-cmd="box"]').forEach((b) => b.classList.toggle("on", view.boxSelect));
}

// ---------- долгое нажатие: эскиз на грани ----------
view.onLongPress = (pick) => {
  if (sweepCtx()) return; // касания выбирают траекторию
  if (mode !== "normal" || !pick) return;
  if (pick.kind === "face") {
    const b = doc.get(pick.id);
    const pl = b && K.facePlane(b.shape, pick.faceId);
    if (!b || !pl) return toast("Эскиз можно начать только на плоской грани");
    haptic("confirm");
    return startSketch(pl, b.id);
  }
  if (pick.kind === "profile") {
    const sk = doc.getSketch(pick.sketchId)!;
    haptic("confirm");
    return startSketch(sk.plane, sk.hostBodyId, sk);
  }
  if (pick.kind === "plane") {
    haptic("confirm");
    return startSketch(doc.getPlane(pick.id)!.plane);
  }
};

// ---------- первые шаги ----------
const ONBOARD: { ico: string; title: string; text: string }[] = [
  { ico: "✎", title: "Перо рисует и выбирает", text: "Касание пером — грань, у самого ребра — ребро. Двойное касание — всё тело." },
  { ico: "✋", title: "Пальцы управляют видом", text: "Один палец — вращать вокруг точки под пальцем, два — сдвиг и масштаб. Ладонь на экране, пока работает перо, игнорируется." },
  { ico: "↶", title: "Жесты отмены", text: "Касание двумя пальцами — отменить, тремя — повторить." },
  { ico: "▭", title: "Эскиз и числа", text: "Удерживайте перо на плоской грани — начнётся эскиз на ней. Подписи у стрелок и размеров можно нажать и ввести число или выражение." },
];

function showOnboarding(step = 0) {
  document.querySelector("#onboard")?.remove();
  const c = ONBOARD[step];
  const last = step === ONBOARD.length - 1;
  const finish = () => {
    setPref("onboarded", "1");
    document.querySelector("#onboard")?.remove();
  };
  const skip = el("button", { textContent: "Пропустить" });
  skip.addEventListener("click", finish);
  const next = el("button", { className: "primary", textContent: last ? "Начать" : "Далее" });
  next.addEventListener("click", () => (last ? finish() : showOnboarding(step + 1)));
  const dots = el("div", { className: "dots" }, ...ONBOARD.map((_, i) => el("span", { className: i === step ? "on" : "" })));
  const card = el(
    "div",
    { className: "onboard-card" },
    el("div", { className: "big", textContent: c.ico }),
    el("h2", { textContent: c.title }),
    el("p", { textContent: c.text }),
    dots,
    el("div", { className: "row" }, skip, next),
  );
  document.body.append(el("div", { id: "onboard", className: "modal" }, card));
}

// ---------- контекстная панель у выделения ----------
type CtxItem = [ico: string, label: string, fn: (btn: HTMLElement) => void, on?: boolean];
const ctxBar = el("div", { className: "ctxbar" });
$("#viewport").append(ctxBar);
let ctxAnchor: Vec3 | null = null;
/** Нижний край выделения на чертеже */
let ctxBelow: Vec3 | null = null;

/** Действия для текущего выделения — рядом с ним, чтобы не тянуться к правой панели */
function ctxItems(): CtxItem[] {
  if (draft) return drawingCtxItems(draft, draft.ed);
  if (mode !== "normal") return [];
  const sel = selectedBodies();
  if (sub) {
    const bodyItem: CtxItem = ["⬚", "Тело", () => selectWholeBody(sub!.bodyId)];
    const e = edgeCtx();
    if (e)
      return [
        bodyItem,
        ["◜", "Скругл.", () => ((edgeKind = "fillet"), refresh()), edgeKind === "fillet"],
        ["◸", "Фаска", () => ((edgeKind = "chamfer"), refresh()), edgeKind === "chamfer"],
        ["✓", "Применить", () => applyEdgeOp()],
      ];
    const f = faceCtx();
    const items: CtxItem[] = [bodyItem];
    if (f) {
      items.push(["⇕", "Тянуть", () => distInput?.focus()]);
      items.push(["✎", "Эскиз", () => startSketch(K.facePlane(f.body.shape, f.faceId)!, f.body.id)]);
    }
    if (sub.faces.length) items.push(["◫", "Оболочка", () => applyShell()]);
    if (f) items.push(["✓", "Применить", () => applyPushPull()]);
    return items;
  }
  const ctx = extrudeCtx();
  if (ctx) {
    const { sk } = ctx;
    if (!isClosed(ctx.prof)) return [["✎", "Эскиз", () => startSketch(sk.plane, sk.hostBodyId, sk)]];
    return [
      ["⇧", "Вытянуть", () => ((ex.op = "extrude"), refresh()), (ex.op ?? "extrude") === "extrude"],
      ["⟳", "Вращать", () => ((ex.op = "revolve"), refresh()), ex.op === "revolve"],
      ["〰", "По пути", () => ((ex.op = "sweep"), refresh()), ex.op === "sweep"],
      ["✓", "Применить", () => applyExtrude()],
      ["✎", "Эскиз", () => startSketch(sk.plane, sk.hostBodyId, sk)],
    ];
  }
  const rp = selPlane !== null ? doc.getPlane(selPlane) : undefined;
  if (rp)
    return [
      ["✎", "Эскиз", () => startSketch(rp.plane)],
      ["◌", "Скрыть", () => ((selPlane = null), doc.change({ planes: [{ ...rp, hidden: true }] }))],
      ["✕", "Удалить", () => deletePlane(rp.id)],
    ];
  if (sel.length > 1) {
    const ids = sel.map((b) => b.id);
    return [
      ["∪", "Объед.", () => boolean("union")],
      ["∖", "Вычесть", () => boolean("subtract")],
      ["∩", "Пересечь", () => boolean("intersect")],
      ["⎘", "Копия", () => copyBodies(ids)],
      ["✕", "Удалить", () => deleteBodies(ids)],
    ];
  }
  if (sel.length === 1) {
    const b = sel[0];
    if (b.locked) return [["🔓", "Разблок.", () => setBodyFlag([b.id], "locked", false)]];
    const setMode = (m: typeof gizmoMode) => () => {
      gizmoMode = m;
      view.setGizmoMode(m);
      refresh();
    };
    return [
      ["✥", "Двигать", setMode("translate"), gizmoMode === "translate"],
      ["⤡", "Масштаб", setMode("scale"), gizmoMode === "scale"],
      ["⎘", "Копия", () => copyBodies([b.id])],
      [
        "⋯",
        "Ещё",
        (btn) =>
          showMenu(btn, [
            ["Массив…", () => showPanelSection("Массив")],
            ["Переименовать", () => renameBody(b.id)],
            ["Скрыть", () => setBodyFlag([b.id], "hidden", true)],
            ["Заблокировать", () => setBodyFlag([b.id], "locked", true)],
            ["Удалить", () => deleteBodies([b.id]), "danger"],
          ]),
      ],
    ];
  }
  return [];
}

/** Точка в мире, у которой стоит панель: центр тела, грань, ребро, профиль или плоскость */
function ctxAnchorPoint(): Vec3 | null {
  if (draft) return drawingAnchor(draft, draft.ed);
  if (mode !== "normal") return null;
  if (sub) return edgeCtx()?.frame.mid ?? faceCtx()?.frame.center ?? view.centerOf(sub.bodyId) ?? null;
  const ctx = extrudeCtx();
  if (ctx) return toWorld(ctx.sk.plane, centroid(ctx.prof));
  const rp = selPlane !== null ? doc.getPlane(selPlane) : undefined;
  if (rp) return rp.plane.origin;
  return selection.length ? (view.centerOf(selection[0]) ?? null) : null;
}

function renderCtxBar() {
  const items = ctxItems();
  ctxAnchor = items.length ? ctxAnchorPoint() : null;
  ctxBar.replaceChildren(
    ...items.map(([ico, label, fn, on]) => {
      const b = el("button", { className: on ? "on" : "", title: label }, el("span", { className: "ico", textContent: ico }), label);
      b.addEventListener("click", () => fn(b));
      return b;
    }),
  );
  ctxBar.style.display = ctxAnchor ? "" : "none";
  positionCtxBar();
}

/** Каждый кадр: панель следует за выделением при вращении вида, не выходя за края */
function positionCtxBar() {
  if (!ctxAnchor) return;
  const sp = view.screenOf(ctxAnchor);
  const host = $("#viewport");
  const w = ctxBar.offsetWidth;
  const h = ctxBar.offsetHeight;
  const x = Math.max(8, Math.min(sp.x - w / 2, host.clientWidth - w - 8));
  // Над объектом; если сверху места нет — под ним
  let y = sp.y - h - (ctxBelow ? 46 : 90);
  // На чертеже сверху — строка подсказки, а «под объектом» — под его нижним краем
  if (ctxBelow ? y < 64 : y < 8) y = Math.min((ctxBelow ? view.screenOf(ctxBelow).y + 46 : sp.y + 90), host.clientHeight - h - 8);
  ctxBar.style.transform = `translate(${x.toFixed(0)}px, ${y.toFixed(0)}px)`;
  ctxBar.style.visibility = sp.visible ? "" : "hidden";
}
view.onFrame = () => {
  positionCtxBar();
  // Штрихи, размеры и ручки чертежа — постоянного экранного размера: после щипка перерисовываем
  if (draft?.drawing && Math.abs(view.pxPerUnit() / drawnScale - 1) > 0.02) drawDraft();
};

/** Открыть правую панель и прокрутить к разделу */
function showPanelSection(title: string) {
  setPanelCollapsed(false);
  const h = [...document.querySelectorAll<HTMLElement>("#props h3")].find((x) => x.textContent === title);
  h?.scrollIntoView({ behavior: "smooth", block: "start" });
}

// ---------- раскладка: левша, свёрнутая панель, полный экран ----------
function setPanelCollapsed(on: boolean) {
  $("#app").classList.toggle("panel-collapsed", on);
  $("[data-cmd=panel]").classList.toggle("on", !on);
  setPref("panel", on ? "0" : "1");
}

function setLeftHand(on: boolean) {
  $("#app").classList.toggle("left-hand", on);
  setPref("leftHand", on ? "1" : "0");
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else document.documentElement.requestFullscreen?.().catch(() => toast("Браузер не разрешил полный экран", true));
}

function showSettings(btn: HTMLElement) {
  const left = $("#app").classList.contains("left-hand");
  const items: [string, () => void][] = [
    [`Режим для левши: ${left ? "вкл" : "выкл"}`, () => setLeftHand(!left)],
    [$("#app").classList.contains("panel-collapsed") ? "Показать панель свойств" : "Скрыть панель свойств", () => setPanelCollapsed(!$("#app").classList.contains("panel-collapsed"))],
  ];
  // В APK полноэкранный режим включён всегда (системные панели скрыты в MainActivity)
  if (!Capacitor.isNativePlatform()) items.push([document.fullscreenElement ? "Выйти из полного экрана" : "Полный экран", toggleFullscreen]);
  items.push(["Подсказки: перо, жесты, эскиз", () => showOnboarding(0)]);
  showMenu(btn, items);
}

// ---------- настройки вида: тема, привязка, проекция ----------
function getPref(key: string): string | null {
  try {
    return localStorage.getItem(`tabcad:${key}`);
  } catch {
    return null;
  }
}

function setPref(key: string, value: string) {
  try {
    localStorage.setItem(`tabcad:${key}`, value);
  } catch {
    // localStorage недоступен — настройка просто не запомнится
  }
}

type Theme = "dark" | "light";
function applyTheme(t: Theme) {
  document.documentElement.dataset.theme = t;
  view.setTheme(t);
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", t === "dark" ? "#1e2229" : "#e4e9ef");
  $("[data-cmd=theme]").textContent = t === "dark" ? "☾" : "☀";
  setPref("theme", t);
  refresh();
  drawDraft();
}

function applySnap(on: boolean) {
  view.setGridSnap(on);
  $("[data-cmd=snap]").classList.toggle("on", on);
  setPref("snap", on ? "1" : "0");
}

view.onProjectionChange = (p) => setPref("projection", p);

const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? true;
applyTheme((getPref("theme") as Theme | null) ?? (prefersDark ? "dark" : "light"));
setLeftHand(getPref("leftHand") === "1");
setPanelCollapsed(getPref("panel") === "0");
installNumpad();
installPressAnimation();
renderToolbar();
applySnap(getPref("snap") !== "0");
if (getPref("projection") === "ortho") view.setProjection("ortho");
if (getPref("timeline") === "1") setTimelineOpen(true);
// Перечень объектов по умолчанию свёрнут; открытие запоминается
{
  const tree = $<HTMLDetailsElement>("#tree");
  tree.open = getPref("sect:tree") === "1";
  tree.addEventListener("toggle", () => setPref("sect:tree", tree.open ? "1" : "0"));
}

// ---------- проекты ----------
const LAST_KEY = "tabcad:lastProject";
let projectId = "";
let projectName = "";
let dirty = false;
/** Идёт загрузка проекта — изменение документа не считается правкой */
let loading = false;
let saveTimer = 0;
let saving: Promise<void> = Promise.resolve();
let lastDrawingThumb = "";

function remember(id: string) {
  try {
    localStorage.setItem(LAST_KEY, id);
  } catch {
    // localStorage может быть недоступен (приватный режим) — не критично
  }
}

function recall() {
  try {
    return localStorage.getItem(LAST_KEY);
  } catch {
    return null;
  }
}

function setSaveState(text: string) {
  $("#save-state").textContent = text;
}

/** Автосохранение: через секунду после последнего изменения */
function scheduleSave() {
  if (loading || !projectId) return;
  dirty = true;
  setSaveState("Не сохранено");
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(saveNow, 1000);
}

function saveNow(): Promise<void> {
  clearTimeout(saveTimer);
  if (!dirty || !projectId) return saving;
  dirty = false;
  let data: string;
  try {
    data = serialize(doc, projectName, currentDrawing());
  } catch (err) {
    console.error(err);
    setSaveState("Ошибка сохранения");
    return saving;
  }
  // В проекте только из чертежей 3D-вид пуст — на миниатюре остаётся последний чертёж
  if (draft?.drawing) lastDrawingThumb = view.thumbnail();
  const onlyDrawings = doc.drawings.length > 0 && !doc.bodies.length && !doc.sketches.length;
  const meta = { id: projectId, name: projectName, updated: Date.now(), thumb: (onlyDrawings && lastDrawingThumb) || view.thumbnail() };
  setSaveState("Сохранение…");
  saving = saving
    .then(() => S.saveProject(meta, data))
    .then(
      () => setSaveState(dirty ? "Не сохранено" : "Сохранено"),
      (err) => {
        console.error(err);
        dirty = true;
        setSaveState("Ошибка сохранения");
        toast("Не удалось сохранить проект", true);
      },
    );
  return saving;
}

doc.onChange(scheduleSave);
// Планшет может выгрузить вкладку в фоне — сохраняем при сворачивании
document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && saveNow());
window.addEventListener("pagehide", () => saveNow());

/** Содержимое проекта без имени */
type Content = { bodies: Body[]; sketches: Sketch[]; nextId: number; planes?: RefPlane[]; drawings?: Drawing[] };

function applyLoaded(id: string, name: string, p: Content) {
  if (mode !== "normal") exitSketchMode();
  selection = [];
  selProfile = null;
  sub = null;
  projectId = id;
  projectName = name;
  remember(id);
  loading = true;
  if (mode === "plane") exitPlaneTool();
  selPlane = null;
  lastDrawingThumb = "";
  doc.load(p.bodies, p.sketches, p.nextId, p.planes ?? [], p.drawings ?? []);
  loading = false;
  $("#project-name").textContent = name;
  setSaveState("Сохранено");
  view.fit();
  closeProjects();
}

async function openProject(id: string): Promise<boolean> {
  await saveNow();
  const [meta, data] = await Promise.all([S.getMeta(id), S.loadData(id)]);
  if (!meta || data === undefined) {
    toast("Проект не найден", true);
    return false;
  }
  try {
    applyLoaded(id, meta.name, deserialize(data));
    return true;
  } catch (err) {
    console.error(err);
    toast(`Не удалось открыть «${meta.name}»: ${(err as Error).message}`, true);
    return false;
  }
}

async function newProject(name?: string, content: Content = { bodies: [], sketches: [], nextId: 1 }) {
  await saveNow();
  const n = (await S.listProjects()).length;
  applyLoaded(S.newProjectId(), name ?? `Проект ${n + 1}`, content);
  dirty = true;
  await saveNow();
}

async function renameProject() {
  const v = await uiPrompt("Название проекта", projectName);
  if (!v || v === projectName) return;
  projectName = v;
  $("#project-name").textContent = v;
  dirty = true;
  saveNow();
}

const fileSafe = (name: string) => name.replace(/[\\/:*?"<>|]+/g, "_").trim() || "project";

async function saveFile() {
  await saveNow();
  download(new Blob([serialize(doc, projectName, currentDrawing())], { type: "application/json" }), `${fileSafe(projectName)}.remeslo`);
}

async function showProjects() {
  await saveNow();
  let list: S.ProjectMeta[];
  try {
    list = await S.listProjects();
  } catch (err) {
    console.error(err);
    return toast("Хранилище проектов недоступно", true);
  }
  const grid = $("#project-grid");
  grid.innerHTML = "";

  const add = el("div", { className: "card new" }, el("div", { className: "thumb", textContent: "+" }), el("div", { className: "info" }, el("div", { className: "name", textContent: "Новый проект" })));
  add.addEventListener("click", () => newProject());
  grid.append(add);

  for (const p of list) {
    const thumb = el("div", { className: "thumb" });
    if (p.thumb) thumb.style.backgroundImage = `url("${p.thumb}")`;
    else thumb.textContent = "▣";
    const actions = el("div", { className: "actions" });
    const action = (text: string, fn: () => void) => {
      const b = el("button", { textContent: text });
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        fn();
      });
      actions.append(b);
    };
    action("Имя", () => renameStored(p));
    action("Копия", () => duplicateProject(p));
    action("Файл", () => downloadProject(p));
    action("Удалить", () => removeProject(p));
    const date = new Date(p.updated).toLocaleString("ru-RU", { dateStyle: "medium", timeStyle: "short" });
    const card = el(
      "div",
      { className: "card" + (p.id === projectId ? " current" : "") },
      thumb,
      el("div", { className: "info" }, el("div", { className: "name", textContent: p.name }), el("div", { className: "date", textContent: date })),
      actions,
    );
    card.addEventListener("click", () => (p.id === projectId ? closeProjects() : openProject(p.id)));
    grid.append(card);
  }
  $("#projects").classList.remove("hidden");
}

function closeProjects() {
  $("#projects").classList.add("hidden");
}

async function renameStored(p: S.ProjectMeta) {
  if (p.id === projectId) {
    await renameProject();
    return showProjects();
  }
  const v = await uiPrompt("Название проекта", p.name);
  if (!v) return;
  await S.saveProject({ ...p, name: v });
  showProjects();
}

async function duplicateProject(p: S.ProjectMeta) {
  await saveNow();
  const data = await S.loadData(p.id);
  if (data === undefined) return toast("Проект не найден", true);
  await S.saveProject({ id: S.newProjectId(), name: `${p.name} (копия)`, updated: Date.now(), thumb: p.thumb }, data);
  showProjects();
}

async function downloadProject(p: S.ProjectMeta) {
  await saveNow();
  const data = await S.loadData(p.id);
  if (data !== undefined) download(new Blob([data], { type: "application/json" }), `${fileSafe(p.name)}.remeslo`);
}

async function removeProject(p: S.ProjectMeta) {
  if (!(await uiConfirm(`Удалить проект «${p.name}»? Это действие нельзя отменить.`, "Удалить", true))) return;
  await S.deleteProject(p.id);
  if (p.id === projectId) {
    // Текущий проект удалён — не даём автосохранению вернуть его
    projectId = "";
    dirty = false;
    const next = (await S.listProjects())[0];
    if (!next || !(await openProject(next.id))) await newProject();
  }
  showProjects();
}

// Открыть .remeslo (или старый .tabcad) как новый проект; STEP/STL — добавить тела в текущий
const fileInput = $<HTMLInputElement>("#file-input");
// Android не знает MIME-тип .remeslo и скрыл бы такие файлы в выборе — показываем все
if (Capacitor.isNativePlatform()) fileInput.accept = "";
function pickFile() {
  fileInput.value = "";
  fileInput.click();
}

fileInput.addEventListener("change", async () => {
  const f = fileInput.files?.[0];
  if (!f) return;
  const ext = f.name.split(".").pop()!.toLowerCase();
  const base = f.name.replace(/\.[^.]+$/, "");
  if (ext === "remeslo" || ext === "tabcad" || ext === "json") {
    try {
      const p = deserialize(await f.text());
      await newProject(p.name || base, p);
      toast("Проект открыт");
    } catch (err) {
      console.error(err);
      toast(`Не удалось открыть файл: ${(err as Error).message}`, true);
    }
    return;
  }
  closeProjects();
  status("Импорт…");
  try {
    const shapes = await K.importFile(f);
    const bodies = shapes.map((shape, i) => {
      const b = doc.newBody({ shape, offset: [0, 0, 0] });
      b.name = shapes.length > 1 ? `${base} ${i + 1}` : base;
      return b;
    });
    if (mode !== "normal") exitSketchMode();
    selection = bodies.map((b) => b.id);
    selProfile = null;
    sub = null;
    doc.replace(bodies);
    view.fit();
    toast(`Импортировано тел: ${bodies.length}`);
  } catch (err) {
    console.error(err);
    toast("Не удалось импортировать файл", true);
  } finally {
    status("");
  }
});

// ---------- запуск ----------
(async () => {
  refresh();
  const t0 = performance.now();
  try {
    await K.initKernel();
  } catch (err) {
    console.error(err);
    $("#loader").innerHTML = "<div>Не удалось загрузить CAD-ядро. Обновите страницу.</div>";
    return;
  }
  $("#loader").classList.add("hidden");
  status(`Ядро OpenCascade готово за ${((performance.now() - t0) / 1000).toFixed(1)} с`);
  if (getPref("onboarded") !== "1") showOnboarding(0);
  (window as any).__tabcad = { doc, view, K };

  S.requestPersistence();
  try {
    const list = await S.listProjects();
    const last = list.find((p) => p.id === recall()) ?? list[0];
    if (!last || !(await openProject(last.id))) await newProject();
  } catch (err) {
    console.error(err);
    toast("Хранилище недоступно — проект не будет сохраняться", true);
  }
})();
