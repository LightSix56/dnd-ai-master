// Городской рынок: по краям карты — ряд домов, в середине — прилавки рядами с проходами,
// площадь с фонтаном или кольцо прилавков вокруг фонтана. Партия входит с одного конца
// улицы, враги — с другого. Прилавки — укрытие (клетка проходима), фонтан — препятствие.

import { createRng, type Rng } from "./rng";
import { Field, SUB } from "./field";
import type { Area, Decor, ProcgenLayout } from "./layout";

const W = 24;
const H = 16;

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Улицы у боковых краёв карты: на них ничего не ставится */
const ENTRY_LEFT = 4;
const ENTRY_RIGHT = W - 4;

/** Ряд домов вдоль верхнего или нижнего края; между домами иногда — проход в 1–2 клетки */
function buildingRow(rng: Rng, y: number, depth: number): Rect[] {
  const out: Rect[] = [];
  let x = 0;
  while (x < W) {
    let w = rng.int(3, 6);
    if (W - x - w < 3) w = W - x;
    out.push({ x, y, w, h: depth });
    x += w;
    if (x < W - 3 && rng.next() < 0.4) x += rng.int(1, 2);
  }
  return out;
}

const key = (x: number, y: number) => `${x},${y}`;

export function generateMarketLayout(seed: number): ProcgenLayout {
  const rng = createRng((seed ^ 0x3a7e0003) >>> 0);
  const solid = Array.from({ length: H }, () => Array<boolean>(W).fill(false));

  // ---- дома по краям ----
  const topDepth = rng.int(2, 3);
  const bottomDepth = rng.next() < 0.8 ? rng.int(2, 3) : 0;
  const houses: Rect[] = [...buildingRow(rng, 0, topDepth)];
  if (bottomDepth > 0) houses.push(...buildingRow(rng, H - bottomDepth, bottomDepth));
  for (const b of houses) for (let y = b.y; y < b.y + b.h; y++) for (let x = b.x; x < b.x + b.w; x++) solid[y][x] = true;

  // Свободная полоса между домами, включительно
  const freeTop = topDepth;
  const freeBottom = H - bottomDepth - 1;
  const free = freeBottom - freeTop + 1;

  const decor: Decor[] = [];
  const taken = new Set<string>();
  const canPlace = (x: number, y: number, w: number, h: number, margin = 0) => {
    for (let yy = y - margin; yy < y + h + margin; yy++) {
      for (let xx = x - margin; xx < x + w + margin; xx++) {
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) {
          if (margin === 0) return false;
          continue;
        }
        if (solid[yy][xx] || taken.has(key(xx, yy))) return false;
      }
    }
    return true;
  };
  const occupy = (x: number, y: number, w: number, h: number) => {
    for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) taken.add(key(xx, yy));
  };
  const stalls: Rect[] = [];
  const addStall = (x: number, y: number, w: number, h: number) => {
    if (!canPlace(x, y, w, h)) return;
    occupy(x, y, w, h);
    decor.push({ kind: "stall", x, y, r: 0.45, w, h, tone: rng.int(0, 5) });
    stalls.push({ x, y, w, h });
  };
  const fountain = (x: number, y: number) => {
    if (!canPlace(x, y, 2, 2)) return;
    occupy(x, y, 2, 2);
    decor.push({ kind: "fountain", x, y, r: 0.9, w: 2, h: 2 });
  };
  const goods = (x: number, y: number) => {
    if (x < ENTRY_LEFT || x >= ENTRY_RIGHT || !canPlace(x, y, 1, 1)) return false;
    occupy(x, y, 1, 1);
    decor.push({ kind: rng.next() < 0.5 ? "crate" : "barrel", x: x + 0.5, y: y + 0.5, r: 0.35 });
    return true;
  };

  const layoutKind = rng.next() < 0.7 ? "rows" : "ring";

  if (layoutKind === "rows") {
    // Ряды через всю площадь: между рядами проход в 2 клетки, у домов — проход вдоль фасадов
    const maxRows = Math.floor((free - 3) / 3) + 1;
    const rowCount = Math.max(2, Math.min(4, maxRows - (rng.next() < 0.4 ? 1 : 0)));
    const spacing = 3;
    const span = (rowCount - 1) * spacing + 1;
    const y0 = freeTop + Math.floor((free - span) / 2);
    const startX = ENTRY_LEFT + rng.int(0, 1);
    const endX = ENTRY_RIGHT - 1 - rng.int(0, 1);
    // Площадь с фонтаном: в этих столбцах прилавков нет, получается поперечный проход
    let hasPlaza = rng.next() < 0.6;
    const plazaW = 4;
    const plazaX = 12 - plazaW / 2 + rng.int(-1, 1);
    const planRows = (): Rect[] => {
      const plan: Rect[] = [];
      for (let r = 0; r < rowCount; r++) {
        const y = y0 + r * spacing;
        let x = startX + (r % 2 === 1 ? rng.int(0, 1) : 0);
        while (x <= endX) {
          // Группа из 2–3 прилавков подряд, затем проход в клетку
          for (let g = rng.int(2, 3); g > 0 && x <= endX; g--) {
            const len = rng.pick([2, 2, 3]);
            if (x + len - 1 > endX) {
              x = endX + 1;
              break;
            }
            if (hasPlaza && x < plazaX + plazaW && x + len > plazaX) {
              x = plazaX + plazaW;
              break;
            }
            plan.push({ x, y, w: len, h: 1 });
            x += len;
          }
          x += rng.next() < 0.15 ? 2 : 1;
        }
      }
      return plan;
    };
    // В каждом ряду должно быть не меньше четырёх прилавков, иначе это не ряд
    let plan = planRows();
    const thin = (p: Rect[]) => Array.from({ length: rowCount }, (_, r) => p.filter((s) => s.y === y0 + r * spacing).length).some((n) => n < 4);
    for (let attempt = 0; attempt < 8 && thin(plan); attempt++) {
      if (attempt > 3) hasPlaza = false;
      plan = planRows();
    }
    if (hasPlaza) fountain(plazaX + 1, y0 + Math.floor((rowCount - 1) / 2) * spacing + 1);
    for (const st of plan) addStall(st.x, st.y, st.w, st.h);
    // Ящики и бочки у прилавков: у крайних рядов — за спиной торговца
    for (const s of [...stalls]) {
      if (rng.next() > 0.3) continue;
      const row = Math.round((s.y - y0) / spacing);
      const dy = row === 0 ? -1 : row === rowCount - 1 ? 1 : rng.next() < 0.5 ? -1 : 1;
      goods(s.x + rng.int(0, s.w - 1), s.y + dy);
    }
  } else {
    // Кольцо прилавков вокруг фонтана; в середине каждой стороны — вход в 2 клетки
    const width = rng.int(12, 14);
    const height = Math.min(rng.int(7, 9), free - 3);
    const x0 = Math.floor((W - width) / 2) + rng.int(-1, 1);
    const y0 = freeTop + Math.floor((free - height) / 2);
    const x1 = x0 + width - 1;
    const y1 = y0 + height - 1;
    const midX = Math.floor((x0 + x1) / 2);
    const midY = Math.floor((y0 + y1) / 2);
    // Сторона кольца — два отрезка по обе стороны от входа, каждый забит прилавками подряд
    const fill = (from: number, to: number, put: (at: number, len: number) => void) => {
      for (let at = from; at <= to; ) {
        const len = Math.min(rng.pick([2, 3]), to - at + 1);
        put(at, len);
        at += len;
      }
    };
    for (const y of [y0, y1]) {
      fill(x0, midX - 2, (at, len) => addStall(at, y, len, 1));
      fill(midX + 1, x1, (at, len) => addStall(at, y, len, 1));
    }
    for (const x of [x0, x1]) {
      fill(y0 + 1, midY - 2, (at, len) => addStall(x, at, 1, len));
      fill(midY + 1, y1 - 1, (at, len) => addStall(x, at, 1, len));
    }
    fountain(midX - 1, midY - 1);
    // Внутри кольца — несколько ящиков у фонтана
    for (let i = rng.int(1, 3); i > 0; i--) goods(rng.int(x0 + 2, x1 - 2), rng.int(y0 + 2, y1 - 2));
  }

  // Тележки на проходах и ящики у домов
  for (let attempt = 0, carts = rng.int(1, 2); attempt < 60 && carts > 0; attempt++) {
    const x = rng.int(ENTRY_LEFT + 1, ENTRY_RIGHT - 3);
    const y = rng.int(freeTop, freeBottom);
    // Рядом с прилавками тележка не стоит, чтобы не закрывать проходы
    if (!canPlace(x, y, 2, 1, 1)) continue;
    occupy(x, y, 2, 1);
    decor.push({ kind: "cart", x, y, r: 0.45, w: 2, h: 1 });
    carts--;
  }
  for (let attempt = 0, n = rng.int(3, 6); attempt < 40 && n > 0; attempt++) {
    const edge = rng.next() < 0.5 || bottomDepth === 0 ? freeTop : freeBottom;
    if (goods(rng.int(ENTRY_LEFT, ENTRY_RIGHT - 1), edge)) n--;
  }

  // ---- отражения: рынок не всегда «входом слева» ----
  const flipX = rng.next() < 0.5;
  const flipY = rng.next() < 0.5;
  const fx = (x: number, w = 0) => (flipX ? W - x - w : x);
  const fy = (y: number, h = 0) => (flipY ? H - y - h : y);
  const placed = decor.map((d): Decor => {
    const rect = d.w !== undefined && d.h !== undefined;
    return rect ? { ...d, x: fx(d.x, d.w), y: fy(d.y, d.h) } : { ...d, x: fx(d.x), y: fy(d.y) };
  });
  const structures = houses.map((b) => ({ x: fx(b.x, b.w), y: fy(b.y, b.h), w: b.w, h: b.h }));

  const ground = new Field(W * SUB, H * SUB);
  const isSolid = (x: number, y: number) => solid[flipY ? H - 1 - y : y][flipX ? W - 1 - x : x];
  for (let y = 0; y < ground.h; y++) {
    for (let x = 0; x < ground.w; x++) if (!isSolid(Math.floor(x / SUB), Math.floor(y / SUB))) ground.set(x, y, 1);
  }

  const midRow = (freeTop + freeBottom + 1) / 2;
  const areas: Area[] = [
    { cx: fx(2), cy: fy(midRow), rx: 2, ry: 3 },
    { cx: fx(W - 2), cy: fy(midRow), rx: 2, ry: 3 },
  ];
  const flankAreas: Area[] = [
    { cx: 12, cy: fy(freeTop + 0.5), rx: 4.5, ry: 1.2 },
    ...(bottomDepth > 0 ? [{ cx: 12, cy: fy(freeBottom + 0.5), rx: 4.5, ry: 1.2 }] : []),
  ];

  return {
    biome: "market",
    seed,
    width: W,
    height: H,
    ground,
    liquid: new Field(W * SUB, H * SUB),
    decor: placed,
    areas,
    flankAreas,
    paths: [],
    structures,
  };
}
