import { rollDice } from "@/lib/dnd/dice";
import { distanceFt } from "../grid";
import { askReaction } from "../reactions";
import {
  applyDamage,
  applyHealing,
  canAct,
  classFeature,
  hasCondition,
  hasNoReactions,
  hasPreventOffensiveActions,
  rollConcentrationSave,
  rollSave,
  type DamagePart,
} from "../rules";
import { coversCell } from "../movement";
import { classHooks } from "../class-hooks";
import { modDamageImmunity, modResistance } from "../feature-mods";
import { CONDITION_EFFECTS, isHostile, type AbilityKey, type AppliedEffect, type Combatant, type CombatPotion } from "../types";
import { assertTurn, CombatState, dropConcentrationEffects, EngineError, payActionCost } from "./state";
import { featureConditionImmunity } from "./primitives";
import { revertWildShape } from "./wildshape";

// ============ УРОН / ЛЕЧЕНИЕ / СОСТОЯНИЯ ============

export function dealDamage(
  state: CombatState,
  targetId: string,
  amount: number,
  opts: {
    source?: string;
    kindLabel?: string;
    damageType?: string;
    isAttack?: boolean;
    isWeaponAttack?: boolean;
    attackerId?: string;
    isMagicalAttack?: boolean;
    isCritical?: boolean;
    /** Урон по типам; сумма частей должна равняться amount. Без него весь урон считается типом damageType */
    parts?: DamagePart[];
  } = {}
): void {
  const target = state.require(targetId);
  if (amount <= 0) return;

  // Доспех Агатиса: если цель имеет временные хиты и состояние armor_of_agathys,
  // при получении урона от рукопашной атаки (в пределах 5 фт), атакующий получает урон холодом
  const agathysCond = target.conditions.find((c) => c.type === "armor_of_agathys");
  const hadTempHp = target.hpTemp > 0;
  const attackerId = opts.attackerId || opts.source;
  if (agathysCond && hadTempHp && opts.isAttack && attackerId && attackerId !== target.id) {
    const attacker = state.get(attackerId);
    if (attacker && distanceFt(target, attacker) <= 5) {
      const coldDmg = agathysCond.value ?? 5;
      state.addLog(
        `❄️ «Доспех Агатиса» наносит ${attacker.name} ${coldDmg} урона холодом в ответ на атаку!`,
        "damage",
        target.name
      );
      dealDamage(state, attacker.id, coldDmg, { damageType: "cold", isAttack: false, attackerId: target.id });
    }
  }

  // Сопротивления, иммунитеты и уязвимости считаются по каждому типу урона отдельно:
  // укус «колющий + яд» по цели с сопротивлением яду режет только ядовитую часть.
  const partsTotal = (opts.parts ?? []).reduce((sum, p) => sum + p.amount, 0);
  const parts: DamagePart[] =
    opts.parts && opts.parts.length > 0 && partsTotal === amount
      ? opts.parts
      : [{ amount, type: opts.damageType ?? "", magical: opts.isMagicalAttack }];

  const matchesTyped = (entry: string, type: string, isPhysical: boolean, isNonmagical: boolean): boolean => {
    const lower = entry.toLowerCase();
    const nonmagicalOnly =
      lower.includes("немагическ") ||
      lower.includes("nonmagical") ||
      lower.includes("non-magical") ||
      lower.includes("non magical");
    if (nonmagicalOnly) {
      if (!isPhysical || !isNonmagical) return false;
      // «piercing and slashing from nonmagical weapons» — только перечисленные типы
      const listed = ["bludgeoning", "piercing", "slashing"].filter((t) => lower.includes(t));
      return listed.length === 0 || listed.some((t) => type.includes(t)) || !/^[a-z]/.test(type);
    }
    return lower === type;
  };

  let actualAmount = 0;
  for (const part of parts) {
    if (part.amount <= 0) continue;
    const type = (part.type || "").toLowerCase();
    if (!type) {
      actualAmount += part.amount;
      continue;
    }
    const isPhysical = ["slashing", "piercing", "bludgeoning", "рубящий", "колющий", "дробящий"].some((p) =>
      type.includes(p)
    );
    const isNonmagical = !!opts.isAttack && !(part.magical ?? opts.isMagicalAttack);

    // Подавление регенерации уроном огнем или кислотой
    if (type.includes("fire") || type.includes("огонь") || type.includes("acid") || type.includes("кислот")) {
      target.suppressRegenerationUntilRound = state.round + 1;
      state.mark(targetId);
    }

    if (target.damageImmunities?.some((imm) => matchesTyped(imm, type, isPhysical, isNonmagical))) {
      state.addLog(`${target.name} имеет иммунитет к урону «${part.type}» (0 урона)`, "system", target.name);
      continue;
    }
    // Чистота тела монаха и Покровительство природы друида: иммунитет к урону ядом
    const poisonGuard = (type === "poison" || type.includes("яд")) &&
      classFeature(target, "monk/purity-of-body", "circle-of-the-land/natures-ward");
    if (poisonGuard) {
      state.addLog(`${target.name}: иммунитет к урону ядом (${poisonGuard.name})`, "system", target.name);
      continue;
    }

    // Сопротивления от умений и состояний (Ярость, тотемы, ауры) — feature-mods.ts (modResistance).
    // Холмовая руна — как Ярость; Защищённый разум пси-воина — сопротивление психической энергии
    const rageResists =
      (isPhysical && hasCondition(target, "hill_rune")) ||
      ((type === "psychic" || type.includes("психич")) && !!classFeature(target, "psi-warrior/guarded-mind"));
    const bladeWardResists =
      isPhysical &&
      hasCondition(target, "blade_ward") &&
      (opts.isWeaponAttack ?? (!!opts.isAttack && !opts.isMagicalAttack));
    const modImmune = modDamageImmunity(target, type, state.combatants);
    if (modImmune) {
      state.addLog(`${target.name}: иммунитет к урону «${part.type}» (${modImmune})`, "system", target.name);
      continue;
    }
    if (rageResists || bladeWardResists || modResistance(target, type, state.combatants) || target.damageResistances?.some((res) => matchesTyped(res, type, isPhysical, isNonmagical))) {
      const halved = Math.floor(part.amount / 2);
      state.addLog(`${target.name} имеет сопротивление к «${part.type}» (урон: ${part.amount} → ${halved})`, "system", target.name);
      actualAmount += halved;
    } else if (target.damageVulnerabilities?.some((vuln) => matchesTyped(vuln, type, isPhysical, isNonmagical))) {
      const doubled = part.amount * 2;
      state.addLog(`${target.name} имеет уязвимость к «${part.type}» (урон удвоен: ${part.amount} → ${doubled})`, "system", target.name);
      actualAmount += doubled;
    } else {
      actualAmount += part.amount;
    }
  }

  if (actualAmount <= 0) return;

  // Изгнание (Изгнание нежити) проходит, когда существо получает урон
  if (hasCondition(target, "turned")) {
    target.conditions = target.conditions.filter((c) => c.type !== "turned");
    state.addLog(`${target.name} больше не изгнан — получил урон`, "system", target.name);
  }

  // Невероятное уклонение (Плут 5 ур): реакцией уполовинивает урон от атаки
  const hasUncannyDodge =
    !!classFeature(target, "rogue/uncanny-dodge", "hunter/uncanny-dodge") ||
    (target.level >= 5 && (target.className?.toLowerCase().includes("плут") || target.className?.toLowerCase().includes("rogue"))) ||
    target.abilities.some((a) => a.name.includes("Невероятное уклонение") || a.name.includes("Uncanny Dodge"));
  // «Атакующий, которого вы видите»: ослеплённый не видит никого, невидимый и скрытый атакующий не виден
  const dodgeAttacker = attackerId ? state.get(attackerId) : undefined;
  const canSeeAttacker =
    !hasCondition(target, "blinded") &&
    !(dodgeAttacker && (dodgeAttacker.isHidden || dodgeAttacker.conditions.some((c) => c.type === "invisible" || c.type === "greater_invisibility")));

  if (hasUncannyDodge && canSeeAttacker && !target.reactionUsed && !hasNoReactions(target) && canAct(target) && opts.isAttack && actualAmount > 1) {
    const halved = Math.floor(actualAmount / 2);
    const choice = askReaction(target, {
      title: "Использовать «Невероятное уклонение»?",
      text: `${dodgeAttacker?.name ?? "Противник"} попадает по цели: ${target.name} — ${actualAmount} урона.`,
      options: [{ id: "uncanny-dodge", label: `Невероятное уклонение: урон ${actualAmount} → ${halved}` }],
    });
    if (choice) {
      target.reactionUsed = true;
      state.addLog(
        `🛡️ ${target.name} использует «Невероятное уклонение» реакцией! (урон снижен вдвое: ${actualAmount} → ${halved})`,
        "ability",
        target.name
      );
      actualAmount = halved;
    }
  }

  // Подклассы Воина: Парирование, Защитное поле, ослабленные атаки
  actualAmount = classHooks.reduceDamage(state, target, actualAmount, {
    isAttack: opts.isAttack,
    attackerId,
    damageType: opts.damageType,
  });

  if (actualAmount <= 0) return;

  // Самурай ждёт дополнительного хода: пока он не наступил, урон по нему не засчитывается
  if (classHooks.shield(target)) {
    state.addLog(`${target.name} держится на силе духа — урон не засчитан`, "system", target.name);
    return;
  }
  classHooks.noteDamage(state, attackerId, targetId);

  // Дикий облик: урон поглощается пулом хитов формы зверя
  if (target.wildShape) {
    const beastHp = target.hpCurrent;
    if (actualAmount < beastHp) {
      target.hpCurrent = beastHp - actualAmount;
      state.mark(targetId);
      state.addLog(
        `${target.name} (Облик: ${target.wildShape.formName}) получает ${actualAmount} урона (Осталось ${target.hpCurrent}/${target.hpMax} HP зверя)`,
        "damage",
        target.name
      );
      // Проверка концентрации в облике зверя
      if (target.concentration) {
        const save = rollConcentrationSave(target, actualAmount);
        if (!save.success) {
          state.addLog(
            `${target.name} теряет концентрацию на «${target.concentration.spellName}» (${save.text})`,
            "save",
            target.name
          );
          target.concentration = null;
          dropConcentrationEffects(state, targetId);
        } else {
          state.addLog(`${target.name} удерживает концентрацию (${save.text})`, "save", target.name);
        }
      }
      return;
    } else {
      const overflow = actualAmount - beastHp;
      revertWildShape(state, targetId, { overflowDamage: overflow });
      return;
    }
  }

  const hpBefore = target.hpCurrent;
  const res = applyDamage(target, actualAmount);
  const wasAlive = target.hpCurrent > 0;
  target.hpCurrent = res.hpCurrent;
  target.hpTemp = res.hpTemp;
  state.mark(targetId);

  // Снятие Доспеха Агатиса при исчерпании временных хитов
  if (target.hpTemp <= 0 && target.conditions.some((c) => c.type === "armor_of_agathys")) {
    target.conditions = target.conditions.filter((c) => c.type !== "armor_of_agathys");
    state.addLog(`❄️ «Доспех Агатиса» на ${target.name} рассеивается (временные хиты исчерпаны)`, "system", target.name);
  }

  // Урон нанесён: ответные умения классов (Ответный удар, шипы, поддержание Ярости)
  classHooks.damaged(state, target, attackerId ? state.get(attackerId) : undefined, actualAmount, {
    isAttack: opts.isAttack,
    damageType: opts.damageType,
  });

  if (res.absorbed > 0) {
    state.addLog(
      `${target.name}: ${res.absorbed} поглощено временными хитами`,
      "damage",
      target.name
    );
  }

  // Концентрация проверяется от полного полученного урона
  if (target.concentration && target.hpCurrent > 0) {
    const save = rollConcentrationSave(target, actualAmount);
    if (!save.success) {
      state.addLog(
        `${target.name} теряет концентрацию на «${target.concentration.spellName}» (${save.text})`,
        "save",
        target.name
      );
      target.concentration = null;
      dropConcentrationEffects(state, targetId);
    } else {
      state.addLog(`${target.name} удерживает концентрацию (${save.text})`, "save", target.name);
    }
  }

  // Воспламеняющиеся зоны заклинаний (Паутина) сгорают при получении урона огнём
  const isFire = (opts.damageType || "").toLowerCase() === "fire" || (opts.parts ?? []).some((p) => p.type === "fire");
  if (isFire) {
    const webZones = state.mapElements.filter(
      (el) => el.properties?.isSpellZone && el.properties.flammable && coversCell(el, { x: target.x, y: target.y })
    );
    for (const web of webZones) {
      if (typeof state.removeElement === "function") {
        state.removeElement(web.id);
      } else {
        state.mapElements = state.mapElements.filter((e) => e.id !== web.id);
      }
      const burnDmg = rollDice("2d4").total;
      state.addLog(`🔥 Паутина под ${target.name} вспыхивает от огня и сгорает! (+${burnDmg} урона огнем)`, "damage", target.name);
      const res = applyDamage(target, burnDmg);
      target.hpCurrent = res.hpCurrent;
      target.hpTemp = res.hpTemp;
      state.mark(target.id);
    }
  }

  if (wasAlive && target.hpCurrent <= 0) {
    // Стойкость перед смертью самурая: сознание держится до дополнительного хода
    if (classHooks.onDrop(state, target, hpBefore, actualAmount - res.absorbed)) return;

    // Непреклонная ярость варвара: в ярости спасбросок ТЕЛ Сл 10 (+5 за каждое срабатывание) — остаётся 1 хит
    if (hasCondition(target, "raging") && classFeature(target, "barbarian/relentless-rage")) {
      const counter = target.conditions.find((c) => c.type === "relentless_rage");
      const dc = 10 + 5 * (counter?.value ?? 0);
      const save = rollSave(target, "CON", dc);
      target.conditions = [
        ...target.conditions.filter((c) => c.type !== "relentless_rage"),
        { type: "relentless_rage", value: (counter?.value ?? 0) + 1 },
      ];
      if (save.success) {
        target.hpCurrent = 1;
        state.addLog(`${target.name}: Непреклонная ярость — остаётся с 1 хитом (${save.text})`, "ability", target.name);
        state.mark(targetId);
        return;
      }
      state.addLog(`${target.name}: Непреклонная ярость не помогла (${save.text})`, "ability", target.name);
    }

    // Стойкость нежити (Undead Fortitude): спасбросок ТЕЛ Сл 5 + урон, если урон не излучением и не критический
    const hasUndeadFortitude = target.monsterTraits?.some((t) => {
      const n = (t.name || "").toLowerCase();
      return n.includes("стойкость нежити") || n.includes("undead fortitude");
    });
    const dt = (opts.damageType || "").toLowerCase();
    const isRadiant = dt.includes("radiant") || dt.includes("излучение") || dt.includes("свет");
    const isCrit = !!opts.isCritical;

    if (hasUndeadFortitude && !isRadiant && !isCrit) {
      const dc = 5 + actualAmount;
      const save = rollSave(target, "CON", dc);
      if (save.success) {
        target.hpCurrent = 1;
        state.addLog(
          `💀 ${target.name} использует «Стойкость нежити» и остаётся с 1 HP! (${save.text})`,
          "ability",
          target.name
        );
        state.mark(targetId);
        return;
      } else {
        state.addLog(
          `💀 ${target.name}: «Стойкость нежити» провалена (${save.text})`,
          "ability",
          target.name
        );
      }
    }

    // При 0 HP концентрация сбрасывается автоматически
    if (target.concentration) {
      state.addLog(
        `${target.name} падает без сознания и теряет концентрацию на «${target.concentration.spellName}»`,
        "system",
        target.name
      );
      target.concentration = null;
      dropConcentrationEffects(state, targetId);
    }
    // Без сознания существо падает ничком (PHB, «Состояния»): очнувшись, оно лежит —
    // атакует с помехой, пока не встанет за половину скорости
    target.conditions = [
      ...target.conditions.filter((c) => c.type !== "unconscious" && c.type !== "stable" && c.type !== "prone"),
      { type: "unconscious" },
      { type: "prone" },
    ];
    state.addLog(`${target.name} падает без сознания!`, "damage", target.name);
    classHooks.creatureDown(state, target);

    // Благословение Тёмного (колдун Исчадия): опустив хиты врага до 0, получает временные хиты
    const killer = attackerId ? state.get(attackerId) : undefined;
    const blessing = killer && killer.id !== target.id && isHostile(killer.type, target.type)
      ? classFeature(killer, "the-fiend/dark-ones-blessing")?.parameters?.featureValue
      : undefined;
    if (killer && blessing) {
      grantTempHp(state, killer.id, blessing);
      state.addLog(`${killer.name}: Благословение Тёмного — ${blessing} временных хитов`, "ability", killer.name);
    }
  } else if (!wasAlive && target.hpCurrent <= 0) {
    // Урон по персонажу с 0 HP: добавляет провал спасброска от смерти
    let dsCond = target.conditions.find((cond) => cond.type === "death_save");
    let successes = dsCond?.duration ?? 0;
    let failures = (dsCond?.value ?? 0) + 1;
    target.conditions = target.conditions.filter((cond) => cond.type !== "stable");
    if (failures >= 3) {
      target.conditions = [
        ...target.conditions.filter((cond) => cond.type !== "death_save"),
        { type: "dead" },
      ];
      state.addLog(`${target.name} погибает от полученного урона!`, "damage", target.name);
    } else {
      target.conditions = [
        ...target.conditions.filter((cond) => cond.type !== "death_save"),
        { type: "death_save", duration: successes, value: failures },
      ];
      state.addLog(
        `${target.name} получает урон при 0 HP: +1 провал спасброска от смерти (${failures}/3)!`,
        "damage",
        target.name
      );
    }
  }
}

