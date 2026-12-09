import { rethrowIfPrompt } from "../reactions";
import { distanceFt } from "../grid";
import {
  canAct,
  canPayForAttack,
  checkReach,
  classFeature,
  consumeAttackConditions,
  hasCondition,
  hasPreventOffensiveActions,
  payForAttack,
  resolveAttack,
  rollDamage,
  type AttackResolution,
} from "../rules";
import {
  computeVisibilityStatus,
  determineFacingTowards,
  hasCoverBetween,
  hasLineOfSight,
  isInVisionCone,
} from "../movement";
import { sneakAttackDice } from "../library-data";
import { classHooks, type HitResolution } from "../class-hooks";
import { modDamageBonuses, modReachBonus } from "../feature-mods";
import { armedRider } from "../fighter-pool";
import { isHostile, type Attack, type CombatAbility, type Combatant, type DamageRoll } from "../types";
import { assertTurn, CombatState, EngineError, turnKey } from "./state";
import { eldritchBlastRiders, isEldritchBlast, isUndeadOrFiend, lowestFreeSlot } from "./primitives";
import { dealDamage } from "./damage";

// ============ АТАКА ============

export interface AttackOutcome {
  hit: boolean;
  crit: boolean;
  damage: number;
  text: string;
  targetHp: number;
  attackerId?: string;
  targetId?: string;
  attack?: Attack;
}

/**
 * Бонус к КД цели от укрытия (PHB: половинное +2, три четверти +5).
 * Считается по элементам карты и существам на линии между атакующим и целью.
 */
function attackCoverBonus(state: CombatState, attacker: Combatant, target: Combatant): number {
  const others = state.combatants.filter((c) => c.id !== attacker.id && c.id !== target.id);
  const cover = hasCoverBetween(attacker, target, state.mapElements, others);
  if (cover === "three_quarters") return 5;
  if (cover === "half") return 2;
  return 0;
}

function markSneakAttackUsed(state: CombatState, attacker: Combatant): void {
  attacker.conditions = [
    ...attacker.conditions.filter((c) => c.type !== "sneak_used"),
    { type: "sneak_used", source: turnKey(state) },
  ];
  state.mark(attacker.id);
}

/** Есть ли дееспособный союзник атакующего вплотную (5 фт / 1 клетка) к цели — условие Скрытой атаки */
function allyAdjacentTo(state: CombatState, attacker: Combatant, target: Combatant): boolean {
  return state.combatants.some(
    (c) =>
      c.id !== attacker.id &&
      c.id !== target.id &&
      c.hpCurrent > 0 &&
      !isHostile(attacker.type, c.type) &&
      isHostile(c.type, target.type) &&
      !c.conditions.some((cond) => ["unconscious", "paralyzed", "petrified", "stunned", "incapacitated"].includes(cond.type)) &&
      distanceFt(c, target) <= 5
  );
}

/**
 * Добавки к попаданию оружием: бонус Ярости и Божественная кара.
 * Меняет resolution (урон и его части), возвращает текст для лога.
 */
