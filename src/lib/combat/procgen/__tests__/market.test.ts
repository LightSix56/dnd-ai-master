import { describe, it, expect } from "vitest";
import { generateProcgenMap, layoutForUrl } from "../index";
import { generateMarketLayout } from "../gen-market";
import { classifyLayout } from "../classify";
import { pathDistances } from "../zones";
import { resolveProcgenBiome } from "../biomes";

const SEEDS = Array.from({ length: 80 }, (_, i) => i + 1);

describe("городской рынок", () => {
  it("название места «рынок» даёт биом market", () => {
    for (const name of ["market", "city market", "Рынок", "базар", "рыночная площадь", "ярмарка", "торговая площадь", "торговые ряды"]) {
      expect(resolveProcgenBiome(name), name).toBe("market");
    }
    expect(resolveProcgenBiome("особняк торговца")).toBe("dungeon");
    expect(resolveProcgenBiome("зал торговцев")).toBe("dungeon");
    expect(resolveProcgenBiome("лавка торговца")).not.toBe("market");
    expect(resolveProcgenBiome("city_street")).toBe("urban");
    expect(resolveProcgenBiome("fairy forest")).toBe("forest");
  });

  it("детерминирован по зерну и различается между зёрнами", () => {
    const sig = (seed: number) => JSON.stringify(generateMarketLayout(seed).decor);
    expect(sig(7)).toBe(sig(7));
    expect(new Set(SEEDS.map(sig)).size).toBeGreaterThan(60);
  });

  it("прилавки стоят рядами: клетки целые, не пересекаются, в ряду не меньше трёх", () => {
    for (const seed of SEEDS) {
      const stalls = generateMarketLayout(seed).decor.filter((d) => d.kind === "stall");
      expect(stalls.length, `seed ${seed}`).toBeGreaterThanOrEqual(8);
      const used = new Set<string>();
      for (const s of stalls) {
        expect(Number.isInteger(s.x) && Number.isInteger(s.y), `seed ${seed} целые клетки`).toBe(true);
        for (let y = s.y; y < s.y + s.h!; y++) {
          for (let x = s.x; x < s.x + s.w!; x++) {
            expect(used.has(`${x},${y}`), `seed ${seed} пересечение`).toBe(false);
            used.add(`${x},${y}`);
          }
        }
      }
      const byRow = new Map<number, number>();
      for (const s of stalls.filter((d) => d.h === 1 && d.w! >= 2)) byRow.set(s.y, (byRow.get(s.y) ?? 0) + 1);
      expect(byRow.size, `seed ${seed} рядов`).toBeGreaterThanOrEqual(2);
      for (const [y, n] of byRow) expect(n, `seed ${seed} ряд y=${y}`).toBeGreaterThanOrEqual(3);
    }
  });

  it("вариантов композиции два: ряды и кольцо вокруг фонтана", () => {
    const kinds = new Set(SEEDS.map((seed) => (generateMarketLayout(seed).decor.some((d) => d.kind === "stall" && d.h! > 1) ? "ring" : "rows")));
    expect(kinds).toEqual(new Set(["rows", "ring"]));
  });

  it("проходимость: вся не занятая стеной и фонтаном земля связна с партией, враги далеко", () => {
    for (const seed of SEEDS) {
      const map = generateProcgenMap("market", seed);
      const layout = layoutForUrl(map.backgroundUrl!)!;
      expect(map.backgroundUrl).toContain("&v=2");
      const cells = classifyLayout(layout);
      const party = map.spawnZones.find((z) => z.name === "party")!.cells;
      const reach = pathDistances(cells, party);
      for (let y = 0; y < cells.length; y++) {
        for (let x = 0; x < cells[0].length; x++) {
          if (cells[y][x] === "wall" || cells[y][x] === "obstacle") continue;
          expect(reach.has(`${x},${y}`), `seed ${seed} клетка ${x},${y} отрезана`).toBe(true);
        }
      }
      const enemies = map.spawnZones.filter((z) => z.name.startsWith("enemy")).flatMap((z) => z.cells);
      expect(Math.min(...enemies.map((c) => reach.get(`${c.x},${c.y}`)!)), `seed ${seed}`).toBeGreaterThanOrEqual(8);
    }
  }, 60000);
});
