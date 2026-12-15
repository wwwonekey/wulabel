import { useCallback, useEffect, useRef, useState, type MouseEvent as RMouseEvent } from "react";
import Konva from "konva";
import { Circle, Group, Image as KImage, Label as KLabel, Layer, Line, Rect, Stage, Tag, Text, Transformer } from "react-konva";
import type { Mark } from "../store";

export interface Box {
  key: string;
  labelId: number | null;
  x: number;
  y: number;
  w: number;
  h: number;
  source: string;
  score?: number | null;
}

export interface Poly {
  key: string;
  labelId: number | null;
  /** 扁平点坐标 [x1, y1, x2, y2, ...]，原图像素坐标 */
  points: number[];
  source: string;
  score?: number | null;
}

/** sam：智能选取，点击给提示点（Shift+点击是排除点），拖动给框；ref：框选参考图提示的示例 */
export type Tool = "select" | "rect" | "polygon" | "sam" | "ref";
export type RectXYWH = { x: number; y: number; w: number; h: number };

interface Props {
  src: string;
  imgW: number;
  imgH: number;
  boxes: Box[];
  polys: Poly[];
  colorOf: (labelId: number | null) => string;
  nameOf: (labelId: number | null) => string;
  selected: string | null;
  tool: Tool;
  drawColor: string;
  showNames: boolean;
  /** 数字变化时重新适应窗口 */
  fitSignal: number;
  onSelect: (key: string | null) => void;
  onCreate: (r: RectXYWH) => void;
  onUpdate: (key: string, r: RectXYWH) => void;
  onCreatePoly: (points: number[]) => void;
  onUpdatePoly: (key: string, points: number[]) => void;
  /** 多边形是否正在绘制中（供外层让出键盘快捷键） */
  onDrawing?: (drawing: boolean) => void;
  onScale?: (scale: number) => void;
  /** 叠在图上的提示框（体检的问题位置、评估错例对不上的框），只看不改 */
  marks?: Mark[];
  /** 关键点目标的点（目标框本身放在 boxes 里一起显示和调整） */
  kpts?: KptSet[];
  /** 骨架连线（点序号从 0 开始） */
  skeleton?: [number, number][];
  /** 正在逐个放置关键点：点哪里就把第 idx 个点放到哪里 */
  placing?: { key: string; idx: number } | null;
  onPlaceKpt?: (x: number, y: number, occluded: boolean) => void;
  onMoveKpt?: (key: string, idx: number, x: number, y: number) => void;
  /** 画面左上角的大标签（图像分类显示当前类别） */
  badge?: { text: string; color: string } | null;
  /** SAM 当前的提示（点 [x, y, 1 包含 / 0 排除]、框）和预览轮廓 */
  sam?: { points: number[][]; box: RectXYWH | null; preview: number[] | null };
  onSamClick?: (x: number, y: number, negative: boolean) => void;
  onSamBox?: (r: RectXYWH) => void;
  /** 参考图提示：框好一个示例 */
  onRefBox?: (r: RectXYWH) => void;
}

export interface KptSet {
  key: string;
  labelId: number | null;
  /** [x, y, v, ...]，v：0 没标、1 被遮挡、2 可见 */
  kpts: number[];
}

const MIN_SIZE = 2; // 原图像素，小于这个尺寸的框视为误点
/** 图比画面大时能滚动，滚到头时图外最多留出的空白（屏幕像素） */
const MARGIN = 40;
/** 画框、拖框时鼠标离画面上下左右边缘多近就自动滚动（屏幕像素） */
const EDGE = 32;

/** 一个方向上能滚到的位置：图比画面小就不动，否则限制在「图的两头各留 MARGIN」之间 */
function clampAxis(pos: number, content: number, viewport: number, next: number) {
  if (content <= viewport) return pos;
  return Math.min(MARGIN, Math.max(viewport - content - MARGIN, next));
}

/** 画面右边（竖）、下边（横）的滚动条：拖动滑块滚动，点空白处翻一屏 */
function ScrollBar(props: { vertical: boolean; vp: number; length: number; content: number; pos: number; onPos: (pos: number) => void }) {
  const { vertical, vp, length, content, pos, onPos } = props;
  const total = content + 2 * MARGIN;
  const range = Math.max(total - vp, 1);
  const frac = Math.min(Math.max((MARGIN - pos) / range, 0), 1);
  const thumb = Math.min(length, Math.max(28, (length * vp) / total));
  const off = frac * (length - thumb);
  const drag = (e: RMouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const start = vertical ? e.clientY : e.clientX;
    const k = range / Math.max(length - thumb, 1);
    const move = (ev: MouseEvent) => onPos(pos - ((vertical ? ev.clientY : ev.clientX) - start) * k);
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };
  const page = (e: RMouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const r = e.currentTarget.getBoundingClientRect();
    const at = vertical ? e.clientY - r.top : e.clientX - r.left;
    onPos(pos + (at < off ? 1 : -1) * vp * 0.9);
  };
  return (
    <div className={`canvas-scroll ${vertical ? "v" : "h"}`} style={vertical ? { height: length } : { width: length }} onMouseDown={page}>
      <div className="thumb" style={vertical ? { top: off, height: thumb } : { left: off, width: thumb }} onMouseDown={drag} />
    </div>
  );
}

