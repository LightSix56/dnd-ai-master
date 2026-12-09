import { rollDice } from "@/lib/dnd/dice";
import { askReaction } from "../reactions";
import { distanceFt } from "../grid";
import {
  canAct,
  checkReach,
  effectiveSpeed,
  hasCondition,
  hasNoReactions,
  remainingMovement,
  resolveAttack,
} from "../rules";
import {
  cellCost,
  coversCell,
  determineFacingTowards,
  findOpportunityExits,
  findPath,
  isCellBlocked,
  isLavaTerrain,
  isWaterTerrain,
} from "../movement";
import { cantripDiceMultiplier } from "../library-data";
import { classHooks } from "../class-hooks";
import { modOpportunityDisadvantage, modReachBonus } from "../feature-mods";
import { isHostile, type Cell, type Combatant } from "../types";
import { assertTurn, CombatState, EngineError } from "./state";
import { rollEffectSave } from "./primitives";
import { applyEffect, dealDamage } from "./damage";
import type { AttackOutcome } from "./attack";

// ============ ДВИЖЕНИЕ ============

export interface MoveOutcome {
  path: Cell[];
  costFt: number;
  remainingFt: number;
  opportunityAttacks: AttackOutcome[];
}

export function moveCombatant(
  state: CombatState,
  combatantId: string,
  target: Cell,
  opts: { skipTurnCheck?: boolean; avoidHazards?: boolean; freeMove?: boolean; budgetFt?: number } = {}
): MoveOutcome {
  if (!opts.skipTurnCheck) assertTurn(state, combatantId);

  const mover = state.require(combatantId);
  if (!canAct(mover) && effectiveSpeed(mover) <= 0) {
    throw new EngineError(`${mover.name} не может двигаться`);
  }

  const budget = opts.budgetFt ?? remainingMovement(mover);
  // Бот не идёт через лаву, если сам в ней не стоит
  const avoid =
    opts.avoidHazards && !isLavaTerrain(mover, state.mapElements)
      ? (cell: Cell) => isLavaTerrain(cell, state.mapElements)
      : undefined;
  const result = findPath(
    mover,
    target,
    budget,
    state.mapElements,
    state.combatants,
    state.gridWidth,
    state.gridHeight,
    avoid
  );
  if (!result.ok) throw new EngineError(result.reason ?? "Путь не найден");

  // Провокации ищем до перемещения — по фактическому маршруту. Боец останавливается
  // в клетке выхода из досягаемости первого, кто реально может ударить: удар
  // (и его анимация) приходится на ту клетку, где боец стоит, а не на конечную точку.
  const disengaging = mover.conditions.some((c) => c.type === "disengaging");
  const exits = disengaging
    ? []
    : findOpportunityExits(mover, result.path, state.combatants, 5, state.mapElements);

  const initialMovementUsed = mover.movementUsed;
  const startCell = { x: mover.x, y: mover.y };

  let stopIdx: number | null = null;
  let stopAttackers: Combatant[] = [];
  const exitIndexes = [...new Set(exits.map((e) => e.exitIndex))].sort((x, y) => x - y);
  for (const idx of exitIndexes) {
    const cell = idx < 0 ? startCell : result.path[idx];
    const probe = { ...mover, x: cell.x, y: cell.y };
    const group = exits
      .filter((e) => e.exitIndex === idx)
      .map((e) => e.attacker)
      .filter((att) => {
        const melee = att.attacks.find((a) => a.kind === "melee");
        if (!melee || !checkReach(att, probe, melee, state.mapElements).ok) return false;
        // Герой игрока сам решает, тратить ли реакцию; отказавшийся не останавливает бойца
        return (
          askReaction(att, {
            title: "Совершить атаку по возможности?",
            text: `${mover.name} покидает зону досягаемости: ${att.name}.`,
            options: [{ id: "opportunity-attack", label: `Атака по возможности: ${melee.name}` }],
          }) !== null
        );
      });
    if (group.length > 0) {
      stopIdx = idx;
      stopAttackers = group;
      break;
    }
  }

  const walkPath = stopIdx === null ? result.path : result.path.slice(0, stopIdx + 1);
  let walkCost = result.costFt;
  if (stopIdx !== null) {
    if (stopIdx < 0) {
      walkCost = 0;
    } else {
      const partial = findPath(
        mover,
        result.path[stopIdx],
        budget,
        state.mapElements,
        state.combatants,
        state.gridWidth,
        state.gridHeight,
        avoid
      );
      walkCost = partial.ok ? partial.costFt : (stopIdx + 1) * 5;
    }
  }
  const finalCell = walkPath.length > 0 ? walkPath[walkPath.length - 1] : startCell;

  if (!opts.freeMove) mover.movementUsed += walkCost;
  state.mark(combatantId);
  if (walkCost > 0 || stopIdx === null) {
    state.addLog(
      `${mover.name} перемещается на ${walkCost} фт (осталось ${remainingMovement(mover)} фт)`,
      "move",
      mover.name
    );
  }

  let movementInterrupted = false;
  let interruptedCostFt = 0;
  const opportunityAttacks: AttackOutcome[] = [];

  for (let stepIdx = 0; stepIdx < walkPath.length; stepIdx++) {
    const stepCell = walkPath[stepIdx];
    interruptedCostFt += cellCost(stepCell, state.mapElements, mover);
    mover.x = stepCell.x;
    mover.y = stepCell.y;

    // 1. Шипы (Spike Growth): 2d4 колющего урона за каждые 5 фт движения внутри области
    const spikeZones = state.mapElements.filter(
      (el) => el.properties?.isSpellZone && el.properties.zoneType === "spike_growth" && coversCell(el, stepCell)
    );
    if (spikeZones.length > 0 && mover.hpCurrent > 0) {
      const spikeDmg = rollDice("2d4").total;
      state.addLog(`🌱 ${mover.name} движется сквозь шипы и получает ${spikeDmg} колющего урона (2d4)!`, "damage", mover.name);
      dealDamage(state, mover.id, spikeDmg, {
        damageType: "piercing",
        isAttack: false,
        source: spikeZones[0].properties?.casterId,
      });
      if (mover.hpCurrent <= 0) {
        if (!opts.freeMove) mover.movementUsed = initialMovementUsed + (stepIdx + 1) * 5;
        movementInterrupted = true;
        break;
      }
    }

    // 2. Паутина (Web): при входе в паутину проверка ЛОВ или restrained и остановка
    const webZones = state.mapElements.filter(
      (el) => el.properties?.isSpellZone && el.properties.zoneType === "web" && coversCell(el, stepCell)
    );
    if (webZones.length > 0 && !mover.conditions.some((c) => c.type === "restrained") && mover.hpCurrent > 0) {
      const zone = webZones[0];
      const saveDC = zone.properties?.saveDC ?? 13;
      const save = rollEffectSave(state, mover, "DEX", saveDC, true, "Паутина");
      if (!save.success) {
        applyEffect(state, mover.id, { condition: "restrained", concentration: zone.properties?.concentration }, zone.properties?.casterId);
        state.addLog(`🕸️ ${mover.name} наступает в паутину, проваливает спасбросок ЛОВ (${save.text}) и опутывается!`, "system", mover.name);
        if (!opts.freeMove) mover.movementUsed = effectiveSpeed(mover);
        movementInterrupted = true;
        break;
      } else {
        state.addLog(`🕸️ ${mover.name} проходит спасбросок ЛОВ (${save.text}) и избегает паутины`, "save", mover.name);
      }
    }

    // 3. Скольжение (Grease): при входе спасбросок ЛОВ или prone
    const greaseZones = state.mapElements.filter(
      (el) => el.properties?.isSpellZone && el.properties.zoneType === "grease" && coversCell(el, stepCell)
    );
    if (greaseZones.length > 0 && !mover.conditions.some((c) => c.type === "prone") && mover.hpCurrent > 0) {
      const zone = greaseZones[0];
      const saveDC = zone.properties?.saveDC ?? 13;
      const save = rollEffectSave(state, mover, "DEX", saveDC, true, "Скольжение");
      if (!save.success) {
        applyEffect(state, mover.id, { condition: "prone" }, zone.properties?.casterId);
        state.addLog(`🧈 ${mover.name} поскальзывается на жире (${save.text}) и падает ничком!`, "system", mover.name);
      } else {
        state.addLog(`🧈 ${mover.name} сохраняет равновесие на жире (${save.text})`, "save", mover.name);
      }
    }
  }

  if (movementInterrupted) {
    return {
      path: walkPath.slice(0, walkPath.findIndex((c) => c.x === mover.x && c.y === mover.y) + 1),
      costFt: opts.freeMove ? interruptedCostFt : mover.movementUsed - initialMovementUsed,
      remainingFt: remainingMovement(state.require(combatantId)),
      opportunityAttacks,
    };
  }

  mover.x = finalCell.x;
  mover.y = finalCell.y;

  // D&D 5e: Громовой резонанс (Booming Blade) — урон при перемещении в другую клетку
  if (walkCost > 0) {
    const boomCond = mover.conditions.find((c) => c.type === "booming_resonance");
    if (boomCond && mover.hpCurrent > 0) {
      const val = boomCond.value ?? mover.level ?? 1;
      const dice = `${cantripDiceMultiplier(val)}d8`;
      const thunderDmg = rollDice(dice).total;
      mover.conditions = mover.conditions.filter((c) => c.type !== "booming_resonance");
      state.mark(mover.id);
      state.addLog(
        `⚡ ${mover.name} перемещается под действием «Громового клинка» и получает ${thunderDmg} урона звуком (${dice})!`,
        "damage",
        mover.name
      );
      dealDamage(state, mover.id, thunderDmg, {
        damageType: "thunder",
        isAttack: false,
        attackerId: boomCond.source,
        source: boomCond.source,
      });
    }
  }

  // D&D 5e: Проверка лавы и воды при перемещении
  const enteredLava =
    walkPath.some((cell) => isLavaTerrain(cell, state.mapElements));

  if (enteredLava && mover.hpCurrent > 0) {
    const fireDmg = rollDice("2d10").total;
    dealDamage(state, mover.id, fireDmg, { isAttack: false, damageType: "fire" });
    state.addLog(`🔥 ${mover.name} ступает в раскаленную лаву и получает ${fireDmg} урона огнём!`, "damage", mover.name);
  }

  const enteredWater =
    walkPath.some((cell) => isWaterTerrain(cell, state.mapElements));

  if (enteredWater) {
    const hasWaterWalk =
      mover.conditions.some((c) => c.type === "water_walking" || c.type === "water_walk") ||
      mover.abilities.some((a) => a.id.includes("water_walk") || a.name.toLowerCase().includes("водохожд"));

    if (hasWaterWalk) {
      state.addLog(`💧 ${mover.name} легко ступает по глади воды благодаря водохождению`, "move", mover.name);
    } else {
      state.addLog(`🌊 ${mover.name} входит в воду (перемещение вплавь, удвоенная стоимость)`, "move", mover.name);
    }
  }

  // Подклассы Воина: разбег, колючие кусты, Держать строй, эхо
  if (walkPath.length > 0) classHooks.onMove(state, mover, startCell, walkPath);


  // Провоцированные атаки: боец уже стоит в клетке выхода, checkReach меряет по ней
  for (const attacker of stopAttackers) {
    if (mover.hpCurrent <= 0) break;
    const melee = attacker.attacks.find((a) => a.kind === "melee");
    if (!melee) continue;
    // Реакция расходуется вне очереди ходов, поэтому экономику действий обходим
    const reach = checkReach(attacker, mover, melee, state.mapElements);
    if (!reach.ok) continue;

    const resolution = resolveAttack(attacker, mover, melee, {
      distanceFt: reach.distanceFt,
      allCombatants: state.combatants,
      manualDisadvantage: !!modOpportunityDisadvantage(mover),
    });
    attacker.reactionUsed = true;
    state.mark(attacker.id);

    const text = `Провоцированная атака: ${attacker.name} → ${mover.name}: ${resolution.text}`;
    state.addLog(text, "attack", attacker.name);
    if (resolution.hit && resolution.damage > 0) {
      dealDamage(state, mover.id, resolution.damage, {
        damageType: melee.damage[0]?.type,
        parts: resolution.damageParts,
        isCritical: resolution.crit,
        isAttack: true,
        isWeaponAttack: melee.kind !== "spell" && !melee.usesSpellAttack,
        attackerId: attacker.id,
        source: attacker.id,
      });
    }
    opportunityAttacks.push({
      attackerId: attacker.id,
      targetId: mover.id,
      attack: melee,
      hit: resolution.hit,
      crit: resolution.crit,
      damage: resolution.damage,
      text,
      targetHp: state.require(mover.id).hpCurrent,
    });

    if (mover.hpCurrent <= 0) {
      if (!mover.conditions.some((c) => c.type === "prone")) {
        mover.conditions.push({ type: "prone" });
      }
      state.addLog(
        `${mover.name} падает без сознания от провоцированной атаки и прерывает движение!`,
        "damage",
        mover.name
      );
      state.mark(mover.id);
      break;
    }

    if (resolution.hit) {
      const hasSentinel =
        attacker.monsterTraits?.some((t) => {
          const n = (t.name || "").toLowerCase();
          return n.includes("страж") || n.includes("sentinel");
        }) ||
        attacker.conditions.some((c) => {
          const t = (c.type || "").toLowerCase();
          return t === "sentinel" || t === "страж";
        }) ||
        Boolean((melee as any).stopsSpeed);

      if (hasSentinel) {
        mover.movementUsed = effectiveSpeed(mover);
        state.addLog(
          `${attacker.name} («Страж») останавливает ${mover.name} на месте!`,
          "system",
          attacker.name
        );
        state.mark(mover.id);
        break;
      }
    }
  }

  return {
    path: walkPath,
    costFt: walkCost,
    remainingFt: remainingMovement(state.require(combatantId)),
    opportunityAttacks,
  };
}