export function heal(state: CombatState, targetId: string, amount: number): void {
  const target = state.require(targetId);
  if (amount <= 0) return;
  const before = target.hpCurrent;
  target.hpCurrent = applyHealing(target, amount);
  // Лечение выше 0 поднимает на ноги и сбрасывает спасброски от смерти
  if (before <= 0 && target.hpCurrent > 0) {
    target.conditions = target.conditions.filter(
      (c) => c.type !== "unconscious" && c.type !== "stable" && c.type !== "death_save"
    );
  }
  state.mark(targetId);
}

export function grantTempHp(state: CombatState, targetId: string, amount: number): void {
  const target = state.require(targetId);
  // Временные хиты не складываются — берётся большее значение
  target.hpTemp = Math.max(target.hpTemp, amount);
  state.mark(targetId);
}

/**
 * Использование зелья в бою (стоит ровно 1 бонусное действие по правилам D&D 5e).
 */
export function drinkPotion(
  state: CombatState,
  combatantId: string,
  potionId?: string
): {
  potion: CombatPotion;
  hpHealed: number;
  tempHp?: number;
  buffEffect?: string;
  effectSummary: string;
} {
  const c = state.require(combatantId);

  if (c.hpCurrent <= 0) {
    throw new EngineError("Боец без сознания не может пить зелье");
  }
  if (!canAct(c)) {
    throw new EngineError(`${c.name} не может действовать`);
  }
  if (hasPreventOffensiveActions(c)) {
    throw new EngineError(`${c.name} не может пить зелье в текущем состоянии`);
  }

  if (c.bonusActionUsed) {
    throw new EngineError("Бонусное действие уже использовано в этом раунде");
  }

  if (!c.potions || c.potions.length === 0) {
    throw new EngineError("Зелье не найдено или закончилось");
  }

  const potionIndex = c.potions.findIndex(
    (p) =>
      (potionId && (p.id === potionId || p.name.toLowerCase() === potionId.toLowerCase())) ||
      (!potionId && p.quantity > 0)
  );

  if (potionIndex === -1 || c.potions[potionIndex].quantity <= 0) {
    throw new EngineError("Зелье не найдено или закончилось");
  }

  const potion = c.potions[potionIndex];
  potion.quantity -= 1;
  c.bonusActionUsed = true;

  let hpHealed = 0;
  let tempHp = potion.tempHp;
  let buffEffect = potion.buffEffect;
  const effectSummaries: string[] = [];

  // Эффект лечения
  if (potion.type === "heal" || potion.formula) {
    const formula = potion.formula || "2d4+2";
    let rolled = 0;
    try {
      rolled = rollDice(formula).total;
    } catch {
      rolled = 7;
    }
    const beforeHp = c.hpCurrent;
    heal(state, c.id, rolled);
    hpHealed = c.hpCurrent - beforeHp;
    effectSummaries.push(`восстановлено ${hpHealed} HP (бросок: ${rolled}) [${c.hpCurrent}/${c.hpMax}]`);
  }

  // Временные хиты
  if (potion.tempHp) {
    grantTempHp(state, c.id, potion.tempHp);
    tempHp = c.hpTemp;
    effectSummaries.push(`временные хиты: ${c.hpTemp}`);
  }

  // Бафф / Состояние
  if (potion.buffEffect) {
    if (!c.conditions.some((cond) => cond.type === potion.buffEffect)) {
      applyEffect(state, c.id, {
        condition: potion.buffEffect,
        durationRounds: 10,
      }, c.id);
    }
    buffEffect = potion.buffEffect;
    effectSummaries.push(`эффект «${potion.buffEffect}»`);
  }

  const effectSummary = effectSummaries.length > 0 ? effectSummaries.join(", ") : "эффект применён";
  state.addLog(`🧪 ${c.name} выпивает «${potion.name}» (Бонусное действие): ${effectSummary}`, "system");
  state.mark(c.id);

  return {
    potion,
    hpHealed,
    tempHp,
    buffEffect,
    effectSummary,
  };
}