function applyWeaponHitRiders(
  state: CombatState,
  attacker: Combatant,
  target: Combatant,
  attack: Attack,
  resolution: HitResolution
): string {
  let text = "";
  const weaponPart = resolution.damageParts[0];

  // Постоянные прибавки к урону от умений и состояний (Ярость и ей подобные): feature-mods.ts
  for (const bonus of modDamageBonuses(attacker, attack)) {
    resolution.damage += bonus.amount;
    resolution.damageParts.push({ amount: bonus.amount, type: weaponPart?.type ?? "", magical: weaponPart?.magical });
    text += `, ${bonus.label} +${bonus.amount}`;
  }

  if (hasCondition(attacker, "smite_ready") && attack.kind === "melee" && !attack.usesSpellAttack) {
    const slotLevel = lowestFreeSlot(attacker);
    if (slotLevel !== null) {
      const diceCount = Math.min(5, 1 + slotLevel) + (isUndeadOrFiend(target) ? 1 : 0);
      const smite = rollDamage([{ dice: `${diceCount}d8`, mod: 0, type: "radiant" }], resolution.crit);
      resolution.damage += smite.total;
      resolution.damageParts.push({ amount: smite.total, type: "radiant", magical: true });
      attacker.spells.slots[slotLevel] = {
        ...attacker.spells.slots[slotLevel],
        used: attacker.spells.slots[slotLevel].used + 1,
      };
      attacker.conditions = attacker.conditions.filter((c) => c.type !== "smite_ready");
      state.mark(attacker.id);
      text += `, Божественная кара (ячейка ${slotLevel}-го круга) ${diceCount}к8${resolution.crit ? " ×2 за крит" : ""} = ${smite.total}`;
    }
  }

  // Мучительный и Отталкивающий взрыв для атаки «Мистический заряд»
  if (isEldritchBlast(attack.name)) text += eldritchBlastRiders(state, attacker, target, resolution);

  const isWeapon = attack.kind !== "spell" && !attack.usesSpellAttack && !isEldritchBlast(attack.name);
  const extra = (label: string, roll: DamageRoll) => {
    const rolled = rollDamage([{ ...roll, type: roll.type || weaponPart?.type || "" }], resolution.crit);
    resolution.damage += rolled.total;
    resolution.damageParts.push({
      amount: rolled.total,
      type: roll.type || weaponPart?.type || "",
      magical: roll.type === "radiant" || weaponPart?.magical,
    });
    text += `, ${label} ${roll.dice}${resolution.crit ? " ×2 за крит" : ""} = ${rolled.total}`;
  };
  const oncePerTurn = (marker: string) => {
    if (attacker.conditions.some((c) => c.type === marker && c.source === turnKey(state))) return false;
    attacker.conditions = [
      ...attacker.conditions.filter((c) => c.type !== marker),
      { type: marker, source: turnKey(state) },
    ];
    return true;
  };

  // Божественный удар домена Жизни: раз в ход при попадании оружием
  const divineStrike = classFeature(attacker, "life-domain/divine-strike");
  const divineStrikeDie = divineStrike?.parameters?.damage?.[0];
  if (isWeapon && divineStrikeDie && oncePerTurn("divine_strike_used")) {
    extra("Божественный удар", divineStrikeDie);
  }

  // Улучшенная божественная кара: каждое попадание рукопашным оружием
  const radiant = classFeature(attacker, "paladin/radiant-strikes")?.parameters?.damage?.[0];
  if (isWeapon && attack.kind === "melee" && radiant) {
    extra("Улучшенная божественная кара", radiant);
  }

  // Убийца колоссов: раз в ход по раненой цели
  const colossus = classFeature(attacker, "hunter/colossus-slayer")?.parameters?.damage?.[0];
  if (isWeapon && colossus && target.hpCurrent < target.hpMax && oncePerTurn("colossus_slayer_used")) {
    extra("Убийца колоссов", colossus);
  }

  // Сильный критический удар варвара: лишние кости оружия при крите в ближнем бою
  const brutal = classFeature(attacker, "barbarian/brutal-critical")?.parameters?.featureValue ?? 0;
  const weaponDie = attack.damage[0]?.dice?.match(/^\d*d(\d+)$/)?.[1];
  if (resolution.crit && isWeapon && attack.kind === "melee" && brutal > 0 && weaponDie) {
    const rolled = rollDamage([{ dice: `${brutal}d${weaponDie}`, mod: 0, type: weaponPart?.type ?? "" }], false);
    resolution.damage += rolled.total;
    resolution.damageParts.push({ amount: rolled.total, type: weaponPart?.type ?? "", magical: weaponPart?.magical });
    text += `, Сильный критический удар ${brutal}к${weaponDie} = ${rolled.total}`;
  }

  // Подклассы Воина: заряженные приёмы, выстрелы, силы и руны срабатывают на попадании
  text += classHooks.hitRiders(state, attacker, target, attack, resolution);

  return text;
}

