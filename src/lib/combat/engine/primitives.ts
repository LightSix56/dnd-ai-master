import { distanceFt } from "../grid";
import { classFeature, hasCondition, rollDamage, rollSave, type DamagePart } from "../rules";
import { isCellBlocked, isTerrainBlocked } from "../movement";
import { checkLegendaryResistance } from "../legendary";
import { classHooks } from "../class-hooks";
import { modConditionImmunity, modSleepImmune } from "../feature-mods";
import { isHostile, type AbilityKey, type AppliedEffect, type Attack, type Cell, type Combatant } from "../types";
import { CombatState, turnKey } from "./state";

/** Скрытая атака плута — пассивное умение, а не действие */
export function isSneakAttackAbility(ability: { id: string; name: string }): boolean {
  return ability.id === "sneak_attack" || ability.name.startsWith("Скрытая атака");
}

/** Нежить и исчадия: Божественная кара против них сильнее на 1к8 */
export function isUndeadOrFiend(c: Combatant): boolean {
  const cls = (c.className || "").toLowerCase();
  return /нежит|undead|исчади|fiend/.test(cls);
}

export function isUndead(c: Combatant): boolean {
  return /нежит|undead/.test((c.className || "").toLowerCase());
}

export function isUndeadOrConstruct(c: Combatant): boolean {
  return /нежит|undead|конструкт|construct/.test((c.className || "").toLowerCase());
}

/** Мистический залп (заклинание или атака-заглушка «Мистический заряд») */
export function isEldritchBlast(label: string): boolean {
  return /мистическ\S* (залп|заряд)|eldritch blast/i.test(label);
}

/** Лучшая атака оружием нужного вида (без заклинательных и временных) */
export function weaponAttackOf(c: Combatant, kind: "melee" | "ranged"): Attack | undefined {
  return c.attacks
    .filter((a) => a.kind === kind && !a.usesSpellAttack && !a.id.startsWith("__"))
    .sort((a, b) => b.attackBonus - a.attackBonus)[0];
}

/** Последняя атака бойца в этом ходу: цель и попала ли (для Ошеломляющего удара, Сокрушителя орды) */
export function lastAttackThisTurn(state: CombatState, c: Combatant): { targetId: string; hit: boolean; kind: string } | null {
  const mark = c.conditions.find((cond) => cond.type === "last_attack" && cond.source?.startsWith(`${turnKey(state)}|`));
  if (!mark?.source) return null;
  const [, targetId, hit, kind] = mark.source.split("|");
  return { targetId, hit: hit === "1", kind };
}

/**
 * Иммунитет к состоянию от классовых умений: Бездумная ярость (в ярости — очарование и испуг),
 * Аура отваги (испуг) и Аура преданности (очарование) паладина рядом, Чистота тела и
 * Покровительство природы (отравление). Возвращает название умения или null.
 */
export function featureConditionImmunity(state: CombatState, target: Combatant, condition: string, effect?: AppliedEffect): string | null {
  if (condition === "sleep" || (condition === "unconscious" && effect?.isMagicalSleep)) {
    const sleepImm = modSleepImmune(target, state.combatants);
    if (sleepImm) return sleepImm;
  }
  if ((condition === "charmed" || condition === "frightened") && hasCondition(target, "raging")) {
    const f = classFeature(target, "path-of-the-berserker/mindless-rage");
    if (f) return f.name;
  }
  if (condition === "poisoned") {
    const f = classFeature(target, "monk/purity-of-body", "circle-of-the-land/natures-ward");
    if (f) return f.name;
  }
  const byMods = modConditionImmunity(target, condition, state.combatants);
  if (byMods) return byMods;
  const auraKey =
    condition === "frightened" ? "paladin/aura-of-courage" : condition === "charmed" ? "oath-of-devotion/aura-of-devotion" : null;
  if (auraKey) {
    for (const p of state.combatants) {
      const aura = classFeature(p, auraKey);
      if (!aura || p.hpCurrent <= 0 || hasCondition(p, "unconscious")) continue;
      if (p.id !== target.id && isHostile(p.type, target.type)) continue;
      if (distanceFt(p, target) <= (aura.parameters?.range?.value ?? 10)) return aura.name;
    }
  }
  return null;
}

/** Самая низкая ячейка заклинаний с остатком (для Божественной кары) */
export function lowestFreeSlot(c: Combatant): number | null {
  const levels = Object.keys(c.spells?.slots ?? {})
    .map(Number)
    .filter((lvl) => lvl >= 1)
    .sort((a, b) => a - b);
  for (const lvl of levels) {
    const slot = c.spells.slots[lvl];
    if (slot && slot.used < slot.max) return lvl;
  }
  return null;
}

