import { rand } from "@/lib/rng";
import { rollD20, rollDice } from "@/lib/dnd/dice";
import { distanceFt } from "../grid";
import { canAct, canPayForAttack, effectiveSpeed, hasCondition, hasPreventOffensiveActions, payForAttack, remainingMovement } from "../rules";
import { computeVisibilityStatus, determineFacingTowards, hasLineOfSight, isCellBlocked, isLavaTerrain, isTerrainBlocked } from "../movement";
import { classHooks } from "../class-hooks";
import { isHostile, type Attack, type Cell, type Combatant, type CreatureSize, type FacingDirection, type MapElementProperties } from "../types";
import { assertTurn, CombatState, EngineError } from "./state";
import { applyEffect, dealDamage } from "./damage";

// ============ СКРЫТНОСТЬ, ПОВОРОТ, ПАДЕНИЕ И ВСТАВАНИЕ ============

export function attemptHide(
  state: CombatState,
  combatantId: string,
  opts: { skipTurnCheck?: boolean; skipCost?: boolean } = {}
): { success: boolean; text: string } {
  if (!opts.skipTurnCheck) assertTurn(state, combatantId);
  const c = state.require(combatantId);
  if (!canAct(c)) throw new EngineError(`${c.name} не может действовать`);
  if (hasPreventOffensiveActions(c)) {
    throw new EngineError(`${c.name} не может прятаться в текущем состоянии`);
  }
  if (c.isHidden) {
    throw new EngineError("Персонаж уже находится в скрытности");
  }

  const vis = computeVisibilityStatus(c, state.combatants, state.mapElements);

  if (vis.status === "visible") {
    throw new EngineError(`«${c.name}» на виду у врагов (${vis.seenBy.join(", ")}) — спрятаться нельзя!`);
  }

  const isRogue = c.className?.toLowerCase().includes("плут") || c.className?.toLowerCase().includes("rogue");
  const hasCunningAction = (c.level >= 2 && isRogue) || c.abilities.some((a) => a.name.includes("Хитрое действие"));

  let spentBonus = false;
  if (!opts.skipCost) {
    if (hasCunningAction && !c.bonusActionUsed) {
      c.bonusActionUsed = true;
      spentBonus = true;
    } else {
      if (c.actionUsed && c.extraActions <= 0) {
        throw new EngineError("Действие уже использовано");
      }
      if (c.actionUsed && c.extraActions > 0) {
        c.extraActions -= 1;
      } else {
        c.actionUsed = true;
      }
      c.attacksMadeThisAction = c.attacksPerAction;
    }
  }

  const actionSuffix = spentBonus ? " (Хитрое действие)" : "";

  if (vis.status === "unseen") {
    c.isHidden = true;
    state.mark(c.id);
    const text = `${c.name} успешно скрывается${actionSuffix} (вне поля зрения врагов)`;
    state.addLog(text, "ability", c.name);
    return { success: true, text };
  }

  // vis.status === "cover" -> бросок d20 + DEX (+ prof) против пассивной внимательности врагов
  let highestPerception = 10;
  for (const enemy of state.combatants) {
    if (enemy.hpCurrent > 0 && isHostile(c.type, enemy.type)) {
      const wisMod = enemy.abilityMods?.WIS ?? 0;
      const enemyPassive = 10 + wisMod + enemy.profBonus;
      if (enemyPassive > highestPerception) highestPerception = enemyPassive;
    }
  }

  const dexMod = c.abilityMods?.DEX ?? 0;
  // Засада Мастера боевых искусств: кость превосходства к проверке Скрытности
  const ambush = c.conditions.find((x) => x.type === "ambush");
  if (ambush) c.conditions = c.conditions.filter((x) => x !== ambush);
  const stealthBonus = dexMod + (isRogue ? c.profBonus * 2 : c.profBonus) + (ambush?.value ?? 0);
  const hideAdvantage = classHooks.hideAdvantage(state, c);
  const roll = rollD20(stealthBonus, !!hideAdvantage);

  if (roll.total >= highestPerception) {
    c.isHidden = true;
    state.mark(c.id);
    const text = `${c.name} прячется в укрытии${actionSuffix}: Скрытность ${roll.total} ([${roll.natural}]+${stealthBonus}) против Внимательности СЛ ${highestPerception}${hideAdvantage ? ` (преимущество: ${hideAdvantage})` : ""} — УСПЕШНО!`;
    state.addLog(text, "ability", c.name);
    return { success: true, text };
  } else {
    state.mark(c.id);
    const text = `${c.name} пытается спрятаться в укрытии${actionSuffix}: Скрытность ${roll.total} ([${roll.natural}]+${stealthBonus}) против Внимательности СЛ ${highestPerception}${hideAdvantage ? ` (преимущество: ${hideAdvantage})` : ""} — ЗАМЕЧЕН!`;
    state.addLog(text, "ability", c.name);
    return { success: false, text };
  }
}