/** Готовая к применению Скрытая атака, если условия соблюдены (D&D 5e) */
export function findSneakAttack(
  state: CombatState,
  attacker: Combatant,
  target: Combatant,
  attack: Attack,
  advantage: boolean,
  hasDisadvantage: boolean
): { dice: string; ability?: CombatAbility; reason?: string } | null {
  const isRogue =
    attacker.className?.toLowerCase().includes("плут") ||
    attacker.className?.toLowerCase().includes("rogue") ||
    attacker.abilities.some((a) => a.name.startsWith("Скрытая атака") || a.id === "sneak_attack");

  if (!isRogue) return null;

  const ability = attacker.abilities.find((a) => a.name.startsWith("Скрытая атака") || a.id === "sneak_attack");
  if (ability && ability.usesMax > 0 && ability.usesUsed >= ability.usesMax) return null;

  // Один раз за ход — даже если плут определён по классу и способности с лимитом у него нет
  if (attacker.conditions.some((c) => c.type === "sneak_used" && c.source === turnKey(state))) return null;

  // 1. По правилам D&D 5e: при наличии Помехи Скрытая атака НЕ работает ни при каких условиях
  if (hasDisadvantage) return null;

  // 2. Только фехтовальным (finesse) или дальнобойным (ranged) оружием
  const eligible = attack.finesse || attack.kind === "ranged";
  if (!eligible) return null;

  // 3. Условие срабатывания: Преимущество ИЛИ дееспособный союзник в 5 фт от цели
  // Умения подклассов разрешают её и без этого (Лихая удаль, Проницательный бой)
  const hasAllyAdjacent = allyAdjacentTo(state, attacker, target);
  const reason = advantage || hasAllyAdjacent ? undefined : classHooks.sneakAllowed(state, attacker, target, attack) ?? undefined;
  if (!advantage && !hasAllyAdjacent && !reason) return null;

  const dice = ability?.parameters?.damage?.[0]?.dice || sneakAttackDice(attacker.level || 1);
  return { dice, ability, reason };
}

/**
 * Скрытая атака при попадании: бросает кости, прибавляет урон к попаданию и отмечает ход.
 * Возвращает текст для строки атаки (пустой, если Скрытая атака не сработала).
 */
function applySneakAttack(
  state: CombatState,
  attacker: Combatant,
  target: Combatant,
  attack: Attack,
  res: Pick<AttackResolution, "roll" | "hasDisadvantage" | "crit" | "damage" | "damageParts">
): string {
  const sneak = findSneakAttack(state, attacker, target, attack, res.roll.mode === "advantage", res.hasDisadvantage);
  if (!sneak) return "";
  const bonus = rollDamage([{ dice: sneak.dice, mod: 0, type: attack.damage[0]?.type ?? "piercing" }], res.crit);
  res.damage += bonus.total;
  res.damageParts.push({ amount: bonus.total, type: res.damageParts[0]?.type ?? "piercing", magical: res.damageParts[0]?.magical });
  if (sneak.ability) sneak.ability.usesUsed += 1;
  markSneakAttackUsed(state, attacker);
  let text = `, скрытая атака ${sneak.dice}${res.crit ? " (удвоена критом)" : ""} = ${bonus.total}`;
  if (sneak.reason) text += ` (${sneak.reason})`;
  text += classHooks.sneakDealt(state, attacker, target, attack, { dice: sneak.dice, amount: bonus.total, crit: res.crit });
  return text;
}

export function performAttack(
  state: CombatState,
  attackerId: string,
  targetId: string,
  attackId: string,
  opts: {
    manualAdvantage?: boolean;
    manualDisadvantage?: boolean;
    skipTurnCheck?: boolean;
    skipCost?: boolean;
  } = {}
): AttackOutcome {
  const outcome = performAttackUnmarked(state, attackerId, targetId, attackId, opts);
  // Запоминаем последнюю атаку в ходу: Ошеломляющему удару нужно попадание, Сокрушителю орды — первая цель
  const attacker = state.get(attackerId);
  const attack = attacker?.attacks.find((a) => a.id === attackId);
  if (attacker && attack) {
    attacker.conditions = [
      ...attacker.conditions.filter((c) => c.type !== "last_attack"),
      { type: "last_attack", source: `${turnKey(state)}|${targetId}|${outcome.hit ? 1 : 0}|${attack.kind}` },
    ];
  }
  return outcome;
}

