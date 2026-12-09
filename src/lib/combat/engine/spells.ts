import { rand } from "@/lib/rng";
import { rollDice } from "@/lib/dnd/dice";
import { distanceFt } from "../grid";
import {
  canAct,
  classFeature,
  hasCondition,
  hasPreventOffensiveActions,
  resolveAttack,
  rollDamage,
  type DamagePart,
} from "../rules";
import {
  determineFacingTowards,
  getAoeCells,
  hasCoverBetween,
  hasLineOfSight,
  isCellBlocked,
  isInVisionCone,
  isTerrainBlocked,
} from "../movement";
import { cantripDiceMultiplier, getSpellDefinition } from "../library-data";
import { classHooks } from "../class-hooks";
import { modSaveAdvantageForContext } from "../feature-mods";
import {
  isHostile,
  type AbilityKey,
  type ActionParameters,
  type AppliedEffect,
  type Cell,
  type Combatant,
  type CreatureSize,
  type DamageRoll,
  type MapElement,
  type MapElementProperties,
} from "../types";
import {
  addDiceCount,
  assertTurn,
  atomic,
  CombatState,
  dropConcentrationEffects,
  EngineError,
  payActionCost,
  scaleDice,
} from "./state";
import { eldritchBlastRiders, isEldritchBlast, pullCombatantTowards, pushCombatantAway, rollEffectSave } from "./primitives";
import { applyEffect, dealDamage, grantTempHp, heal } from "./damage";

// ============ ЭФФЕКТЫ ЗАКЛИНАНИЙ И СПОСОБНОСТЕЙ ============

export interface CastContext {
  casterId: string;
  params: ActionParameters;
  targetIds: string[];
  center?: Cell | null;
  slotLevel?: number;
  /** Название для лога */
  label: string;
}

export interface CastResult {
  targets: Array<{ name: string; saved?: boolean; hit?: boolean; amount: number }>;
  text: string;
}

/** Максимум костей: «2d8+1d4» → 20 */
function maxDiceTotal(dice: string): number {
  let total = 0;
  for (const m of (dice || "").toLowerCase().replace(/к/g, "d").matchAll(/(\d*)d(\d+)/g)) {
    total += (m[1] ? parseInt(m[1], 10) : 1) * parseInt(m[2], 10);
  }
  const flat = (dice || "").match(/^\s*(\d+)\s*$/);
  return flat ? parseInt(flat[1], 10) : total;
}

/** Готовит массив урона с учётом масштабирования заговоров и апкаста */
function prepareDamage(
  params: ActionParameters,
  caster: Combatant,
  slotLevel: number
): DamageRoll[] {
  const base = (params.damage ?? []).map((d) => ({ ...d }));
  if (base.length === 0) return base;

  if (params.cantripScaling) {
    const mult = cantripDiceMultiplier(caster.level);
    if (mult > 1) base[0].dice = scaleDice(base[0].dice, mult);
  }

  const baseLevel = params.spellSlotLevel ?? (params as any).level ?? 0;
  if (params.upcast?.perLevel && slotLevel > baseLevel) {
    const levels = slotLevel - baseLevel;
    const m = params.upcast.perLevel.toLowerCase().replace(/к/g, "d").match(/^(\d*)d(\d+)/);
    if (m) {
      const perLevel = m[1] ? parseInt(m[1], 10) : 1;
      base[0].dice = addDiceCount(base[0].dice, perLevel * levels);
    }
  }

  if (params.addSpellMod && caster.spells.spellcastingAbility) {
    const mod = caster.abilityMods?.[caster.spells.spellcastingAbility] ?? 0;
    base[0].mod += mod;
  }

  return base;
}

/** Цели заклинания: явно выбранные или все в области */
function resolveTargets(
  state: CombatState,
  caster: Combatant,
  params: ActionParameters,
  targetIds: string[],
  center?: Cell | null
): Combatant[] {
  if (params.targeting === "self") return [caster];

  if (params.aoe && !center) {
    throw new EngineError("Нужно указать точку в области — выбери клетку на карте");
  }

  if (params.aoe && center) {
    const cells = getAoeCells(
      center,
      params.aoe.shape,
      params.aoe.size,
      { x: caster.x, y: caster.y },
      state.gridWidth,
      state.gridHeight
    );
    const keys = new Set(cells.map((c) => `${c.x},${c.y}`));
    const isHealingAoe = params.damage?.[0]?.type === "healing";
    const dealsDamage = (params.damage?.length ?? 0) > 0 && !isHealingAoe;
    return state.combatants.filter((c) => {
      if (!keys.has(`${c.x},${c.y}`)) return false;
      const isDead = c.conditions.some((cond) => cond.type === "dead");
      const friendly = !isHostile(caster.type, c.type);

      // Лечащая область действует на своих (включая лежащих без сознания), а не на врагов
      if (isHealingAoe) return friendly && !isDead && (c.hpCurrent > 0 || c.type !== "enemy");

      if (c.hpCurrent <= 0) {
        // Лежащий без сознания персонаж в области урона получает провал спасброска от смерти;
        // мёртвые и поверженные враги — нет
        const downedCharacter =
          dealsDamage && c.type !== "enemy" && !isDead && c.conditions.some((cond) => cond.type === "unconscious");
        if (!downedCharacter) return false;
      }
      // Без friendlyFire союзники в область не попадают — и сам заклинатель тоже, если это урон
      if (!params.friendlyFire && friendly) {
        if (c.id !== caster.id) return false;
        if (dealsDamage) return false;
      }
      return true;
    });
  }

  const chosen = targetIds
    .map((id) => state.get(id))
    .filter((c): c is Combatant => !!c);
  const max = params.maxTargets ?? 1;
  return chosen.slice(0, max);
}

function checkSpellRange(
  state: CombatState,
  caster: Combatant,
  params: ActionParameters,
  point: Cell,
  targetCombatant?: Combatant
): void {
  const range = params.range ?? { type: "self" };
  const type = range.type;
  if (type === "self") return;
  const max = type === "touch" ? 5 : range.value ?? 5;
  const dist = distanceFt(caster, point);
  if (dist > max) {
    throw new EngineError(`Слишком далеко: ${dist} фт, дальность ${max} фт`);
  }
  if (!hasLineOfSight(caster, point, state.mapElements)) {
    throw new EngineError("Нет линии видимости до цели");
  }
  // Если точечное заклинание нацелено на скрытое существо вне зоны касания и вне сектора взгляда
  if (targetCombatant && targetCombatant.isHidden && dist > 5) {
    if (!isInVisionCone(caster, targetCombatant)) {
      throw new EngineError("Цель скрыта от вашего взгляда и не может быть выбрана точечной целью заклинания");
    }
  }
}