export function rgba(hex: string, a: number) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

const round = (v: number) => Math.round(v * 100) / 100;

/**
 * 标注画布。所有坐标都是原图像素坐标，缩放平移只改舞台的变换。
 * 画框过程中的草稿框和十字线直接改 Konva 节点，不走 React 渲染，保证流畅。
 */
export default function AnnotCanvas(p: Props) {
  const wrap = useRef<HTMLDivElement>(null);
  const stageRef = useRef<Konva.Stage>(null);
  const trRef = useRef<Konva.Transformer>(null);
  const draftRef = useRef<Konva.Rect>(null);
  const hLine = useRef<Konva.Line>(null);
  const vLine = useRef<Konva.Line>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [view, setView] = useState({ x: 0, y: 0, s: 1 });
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [panning, setPanning] = useState(false);
  const drawStart = useRef<{ x: number; y: number } | null>(null);
  // SAM：按下的位置和是不是排除点；拖动超过几像素就当成框选
  const samStart = useRef<{ x: number; y: number; neg: boolean } | null>(null);
  const pan = useRef<{ cx: number; cy: number; vx: number; vy: number } | null>(null);
  // 多边形绘制：draft 是已落的顶点（像素坐标），cursor 是当前鼠标位置（橡皮筋线）
  const [draft, setDraft] = useState<number[]>([]);
  const [cursor, setCursor] = useState<{ x: number; y: number } | null>(null);
  const draftR = useRef<number[]>([]);
  draftR.current = draft;

  // 容器尺寸
  useEffect(() => {
    const el = wrap.current!;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 加载图片；新图加载完之前不显示旧图，避免尺寸错位
  useEffect(() => {
    let alive = true;
    const im = new window.Image();
    im.onload = () => alive && setImg(im);
    im.src = p.src;
    return () => {
      alive = false;
    };
  }, [p.src]);

  // 长图（拼接图等，整张放进窗口会缩成细细一条）：打开时铺满宽度、从顶上开始看（横的长图铺满高度、从左边开始）；
  // F 在「整张」和「铺满」之间切换。普通的图照旧整张放进窗口
  const longFit = useRef(false);
  const fit = useCallback(
    (mode: "auto" | "toggle") => {
      const vw = size.w;
      const vh = size.h;
      const iw = p.imgW;
      const ih = p.imgH;
      if (!vw || !vh || !iw || !ih) return;
      const whole = Math.min(vw / iw, vh / ih) * 0.96;
      const tall = iw * whole < vw * 0.25;
      const wide = ih * whole < vh * 0.25;
      longFit.current = (tall || wide) && (mode === "auto" || !longFit.current);
      if (!longFit.current) {
        setView({ s: whole, x: (vw - iw * whole) / 2, y: (vh - ih * whole) / 2 });
      } else if (tall) {
        const s = Math.min((vw * 0.96) / iw, Math.max(whole, 2));
        setView({ s, x: (vw - iw * s) / 2, y: 12 });
      } else {
        const s = Math.min((vh * 0.96) / ih, Math.max(whole, 2));
        setView({ s, x: 12, y: (vh - ih * s) / 2 });
      }
    },
    [size.w, size.h, p.imgW, p.imgH],
  );

  // 换图、窗口大小变了：重新适应
  useEffect(() => {
    fit("auto");
  }, [fit, p.src]);
  // 按 F 或点「适应窗口」
  const lastFitSignal = useRef(p.fitSignal);
  useEffect(() => {
    if (lastFitSignal.current === p.fitSignal) return;
    lastFitSignal.current = p.fitSignal;
    fit("toggle");
  }, [p.fitSignal, fit]);
  useEffect(() => {
    p.onScale?.(view.s);
  }, [view.s, p.onScale]);

  // 滚动（滚轮、滚动条、翻页键、画框时靠边自动滚）都走这里，用 ref 拿最新的视图，连续滚动不丢
  const viewR = useRef(view);
  viewR.current = view;
  const dims = useRef({ w: 0, h: 0, iw: 0, ih: 0 });
  dims.current = { w: size.w, h: size.h, iw: p.imgW, ih: p.imgH };
  const scrollBy = useCallback((dx: number, dy: number) => {
    const v = viewR.current;
    const d = dims.current;
    const x = dx ? clampAxis(v.x, d.iw * v.s, d.w, v.x - dx) : v.x;
    const y = dy ? clampAxis(v.y, d.ih * v.s, d.h, v.y - dy) : v.y;
    if (Math.abs(x - v.x) < 0.01 && Math.abs(y - v.y) < 0.01) return false;
    const nv = { ...v, x, y };
    viewR.current = nv;
    // 先直接挪舞台，后面补发的鼠标事件才能按新位置算坐标
    stageRef.current?.position({ x, y });
    setView(nv);
    return true;
  }, []);

  // PageUp / PageDown 翻一屏，Home / End 到头 / 到底（竖着放得下、横着放不下的图就左右翻）
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t?.tagName === "INPUT" || t?.tagName === "TEXTAREA" || t?.closest?.(".ant-modal")) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const d = dims.current;
      const tall = d.ih * viewR.current.s > d.h;
      const step = (tall ? d.h : d.w) * 0.9;
      const amounts: Record<string, number> = { PageDown: step, PageUp: -step, End: 1e9, Home: -1e9 };
      const amount = amounts[e.key];
      if (!amount) return;
      e.preventDefault();
      if (tall) scrollBy(0, amount);
      else scrollBy(amount, 0);
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [scrollBy]);

  // 画框、拖框、拉边角时，鼠标靠近（或拖出）画面边缘：画面自动往那边滚，越靠外滚得越快
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    let raf = 0;
    let down = false;
    const last = { x: 0, y: 0 };
    const busy = () => !!drawStart.current || !!samStart.current || Konva.DD.isDragging || !!trRef.current?.isTransforming();
    const speed = (d: number) => (d <= 0 ? 0 : Math.min(4 + d * 0.5, 30));
    const tick = () => {
      raf = 0;
      if (!down) return;
      raf = requestAnimationFrame(tick);
      if (!busy()) return;
      const r = el.getBoundingClientRect();
      const dx = speed(last.x - (r.right - EDGE)) - speed(r.left + EDGE - last.x);
      const dy = speed(last.y - (r.bottom - EDGE)) - speed(r.top + EDGE - last.y);
      if ((dx || dy) && scrollBy(dx, dy)) {
        // 画面动了、鼠标没动：补一个鼠标移动事件，让画到一半的框、拖着的框跟上
        stageRef.current?.content.dispatchEvent(
          new MouseEvent("mousemove", { clientX: last.x, clientY: last.y, buttons: 1, bubbles: true }),
        );
      }
    };
    const onDown = (e: MouseEvent) => {
      if (e.button !== 0) return;
      down = true;
      last.x = e.clientX;
      last.y = e.clientY;
      if (!raf) raf = requestAnimationFrame(tick);
    };
    const onMove = (e: MouseEvent) => {
      if (!e.isTrusted) return;
      last.x = e.clientX;
      last.y = e.clientY;
    };
    const onUp = () => {
      down = false;
    };
    el.addEventListener("mousedown", onDown);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      el.removeEventListener("mousedown", onDown);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      cancelAnimationFrame(raf);
    };
  }, [scrollBy]);

  // 按住空格拖动画面
  useEffect(() => {
    const isTyping = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      return t?.tagName === "INPUT" || t?.tagName === "TEXTAREA" || !!t?.closest?.(".ant-modal");
    };
    const down = (e: KeyboardEvent) => {
      if (e.code === "Space" && !isTyping(e)) {
        e.preventDefault();
        setSpaceHeld(true);
      }
    };
    const up = (e: KeyboardEvent) => e.code === "Space" && setSpaceHeld(false);
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
  }, []);

  const clampPt = (pt: { x: number; y: number }) => ({
    x: Math.min(Math.max(pt.x, 0), p.imgW),
    y: Math.min(Math.max(pt.y, 0), p.imgH),
  });

  const pointer = () => stageRef.current?.getRelativePointerPosition() ?? null;

  const finishDraw = useCallback(() => {
    const d = draftRef.current;
    if (!drawStart.current || !d) return;
    drawStart.current = null;
    const r = { x: d.x(), y: d.y(), w: d.width(), h: d.height() };
    d.visible(false);
    d.getLayer()?.batchDraw();
    if (r.w >= MIN_SIZE && r.h >= MIN_SIZE) {
      const box = { x: round(r.x), y: round(r.y), w: round(r.w), h: round(r.h) };
      if (p.tool === "ref") p.onRefBox?.(box);
      else p.onCreate(box);
    }
  }, [p]);

  const finishSam = useCallback(() => {
    const st = samStart.current;
    if (!st) return;
    samStart.current = null;
    const d = draftRef.current;
    const r = d && d.visible() ? { x: d.x(), y: d.y(), w: d.width(), h: d.height() } : null;
    d?.visible(false);
    d?.getLayer()?.batchDraw();
    if (r && r.w >= MIN_SIZE * 2 && r.h >= MIN_SIZE * 2) p.onSamBox?.({ x: round(r.x), y: round(r.y), w: round(r.w), h: round(r.h) });
    else p.onSamClick?.(round(st.x), round(st.y), st.neg);
  }, [p]);

  const finishPoly = useCallback(() => {
    const pts = draftR.current;
    if (pts.length >= 6) p.onCreatePoly(pts.map(round));
    setDraft([]);
    setCursor(null);
  }, [p]);

  const cancelPoly = useCallback(() => {
    setDraft([]);
    setCursor(null);
  }, []);

  // 告诉外层「正在画多边形」，好让它让出 Enter/Esc/退格等快捷键
  useEffect(() => {
    p.onDrawing?.(draft.length > 0);
  }, [draft.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // 画多边形时的键盘：Enter 完成、Esc 取消、退格删最后一个点
  useEffect(() => {
    if (draft.length === 0) return;
    const h = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t?.tagName === "INPUT" || t?.tagName === "TEXTAREA" || t?.closest?.(".ant-modal")) return;
      const k = e.key.toLowerCase();
      if (k === "enter") finishPoly();
      else if (k === "escape") cancelPoly();
      else if (k === "backspace") setDraft((d) => d.slice(0, -2));
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [draft.length, finishPoly, cancelPoly]);

  // 切走多边形工具时丢弃没画完的草稿
  useEffect(() => {
    if (p.tool !== "polygon") cancelPoly();
  }, [p.tool, cancelPoly]);

  // 鼠标在画布外松开也要结束画框和拖动
  useEffect(() => {
    const up = () => {
      if (pan.current) {
        pan.current = null;
        setPanning(false);
      }
      finishDraw();
      finishSam();
    };
    window.addEventListener("mouseup", up);
    return () => window.removeEventListener("mouseup", up);
  }, [finishDraw, finishSam]);

  const onMouseDown = (e: Konva.KonvaEventObject<MouseEvent>) => {
    const evt = e.evt;
    if (evt.button === 1 || evt.button === 2 || spaceHeld) {
      evt.preventDefault();
      pan.current = { cx: evt.clientX, cy: evt.clientY, vx: view.x, vy: view.y };
      setPanning(true);
      return;
    }
    if (evt.button !== 0) return;
    // 放置关键点优先于其他工具
    if (p.placing && p.onPlaceKpt) {
      const pt = pointer();
      if (!pt) return;
      const c = clampPt(pt);
      p.onPlaceKpt(round(c.x), round(c.y), evt.shiftKey);
      return;
    }
    if (p.tool === "rect" || p.tool === "ref") {
      // 按在选中框的调整手柄上：交给手柄去拉，不画新框
      if (trRef.current && e.target.getParent() === trRef.current) return;
      const pt = pointer();
      const d = draftRef.current;
      if (!pt || !d) return;
      // 在别处按下就是要画新框：先取消选中（框外点一下取消后，也能在刚画的大框里面再画小框）
      if (p.selected) p.onSelect(null);
      const c = clampPt(pt);
      drawStart.current = c;
      d.setAttrs({ x: c.x, y: c.y, width: 0, height: 0, visible: true });
      return;
    }
    if (p.tool === "sam") {
      const pt = pointer();
      if (!pt) return;
      const c = clampPt(pt);
      samStart.current = { ...c, neg: evt.shiftKey };
      draftRef.current?.setAttrs({ x: c.x, y: c.y, width: 0, height: 0, visible: false });
      return;
    }
    if (p.tool === "polygon") {
      const pt = pointer();
      if (!pt) return;
      const c = clampPt(pt);
      const d = draftR.current;
      // 点回起点附近就闭合（至少 3 个点）
      if (d.length >= 6 && Math.hypot(d[0] - c.x, d[1] - c.y) < 8 / view.s) {
        finishPoly();
        return;
      }
      // 双击闭合：第一下已经落了点，第二下不再落（不然多出一个重合的点）；
      // 点在上一个点上（手抖连点）也不重复落
      if (evt.detail >= 2) return;
      if (d.length >= 2 && Math.hypot(d[d.length - 2] - c.x, d[d.length - 1] - c.y) < 3 / view.s) return;
      setDraft([...d, c.x, c.y]);
      return;
    }
    // 选择工具：点空白处取消选中
    if (e.target === e.target.getStage() || e.target.name() === "bg") p.onSelect(null);
  };

  const onMouseMove = (e: Konva.KonvaEventObject<MouseEvent>) => {
    if (pan.current) {
      const { cx, cy, vx, vy } = pan.current;
      setView((v) => ({ ...v, x: vx + e.evt.clientX - cx, y: vy + e.evt.clientY - cy }));
      return;
    }
    const pt = pointer();
    if (!pt) return;
    if ((p.tool === "rect" || p.tool === "ref" || p.placing) && hLine.current && vLine.current) {
      const c = clampPt(pt);
      hLine.current.setAttrs({ points: [0, c.y, p.imgW, c.y], visible: true });
      vLine.current.setAttrs({ points: [c.x, 0, c.x, p.imgH], visible: true });
    }
    if (drawStart.current && draftRef.current) {
      const c = clampPt(pt);
      const s = drawStart.current;
      draftRef.current.setAttrs({
        x: Math.min(s.x, c.x),
        y: Math.min(s.y, c.y),
        width: Math.abs(c.x - s.x),
        height: Math.abs(c.y - s.y),
      });
    }
    if (samStart.current && draftRef.current) {
      const c = clampPt(pt);
      const s = samStart.current;
      // 屏幕上拖动超过 4 像素才算框选
      const far = Math.hypot(c.x - s.x, c.y - s.y) * view.s > 4;
      draftRef.current.setAttrs({
        x: Math.min(s.x, c.x),
        y: Math.min(s.y, c.y),
        width: Math.abs(c.x - s.x),
        height: Math.abs(c.y - s.y),
        visible: far,
      });
    }
    if (p.tool === "polygon" && draftR.current.length) {
      setCursor(clampPt(pt));
    }
    hLine.current?.getLayer()?.batchDraw();
  };

  const onMouseLeave = () => {
    hLine.current?.visible(false);
    vLine.current?.visible(false);
    hLine.current?.getLayer()?.batchDraw();
  };

  // 滚轮上下滚动、Shift+滚轮左右滚动、Ctrl+滚轮缩放（触控板双指捏合也是 Ctrl+滚轮，双指滑动是滚动）
  const onWheel = (e: Konva.KonvaEventObject<WheelEvent>) => {
    const ev = e.evt;
    ev.preventDefault();
    const unit = ev.deltaMode === 1 ? 40 : ev.deltaMode === 2 ? size.h : 1;
    if (ev.ctrlKey || ev.metaKey) {
      const pos = stageRef.current?.getPointerPosition();
      if (!pos) return;
      const v = viewR.current;
      const dy = ev.deltaY * unit;
      // 鼠标滚轮一格固定放大缩小 15%；触控板捏合的量小，按量连续缩放
      const f = Math.abs(dy) >= 50 ? (dy > 0 ? 1 / 1.15 : 1.15) : Math.exp(-dy * 0.01);
      const s = Math.min(Math.max(v.s * f, 0.02), 60);
      const mx = (pos.x - v.x) / v.s;
      const my = (pos.y - v.y) / v.s;
      const nv = { s, x: pos.x - mx * s, y: pos.y - my * s };
      viewR.current = nv;
      setView(nv);
      return;
    }
    let dx = ev.deltaX * unit;
    let dy = ev.deltaY * unit;
    if (ev.shiftKey && !dx) {
      dx = dy;
      dy = 0;
    }
    if (scrollBy(dx, dy)) {
      // 正在画框时滚动：草稿框和十字线跟着更新
      stageRef.current?.content.dispatchEvent(
        new MouseEvent("mousemove", { clientX: ev.clientX, clientY: ev.clientY, buttons: ev.buttons, bubbles: true }),
      );
    }
  };

  // 画框工具下，选中的框（一般是刚画好的）也挂上手柄，拉边角改大小；正在点关键点时不行
  const rectEdit = p.tool === "rect" && !p.placing;

  // 选中的「框」挂上调整手柄（多边形用顶点圆点编辑，不挂 Transformer）
  useEffect(() => {
    const tr = trRef.current;
    if (!tr) return;
    const isBox = p.selected != null && p.boxes.some((b) => b.key === p.selected);
    const node = isBox && (p.tool === "select" || rectEdit) ? stageRef.current?.findOne(`#${p.selected}`) : null;
    tr.nodes(node ? [node] : []);
    tr.getLayer()?.batchDraw();
    // 选中变了：框上留下的「移动」光标还原
    if (!node) {
      const ct = stageRef.current?.container();
      if (ct) ct.style.cursor = "";
    }
  }, [p.selected, p.tool, p.boxes, rectEdit]);

  useEffect(() => {
    if (p.tool !== "rect" && p.tool !== "ref" && !p.placing) onMouseLeave();
  }, [p.tool, p.placing]); // eslint-disable-line react-hooks/exhaustive-deps

  const s = view.s;
  // 图比画面高（宽）时显示滚动条
  const showV = size.h > 0 && p.imgH * s > size.h;
  const showH = size.w > 0 && p.imgW * s > size.w;
  const fontSize = 12 / s;
  // 大框先画，小框在上面，方便点中
  const ordered = [...p.boxes].sort((a, b) => b.w * b.h - a.w * a.h);
  const cssCursor = panning
    ? "grabbing"
    : spaceHeld
      ? "grab"
      : p.placing || p.tool === "rect" || p.tool === "polygon" || p.tool === "sam" || p.tool === "ref"
        ? "crosshair"
        : "default";
  const vertexIdx = (pts: number[]) => pts.map((_, i) => i).filter((i) => i % 2 === 0);
  // 用 getAttribute 比较：img.src 读出来是完整地址，协作网页传进来的是相对地址
  const imgReady = img && img.getAttribute("src") === p.src;

  return (
    <div ref={wrap} style={{ position: "absolute", inset: 0, cursor: cssCursor }} onContextMenu={(e) => e.preventDefault()}>
      {size.w > 0 && (
        <Stage
          ref={stageRef}
          width={size.w}
          height={size.h}
          x={view.x}
          y={view.y}
          scaleX={s}
          scaleY={s}
          onMouseDown={onMouseDown}
          onMouseMove={onMouseMove}
          onMouseLeave={onMouseLeave}
          onDblClick={() => p.tool === "polygon" && finishPoly()}
          onWheel={onWheel}
        >
          <Layer>
            {imgReady ? (
              <KImage name="bg" image={img!} width={p.imgW} height={p.imgH} />
            ) : (
              <Rect name="bg" width={p.imgW} height={p.imgH} fill="#0e1013" />
            )}
            {ordered.map((b) => {
              const c = p.colorOf(b.labelId);
              const sel = b.key === p.selected;
              // 选择工具下所有框都能点选、拖动。画框工具下框本身不响应：在框里按下照常画新框（密集、套着的目标好画），
              // 刚画好的框只能拉边角的手柄改大小
              const editable = p.tool === "select" && !spaceHeld;
              return (
                <Rect
                  key={b.key}
                  id={b.key}
                  x={b.x}
                  y={b.y}
                  width={b.w}
                  height={b.h}
                  stroke={c}
                  strokeWidth={sel ? 2.5 : 1.5}
                  strokeScaleEnabled={false}
                  fill={rgba(c, sel ? 0.22 : 0.08)}
                  dash={b.source === "manual" ? undefined : [6, 3]}
                  listening={editable}
                  draggable={editable}
                  onMouseDown={(e) => {
                    if (e.evt.button !== 0) return;
                    e.cancelBubble = true;
                    p.onSelect(b.key);
                  }}
                  onMouseEnter={(e) => {
                    // 画框工具下鼠标移到选中框上显示「移动」，免得以为还在画框
                    const ct = p.tool === "rect" ? e.target.getStage()?.container() : null;
                    if (ct) ct.style.cursor = "move";
                  }}
                  onMouseLeave={(e) => {
                    const ct = p.tool === "rect" ? e.target.getStage()?.container() : null;
                    if (ct) ct.style.cursor = "";
                  }}
                  onDragMove={(e) => {
                    const n = e.target;
                    n.x(Math.min(Math.max(n.x(), 0), p.imgW - b.w));
                    n.y(Math.min(Math.max(n.y(), 0), p.imgH - b.h));
                  }}
                  onDragEnd={(e) => p.onUpdate(b.key, { x: round(e.target.x()), y: round(e.target.y()), w: b.w, h: b.h })}
                  onTransformEnd={(e) => {
                    const n = e.target;
                    let x = Math.max(n.x(), 0);
                    let y = Math.max(n.y(), 0);
                    let w = n.width() * n.scaleX();
                    let h = n.height() * n.scaleY();
                    n.scaleX(1);
                    n.scaleY(1);
                    w = Math.min(w, p.imgW - x);
                    h = Math.min(h, p.imgH - y);
                    x = round(x);
                    y = round(y);
                    p.onUpdate(b.key, { x, y, w: round(Math.max(w, MIN_SIZE)), h: round(Math.max(h, MIN_SIZE)) });
                  }}
                />
              );
            })}
            {p.polys.map((pl) => {
              const c = p.colorOf(pl.labelId);
              const sel = pl.key === p.selected;
              const editable = p.tool === "select" && !spaceHeld;
              return (
                <Line
                  key={pl.key}
                  id={pl.key}
                  points={pl.points}
                  closed
                  stroke={c}
                  strokeWidth={sel ? 2.5 : 1.5}
                  strokeScaleEnabled={false}
                  fill={rgba(c, sel ? 0.22 : 0.08)}
                  dash={pl.source === "manual" ? undefined : [6, 3]}
                  listening={editable}
                  draggable={editable && sel}
                  onMouseDown={(e) => {
                    if (e.evt.button !== 0) return;
                    e.cancelBubble = true;
                    p.onSelect(pl.key);
                  }}
                  onDragEnd={(e) => {
                    const n = e.target;
                    const dx = n.x();
                    const dy = n.y();
                    n.position({ x: 0, y: 0 });
                    const moved = pl.points.map((v, i) =>
                      i % 2 === 0 ? Math.min(Math.max(v + dx, 0), p.imgW) : Math.min(Math.max(v + dy, 0), p.imgH),
                    );
                    p.onUpdatePoly(pl.key, moved.map(round));
                  }}
                />
              );
            })}
            {p.tool === "select" &&
              !spaceHeld &&
              (() => {
                const pl = p.polys.find((x) => x.key === p.selected);
                if (!pl) return null;
                const c = p.colorOf(pl.labelId);
                return vertexIdx(pl.points).map((i) => (
                  <Circle
                    key={`v${pl.key}_${i}`}
                    x={pl.points[i]}
                    y={pl.points[i + 1]}
                    radius={5 / s}
                    fill="#fff"
                    stroke={c}
                    strokeWidth={2 / s}
                    draggable
                    onDragMove={(e) => {
                      const n = e.target;
                      n.x(Math.min(Math.max(n.x(), 0), p.imgW));
                      n.y(Math.min(Math.max(n.y(), 0), p.imgH));
                    }}
                    onDragEnd={(e) => {
                      const n = e.target;
                      const pts = pl.points.slice();
                      pts[i] = round(n.x());
                      pts[i + 1] = round(n.y());
                      p.onUpdatePoly(pl.key, pts);
                    }}
                  />
                ));
              })()}
            {(p.kpts ?? []).map((ks) => {
              const c = p.colorOf(ks.labelId);
              const sel = ks.key === p.selected;
              const pts = ks.kpts;
              const n = Math.floor(pts.length / 3);
              const vis = (i: number) => i < n && pts[i * 3 + 2] > 0;
              // 选中的目标在「选择」工具下可以拖点微调；放置关键点时不响应拖动
              const editable = sel && p.tool === "select" && !spaceHeld && !p.placing;
              return (
                <Group key={`k${ks.key}`}>
                  {(p.skeleton ?? [])
                    .filter(([a, b]) => vis(a) && vis(b))
                    .map(([a, b], i) => (
                      <Line
                        key={`s${i}`}
                        points={[pts[a * 3], pts[a * 3 + 1], pts[b * 3], pts[b * 3 + 1]]}
                        stroke={c}
                        strokeWidth={sel ? 2.5 : 1.5}
                        strokeScaleEnabled={false}
                        opacity={0.9}
                        listening={false}
                      />
                    ))}
                  {Array.from({ length: n }, (_, i) => i)
                    .filter(vis)
                    .map((i) => {
                      // 可见：实心；被遮挡：空心
                      const occluded = pts[i * 3 + 2] === 1;
                      return (
                        <Circle
                          key={`p${i}`}
                          x={pts[i * 3]}
                          y={pts[i * 3 + 1]}
                          radius={(sel ? 5 : 3.5) / s}
                          fill={occluded ? "#ffffff" : c}
                          stroke={occluded ? c : "#ffffff"}
                          strokeWidth={1.5 / s}
                          listening={editable}
                          draggable={editable}
                          onDragMove={(e) => {
                            const t = e.target;
                            t.x(Math.min(Math.max(t.x(), 0), p.imgW));
                            t.y(Math.min(Math.max(t.y(), 0), p.imgH));
                          }}
                          onDragEnd={(e) => p.onMoveKpt?.(ks.key, i, round(e.target.x()), round(e.target.y()))}
                        />
                      );
                    })}
                </Group>
              );
            })}
            {p.showNames &&
              p.polys.map((pl) => {
                const c = p.colorOf(pl.labelId);
                const xs = pl.points.filter((_, i) => i % 2 === 0);
                const ys = pl.points.filter((_, i) => i % 2 === 1);
                const x = Math.min(...xs);
                const y = Math.min(...ys);
                const inside = y < fontSize * 1.6;
                const text = p.nameOf(pl.labelId) + (pl.score != null ? ` ${pl.score.toFixed(2)}` : "");
                return (
                  <KLabel key={`t${pl.key}`} x={x} y={inside ? y : y - fontSize * 1.5} listening={false}>
                    <Tag fill={c} opacity={0.9} />
                    <Text text={text} fontSize={fontSize} padding={fontSize * 0.2} fill="#fff" />
                  </KLabel>
                );
              })}
            {p.showNames &&
              p.boxes.map((b) => {
                const c = p.colorOf(b.labelId);
                const inside = b.y < fontSize * 1.6;
                const text = p.nameOf(b.labelId) + (b.score != null ? ` ${b.score.toFixed(2)}` : "");
                return (
                  <KLabel key={`t${b.key}`} x={b.x} y={inside ? b.y : b.y - fontSize * 1.5} listening={false}>
                    <Tag fill={c} opacity={0.9} />
                    <Text text={text} fontSize={fontSize} padding={fontSize * 0.2} fill="#fff" />
                  </KLabel>
                );
              })}
            <Transformer
              ref={trRef}
              rotateEnabled={false}
              flipEnabled={false}
              keepRatio={false}
              ignoreStroke
              anchorSize={8}
              anchorStroke="#3d8bfd"
              anchorFill="#fff"
              borderStroke="#ffffff"
              borderDash={[4, 3]}
              boundBoxFunc={(oldB, newB) => {
                // 手柄坐标是屏幕坐标，换算回原图范围检查
                const x0 = view.x - 0.5;
                const y0 = view.y - 0.5;
                const x1 = view.x + p.imgW * s + 0.5;
                const y1 = view.y + p.imgH * s + 0.5;
                if (newB.width < MIN_SIZE * s || newB.height < MIN_SIZE * s) return oldB;
                if (newB.x < x0 || newB.y < y0 || newB.x + newB.width > x1 || newB.y + newB.height > y1) return oldB;
                return newB;
              }}
            />
          </Layer>
          <Layer listening={false}>
            {p.marks?.map((m, i) => (
              <Group key={i}>
                <Rect
                  x={m.bbox[0] - 3 / s}
                  y={m.bbox[1] - 3 / s}
                  width={m.bbox[2] + 6 / s}
                  height={m.bbox[3] + 6 / s}
                  stroke={m.color}
                  strokeWidth={2.5}
                  strokeScaleEnabled={false}
                  dash={[8, 5]}
                />
                <KLabel x={m.bbox[0] - 3 / s} y={m.bbox[1] + m.bbox[3] + 5 / s}>
                  <Tag fill={m.color} />
                  <Text text={m.text} fontSize={fontSize} padding={fontSize * 0.25} fill={m.fg ?? "#fff"} />
                </KLabel>
              </Group>
            ))}
            <Rect
              ref={draftRef}
              visible={false}
              stroke={p.drawColor}
              strokeWidth={2}
              strokeScaleEnabled={false}
              fill={rgba(p.drawColor, 0.15)}
            />
            <Line ref={hLine} visible={false} stroke="rgba(255,255,255,.55)" strokeWidth={1} strokeScaleEnabled={false} dash={[4, 4]} />
            <Line ref={vLine} visible={false} stroke="rgba(255,255,255,.55)" strokeWidth={1} strokeScaleEnabled={false} dash={[4, 4]} />
            {p.tool === "sam" && p.sam && (
              <>
                {p.sam.preview && p.sam.preview.length >= 6 && (
                  <Line
                    points={p.sam.preview}
                    closed
                    stroke={p.drawColor}
                    strokeWidth={2}
                    strokeScaleEnabled={false}
                    dash={[6, 3]}
                    fill={rgba(p.drawColor, 0.28)}
                    listening={false}
                  />
                )}
                {p.sam.box && (
                  <Rect
                    x={p.sam.box.x}
                    y={p.sam.box.y}
                    width={p.sam.box.w}
                    height={p.sam.box.h}
                    stroke="#ffffff"
                    strokeWidth={1.5}
                    strokeScaleEnabled={false}
                    dash={[4, 4]}
                    listening={false}
                  />
                )}
                {p.sam.points.map(([x, y, pos], i) => (
                  <Circle
                    key={`sp${i}`}
                    x={x}
                    y={y}
                    radius={6 / s}
                    fill={pos ? "#2fb67c" : "#e5534b"}
                    stroke="#ffffff"
                    strokeWidth={2 / s}
                    listening={false}
                  />
                ))}
              </>
            )}
            {draft.length > 0 && (
              <>
                {draft.length >= 6 && (
                  <Line points={draft} closed listening={false} stroke={p.drawColor} strokeWidth={1.5} strokeScaleEnabled={false} fill={rgba(p.drawColor, 0.12)} />
                )}
                <Line
                  points={cursor ? [...draft, cursor.x, cursor.y] : draft}
                  stroke={p.drawColor}
                  strokeWidth={2}
                  strokeScaleEnabled={false}
                  dash={[4, 4]}
                  listening={false}
                />
                {vertexIdx(draft).map((i) => (
                  <Circle
                    key={`d${i}`}
                    x={draft[i]}
                    y={draft[i + 1]}
                    radius={(i === 0 ? 6 : 4) / s}
                    fill={i === 0 ? p.drawColor : "#fff"}
                    stroke={p.drawColor}
                    strokeWidth={1.5 / s}
                    listening={false}
                  />
                ))}
              </>
            )}
          </Layer>
        </Stage>
      )}
      {showV && (
        <ScrollBar
          vertical
          vp={size.h}
          length={size.h - 4 - (showH ? 12 : 0)}
          content={p.imgH * s}
          pos={view.y}
          onPos={(np) => scrollBy(0, viewR.current.y - np)}
        />
      )}
      {showH && (
        <ScrollBar
          vertical={false}
          vp={size.w}
          length={size.w - 4 - (showV ? 12 : 0)}
          content={p.imgW * s}
          pos={view.x}
          onPos={(np) => scrollBy(viewR.current.x - np, 0)}
        />
      )}
      {p.badge && (
        <div className="canvas-badge" style={{ background: p.badge.color }}>
          {p.badge.text}
        </div>
      )}
    </div>
  );
}