/** Воззвания колдуна для попадания Мистическим залпом: + мод. Харизмы к урону, отталкивание на 10 фт */
export function eldritchBlastRiders(
  state: CombatState,
  caster: Combatant,
  target: Combatant,
  resolution: { damage: number; damageParts: DamagePart[] }
): string {
  let text = "";
  const agonizing = classFeature(caster, "warlock/agonizing-blast")?.parameters?.featureValue ?? 0;
  if (agonizing > 0) {
    resolution.damage += agonizing;
    resolution.damageParts.push({ amount: agonizing, type: resolution.damageParts[0]?.type || "force", magical: true });
    text += `, Мучительный взрыв +${agonizing}`;
  }
  if (classFeature(caster, "warlock/repelling-blast")) {
    pushCombatantAway(state, target, { x: caster.x, y: caster.y }, 2);
    text += ", Отталкивающий взрыв (10 фт)";
  }
  return text;
}

/**
 * Аура защиты паладина: союзники в радиусе ауры (и сам паладин) прибавляют его модификатор
 * Харизмы к спасброскам, пока паладин в сознании. Берётся сильнейшая аура.
 */
export function auraSaveBonus(state: CombatState, target: Combatant): number {
  let best = 0;
  for (const p of state.combatants) {
    const aura = classFeature(p, "paladin/aura-of-protection")?.parameters;
    if (!aura || p.hpCurrent <= 0 || hasCondition(p, "unconscious")) continue;
    if (p.id !== target.id && isHostile(p.type, target.type)) continue;
    if (distanceFt(p, target) > (aura.range?.value ?? 10)) continue;
    best = Math.max(best, aura.featureValue ?? 0);
  }
  return best;
}

/**
 * Спасбросок против заклинания/способности: учитывает «Сопротивление магии» (isSpell)
 * и Легендарное сопротивление — босс превращает провал в успех, пока есть заряды.
 */
export function rollEffectSave(
  state: CombatState,
  target: Combatant,
  ability: AbilityKey,
  dc: number,
  isSpell: boolean,
  label: string,
  /** Помеха на спасбросок от умения заклинателя (Магическая засада) */
  disadvantage?: boolean,
  opts?: { condition?: string; isMagical?: boolean }
) {
  const roll = () =>
    rollSave(target, ability, dc, {
      isSpell,
      isMagical: opts?.isMagical,
      condition: opts?.condition,
      disadvantage,
      bonus: auraSaveBonus(state, target),
      bonusText: "Аура защиты",
      all: state.combatants,
    });
  let save = roll();
  // Провал может перебросить или усилить умение (Фанатичная сосредоточенность, Сохранить лицо)
  if (!save.success && !save.autoFail) save = classHooks.saveFailed(state, target, ability, dc, roll, save, opts?.condition) ?? save;
  if (!save.success && checkLegendaryResistance(target, state, label)) {
    return { ...save, success: true, text: `${save.text} → успех (Легендарное сопротивление)` };
  }
  return save;
}

/** Отталкивает существо от источника на указанное число клеток */
export function pushCombatantAway(state: CombatState, target: Combatant, origin: Cell, cellsCount: number): void {
  const dx = Math.sign(target.x - origin.x);
  const dy = Math.sign(target.y - origin.y);
  if (dx === 0 && dy === 0) return;
  for (let i = 0; i < cellsCount; i++) {
    const nextCell = { x: target.x + dx, y: target.y + dy };
    if (nextCell.x < 0 || nextCell.x >= state.gridWidth || nextCell.y < 0 || nextCell.y >= state.gridHeight) break;
    if (isTerrainBlocked(nextCell, state.mapElements)) break;
    if (isCellBlocked(nextCell, state.mapElements, state.combatants, target.id)) break;
    target.x = nextCell.x;
    target.y = nextCell.y;
    state.mark(target.id);
  }
}

/** Притягивает существо к источнику на указанное число клеток */
export function pullCombatantTowards(state: CombatState, target: Combatant, origin: Cell, cellsCount: number): void {
  for (let i = 0; i < cellsCount; i++) {
    const dist = Math.max(Math.abs(target.x - origin.x), Math.abs(target.y - origin.y));
    if (dist <= 1) break;
    const dx = Math.sign(origin.x - target.x);
    const dy = Math.sign(origin.y - target.y);
    const nextCell = { x: target.x + dx, y: target.y + dy };
    if (nextCell.x < 0 || nextCell.x >= state.gridWidth || nextCell.y < 0 || nextCell.y >= state.gridHeight) break;
    if (isTerrainBlocked(nextCell, state.mapElements)) break;
    if (isCellBlocked(nextCell, state.mapElements, state.combatants, target.id)) break;
    target.x = nextCell.x;
    target.y = nextCell.y;
    state.mark(target.id);
  }
}