export function standUp(state: CombatState, combatantId: string, opts: { skipTurnCheck?: boolean } = {}): void {
  if (!opts.skipTurnCheck) assertTurn(state, combatantId);
  const c = state.require(combatantId);
  if (!c.conditions.some((cond) => cond.type === "prone")) {
    throw new EngineError(`${c.name} не лежит`);
  }
  const speed = effectiveSpeed(c);
  const cost = Math.floor(speed / 2);
  const left = remainingMovement(c);
  if (left < cost) {
    throw new EngineError(`Не хватает перемещения, чтобы встать (требуется ${cost} фт, осталось ${left} фт)`);
  }
  c.movementUsed += cost;
  c.conditions = c.conditions.filter((cond) => cond.type !== "prone");
  state.mark(c.id);
  state.addLog(`${c.name} поднимается на ноги (потрачено ${cost} фт движения)`, "move", c.name);
}

export function dropProne(state: CombatState, combatantId: string, opts: { skipTurnCheck?: boolean } = {}): void {
  if (!opts.skipTurnCheck) assertTurn(state, combatantId);
  const c = state.require(combatantId);
  if (c.conditions.some((cond) => cond.type === "prone")) return;
  c.conditions = [...c.conditions, { type: "prone" }];
  state.mark(c.id);
  state.addLog(`${c.name} падает ничком (Лежит)`, "move", c.name);
}

export function setFacing(state: CombatState, combatantId: string, facing: FacingDirection): void {
  const c = state.require(combatantId);
  c.facing = facing;
  state.mark(c.id);
}

export function teleportCombatant(
  state: CombatState,
  combatantId: string,
  target: Cell,
  maxRangeFt = 30,
  opts: { skipTurnCheck?: boolean } = {}
): void {
  if (!opts.skipTurnCheck) assertTurn(state, combatantId);
  const c = state.require(combatantId);
  const dist = distanceFt(c, target);
  if (dist > maxRangeFt) {
    throw new EngineError(`Слишком далеко для телепортации: ${dist} фт (максимум ${maxRangeFt} фт)`);
  }
  if (!hasLineOfSight(c, target, state.mapElements)) {
    throw new EngineError("Нет линии видимости до точки телепортации");
  }
  const blocked = state.combatants.some(
    (other) => other.id !== c.id && other.hpCurrent > 0 && other.x === target.x && other.y === target.y
  );
  if (blocked) {
    throw new EngineError("Целевая клетка занята другим существом");
  }
  c.x = target.x;
  c.y = target.y;
  state.mark(c.id);
  state.addLog(`${c.name} мгновенно телепортируется на ${dist} фт`, "move", c.name);

  // Проверка попадания в лаву при телепортации
  if (isLavaTerrain(target, state.mapElements) && c.hpCurrent > 0) {
    const lavaDmg = rollDice("2d10").total;
    dealDamage(state, c.id, lavaDmg, { isAttack: false, damageType: "fire" });
    state.addLog(`🔥 ${c.name} телепортируется прямо в раскаленную лаву и получает ${lavaDmg} урона огнём!`, "damage", c.name);
  }
}

export interface ToggleDoorOutcome {
  elementId: string;
  isOpen: boolean;
  text: string;
}

/**
 * Интерактивное открытие/закрытие двери на тактической карте
 */
export function toggleDoor(
  state: CombatState,
  elementId: string,
  opts: { actorId?: string; skipReachCheck?: boolean } = {}
): ToggleDoorOutcome {
  const element = state.mapElements.find((e) => e.id === elementId);
  if (!element) throw new EngineError(`Элемент карты ${elementId} не найден`);
  if (element.type !== "door") throw new EngineError(`Элемент ${elementId} не является дверью`);

  const props = (element.properties || {}) as MapElementProperties;
  if (props.isLocked) {
    throw new EngineError("Дверь заперта на замок");
  }

  if (opts.actorId && !opts.skipReachCheck) {
    const actor = state.require(opts.actorId);
    const distCells = Math.max(
      Math.abs(actor.x - element.x),
      Math.abs(actor.y - element.y)
    );
    if (distCells > 1) {
      throw new EngineError(`${actor.name} слишком далеко от двери (нужно быть в пределах 5 фт)`);
    }
  }

  const newState = !props.isOpen;
  if (!newState) {
    const blocker = state.combatants.find((c) => c.hpCurrent > 0 && c.x >= element.x && c.x < element.x + element.width && c.y >= element.y && c.y < element.y + element.height);
    if (blocker) throw new EngineError(`В дверном проёме стоит ${blocker.name} — дверь не закрыть`);
  }
  element.properties = {
    ...props,
    isOpen: newState,
    label: newState ? "Дверь (открыта)" : "Дверь (закрыта)",
  };

  state.markElement(element.id);
  const actorName = opts.actorId ? state.get(opts.actorId)?.name : undefined;
  const logText = actorName
    ? `${actorName} ${newState ? "открывает" : "закрывает"} дверь`
    : `Дверь ${newState ? "открыта" : "закрыта"}`;
  state.addLog(logText, "system", actorName);

  return {
    elementId,
    isOpen: newState,
    text: logText,
  };
}

export interface ShoveOutcome {
  success: boolean;
  shoveType: "push" | "prone";
  text: string;
  pushedTo?: Cell;
  lavaDamage?: number;
}