function performAttackUnmarked(
  state: CombatState,
  attackerId: string,
  targetId: string,
  attackId: string,
  opts: {
    manualAdvantage?: boolean;
    manualDisadvantage?: boolean;
    skipTurnCheck?: boolean;
    skipCost?: boolean;
  } = {}
): AttackOutcome {
  if (!opts.skipTurnCheck) assertTurn(state, attackerId);

  const attacker = state.require(attackerId);
  let target = state.require(targetId);

  if (target.hpCurrent <= 0) throw new EngineError(`${target.name} уже выведен из боя`);
  if (hasPreventOffensiveActions(attacker)) throw new EngineError(`${attacker.name} не может атаковать в текущем состоянии`);

  const attack = attacker.attacks.find((a) => a.id === attackId);
  if (!attack) throw new EngineError("Атака не найдена");

  if (!opts.skipCost) {
    const pay = canPayForAttack(attacker, attack);
    if (!pay.ok) throw new EngineError(pay.reason ?? "Нельзя совершить атаку");
  }

  // Атака с выпадом: досягаемость рукопашной атаки +5 футов
  const lunging = attack.kind === "melee" && !!armedRider(attacker, "battlemaster/lunging-attack");
  // Досягаемость от умений (Ярость великана): feature-mods.ts
  const extraReach = attack.kind === "melee" ? (lunging ? 5 : 0) + modReachBonus(attacker) : 0;
  const reach = checkReach(
    attacker,
    target,
    extraReach > 0
      ? { ...attack, range: { ...attack.range, normal: attack.range.normal + extraReach, long: undefined } }
      : attack,
    state.mapElements
  );
  if (!reach.ok) throw new EngineError(reach.reason ?? "Цель недосягаема");

  const coverBonus = attackCoverBonus(state, attacker, target);

  // Эхо-мученик: эхо рыцаря принимает бросок атаки вместо союзника
  const martyr = classHooks.preAttack(state, attacker, target, attack);
  if (martyr) {
    if (!opts.skipCost) Object.assign(attacker, payForAttack(attacker, attack));
    state.mark(attackerId);
    state.addLog(martyr.text, "attack", attacker.name);
    return { hit: false, crit: false, damage: 0, text: martyr.text, targetHp: target.hpCurrent };
  }

  const isDualAttack =
    attack.actionCost === "action+bonus" ||
    (attack.damage.length >= 2 &&
      (attack.name.toLowerCase().includes("парн") ||
        attack.name.toLowerCase().includes("двойн") ||
        attack.name.toLowerCase().includes("залп")));

  if (isDualAttack) {
    // ======== ДВОЙНАЯ АТАКА (КАЖДЫЙ УДАР РАССЧИТЫВАЕТСЯ ОТДЕЛЬНО ПО D&D 5e) ========
    const isRanged =
      attack.kind === "ranged" ||
      attack.name.toLowerCase().includes("арбалет") ||
      attack.name.toLowerCase().includes("лук") ||
      attack.name.toLowerCase().includes("залп") ||
      attack.name.toLowerCase().includes("выстрел") ||
      attack.name.toLowerCase().includes("дротик");
    const isBow = attack.name.toLowerCase().includes("лук");
    const isXbow = attack.name.toLowerCase().includes("арбалет");

    const label1 = isXbow ? "1-й болт" : isBow ? "1-я стрела" : isRanged ? "1-й выстрел" : "1-й удар";
    const label2 = isXbow ? "2-й болт" : isBow ? "2-я стрела" : isRanged ? "2-й выстрел" : "2-й удар";

    const dmg1 = [attack.damage[0]];
    const dmg2 = [attack.damage[1] ?? attack.damage[0]];

    const strike1Attack: Attack = {
      ...attack,
      name: `${attack.name} (${label1}: Основная рука)`,
      damage: dmg1,
    };

    const strike2Attack: Attack = {
      ...attack,
      name: `${attack.name} (${label2}: Вторая рука)`,
      damage: dmg2,
    };

    // 1. ПЕРВЫЙ УДАР / ВЫСТРЕЛ (Основная рука)
    const res1 = resolveAttack(attacker, target, strike1Attack, {
      manualAdvantage: opts.manualAdvantage,
      manualDisadvantage: opts.manualDisadvantage,
      distanceFt: reach.distanceFt,
      allCombatants: state.combatants,
      coverBonus,
    });

    classHooks.defense(state, attacker, target, strike1Attack, res1, false);
    let extra1 = "";
    let sneakUsedOn1 = false;
    if (res1.hit) {
      extra1 += applyWeaponHitRiders(state, attacker, target, strike1Attack, res1);
      const sneakText = applySneakAttack(state, attacker, target, strike1Attack, res1);
      sneakUsedOn1 = sneakText !== "";
      extra1 += sneakText;

      const mark = target.conditions.find(
        (c) => c.type === "hunters_mark" && c.source === attackerId
      );
      if (mark) {
        const bonus = rollDamage([{ dice: "1d6", mod: 0, type: "force" }], res1.crit);
        res1.damage += bonus.total;
      res1.damageParts.push({ amount: bonus.total, type: res1.damageParts[0]?.type ?? "piercing", magical: res1.damageParts[0]?.magical });
        extra1 += `, метка охотника 1к6 = ${bonus.total}`;
      }
    }

    // Скрытность и временные эффекты спадают после первого выстрела/удара
    if (attacker.isHidden) {
      attacker.isHidden = false;
      state.addLog(`${attacker.name} раскрывает свою позицию!`, "system", attacker.name);
    }
    if (attacker.conditions.some((c) => c.type === "invisible")) {
      attacker.conditions = attacker.conditions.filter((c) => c.type !== "invisible");
      state.addLog(`${attacker.name}: невидимость спадает после атаки`, "system", attacker.name);
    }
    const consumed = consumeAttackConditions(attacker.conditions);
    if (consumed.length !== attacker.conditions.length) {
      attacker.conditions = consumed;
    }

    // 2. ВТОРОЙ УДАР / ВЫСТРЕЛ (Вторая рука)
    const res2 = resolveAttack(attacker, target, strike2Attack, {
      manualAdvantage: opts.manualAdvantage,
      manualDisadvantage: opts.manualDisadvantage,
      distanceFt: reach.distanceFt,
      allCombatants: state.combatants,
      coverBonus,
    });

    classHooks.defense(state, attacker, target, strike2Attack, res2, false);
    let extra2 = "";
    if (res2.hit) {
      extra2 += applyWeaponHitRiders(state, attacker, target, strike2Attack, res2);
      // Скрытая атака применяется ко второму удару ТОЛЬКО если не сработала на первом
      if (!sneakUsedOn1) extra2 += applySneakAttack(state, attacker, target, strike2Attack, res2);

      const mark = target.conditions.find(
        (c) => c.type === "hunters_mark" && c.source === attackerId
      );
      if (mark) {
        const bonus = rollDamage([{ dice: "1d6", mod: 0, type: "force" }], res2.crit);
        res2.damage += bonus.total;
      res2.damageParts.push({ amount: bonus.total, type: res2.damageParts[0]?.type ?? "piercing", magical: res2.damageParts[0]?.magical });
        extra2 += `, метка охотника 1к6 = ${bonus.total}`;
      }
    }

    // 3. ИТОГОВЫЙ РАСЧЕТ И СПИСАНИЕ РЕСУРСОВ
    if (!opts.skipCost) {
      const paid = payForAttack(attacker, attack);
      Object.assign(attacker, paid);
    }
    attacker.facing = determineFacingTowards(attacker, target);
    state.mark(attackerId);

    const totalDamage = (res1.hit ? res1.damage : 0) + (res2.hit ? res2.damage : 0);
    const anyHit = res1.hit || res2.hit;
    const anyCrit = res1.crit || res2.crit;

    const text1 = res1.text + extra1;
    const text2 = res2.text + extra2;

    const logText =
      `${attacker.name} → ${target.name}: ${attack.name}: ` +
      `[${label1}: ${res1.hit ? `${res1.damage} ур.` : "промах"} | ${label2}: ${res2.hit ? `${res2.damage} ур.` : "промах"}]` +
      ` — ${anyHit ? `итого ${totalDamage} урона` : isRanged ? "промах обоими выстрелами" : "промах обоими ударами"}\n` +
      `  • ${label1}: ${text1}\n` +
      `  • ${label2}: ${text2}`;

    state.addLog(logText, "attack", attacker.name);

    if (target.hpCurrent > 0 && !target.conditions.some((c) => c.type === "paralyzed" || c.type === "unconscious")) {
      target.facing = determineFacingTowards(target, attacker);
      state.mark(targetId);
    }

    if (res1.hit && res1.damage > 0) {
      dealDamage(state, targetId, res1.damage, {
        damageType: dmg1[0]?.type,
        parts: res1.damageParts,
        isCritical: res1.crit,
        isAttack: true,
        isWeaponAttack: true,
        attackerId: attacker.id,
        source: attacker.id,
      });
    }
    if (res2.hit && res2.damage > 0) {
      dealDamage(state, targetId, res2.damage, {
        damageType: dmg2[0]?.type,
        parts: res2.damageParts,
        isCritical: res2.crit,
        isAttack: true,
        isWeaponAttack: true,
        attackerId: attacker.id,
        source: attacker.id,
      });
    }

    classHooks.attackResolved(state, attacker, target, strike1Attack, res1);
    classHooks.attackResolved(state, attacker, target, strike2Attack, res2);
    classHooks.afterAttack(state, attacker, target, attack);

    return {
      hit: anyHit,
      crit: anyCrit,
      damage: totalDamage,
      text: logText,
      targetHp: state.require(targetId).hpCurrent,
    };
  }

  // ======== ОДИНАРНАЯ АТАКА (ОСНОВНАЯ ИЛИ БОНУСНАЯ РУКА) ========
  const resolution = resolveAttack(attacker, target, attack, {
    manualAdvantage: opts.manualAdvantage,
    manualDisadvantage: opts.manualDisadvantage,
    distanceFt: reach.distanceFt,
    allCombatants: state.combatants,
    coverBonus,
  });

  // Защитные реакции союзников цели (Рунический щит, Защитный манёвр, Облачная руна)
  const defended = classHooks.defense(state, attacker, target, attack, resolution);
  if (defended.id !== target.id) {
    target = defended;
    targetId = defended.id;
  }

  let extraText = "";
  if (resolution.hit) {
    extraText += applyWeaponHitRiders(state, attacker, target, attack, resolution);
    extraText += applySneakAttack(state, attacker, target, attack, resolution);

    // Метка охотника: доп. урон от того, кто её поставил
    const mark = target.conditions.find(
      (c) => c.type === "hunters_mark" && c.source === attackerId
    );
    if (mark) {
      const bonus = rollDamage([{ dice: "1d6", mod: 0, type: "force" }], resolution.crit);
      resolution.damage += bonus.total;
      resolution.damageParts.push({ amount: bonus.total, type: resolution.damageParts[0]?.type ?? "piercing", magical: resolution.damageParts[0]?.magical });
      extraText += `, метка охотника 1к6 = ${bonus.total}`;
    }

    // Поглощение стихий: доп. 1к6 урона (масштабируется от круга) к первой рукопашной атаке
    const absorbCond = attacker.conditions.find((c) => c.type === "absorb_elements");
    if (absorbCond && (attack.kind === "melee" || !attack.kind)) {
      const diceCount = absorbCond.value ?? 1;
      const bonus = rollDamage([{ dice: `${diceCount}d6`, mod: 0, type: "elemental" }], resolution.crit);
      resolution.damage += bonus.total;
      resolution.damageParts.push({ amount: bonus.total, type: resolution.damageParts[0]?.type ?? "piercing", magical: resolution.damageParts[0]?.magical });
      resolution.damageParts[resolution.damageParts.length - 1] = { amount: bonus.total, type: "fire", magical: true };
      extraText += `, поглощение стихий ${diceCount}к6 = ${bonus.total}`;
      attacker.conditions = attacker.conditions.filter((c) => c.type !== "absorb_elements");
    }
  }

  // Если атакующий был скрыт — атака раскрывает его позицию
  if (attacker.isHidden) {
    attacker.isHidden = false;
    state.addLog(`${attacker.name} раскрывает свою позицию!`, "system", attacker.name);
  }

  // Обычная невидимость спадает после совершения атаки
  if (attacker.conditions.some((c) => c.type === "invisible")) {
    attacker.conditions = attacker.conditions.filter((c) => c.type !== "invisible");
    state.addLog(`${attacker.name}: невидимость спадает после атаки`, "system", attacker.name);
  }

  // Помощь союзника расходуется независимо от результата
  const consumed = consumeAttackConditions(attacker.conditions);
  if (consumed.length !== attacker.conditions.length) {
    attacker.conditions = consumed;
  }

  if (!opts.skipCost) {
    const paid = payForAttack(attacker, attack);
    Object.assign(attacker, paid);
  }
  // Атакующий поворачивается лицом к цели (разворот взглядом)
  attacker.facing = determineFacingTowards(attacker, target);
  state.mark(attackerId);

  // Строку атаки пишем до урона, иначе «падает без сознания» встаёт в логе раньше удара
  const text = `${attacker.name} → ${target.name}: ${resolution.text}${extraText}`;
  state.addLog(text, "attack", attacker.name);

  // Цель сразу поворачивается лицом к источнику атаки (если дееспособна)
  if (target.hpCurrent > 0 && !target.conditions.some((c) => c.type === "paralyzed" || c.type === "unconscious")) {
    target.facing = determineFacingTowards(target, attacker);
    state.mark(targetId);
  }

  if (resolution.hit && resolution.damage > 0) {
    dealDamage(state, targetId, resolution.damage, {
      damageType: attack.damage[0]?.type,
      parts: resolution.damageParts,
      isCritical: resolution.crit,
      isAttack: true,
      isWeaponAttack: attack.kind !== "spell" && !attack.usesSpellAttack,
      attackerId: attacker.id,
      source: attacker.id,
    });
  }

  // Подклассы Воина: реакции на промах (Ответный удар) и расход временных состояний (финт, отвлечение)
  classHooks.attackResolved(state, attacker, target, attack, resolution);
  classHooks.afterAttack(state, attacker, target, attack);

  return {
    hit: resolution.hit,
    crit: resolution.crit,
    damage: resolution.damage,
    text,
    targetHp: state.require(targetId).hpCurrent,
  };
}