/**
 * Общее применение параметров действия — используется и заклинаниями,
 * и способностями, чтобы правила урона/спасбросков/эффектов были одни.
 */
export function applyActionParameters(state: CombatState, ctx: CastContext): CastResult {
  const caster = state.require(ctx.casterId);
  const { params } = ctx;
  const slotLevel = ctx.slotLevel ?? params.spellSlotLevel ?? 0;
  const actLower = (params.name || ctx.label || "").toLowerCase();

  // 1. Громовой шаг (Thunder Step)
  const isThunderStep = actLower.includes("громовой шаг") || actLower.includes("thunder step");
  if (isThunderStep) {
    if (!ctx.center) {
      throw new EngineError("Выберите точку на сетке для телепортации");
    }
    const maxRange = 90 + Math.max(0, slotLevel - 3) * 30;
    const dist = distanceFt(caster, ctx.center);
    if (dist > maxRange) {
      throw new EngineError(`Слишком далеко для телепортации: ${dist} фт (максимум ${maxRange} фт)`);
    }
    if (!hasLineOfSight(caster, ctx.center, state.mapElements)) {
      throw new EngineError("Нет линии видимости до точки телепортации");
    }
    if (isCellBlocked(ctx.center, state.mapElements, state.combatants, caster.id)) {
      if (isTerrainBlocked(ctx.center, state.mapElements)) {
        throw new EngineError("Нельзя переместиться в стену или препятствие");
      }
      throw new EngineError("Целевая клетка занята другим существом");
    }

    const origPos = { x: caster.x, y: caster.y };
    caster.x = ctx.center.x;
    caster.y = ctx.center.y;
    state.mark(caster.id);
    state.addLog(`${caster.name} телепортируется на ${dist} фт («Громовой шаг»)`, "move", caster.name);

    const fallbackAbility = (caster.spells.spellcastingAbility as AbilityKey) || "CHA";
    const saveDC =
      params.saveDC ||
      caster.spells.spellSaveDC ||
      8 + (caster.abilityMods[fallbackAbility] ?? 0) + caster.profBonus;

    const extraDice = Math.max(0, slotLevel - 3);
    const dice = addDiceCount("3d10", extraDice);
    const results: CastResult["targets"] = [];

    const affected = state.combatants.filter(
      (c) => c.id !== caster.id && c.hpCurrent > 0 && distanceFt(origPos, c) <= 10
    );

    for (const target of affected) {
      const save = rollEffectSave(state, target, "CON", saveDC, true, "Громовой шаг");
      state.addLog(`${target.name}: ${save.text} против «Громового шага»`, "save", target.name);
      const dmgRoll = rollDamage([{ dice, mod: 0, type: "thunder", save: "half" }], false, {
        halfOnSave: save.success,
      });
      dealDamage(state, target.id, dmgRoll.total, {
        damageType: "thunder",
        isAttack: false,
        attackerId: caster.id,
        source: caster.id,
      });
      results.push({ name: target.name, saved: save.success, amount: dmgRoll.total });
    }

    return { targets: results, text: `${caster.name} совершает «Громовой шаг»` };
  }

  // 2. Вихрь искривления (Vortex Warp)
  const isVortexWarp = actLower.includes("вихрь искривления") || actLower.includes("vortex warp");
  if (isVortexWarp) {
    if (!ctx.center) {
      throw new EngineError("Выберите точку на сетке для перемещения существа");
    }
    const chosenTargets = resolveTargets(state, caster, params, ctx.targetIds, null);
    const target = chosenTargets[0];
    if (!target) {
      throw new EngineError("Выберите цель для «Вихря искривления»");
    }
    const maxRange = 90 + Math.max(0, slotLevel - 2) * 30;
    const targetDist = distanceFt(caster, target);
    if (targetDist > maxRange) {
      throw new EngineError(`Цель слишком далеко: ${targetDist} фт (максимум ${maxRange} фт)`);
    }
    const centerDist = distanceFt(caster, ctx.center);
    if (centerDist > maxRange) {
      throw new EngineError(`Точка назначения слишком далеко: ${centerDist} фт (максимум ${maxRange} фт)`);
    }
    if (!hasLineOfSight(caster, ctx.center, state.mapElements)) {
      throw new EngineError("Нет линии видимости до точки назначения");
    }
    if (isCellBlocked(ctx.center, state.mapElements, state.combatants, target.id)) {
      if (isTerrainBlocked(ctx.center, state.mapElements)) {
        throw new EngineError("Нельзя переместить в стену или препятствие");
      }
      throw new EngineError("Целевая клетка занята другим существом");
    }

    const isEnemy = isHostile(caster.type, target.type);
    let saved = false;
    if (isEnemy) {
      const fallbackAbility = (caster.spells.spellcastingAbility as AbilityKey) || "INT";
      const saveDC =
        params.saveDC ||
        caster.spells.spellSaveDC ||
        8 + (caster.abilityMods[fallbackAbility] ?? 0) + caster.profBonus;
      const save = rollEffectSave(state, target, "CON", saveDC, true, "Вихрь искривления");
      saved = save.success;
      state.addLog(`${target.name}: ${save.text} против «Вихря искривления»`, "save", target.name);
    }

    if (saved) {
      state.addLog(`${target.name} сопротивляется действию «Вихря искривления»`, "spell", caster.name);
      return {
        targets: [{ name: target.name, saved: true, hit: false, amount: 0 }],
        text: `${target.name} избегает перемещения «Вихрем искривления»`,
      };
    }

    target.x = ctx.center.x;
    target.y = ctx.center.y;
    state.mark(target.id);
    state.addLog(
      `🌀 «Вихрь искривления» переносит ${target.name} на клетку (${ctx.center.x}, ${ctx.center.y})`,
      "move",
      caster.name
    );
    return {
      targets: [{ name: target.name, saved: false, hit: true, amount: 0 }],
      text: `${target.name} перемещён «Вихрем искривления»`,
    };
  }

  // 3. Доспех Агатиса (Armor of Agathys)
  const isArmorOfAgathys = actLower.includes("доспех агатиса") || actLower.includes("armor of agathys");
  if (isArmorOfAgathys) {
    const tempHp = 5 * slotLevel;
    grantTempHp(state, caster.id, tempHp);
    caster.conditions = caster.conditions.filter((c) => c.type !== "armor_of_agathys");
    applyEffect(state, caster.id, { condition: "armor_of_agathys", durationRounds: 600, value: tempHp }, caster.id);
    state.addLog(
      `❄️ ${caster.name} окружает себя Доспехом Агатиса (+${tempHp} врем. HP, ${tempHp} возвратного урона холодом)`,
      "spell",
      caster.name
    );
    return {
      targets: [{ name: caster.name, amount: tempHp }],
      text: `${caster.name} получает ${tempHp} временных хитов от «Доспеха Агатиса»`,
    };
  }

  // 4. Поглощение стихий (Absorb Elements)
  const isAbsorbElements = actLower.includes("поглощение стихий") || actLower.includes("absorb elements");
  if (isAbsorbElements) {
    if (!caster.damageResistances) caster.damageResistances = [];
    if (!caster.damageResistances.includes("fire")) {
      caster.damageResistances.push("fire");
    }
    applyEffect(state, caster.id, { condition: "absorb_elements", durationRounds: 1, value: slotLevel }, caster.id);
    state.addLog(
      `🛡️ ${caster.name} активирует «Поглощение стихий» (сопротивление огню, +${slotLevel}к6 урона к следующей рукопашной атаке)`,
      "spell",
      caster.name
    );
    return {
      targets: [{ name: caster.name, amount: 0 }],
      text: `${caster.name} активирует «Поглощение стихий»`,
    };
  }

  // 5. Громовой клинок (Booming Blade)
  const isBoomingBlade = actLower.includes("громовой клинок") || actLower.includes("booming blade");
  if (isBoomingBlade) {
    const chosenTargets = resolveTargets(state, caster, params, ctx.targetIds, ctx.center);
    const target = chosenTargets[0];
    if (!target) {
      throw new EngineError("Выберите цель для «Громового клинка»");
    }
    const dist = distanceFt(caster, target);
    if (dist > 5) {
      throw new EngineError(`Цель слишком далеко для атаки клинком: ${dist} фт (максимум 5 фт)`);
    }

    const fallbackAbility = (caster.spells.spellcastingAbility as AbilityKey) || "CHA";
    const attackBonus =
      params.attackBonus ??
      (caster.spells.spellAttackBonus ||
        (caster.abilityMods[fallbackAbility] ?? 0) + caster.profBonus);

    const meleeWeapon = caster.attacks.find((a) => a.kind === "melee") ?? {
      id: "melee_weapon",
      name: "Оружие ближнего боя",
      attackBonus,
      damage: [{ dice: "1d8", mod: caster.abilityMods.STR ?? 0, type: "slashing" }],
      kind: "melee" as const,
      range: { normal: 5 },
      actionCost: "action" as const,
    };

    const resolution = resolveAttack(caster, target, meleeWeapon, {
      distanceFt: dist,
      allCombatants: state.combatants,
    });
    state.addLog(`${caster.name} → ${target.name}: ${resolution.text} («Громовой клинок»)`, "attack", caster.name);

    if (!resolution.hit) {
      return {
        targets: [{ name: target.name, hit: false, amount: 0 }],
        text: `${caster.name} промахивается «Громовым клинком» по ${target.name}`,
      };
    }

    let totalDamage = resolution.damage;
    dealDamage(state, target.id, resolution.damage, {
      damageType: meleeWeapon.damage[0]?.type,
      parts: resolution.damageParts,
      isCritical: resolution.crit,
      isAttack: true,
      isWeaponAttack: true,
      attackerId: caster.id,
      source: caster.id,
    });

    const mult = cantripDiceMultiplier(caster.level);
    const bonusDiceCount = mult - 1;
    if (bonusDiceCount > 0) {
      const thunderBonus = rollDamage(
        [{ dice: `${bonusDiceCount}d8`, mod: 0, type: "thunder" }],
        resolution.crit
      ).total;
      dealDamage(state, target.id, thunderBonus, {
        damageType: "thunder",
        isAttack: true,
        attackerId: caster.id,
        source: caster.id,
      });
      totalDamage += thunderBonus;
      state.addLog(`⚡ Дополнительный урон звуком при ударе: ${thunderBonus}`, "damage", target.name);
    }

    applyEffect(
      state,
      target.id,
      { condition: "booming_resonance", durationRounds: 1, value: caster.level },
      caster.id
    );
    state.addLog(
      `⚡ ${target.name} охвачен громовым резонансом! Если цель переместится, она получит урон звуком.`,
      "system",
      target.name
    );

    return {
      targets: [{ name: target.name, hit: true, amount: totalDamage }],
      text: `${caster.name} поражает ${target.name} «Громовым клинком» (${totalDamage} урона)`,
    };
  }

  // 6. Клинок зелёного пламени (Green-Flame Blade)
  const isGreenFlameBlade =
    actLower.includes("клинок зелёного пламени") ||
    actLower.includes("клинок зеленого пламени") ||
    actLower.includes("green-flame blade");
  if (isGreenFlameBlade) {
    const chosenTargets = resolveTargets(state, caster, params, ctx.targetIds, ctx.center);
    const target = chosenTargets[0];
    if (!target) {
      throw new EngineError("Выберите цель для «Клинка зелёного пламени»");
    }
    const dist = distanceFt(caster, target);
    if (dist > 5) {
      throw new EngineError(`Цель слишком далеко для атаки клинком: ${dist} фт (максимум 5 фт)`);
    }

    const fallbackAbility = (caster.spells.spellcastingAbility as AbilityKey) || "CHA";
    const attackBonus =
      params.attackBonus ??
      (caster.spells.spellAttackBonus ||
        (caster.abilityMods[fallbackAbility] ?? 0) + caster.profBonus);

    const meleeWeapon = caster.attacks.find((a) => a.kind === "melee") ?? {
      id: "melee_weapon",
      name: "Оружие ближнего боя",
      attackBonus,
      damage: [{ dice: "1d8", mod: caster.abilityMods.STR ?? 0, type: "slashing" }],
      kind: "melee" as const,
      range: { normal: 5 },
      actionCost: "action" as const,
    };

    const resolution = resolveAttack(caster, target, meleeWeapon, {
      distanceFt: dist,
      allCombatants: state.combatants,
    });
    state.addLog(`${caster.name} → ${target.name}: ${resolution.text} («Клинок зелёного пламени»)`, "attack", caster.name);

    if (!resolution.hit) {
      return {
        targets: [{ name: target.name, hit: false, amount: 0 }],
        text: `${caster.name} промахивается «Клинком зелёного пламени» по ${target.name}`,
      };
    }

    let totalDamage = resolution.damage;
    dealDamage(state, target.id, resolution.damage, {
      damageType: meleeWeapon.damage[0]?.type,
      parts: resolution.damageParts,
      isCritical: resolution.crit,
      isAttack: true,
      isWeaponAttack: true,
      attackerId: caster.id,
      source: caster.id,
    });

    const mult = cantripDiceMultiplier(caster.level);
    const bonusDiceCount = mult - 1;
    if (bonusDiceCount > 0) {
      const fireBonus = rollDamage(
        [{ dice: `${bonusDiceCount}d8`, mod: 0, type: "fire" }],
        resolution.crit
      ).total;
      dealDamage(state, target.id, fireBonus, {
        damageType: "fire",
        isAttack: true,
        attackerId: caster.id,
        source: caster.id,
      });
      totalDamage += fireBonus;
      state.addLog(`🔥 Дополнительный урон огнём по первой цели: ${fireBonus}`, "damage", target.name);
    }

    // Вторая цель в пределах 5 фт от первой
    const secondary =
      chosenTargets[1] ??
      state.combatants.find(
        (c) =>
          c.id !== target.id &&
          c.id !== caster.id &&
          c.hpCurrent > 0 &&
          isHostile(caster.type, c.type) &&
          distanceFt(target, c) <= 5
      );

    const results: CastResult["targets"] = [{ name: target.name, hit: true, amount: totalDamage }];

    if (secondary) {
      const spellMod = caster.spells.spellcastingAbility
        ? (caster.abilityMods[caster.spells.spellcastingAbility as AbilityKey] ?? 0)
        : (caster.abilityMods.CHA ?? caster.abilityMods.INT ?? 0);

      const splashDice = bonusDiceCount > 0 ? `${bonusDiceCount}d8` : "";
      const splashDamage = (splashDice ? rollDice(splashDice).total : 0) + spellMod;

      if (splashDamage > 0) {
        dealDamage(state, secondary.id, splashDamage, {
          damageType: "fire",
          isAttack: false,
          attackerId: caster.id,
          source: caster.id,
        });
        state.addLog(
          `🔥 Зелёное пламя перекидывается на ${secondary.name} и наносит ${splashDamage} урона огнём!`,
          "damage",
          secondary.name
        );
        results.push({ name: secondary.name, amount: splashDamage });
      }
    }

    return {
      targets: results,
      text: `${caster.name} поражает ${target.name} «Клинком зелёного пламени»`,
    };
  }

  // 7. Ледяной кинжал (Ice Knife)
  const isIceKnife = actLower.includes("ледяной кинжал") || actLower.includes("ice knife");
  if (isIceKnife) {
    const chosenTargets = resolveTargets(state, caster, params, ctx.targetIds, ctx.center);
    const target = chosenTargets[0];
    if (!target) {
      throw new EngineError("Выберите цель для «Ледяного кинжала»");
    }
    const dist = distanceFt(caster, target);
    const maxRange = params.range?.value ?? 60;
    if (dist > maxRange) {
      throw new EngineError(`Цель слишком далеко: ${dist} фт (максимум ${maxRange} фт)`);
    }

    const fallbackAbility = (caster.spells.spellcastingAbility as AbilityKey) || "INT";
    const attackBonus =
      params.attackBonus ??
      (caster.spells.spellAttackBonus ||
        (caster.abilityMods[fallbackAbility] ?? 0) + caster.profBonus);
    const saveDC =
      params.saveDC ||
      caster.spells.spellSaveDC ||
      8 + (caster.abilityMods[fallbackAbility] ?? 0) + caster.profBonus;

    // 1. Дистанционная атака заклинанием
    const attackResolution = resolveAttack(
      caster,
      target,
      {
        id: "ice_knife_pierce",
        name: "Ледяной кинжал (Осколок)",
        attackBonus,
        damage: [{ dice: "1d10", mod: 0, type: "piercing" }],
        kind: "spell",
        range: { normal: maxRange },
        actionCost: params.actionCost,
      },
      { distanceFt: dist, allCombatants: state.combatants }
    );
    state.addLog(`${caster.name} → ${target.name}: ${attackResolution.text} (Ледяной кинжал)`, "spell", caster.name);

    if (attackResolution.hit && attackResolution.damage > 0) {
      dealDamage(state, target.id, attackResolution.damage, {
        damageType: "piercing",
        isMagicalAttack: true,
        isCritical: attackResolution.crit,
        isAttack: true,
        isWeaponAttack: false,
        attackerId: caster.id,
        source: caster.id,
      });
    }

    // 2. Взрыв осколка льда (2d6 + 1d6 за апкаст выше 1-го) в радиусе 5 фт от цели
    const extraDice = Math.max(0, slotLevel - 1);
    const coldDice = addDiceCount("2d6", extraDice);

    const aoeTargets = state.combatants.filter(
      (c) => c.hpCurrent > 0 && distanceFt(target, c) <= 5
    );

    const results: CastResult["targets"] = [
      { name: target.name, hit: attackResolution.hit, amount: attackResolution.hit ? attackResolution.damage : 0 },
    ];

    for (const victim of aoeTargets) {
      const save = rollEffectSave(state, victim, "DEX", saveDC, true, "Ледяной кинжал");
      state.addLog(`${victim.name}: ${save.text} (Взрыв осколка ледяного кинжала)`, "save", victim.name);
      if (!save.success) {
        const coldDmg = rollDice(coldDice).total;
        dealDamage(state, victim.id, coldDmg, {
          damageType: "cold",
          isAttack: false,
          attackerId: caster.id,
          source: caster.id,
        });
        state.addLog(`❄️ ${victim.name} получает ${coldDmg} урона холодом от взрыва осколка!`, "damage", victim.name);
        if (victim.id !== target.id) {
          results.push({ name: victim.name, saved: false, amount: coldDmg });
        } else {
          results[0].amount += coldDmg;
        }
      } else {
        if (victim.id !== target.id) {
          results.push({ name: victim.name, saved: true, amount: 0 });
        }
      }
    }

    return {
      targets: results,
      text: `${caster.name} применяет «Ледяной кинжал»`,
    };
  }

  // Телепортация (Теневой шаг, Туманный шаг, Шаг сквозь тень, Телепорт)
  // Только известные телепорты: раньше любая способность со словом «шаг» в названии
  // (например «Шаг ветра» монаха) превращалась в телепортацию.
  const TELEPORT_NAME =
    /(туманн\S* шаг|теневой шаг|шаг сквозь тень|шаг тени|дал[её]кий шаг|фейский шаг|телепорт|teleport|misty step|shadow step|far step|fey step)/i;
  const isTeleportAction = TELEPORT_NAME.test(ctx.label || "") || TELEPORT_NAME.test(params.name || "");

  if (isTeleportAction) {
    if (!ctx.center) {
      throw new EngineError("Выберите точку на сетке для телепортации");
    }
    const maxRange = params.range?.value ?? 30;
    const dist = distanceFt(caster, ctx.center);
    if (dist > maxRange) {
      throw new EngineError(`Слишком далеко для телепортации: ${dist} фт (максимум ${maxRange} фт)`);
    }
    if (!hasLineOfSight(caster, ctx.center, state.mapElements)) {
      throw new EngineError("Нет линии видимости до точки телепортации");
    }
    if (isCellBlocked(ctx.center, state.mapElements, state.combatants, caster.id)) {
      if (isTerrainBlocked(ctx.center, state.mapElements)) {
        throw new EngineError("Нельзя переместиться в стену или препятствие");
      }
      throw new EngineError("Целевая клетка занята другим существом");
    }

    const wasHidden = caster.isHidden;
    caster.x = ctx.center.x;
    caster.y = ctx.center.y;
    state.mark(caster.id);
    state.addLog(`${caster.name} телепортируется на ${dist} фт (${ctx.label})`, "move", caster.name);

    for (const eff of params.selfEffects ?? []) {
      applyEffect(state, caster.id, eff, caster.id);
    }

    if (wasHidden) {
      const enemies = state.combatants.filter((other) => other.hpCurrent > 0 && isHostile(caster.type, other.type));
      const seenAtDest = enemies.some(
        (e) => isInVisionCone(e, ctx.center!) && hasLineOfSight(e, ctx.center!, state.mapElements)
      );
      if (seenAtDest) {
        caster.isHidden = false;
        state.addLog(`${caster.name} выходит из теней на виду у врагов и раскрывает свою позицию!`, "system", caster.name);
      } else {
        caster.isHidden = true;
        state.addLog(`${caster.name} бесшумно перемещается по теням, оставаясь незамеченным`, "system", caster.name);
      }
    }

    return { targets: [], text: `${caster.name} телепортируется на ${dist} фт` };
  }

  // Старая концентрация обрывается ДО наложения новых эффектов: раньше сброс шёл после
  // и стирал эффекты только что сотворённого заклинания.
  if (params.concentration && caster.concentration) {
    state.addLog(
      `${caster.name} прекращает концентрацию на «${caster.concentration.spellName}»`,
      "system",
      caster.name
    );
    caster.concentration = null;
    dropConcentrationEffects(state, caster.id);
  }
  const concFlag = params.concentration ? { concentration: true } : {};
  const isSpellAction = params.type === "spell";
  const isSpellLike = isSpellAction || params.spellSlotLevel !== undefined || Boolean(params.school);

  const targets = resolveTargets(state, caster, params, ctx.targetIds, ctx.center);
  const damage = prepareDamage(params, caster, slotLevel);
  // Если у бойца не задана СЛ (лист без магии, ручное создание) — считаем от статов,
  // иначе спасброски проходят автоматически против СЛ 0
  const fallbackAbility = (caster.spells.spellcastingAbility as AbilityKey) || "WIS";
  const saveDC =
    params.saveDC ||
    caster.spells.spellSaveDC ||
    8 + (caster.abilityMods[fallbackAbility] ?? 0) + caster.profBonus;
  const attackBonus =
    params.attackBonus ??
    (caster.spells.spellAttackBonus ||
      (caster.abilityMods[fallbackAbility] ?? 0) + caster.profBonus);
  const isHealing = damage[0]?.type === "healing";

  // Проверка дальности: по точке AoE или по каждой цели
  if (ctx.center) checkSpellRange(state, caster, params, ctx.center);
  else for (const t of targets) if (t.id !== caster.id) checkSpellRange(state, caster, params, t, t);

  const results: CastResult["targets"] = [];

  // Классовые умения, меняющие заклинания (жрец Жизни, волшебник Воплощения, колдун)
  const spellLevel = Math.max(slotLevel, Number((params as any).level) || 0);
  const isEvocation = isSpellAction && /evocation|воплощ|эвокац/i.test(params.school ?? "");
  const isBlast = isSpellAction && isEldritchBlast(params.name || ctx.label || "");
  let sculptBudget =
    isEvocation && params.aoe && params.saveType && classFeature(caster, "school-of-evocation/sculpt-spells")
      ? 1 + spellLevel
      : 0;
  let healedOthers = false;
  // Умения заклинателя, дающие помеху на спасброски цели (Магическая засада скрытого плута)
  const ambushReason = (t: Combatant) => (isSpellLike ? classHooks.castSaveDisadvantage(state, caster, t) : null);

  for (const target of targets) {
    // Формовка заклинаний: союзники в области воплощения автоматически спасаются и не получают урона
    if (sculptBudget > 0 && target.id !== caster.id && !isHostile(caster.type, target.type) && !isHealing) {
      sculptBudget -= 1;
      state.addLog(`${target.name} в безопасном кармане (Формовка заклинаний)`, "save", target.name);
      results.push({ name: target.name, saved: true, amount: 0 });
      continue;
    }

    let saved: boolean | undefined;
    let hit: boolean | undefined;
    let amount = 0;
    let amountParts: DamagePart[] | undefined;
    let crit = false;

    const isTollTheDead = actLower.includes("погребальный звон") || actLower.includes("toll the dead");
    let targetDamage = damage;
    if (isTollTheDead) {
      const mult = cantripDiceMultiplier(caster.level);
      const dice = target.hpCurrent < target.hpMax ? `${mult}d12` : `${mult}d8`;
      targetDamage = [{ dice, mod: 0, type: "necrotic", save: "none" as const }];

      const save = rollEffectSave(state, target, "WIS", saveDC, true, "Погребальный звон", ambushReason(target) !== null);
      saved = save.success;
      state.addLog(`${target.name}: ${save.text} против «Погребального звона»`, "save", target.name);
      if (!save.success) {
        amount = rollDamage(targetDamage, false).total;
      } else {
        amount = 0;
      }
    } else if (params.saveType) {
      const ambush = isSpellLike ? ambushReason(target) : null;
      if (ambush) state.addLog(`${target.name}: помеха на спасбросок (${ambush})`, "save", target.name);
      const saveTypeKey = params.saveType as AbilityKey;
      const saveCondition =
        params.effects?.find((e) =>
          modSaveAdvantageForContext(target, saveTypeKey, { condition: e.condition, isSpell: isSpellLike }, state.combatants)
        )?.condition ?? params.effects?.[0]?.condition;
      const save = rollEffectSave(state, target, saveTypeKey, saveDC, isSpellLike, ctx.label, ambush !== null, {
        condition: saveCondition,
      });
      saved = save.success;
      state.addLog(`${target.name}: ${save.text}`, "save", target.name);
      if (damage.length > 0) {
        const halfOnSave = damage.some((d) => d.save === "half");
        const noSave = damage.some((d) => d.save === "none");
        if (noSave) {
          const rolled = rollDamage(damage, false);
          amount = rolled.total;
          amountParts = rolled.parts;
        } else if (!save.success || halfOnSave) {
          const rolled = rollDamage(damage, false, { halfOnSave: save.success && halfOnSave });
          amount = rolled.total;
          amountParts = rolled.parts;
        } else if (isSpellAction && spellLevel === 0 && classFeature(caster, "school-of-evocation/potent-cantrip")) {
          // Могущественный заговор: при успешном спасброске — половина урона заговора
          const rolled = rollDamage(damage, false, { halfOnSave: true });
          amount = rolled.total;
          amountParts = rolled.parts;
          state.addLog(`${target.name}: Могущественный заговор — половина урона`, "spell", caster.name);
        }
        // Увёртливость: спасбросок Ловкости на половину урона — при успехе урона нет, при провале половина
        if (
          params.saveType === "DEX" &&
          halfOnSave &&
          !noSave &&
          classFeature(target, "rogue/evasion", "monk/evasion", "hunter/evasion") &&
          !["incapacitated", "stunned", "paralyzed", "unconscious"].some((t) => hasCondition(target, t))
        ) {
          const factor = save.success ? 0 : 0.5;
          amount = Math.floor(amount * factor);
          amountParts = amountParts?.map((p) => ({ ...p, amount: Math.floor(p.amount * factor) }));
          state.addLog(`${target.name}: Увёртливость — ${save.success ? "урона нет" : "половина урона"}`, "ability", target.name);
        }
      }
    } else if (params.attackType && attackBonus && !isHealing) {
      const resolution = resolveAttack(
        caster,
        target,
        {
          id: "spell",
          name: ctx.label,
          attackBonus,
          damage: targetDamage,
          kind: "spell",
          range: { normal: params.range?.value ?? 60 },
          actionCost: params.actionCost,
        },
        { distanceFt: distanceFt(caster, target), allCombatants: state.combatants }
      );
      hit = resolution.hit;
      amount = resolution.damage;
      amountParts = resolution.damageParts;
      crit = resolution.crit;
      state.addLog(`${caster.name} → ${target.name}: ${resolution.text}`, "spell", caster.name);
    } else if (targetDamage.length > 0) {
      const rolled = rollDamage(targetDamage, false);
      amount = rolled.total;
      amountParts = rolled.parts;
    }

    // Целительство жреца Жизни для заклинаний 1+ круга: Высшее исцеление (максимум костей), Поборник жизни (+2 + круг)
    if (amount > 0 && isHealing && isSpellAction && spellLevel >= 1 && !targetDamage[0]?.temp) {
      if (classFeature(caster, "life-domain/supreme-healing")) {
        amount = targetDamage.reduce((sum, d) => sum + maxDiceTotal(d.dice) + (d.mod || 0), 0);
      }
      if (classFeature(caster, "life-domain/disciple-of-life")) amount += 2 + spellLevel;
      if (target.id !== caster.id) healedOthers = true;
    }
    // Усиленная эвокация (+ мод. Интеллекта) и воззвания колдуна для Мистического залпа
    if (amount > 0 && !isHealing && isEvocation) {
      const bonus = classFeature(caster, "school-of-evocation/empowered-evocation")?.parameters?.featureValue ?? 0;
      if (bonus > 0) {
        amount += bonus;
        amountParts = amountParts ? [...amountParts, { amount: bonus, type: amountParts[0]?.type ?? "", magical: true }] : undefined;
        state.addLog(`Усиленная эвокация: +${bonus} урона`, "spell", caster.name);
      }
    }
    if (amount > 0 && !isHealing && isBlast) {
      const blast = { damage: amount, damageParts: amountParts ?? [{ amount, type: targetDamage[0]?.type ?? "force", magical: true }] };
      const text = eldritchBlastRiders(state, caster, target, blast);
      if (text) state.addLog(`Мистический залп${text}`, "spell", caster.name);
      amount = blast.damage;
      amountParts = blast.damageParts;
    }

    if (amount > 0) {
      if (isHealing) {
        if (targetDamage[0]?.temp) grantTempHp(state, target.id, amount);
        else heal(state, target.id, amount);
        state.addLog(
          `${target.name}: ${targetDamage[0]?.temp ? "+" + amount + " временных хитов" : "восстановлено " + amount + " хитов"}`,
          "spell",
          target.name
        );
      } else {
        // Урон от бросков атаки уже описан в строке resolveAttack — не дублируем
        if (hit === undefined) {
          state.addLog(
            `${target.name} получает ${amount} урона${saved ? " (половина, спасся)" : ""}`,
            "damage",
            target.name
          );
        }
        dealDamage(state, target.id, amount, {
          damageType: targetDamage[0]?.type,
          parts: amountParts,
          isMagicalAttack: isSpellLike,
          isCritical: crit,
          isAttack: params.attackType !== undefined,
          isWeaponAttack:
            hit === undefined &&
            !isSpellLike &&
            params.attackType !== undefined &&
            params.attackType !== "spell",
          attackerId: caster.id,
          source: caster.id,
        });
        const actionLabel = (params.name || ctx.label || "").toLowerCase();
        if (actionLabel.includes("вампирск") || actionLabel.includes("vampiric")) {
          const drainHeal = Math.max(1, Math.floor(amount / 2));
          heal(state, caster.id, drainHeal);
          state.addLog(`${caster.name} поглощает жизненные силы цели (+${drainHeal} HP)`, "spell", caster.name);
        }
      }
    }

    // Эффекты накладываются при провале спасброска или при попадании
    const effectApplies = saved === undefined ? hit !== false : !saved;
    if (effectApplies) {
      const isSleepSpell = isSpellLike && (actLower.includes("усыплен") || /\bsleep\b/i.test(actLower));
      for (const eff of params.effects ?? []) {
        const sleepFlag = isSleepSpell && eff.condition === "unconscious" ? { isMagicalSleep: true } : {};
        applyEffect(state, target.id, { ...eff, ...concFlag, ...sleepFlag }, caster.id);
      }
      
      // Специфические эффекты перемещения
      const actionName = (params.name || ctx.label || "").toLowerCase();
      if (actionName.includes("волна грома")) {
        pushCombatantAway(state, target, { x: caster.x, y: caster.y }, 2);
        state.addLog(`${target.name} отброшен ударной волной на 10 фт`, "system", target.name);
      } else if (actionName.includes("терновый кнут") && hit) {
        pullCombatantTowards(state, target, { x: caster.x, y: caster.y }, 2);
        state.addLog(`${target.name} притянут терновым кнутом на 10 фт ближе`, "system", target.name);
      } else if (actionName.includes("порыв ветра")) {
        pushCombatantAway(state, target, { x: caster.x, y: caster.y }, actionName.includes("заговор") ? 1 : 3);
        state.addLog(`${target.name} отброшен порывом ветра`, "system", target.name);
      } else if (actionName.includes("хватающие лианы")) {
        pullCombatantTowards(state, target, { x: caster.x, y: caster.y }, 4);
        state.addLog(`${target.name} притянут лианами на 20 фт`, "system", target.name);
      }
    }

    if (!isHealing && target.id !== caster.id && target.hpCurrent > 0 && !target.conditions.some((c) => c.type === "paralyzed" || c.type === "unconscious")) {
      target.facing = determineFacingTowards(target, caster);
      state.mark(target.id);
    }

    results.push({ name: target.name, saved, hit, amount });
  }

  // Благословенный целитель: леча других заклинанием 1+ круга, жрец лечит и себя
  if (healedOthers && classFeature(caster, "life-domain/blessed-healer")) {
    heal(state, caster.id, 2 + spellLevel);
    state.addLog(`${caster.name}: Благословенный целитель +${2 + spellLevel} хитов`, "spell", caster.name);
  }

  // Если кастер был скрыт — применение заклинания/способности раскрывает его
  if (caster.isHidden) {
    caster.isHidden = false;
    state.addLog(`${caster.name} раскрывает свою позицию!`, "system", caster.name);
  }

  // Обычная невидимость спадает при касте (если это не сам каст невидимости)
  const isCastingInvisibility =
    params.effects?.some((e) => e.condition === "invisible" || e.condition === "greater_invisibility") ||
    params.selfEffects?.some((e) => e.condition === "invisible" || e.condition === "greater_invisibility");
  if (caster.conditions.some((c) => c.type === "invisible") && !isCastingInvisibility) {
    caster.conditions = caster.conditions.filter((c) => c.type !== "invisible");
    state.addLog(`${caster.name}: невидимость спадает после совершения действия`, "system", caster.name);
  }

  // Эффекты на себя
  for (const eff of params.selfEffects ?? []) {
    applyEffect(state, caster.id, { ...eff, ...concFlag }, caster.id);
  }

  if (params.name === "Выход из панциря" || ctx.label === "Выход из панциря") {
    caster.conditions = caster.conditions.filter((c) => c.type !== "shelled" && c.type !== "prone");
    state.mark(caster.id);
    state.addLog(`${caster.name} выходит из панциря и встает на ноги`, "ability", caster.name);
  }

  if (params.selfHeal) {
    const rolled = rollDice(params.selfHeal.dice).total + params.selfHeal.mod;
    const total = rolled + (params.selfHeal.addLevel ? caster.level : 0);
    heal(state, caster.id, total);
    state.addLog(`${caster.name}: восстановлено ${total} хитов`, "ability", caster.name);
  }

  if (params.grantsExtraAction) {
    caster.extraActions += 1;
    state.mark(caster.id);
    state.addLog(`${caster.name} получает дополнительное Действие`, "ability", caster.name);
  }

  if (params.grantsAllyAdvantage) {
    for (const target of targets) {
      if (target.id === caster.id) continue;
      applyEffect(state, target.id, { condition: "helped", durationRounds: 1 }, caster.id);
    }
  }

  // Концентрация: новая заменяет старую
  if (params.concentration) {
    const rounds = params.duration ? Math.max(1, Math.ceil(parseInt(params.duration, 10) / 6)) : 10;
    caster.concentration = {
      spellId: ctx.label,
      spellName: ctx.label,
      targetId: targets[0]?.id,
      durationRounds: Number.isFinite(rounds) ? rounds : 10,
    };

    const actionLabel = (params.name || ctx.label || "").toLowerCase();
    if (actionLabel.includes("раскален") || actionLabel.includes("heat metal")) {
      const targetId = targets[0]?.id;
      if (targetId) {
        applyEffect(state, targetId, { condition: "heat_metal", durationRounds: rounds, concentration: true }, caster.id);
      }
      const burnDice = `${2 + Math.max(0, slotLevel - 2)}d8`;
      caster.abilities = caster.abilities.filter((a) => !a.id.startsWith("heat_metal_burn"));
      caster.abilities.push({
        id: "heat_metal_burn",
        name: "Раскалённый металл (Ожог)",
        usesMax: 0,
        usesUsed: 0,
        refresh: "turn",
        parameters: {
          name: "Раскалённый металл (Ожог)",
          type: "ability",
          actionCost: "bonus",
          range: { type: "ranged", value: 60 },
          targeting: "creature",
          damage: [{ dice: burnDice, mod: 0, type: "fire", save: "none" }],
          saveType: "CON",
          effects: [{ condition: "heat_metal", durationRounds: 1 }],
          description: `Бонусное действие: повторный ожог раскаленного металла (${burnDice} огнём) по цели под действием заклинания.`,
        },
      });
    }

    state.mark(caster.id);
  }

  // Создание динамических зон заклинаний на карте (Entangle, Web, Spike Growth, Grease)
  let detectedZoneType: "entangle" | "web" | "spike_growth" | "grease" | undefined;
  if (actLower.includes("опутывание") || actLower.includes("entangle")) {
    detectedZoneType = "entangle";
  } else if (actLower.includes("паутина") || actLower.includes("web")) {
    detectedZoneType = "web";
  } else if (actLower.includes("шип") || actLower.includes("spike growth")) {
    detectedZoneType = "spike_growth";
  } else if (actLower.includes("скольжение") || actLower.includes("grease") || actLower.includes("осаливание")) {
    detectedZoneType = "grease";
  } else if (params.zoneType) {
    detectedZoneType = params.zoneType as any;
  }

  if (detectedZoneType && ctx.center) {
    const shape = params.aoe?.shape ?? (detectedZoneType === "spike_growth" ? "sphere" : "cube");
    const size = params.aoe?.size ?? (detectedZoneType === "grease" ? 10 : 20);
    const cells = getAoeCells(
      ctx.center,
      shape,
      size,
      { x: caster.x, y: caster.y },
      state.gridWidth,
      state.gridHeight
    );
    const isConc = params.concentration !== false && detectedZoneType !== "grease";
    const zoneRounds = params.duration
      ? Math.max(1, Math.ceil(parseInt(params.duration, 10) / 6))
      : detectedZoneType === "web"
      ? 600
      : detectedZoneType === "spike_growth"
      ? 100
      : 10;

    for (const cell of cells) {
      const zoneEl: MapElement = {
        id: `spell_zone_${detectedZoneType}_${cell.x}_${cell.y}_${Date.now()}_${rand().toString(36).slice(2, 7)}`,
        type: "difficult",
        x: cell.x,
        y: cell.y,
        width: 1,
        height: 1,
        properties: {
          isSpellZone: true,
          zoneType: detectedZoneType,
          spellName: ctx.label,
          casterId: caster.id,
          concentration: isConc,
          durationRounds: zoneRounds,
          saveType: (params.saveType as AbilityKey) ?? (detectedZoneType === "entangle" ? "STR" : "DEX"),
          saveDC,
          difficultTerrain: true,
          conditionOnFail: detectedZoneType === "grease" ? "prone" : detectedZoneType === "spike_growth" ? undefined : "restrained",
          damagePer5ft: detectedZoneType === "spike_growth" ? [{ dice: "2d4", mod: 0, type: "piercing" }] : undefined,
          flammable: detectedZoneType === "web",
        },
      };
      if (typeof state.addElement === "function") {
        state.addElement(zoneEl);
      } else if (state.mapElements) {
        state.mapElements.push(zoneEl);
      }
    }
    state.addLog(`🌿 ${caster.name} создаёт область заклинания «${ctx.label}» (${cells.length} клеток)`, "spell", caster.name);
  }

  const summary =
    results.length > 0
      ? results
          .map((r) => {
            const parts = [r.name];
            if (r.saved !== undefined) parts.push(r.saved ? "спасся" : "провалил");
            if (r.hit !== undefined) parts.push(r.hit ? "попадание" : "промах");
            if (r.amount) parts.push(`${r.amount}`);
            return parts.join(" ");
          })
          .join("; ")
      : "без целей";

  return { targets: results, text: summary };
}