/**
 * Действие «Толчок» (Shove) по правилам D&D 5e: сбить с ног или оттолкнуть на 5 фт (в т.ч. в лаву)
 */
export function shoveCombatant(
  state: CombatState,
  shoverId: string,
  targetId: string,
  shoveType: "push" | "prone",
  opts: {
    skipTurnCheck?: boolean;
    pushDirection?: { dx: number; dy: number };
  } = {}
): ShoveOutcome {
  if (!opts.skipTurnCheck) assertTurn(state, shoverId);

  const shover = state.require(shoverId);
  const target = state.require(targetId);

  // Дистанция: цель должна быть в пределах 5 фт
  const dist = distanceFt(shover, target);
  if (dist > 5) {
    throw new EngineError(`Цель слишком далеко для толчка (${dist} фт, максимум 5 фт)`);
  }

  // Проверка размера (D&D 5e: не более чем на 1 категорию больше)
  const sizeRank: Record<CreatureSize, number> = {
    tiny: 0,
    small: 1,
    medium: 2,
    large: 3,
    huge: 4,
    gargantuan: 5,
  };
  if (sizeRank[target.size] > sizeRank[shover.size] + 1) {
    throw new EngineError(`${target.name} слишком велик(а), чтобы сдвинуть его толчком`);
  }

  if (target.hpCurrent <= 0) throw new EngineError(`${target.name} уже выведен из боя`);
  if (hasPreventOffensiveActions(shover)) throw new EngineError(`${shover.name} не может атаковать в текущем состоянии`);

  // Толчок заменяет одну атаку действия «Атака» — проверяем, что она доступна
  const shoveAsAttack: Attack = {
    id: "shove",
    name: "Толчок",
    attackBonus: 0,
    damage: [],
    kind: "melee",
    range: { normal: 5 },
    actionCost: "action",
  };
  const pay = canPayForAttack(shover, shoveAsAttack);
  if (!pay.ok) throw new EngineError(pay.reason ?? "Нельзя совершить толчок");

  // Встречная проверка: Атлетика (СИЛ) толкающего против Атлетики (СИЛ) или Акробатики (ЛОВ) цели
  const shoverMod = shover.abilityMods?.STR ?? 0;
  const targetMod = Math.max(target.abilityMods?.STR ?? 0, target.abilityMods?.DEX ?? target.dexMod ?? 0);

  const shoverRoll = rollD20(shoverMod).total;
  const targetRoll = rollD20(targetMod).total;

  const success = shoverRoll >= targetRoll;

  // Экономика действий: толчок заменяет одну атаку
  Object.assign(shover, payForAttack(shover, shoveAsAttack));
  state.mark(shover.id);

  if (!success) {
    const text = `${shover.name} пытается толкнуть ${target.name}, но ${target.name} удерживает равновесие (${shoverRoll} против ${targetRoll})!`;
    state.addLog(text, "attack", shover.name);
    return { success: false, shoveType, text };
  }

  let text = "";
  let pushedTo: Cell | undefined;
  let lavaDamage: number | undefined;

  if (shoveType === "prone") {
    if (!target.conditions.some((c) => c.type === "prone")) {
      target.conditions.push({ type: "prone" });
    }
    state.mark(target.id);
    text = `💥 ${shover.name} сбивает ${target.name} с ног (ничком)! (${shoverRoll} против ${targetRoll})`;
    state.addLog(text, "attack", shover.name);
  } else {
    // push: толкаем на 5 фт от толкающего
    const dx = opts.pushDirection?.dx ?? Math.sign(target.x - shover.x);
    const dy = opts.pushDirection?.dy ?? Math.sign(target.y - shover.y);
    const dest: Cell = { x: target.x + dx, y: target.y + dy };

    const blocked =
      dest.x < 0 ||
      dest.x >= state.gridWidth ||
      dest.y < 0 ||
      dest.y >= state.gridHeight ||
      isTerrainBlocked(dest, state.mapElements) ||
      state.combatants.some((c) => c.id !== target.id && c.hpCurrent > 0 && c.x === dest.x && c.y === dest.y);

    if (blocked) {
      text = `💥 ${shover.name} толкает ${target.name}, но препятствие мешает сместиться! (${shoverRoll} против ${targetRoll})`;
      state.addLog(text, "attack", shover.name);
    } else {
      target.x = dest.x;
      target.y = dest.y;
      pushedTo = dest;
      state.mark(target.id);
      text = `💥 ${shover.name} отталкивает ${target.name} на 5 фт! (${shoverRoll} против ${targetRoll})`;
      state.addLog(text, "attack", shover.name);

      // Проверка падения в лаву
      if (isLavaTerrain(dest, state.mapElements) && target.hpCurrent > 0) {
        lavaDamage = rollDice("2d10").total;
        dealDamage(state, target.id, lavaDamage, { isAttack: false, damageType: "fire" });
        state.addLog(`🔥 ${target.name} столкнут(а) в лаву и получает ${lavaDamage} урона огнём!`, "damage", target.name);
      }
    }
  }

  return {
    success: true,
    shoveType,
    text,
    pushedTo,
    lavaDamage,
  };
}