export interface MultiattackResult {
  totalHits: number;
  totalDamage: number;
  attacks: Array<{
    attackId: string;
    attackName: string;
    hit: boolean;
    critical: boolean;
    damage: number;
  }>;
}

export function performMultiattack(
  state: CombatState,
  attackerId: string,
  targetId: string,
  opts: { skipTurnCheck?: boolean } = {}
): MultiattackResult {
  if (!opts.skipTurnCheck) assertTurn(state, attackerId);
  const attacker = state.require(attackerId);
  if (!canAct(attacker)) throw new EngineError(`${attacker.name} не может действовать`);
  if (attacker.actionUsed) throw new EngineError("Действие уже использовано в этом ходу");
  if (!attacker.multiattack || attacker.multiattack.attacks.length === 0) {
    throw new EngineError(`${attacker.name} не имеет способности «Мультиатака»`);
  }

  const target = state.require(targetId);
  if (target.hpCurrent <= 0) throw new EngineError(`${target.name} уже выведен из боя`);
  if (hasPreventOffensiveActions(attacker)) throw new EngineError(`${attacker.name} не может атаковать в текущем состоянии`);

  attacker.actionUsed = true;
  state.mark(attacker.id);

  state.addLog(
    `⚔️ ${attacker.name} проводит «${attacker.multiattack.name}» по ${target.name}!`,
    "attack",
    attacker.name
  );

  const results: MultiattackResult = {
    totalHits: 0,
    totalDamage: 0,
    attacks: [],
  };

  for (const option of attacker.multiattack.attacks) {
    const attack = attacker.attacks.find((a) => a.id === option.attackId);
    if (!attack) continue;

    for (let i = 0; i < option.count; i++) {
      const currentTarget = state.get(targetId);
      if (!currentTarget || currentTarget.hpCurrent <= 0) break;

      const beforeHp = currentTarget.hpCurrent;
      try {
        const attackRes = performAttack(state, attacker.id, targetId, attack.id, {
          skipTurnCheck: true,
          skipCost: true,
        });

        const afterTarget = state.get(targetId);
        const dmgDealt = afterTarget ? Math.max(0, beforeHp - afterTarget.hpCurrent) : 0;
        const wasHit = attackRes.hit;

        if (wasHit) {
          results.totalHits += 1;
          results.totalDamage += dmgDealt;
        }

        results.attacks.push({
          attackId: attack.id,
          attackName: attack.name,
          hit: wasHit,
          critical: attackRes.crit,
          damage: dmgDealt,
        });
      } catch (e: any) {
        rethrowIfPrompt(e);
        state.addLog(`Атака ${attack.name}: промах/недоступно (${e.message})`, "system", attacker.name);
      }
    }
  }

  return results;
}