export interface SpellDefinitionLike {
  id: string;
  name: string;
  level: number;
  parameters: ActionParameters;
}

/**
 * Сотворение заклинания. Атомарно: если цель вне дальности/видимости и т.п.,
 * ячейка и действие не тратятся (важно для пакетных ходов ИИ-мастера).
 */
export function castSpell(
  state: CombatState,
  casterId: string,
  spell: SpellDefinitionLike | string,
  opts: {
    targetIds?: string[];
    center?: Cell | null;
    slotLevel?: number;
    skipTurnCheck?: boolean;
  } = {}
): CastResult {
  const out = atomic(state, () => castSpellUnsafe(state, casterId, spell, opts));
  const level = typeof spell === "string" ? getSpellDefinition(spell)?.level ?? 1 : spell.level;
  const caster = state.get(casterId);
  if (caster) classHooks.afterSpell(state, caster, level);
  return out;
}

function castSpellUnsafe(
  state: CombatState,
  casterId: string,
  spellOrId: SpellDefinitionLike | string,
  opts: {
    targetIds?: string[];
    center?: Cell | null;
    slotLevel?: number;
    skipTurnCheck?: boolean;
  } = {}
): CastResult {
  if (!opts.skipTurnCheck) assertTurn(state, casterId);
  const caster = state.require(casterId);
  if (!canAct(caster)) throw new EngineError(`${caster.name} не может действовать`);
  if (caster.wildShape) throw new EngineError("Нельзя сотворять заклинания в облике зверя!");
  if (hasCondition(caster, "raging")) throw new EngineError("В Ярости нельзя сотворять заклинания");
  if (hasPreventOffensiveActions(caster)) throw new EngineError(`${caster.name} не может сотворять заклинания в текущем состоянии`);

  let spell: SpellDefinitionLike;
  if (typeof spellOrId === "string") {
    const def = getSpellDefinition(spellOrId);
    if (!def) throw new EngineError(`Заклинание «${spellOrId}» не найдено в библиотеке`);
    spell = {
      id: spellOrId,
      name: def.name,
      level: def.level,
      parameters: def.parameters,
    };
  } else {
    spell = spellOrId;
  }

  const params = spell.parameters;
  const slotLevel = opts.slotLevel ?? spell.level;

  // Ячейка списывается до применения — заговоры бесплатны
  if (slotLevel > 0) {
    if (slotLevel < spell.level) {
      throw new EngineError(`Нужна ячейка не ниже ${spell.level} круга`);
    }
    const slot = caster.spells.slots[slotLevel];
    if (!slot || slot.used >= slot.max) {
      throw new EngineError(`Нет свободных ячеек ${slotLevel} круга`);
    }
    caster.spells = {
      ...caster.spells,
      slots: { ...caster.spells.slots, [slotLevel]: { ...slot, used: slot.used + 1 } },
    };
  }

  payActionCost(state, caster, params.actionCost);
  // Поворот заклинателя лицом к цели или к области
  if (opts.targetIds && opts.targetIds.length > 0) {
    const firstTarget = state.get(opts.targetIds[0]);
    if (firstTarget && firstTarget.id !== casterId) {
      caster.facing = determineFacingTowards(caster, firstTarget);
    }
  } else if (opts.center) {
    caster.facing = determineFacingTowards(caster, opts.center);
  }

  // Заголовок до применения, чтобы спасброски и урон шли в логе после него
  state.addLog(
    `${caster.name} читает «${spell.name}»${slotLevel > spell.level ? ` (${slotLevel} круг)` : ""}`,
    "spell",
    caster.name
  );

  const result = applyActionParameters(state, {
    casterId,
    params,
    targetIds: opts.targetIds ?? [],
    center: opts.center ?? null,
    slotLevel,
    label: spell.name,
  });

  state.mark(casterId);
  return result;
}