export function applyEffect(
  state: CombatState,
  targetId: string,
  effect: AppliedEffect,
  sourceId?: string
): void {
  const target = state.require(targetId);
  if (target.conditionImmunities?.some((imm) => imm.toLowerCase() === effect.condition.toLowerCase())) {
    state.addLog(`${target.name} имеет иммунитет к состоянию «${effect.condition}»`, "system", target.name);
    return;
  }
  const immuneBy = featureConditionImmunity(state, target, effect.condition, effect);
  if (immuneBy) {
    const label = CONDITION_EFFECTS[effect.condition]?.name ?? effect.condition;
    state.addLog(`${target.name} не поддаётся состоянию «${label}» (${immuneBy})`, "system", target.name);
    return;
  }
  const label = CONDITION_EFFECTS[effect.condition]?.name ?? effect.condition;

  target.conditions = [
    ...target.conditions.filter((c) => c.type !== effect.condition),
    {
      type: effect.condition,
      duration: effect.durationRounds,
      source: sourceId,
      saveType: effect.saveType,
      saveDC: effect.saveDC,
      value: effect.value,
      ...(effect.concentration ? { concentration: true } : {}),
    },
  ];

  if (effect.condition === "restrained") {
    if (!target.abilities.some((a) => a.id === "escape_restrained")) {
      target.abilities.push({
        id: "escape_restrained",
        name: "Освободиться из пут",
        usesMax: 0,
        usesUsed: 0,
        refresh: "turn",
        parameters: {
          name: "Освободиться из пут",
          type: "ability",
          actionCost: "action",
          range: { type: "self" },
          damage: [],
          targeting: "self",
          description: "Действие: совершить проверку Силы против СЛ заклинания, чтобы вырваться из пут/паутины.",
        },
      });
    }
  }

  // Специфические эффекты зачарования оружия и заклинаний
  if (effect.condition === "shillelagh") {
    const wisMod = target.abilityMods.WIS ?? (target.abilityMods.CHA ?? (target.abilityMods.INT ?? 0));
    const atkBonus = target.profBonus + wisMod;
    const existingAtk = target.attacks.find((a) => a.id === "shillelagh_attack");
    if (existingAtk) {
      existingAtk.attackBonus = atkBonus;
      existingAtk.damage = [{ dice: "1d8", mod: wisMod, type: "bludgeoning", magical: true }];
    } else {
      target.attacks.unshift({
        id: "shillelagh_attack",
        name: "Дубинка / Посох (Шиллейла)",
        kind: "melee",
        attackBonus: atkBonus,
        damage: [{ dice: "1d8", mod: wisMod, type: "bludgeoning", magical: true }],
        range: { normal: 5 },
        actionCost: "action",
        description: "Магический урон 1к8 + мод. МУД. Усилено заклинанием «Дубинка».",
      });
    }
    state.addLog(`✨ Оружие ${target.name} зачаровано силой природы (1к8+${wisMod} маг. урона)!`, "spell", target.name);
  } else if (effect.condition === "flame_blade") {
    const mod = target.abilityMods[target.spells.spellcastingAbility as AbilityKey] ?? (target.abilityMods.WIS ?? 0);
    const atkBonus = target.profBonus + mod;
    const existingAtk = target.attacks.find((a) => a.id === "flame_blade_attack");
    if (!existingAtk) {
      target.attacks.unshift({
        id: "flame_blade_attack",
        name: "Пламенеющий клинок",
        kind: "melee",
        attackBonus: atkBonus,
        damage: [{ dice: "3d6", mod: 0, type: "fire", magical: true }],
        range: { normal: 5 },
        actionCost: "action",
        description: "Огненный клинок: 3к6 урона огнём за Действие.",
      });
    }
    state.addLog(`🔥 В руке ${target.name} вспыхивает пламенеющий клинок (3к6 огня)!`, "spell", target.name);
  } else if (effect.condition === "shadow_blade") {
    const dexMod = target.abilityMods.DEX ?? 0;
    const strMod = target.abilityMods.STR ?? 0;
    const mod = Math.max(dexMod, strMod);
    const atkBonus = target.profBonus + mod;
    const existingAtk = target.attacks.find((a) => a.id === "shadow_blade_attack");
    if (!existingAtk) {
      target.attacks.unshift({
        id: "shadow_blade_attack",
        name: "Теневой клинок",
        kind: "melee",
        finesse: true,
        attackBonus: atkBonus,
        damage: [{ dice: "2d8", mod, type: "psychic", magical: true }],
        range: { normal: 5, long: 60 },
        actionCost: "action",
        description: "Теневой клинок: 2к8 психического урона + мод. ЛОВ. Фехтовальное, метательное (20/60 фт).",
      });
    }
    state.addLog(`🌑 В руке ${target.name} материализуется клинок из теней (2к8 психического урона)!`, "spell", target.name);
  }

  state.mark(targetId);
  state.addLog(`${target.name}: наложено «${label}»`, "ability", target.name);
}

export function removeCondition(state: CombatState, targetId: string, type: string): void {
  const target = state.require(targetId);
  target.conditions = target.conditions.filter((c) => c.type !== type);
  if (type === "shillelagh") {
    target.attacks = target.attacks.filter((a) => a.id !== "shillelagh_attack");
    state.addLog(`Действие зачарования «Дубинка» у ${target.name} рассеялось`, "system", target.name);
  } else if (type === "flame_blade") {
    target.attacks = target.attacks.filter((a) => a.id !== "flame_blade_attack");
  } else if (type === "shadow_blade") {
    target.attacks = target.attacks.filter((a) => a.id !== "shadow_blade_attack");
  }
  state.mark(targetId);
}
