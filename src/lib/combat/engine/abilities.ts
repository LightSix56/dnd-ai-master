import { rand } from "@/lib/rng";
import { rollD20, rollDice } from "@/lib/dnd/dice";
import { distanceFt } from "../grid";
import { canAct, classFeature, hasCondition, hasNoReactions, hasPreventOffensiveActions } from "../rules";
import { determineFacingTowards } from "../movement";
import { bardicInspirationDie, martialArtsDie, rageDamageBonus } from "../ability-uses";
import { classHooks } from "../class-hooks";
import { armedRider } from "../fighter-pool";
import { isHostile, type ActionParameters, type Attack, type Cell, type CombatAbility, type Combatant } from "../types";
import { assertTurn, atomic, CombatState, dropConcentrationEffects, EngineError, payActionCost, turnKey } from "./state";
import {
  isSneakAttackAbility,
  isUndead,
  isUndeadOrConstruct,
  isUndeadOrFiend,
  lastAttackThisTurn,
  lowestFreeSlot,
  rollEffectSave,
  weaponAttackOf,
} from "./primitives";
import { applyEffect, heal } from "./damage";
import { findSneakAttack, performAttack } from "./attack";
import { applyActionParameters, castSpell, type CastResult } from "./spells";
import { revertWildShape } from "./wildshape";
import { attemptHide } from "./actions";

/** Отметить расход заряда способности */
export function spendAbilityUse(c: Combatant, ability: CombatAbility, amount = 1): void {
  if (ability.usesMax > 0) {
    ability.usesUsed += amount;
    c.abilities = [...c.abilities];
  }
}

/** Атака оружием в рамках умения: без оплаты действия, с обычными бросками и срабатываниями */
function featureAttack(state: CombatState, c: Combatant, target: Combatant, attack: Attack) {
  const res = performAttack(state, c.id, target.id, attack.id, { skipTurnCheck: true, skipCost: true });
  return { name: target.name, hit: res.hit, amount: res.damage, text: res.hit ? `${target.name}: ${res.damage} ур.` : `${target.name}: промах` };
}

/**
 * Умения SRD, которые движок разыгрывает сам (см. ENGINE_ACTIONS в class-features.ts),
 * и проверки условий для остальных. null — умение обычное.
 */
function srdClassFeature(
  state: CombatState,
  c: Combatant,
  ability: CombatAbility,
  params: ActionParameters,
  opts: { targetIds?: string[]; center?: Cell | null }
): CastResult | null {
  const key = params.srdKey;
  if (!key) return null;
  // Умения классов и подклассов, которые разыгрывают их модули (class-hooks.ts, classes/*-combat.ts)
  const moduleResult = classHooks.useFeature(state, c, ability, params, opts);
  if (moduleResult) return moduleResult;
  const pickTarget = (what: string) => {
    const t = opts.targetIds?.[0] ? state.get(opts.targetIds[0]) : undefined;
    if (!t || t.id === c.id) throw new EngineError(`Выберите цель для «${what}»`);
    return t;
  };

  // Ошеломляющий удар — только после попадания рукопашной атакой в этом ходу; обычный спасбросок дальше
  if (key === "monk/stunning-strike") {
    const last = lastAttackThisTurn(state, c);
    if (!last || !last.hit || last.kind !== "melee") {
      throw new EngineError("Ошеломляющий удар — сразу после попадания рукопашной атакой в этом ходу");
    }
    return null;
  }

  // Изгнание нежити жреца и Изгнание нечестивых паладина: спасбросок Мудрости, провал — изгнан на минуту
  if (key === "cleric/channel-divinity-turn-undead" || key === "oath-of-devotion/channel-divinity-turn-the-unholy") {
    const unholy = key.startsWith("oath");
    const radius = params.range?.value ?? 30;
    const dc = params.saveDC ?? 8 + c.profBonus + (c.abilityMods?.WIS ?? 0);
    const targets = state.combatants.filter(
      (t) =>
        t.id !== c.id &&
        t.hpCurrent > 0 &&
        isHostile(c.type, t.type) &&
        distanceFt(c, t) <= radius &&
        (unholy ? isUndeadOrFiend(t) : isUndead(t))
    );
    payActionCost(state, c, params.actionCost);
    state.addLog(`${c.name} применяет «${ability.name}»`, "ability", c.name);
    const results: CastResult["targets"] = [];
    for (const t of targets) {
      const save = rollEffectSave(state, t, "WIS", dc, false, ability.name);
      state.addLog(`${t.name}: ${save.text}`, "save", t.name);
      if (save.success) {
        results.push({ name: t.name, saved: true, amount: 0 });
        continue;
      }
      // Уничтожение нежити: слабая нежить рассыпается
      const crLimit = unholy ? 0 : params.featureValue ?? 0;
      if (crLimit > 0 && (t.challengeRating ?? Infinity) <= crLimit) {
        t.hpCurrent = 0;
        t.hpTemp = 0;
        if (t.concentration) {
          t.concentration = null;
          dropConcentrationEffects(state, t.id);
        }
        t.conditions = [...t.conditions.filter((x) => x.type !== "dead"), { type: "dead" }];
        state.addLog(`${t.name} уничтожен (Уничтожение нежити, ПО ${t.challengeRating})`, "damage", t.name);
        state.mark(t.id);
      } else {
        applyEffect(state, t.id, { condition: "turned", durationRounds: 10 }, c.id);
        state.addLog(`${t.name} изгнан на минуту`, "ability", t.name);
      }
      results.push({ name: t.name, saved: false, amount: 0 });
    }
    spendAbilityUse(c, ability);
    state.mark(c.id);
    const text = targets.length
      ? `${ability.name}: ${results.map((r) => `${r.name} — ${r.saved ? "устоял" : "изгнан"}`).join(", ")}`
      : `${ability.name}: в ${radius} фт нет подходящих существ`;
    return { targets: results, text };
  }

  // Сохранение жизни: запас 5 × уровень жреца на раненых союзников в 30 фт, не выше половины их максимума
  if (key === "life-domain/channel-divinity-preserve-life") {
    const radius = params.range?.value ?? 30;
    let pool = params.featureValue ?? 5 * (c.level || 1);
    const allies = state.combatants
      .filter(
        (t) =>
          (t.id === c.id || !isHostile(c.type, t.type)) &&
          !hasCondition(t, "dead") &&
          !isUndeadOrConstruct(t) &&
          distanceFt(c, t) <= radius &&
          t.hpCurrent < Math.floor(t.hpMax / 2)
      )
      // Сначала тяжелораненые
      .sort((a, b) => a.hpCurrent / a.hpMax - b.hpCurrent / b.hpMax);
    if (allies.length === 0) throw new EngineError("Рядом нет союзников с хитами меньше половины");
    payActionCost(state, c, params.actionCost);
    state.addLog(`${c.name} применяет «${ability.name}»`, "ability", c.name);
    const results: CastResult["targets"] = [];
    for (const t of allies) {
      if (pool <= 0) break;
      const amount = Math.min(pool, Math.floor(t.hpMax / 2) - Math.max(0, t.hpCurrent));
      if (amount <= 0) continue;
      heal(state, t.id, amount);
      pool -= amount;
      results.push({ name: t.name, amount });
      state.addLog(`${t.name}: восстановлено ${amount} хитов`, "ability", t.name);
    }
    spendAbilityUse(c, ability);
    state.mark(c.id);
    return { targets: results, text: `${ability.name}: ${results.map((r) => `${r.name} +${r.amount}`).join(", ")}` };
  }

  // Бешенство берсерка: в ярости — атака рукопашным оружием бонусным действием
  if (key === "path-of-the-berserker/frenzy") {
    if (!hasCondition(c, "raging")) throw new EngineError("Бешенство — только в Ярости");
    const weapon = weaponAttackOf(c, "melee");
    if (!weapon) throw new EngineError("Нужно рукопашное оружие");
    const target = pickTarget(ability.name);
    payActionCost(state, c, params.actionCost);
    const r = featureAttack(state, c, target, weapon);
    spendAbilityUse(c, ability);
    state.mark(c.id);
    return { targets: [r], text: `Бешенство: ${r.text}. После Ярости — 1 уровень истощения` };
  }

  // Сокрушитель орды: раз в ход ещё одна атака по другому существу в 5 фт от первой цели
  if (key === "hunter/horde-breaker") {
    const last = lastAttackThisTurn(state, c);
    if (!last) throw new EngineError("Сокрушитель орды — после атаки оружием в этом ходу");
    if (c.conditions.some((x) => x.type === "horde_breaker_used" && x.source === turnKey(state))) {
      throw new EngineError("Сокрушитель орды уже использован в этом ходу");
    }
    const first = state.get(last.targetId);
    const target = pickTarget(ability.name);
    if (target.id === last.targetId) throw new EngineError("Нужна другая цель, не та, что атакована");
    if (first && distanceFt(first, target) > 5) throw new EngineError(`${target.name} дальше 5 фт от ${first.name}`);
    const weapon = weaponAttackOf(c, last.kind === "ranged" ? "ranged" : "melee") ?? weaponAttackOf(c, "melee") ?? weaponAttackOf(c, "ranged");
    if (!weapon) throw new EngineError("Нужно оружие");
    c.conditions = [
      ...c.conditions.filter((x) => x.type !== "horde_breaker_used"),
      { type: "horde_breaker_used", source: turnKey(state) },
    ];
    const r = featureAttack(state, c, target, weapon);
    state.mark(c.id);
    return { targets: [r], text: `Сокрушитель орды: ${r.text}` };
  }

  // Вихревая атака: рукопашная атака по каждому врагу в 5 фт
  if (key === "hunter/whirlwind-attack") {
    const weapon = weaponAttackOf(c, "melee");
    if (!weapon) throw new EngineError("Нужно рукопашное оружие");
    const foes = state.combatants.filter((t) => t.hpCurrent > 0 && isHostile(c.type, t.type) && distanceFt(c, t) <= 5);
    if (foes.length === 0) throw new EngineError("Рядом нет врагов");
    payActionCost(state, c, params.actionCost);
    const results = foes.map((t) => featureAttack(state, c, t, weapon));
    state.mark(c.id);
    return { targets: results, text: `Вихревая атака: ${results.map((r) => r.text).join(", ")}` };
  }

  // Залп: дальнобойная атака по каждому существу в 10 фт от точки
  if (key === "hunter/volley") {
    const weapon = weaponAttackOf(c, "ranged");
    if (!weapon) throw new EngineError("Нужно дальнобойное оружие");
    if (!opts.center) throw new EngineError("Выберите точку для Залпа");
    if (distanceFt(c, opts.center) > (weapon.range.long ?? weapon.range.normal)) {
      throw new EngineError("Точка дальше дистанции оружия");
    }
    const radius = params.aoe?.size ?? 10;
    const foes = state.combatants.filter(
      (t) => t.hpCurrent > 0 && isHostile(c.type, t.type) && distanceFt(opts.center!, t) <= radius
    );
    if (foes.length === 0) throw new EngineError("В области Залпа нет врагов");
    payActionCost(state, c, params.actionCost);
    const results = foes.map((t) => featureAttack(state, c, t, weapon));
    state.mark(c.id);
    return { targets: results, text: `Залп: ${results.map((r) => r.text).join(", ")}` };
  }

  return null;
}

/**
 * Классовые умения, которые не описываются общими параметрами:
 * Ярость, Божественная кара, Наложение рук, Вдохновение барда, Шквал ударов.
 * Возвращает null, если способность обычная.
 */
function useClassFeature(
  state: CombatState,
  c: Combatant,
  ability: CombatAbility,
  params: ActionParameters,
  opts: { targetIds?: string[]; center?: Cell | null; skipTurnCheck?: boolean }
): CastResult | null {
  const name = (params.name || ability.name).toLowerCase();

  const srd = srdClassFeature(state, c, ability, params, opts);
  if (srd) return srd;

  // --- ЯРОСТЬ ---
  if (name === "ярость" || /(^|_)rage($|_)/.test(ability.id)) {
    if (hasCondition(c, "raging")) throw new EngineError(`${c.name} уже в Ярости`);
    payActionCost(state, c, params.actionCost);
    applyEffect(state, c.id, { condition: "raging", durationRounds: 10, value: rageDamageBonus(c.level || 1) }, c.id);
    // В Ярости нельзя поддерживать концентрацию
    if (c.concentration) {
      state.addLog(`${c.name}: концентрация на «${c.concentration.spellName}» прервана Яростью`, "system", c.name);
      c.concentration = null;
      dropConcentrationEffects(state, c.id);
    }
    spendAbilityUse(c, ability);
    state.addLog(`${c.name} впадает в Ярость (+${rageDamageBonus(c.level || 1)} к урону, сопротивление физическому урону)`, "ability", c.name);
    state.mark(c.id);
    return { targets: [{ name: c.name, amount: 0 }], text: `${c.name} впадает в Ярость` };
  }

  // --- БОЖЕСТВЕННАЯ КАРА: готовим к следующему попаданию в этом ходу ---
  if (name.startsWith("божественная кара") || ability.id.includes("divine_smite")) {
    if (hasCondition(c, "smite_ready")) {
      c.conditions = c.conditions.filter((cond) => cond.type !== "smite_ready");
      state.mark(c.id);
      return { targets: [], text: `${c.name}: кара отменена` };
    }
    if (lowestFreeSlot(c) === null) throw new EngineError("Для Божественной кары нет свободных ячеек заклинаний");
    c.conditions = [...c.conditions, { type: "smite_ready", duration: 1, source: c.id }];
    state.mark(c.id);
    state.addLog(`${c.name} готовит Божественную кару`, "ability", c.name);
    return { targets: [], text: `${c.name}: следующее попадание оружием в этом ходу усилит Божественная кара` };
  }

  // --- НАЛОЖЕНИЕ РУК: лечение из запаса хитов ---
  if (name.startsWith("наложение рук") || ability.id.includes("lay_on_hands")) {
    const target = state.require(opts.targetIds?.[0] ?? c.id);
    if (target.id !== c.id && distanceFt(c, target) > 5) {
      throw new EngineError(`Наложение рук — касанием, ${target.name} слишком далеко`);
    }
    if (isUndeadOrConstruct(target)) throw new EngineError("Наложение рук не действует на нежить и конструктов");
    const pool = ability.usesMax > 0 ? ability.usesMax - ability.usesUsed : Infinity;
    const missing = target.hpMax - target.hpCurrent;
    if (missing <= 0) throw new EngineError(`${target.name} не ранен`);
    if (pool <= 0) throw new EngineError("Запас Наложения рук исчерпан");
    const amount = Math.min(missing, pool);
    payActionCost(state, c, params.actionCost);
    heal(state, target.id, amount);
    spendAbilityUse(c, ability, amount);
    state.addLog(`${c.name} накладывает руки на ${target.name}: +${amount} хитов`, "ability", c.name);
    state.mark(c.id);
    return { targets: [{ name: target.name, amount }], text: `${target.name} +${amount} хитов` };
  }

  // --- ВДОХНОВЕНИЕ БАРДА ---
  if (name.startsWith("вдохновение барда") || ability.id.includes("bardic_inspiration")) {
    const target = opts.targetIds?.[0] ? state.require(opts.targetIds[0]) : null;
    if (!target || target.id === c.id) throw new EngineError("Вдохновение барда даётся другому существу");
    if (distanceFt(c, target) > (params.range?.value ?? 60)) {
      throw new EngineError(`${target.name} дальше ${params.range?.value ?? 60} фт`);
    }
    if (hasCondition(target, "bardic_inspiration")) throw new EngineError(`${target.name} уже вдохновлён`);
    payActionCost(state, c, params.actionCost);
    const die = bardicInspirationDie(c.level || 1);
    // 10 минут — на весь бой
    applyEffect(state, target.id, { condition: "bardic_inspiration", durationRounds: 100, value: die }, c.id);
    spendAbilityUse(c, ability);
    state.addLog(`${c.name} вдохновляет ${target.name} (кость к${die})`, "ability", c.name);
    state.mark(c.id);
    return { targets: [{ name: target.name, amount: 0 }], text: `${target.name} получает Вдохновение барда (к${die})` };
  }

  // --- ШКВАЛ УДАРОВ: два безоружных удара бонусным действием после Атаки ---
  if (name.startsWith("шквал ударов") || ability.id.includes("flurry")) {
    if (!c.actionUsed && c.attacksMadeThisAction <= 0) {
      throw new EngineError("Шквал ударов — сразу после Действия Атаки");
    }
    const target = opts.targetIds?.[0] ? state.require(opts.targetIds[0]) : null;
    if (!target) throw new EngineError("Выберите цель для Шквала ударов");
    payActionCost(state, c, "bonus");
    const mod = Math.max(c.abilityMods?.STR ?? 0, c.abilityMods?.DEX ?? 0);
    const unarmed: Attack = {
      id: "__flurry_unarmed",
      name: "Безоружный удар (Шквал)",
      kind: "melee",
      range: { normal: 5 },
      attackBonus: mod + (c.profBonus || 2),
      damage: [{ dice: martialArtsDie(c.level || 1), mod, type: "bludgeoning" }],
      actionCost: "bonus",
    };
    c.attacks = [...c.attacks, unarmed];
    const results: CastResult["targets"] = [];
    const texts: string[] = [];
    try {
      for (let i = 0; i < 2 && target.hpCurrent > 0; i++) {
        const res = performAttack(state, c.id, target.id, unarmed.id, { skipTurnCheck: true, skipCost: true });
        results.push({ name: target.name, hit: res.hit, amount: res.damage });
        texts.push(res.hit ? `${res.damage} ур.` : "промах");
        // Техника открытой ладони: попавший удар Шквала сбивает с ног (спасбросок Ловкости)
        if (res.hit && target.hpCurrent > 0 && !hasCondition(target, "prone") && classFeature(c, "way-of-the-open-hand/open-hand-technique")) {
          const dc = 8 + (c.profBonus || 2) + (c.abilityMods?.WIS ?? 0);
          const save = rollEffectSave(state, target, "DEX", dc, false, "Техника открытой ладони");
          state.addLog(`${target.name}: ${save.text} против Техники открытой ладони`, "save", target.name);
          if (!save.success) {
            applyEffect(state, target.id, { condition: "prone" }, c.id);
            texts.push(`${target.name} сбит с ног`);
          }
        }
      }
    } finally {
      c.attacks = c.attacks.filter((a) => a.id !== unarmed.id);
    }
    spendAbilityUse(c, ability);
    state.mark(c.id);
    return { targets: results, text: `Шквал ударов: ${texts.join(", ")}` };
  }

  return null;
}

/** Применение способности. Атомарно, как и castSpell. */
export function useAbility(
  state: CombatState,
  combatantId: string,
  abilityId: string,
  opts: { targetIds?: string[]; center?: Cell | null; skipTurnCheck?: boolean } = {}
): CastResult {
  return atomic(state, () => useAbilityUnsafe(state, combatantId, abilityId, opts));
}

/**
 * Общие ограничения способностей: очки ци у приёмов монаха и «не чаще раза за ход» у Всплеска действий.
 * Расход списывается только после успешного применения.
 */
/** Способность-запас по srdKey; у старых боёв ци ещё без srdKey — узнаём по названию */
function findResourcePool(c: Combatant, srdKey: string): CombatAbility | undefined {
  return (
    c.abilities.find((a) => a.parameters?.srdKey === srdKey) ??
    (srdKey === "monk/monks-focus"
      ? c.abilities.find((a) => a.parameters?.isResource && /ци|\bki\b/i.test(a.name))
      : undefined)
  );
}

function useAbilityUnsafe(
  state: CombatState,
  combatantId: string,
  abilityId: string,
  opts: { targetIds?: string[]; center?: Cell | null; skipTurnCheck?: boolean } = {}
): CastResult {
  const c = state.require(combatantId);
  const ability = c.abilities.find((a) => a.id === abilityId);
  const params = ability?.parameters;

  // Общий запас (ци, Канал божественности, очки чародейства): проверяем до применения, списываем после
  const cost = params?.resourceCost ?? (params?.kiCost ? { pool: "monk/monks-focus", amount: params.kiCost } : null);
  const pool = cost ? findResourcePool(c, cost.pool) : undefined;
  const deferCost = !!params?.deferCost;
  if (ability && cost && pool && pool.usesMax > 0) {
    const left = pool.usesMax - pool.usesUsed;
    if (left < cost.amount) throw new EngineError(`«${ability.name}»: не хватает «${pool.name}» (${left}/${cost.amount})`);
  }
  if (ability && params?.grantsExtraAction) {
    if (c.conditions.some((cond) => cond.type === "action_surge_used" && cond.source === turnKey(state))) {
      throw new EngineError(`«${ability.name}» уже применён в этом ходу`);
    }
  }

  const result = useAbilityCore(state, combatantId, abilityId, opts);
  classHooks.afterAbility(state, c, params?.srdKey);

  if (cost && pool && pool.usesMax > 0 && !deferCost) {
    pool.usesUsed += cost.amount;
    c.abilities = [...c.abilities];
  }
  if (params?.grantsExtraAction) {
    c.conditions = [
      ...c.conditions.filter((cond) => cond.type !== "action_surge_used"),
      { type: "action_surge_used", source: turnKey(state) },
    ];
  }
  state.mark(c.id);
  return result;
}

function useAbilityCore(
  state: CombatState,
  combatantId: string,
  abilityId: string,
  opts: { targetIds?: string[]; center?: Cell | null; skipTurnCheck?: boolean } = {}
): CastResult {
  const offTurn = state.get(combatantId)?.abilities.find((a) => a.id === abilityId)?.parameters?.offTurn;
  if (!opts.skipTurnCheck && !offTurn) assertTurn(state, combatantId);
  const c = state.require(combatantId);

  const ability = c.abilities.find((a) => a.id === abilityId);
  if (!ability) throw new EngineError("Способность не найдена");
  // Скрытая атака — пассивное умение: срабатывает сама при попадании (см. findSneakAttack).
  // «Применение» раньше раскрывало скрытого плута, и его удар терял преимущество и бонусный урон
  if (isSneakAttackAbility(ability)) {
    throw new EngineError(
      "«Скрытая атака» срабатывает сама при попадании фехтовальным или дальнобойным оружием — при преимуществе или когда рядом с целью стоит союзник"
    );
  }
  if (ability.usesMax > 0 && ability.usesUsed >= ability.usesMax) {
    const fallback = ability.parameters?.dieFallback;
    const pool = fallback ? findResourcePool(c, fallback) : undefined;
    if (!pool || pool.usesMax - pool.usesUsed < 1) throw new EngineError(`«${ability.name}»: использования закончились`);
  }

  const params = ability.parameters;
  if (!params) throw new EngineError(`«${ability.name}» без параметров — нечего применять`);
  if (!canAct(c)) {
    throw new EngineError(`${c.name} не может действовать`);
  }
  if (
    hasPreventOffensiveActions(c) &&
    !(params.exitsCondition && hasCondition(c, params.exitsCondition))
  ) {
    throw new EngineError(`${c.name} не может применять способности в текущем состоянии`);
  }

  if (params.isResource) {
    throw new EngineError(`«${ability.name}» — запас для приёмов, сам по себе не применяется`);
  }
  if (params.passive) {
    throw new EngineError(`«${ability.name}» действует само, применять его не нужно`);
  }

  const special = useClassFeature(state, c, ability, params, opts);
  if (special) return special;

  // Умение, которое разыгрывает мастер: тратим действие и заряды, пишем в журнал, что оно делает
  if (params.manual) {
    payActionCost(state, c, params.actionCost);
    if (ability.usesMax > 0) {
      ability.usesUsed += 1;
      c.abilities = [...c.abilities];
    }
    const target = opts.targetIds?.[0] ? state.get(opts.targetIds[0]) : undefined;
    const onWhom = target && target.id !== c.id ? ` на ${target.name}` : "";
    state.addLog(`${c.name} применяет «${ability.name}»${onWhom}`, "ability", c.name);
    state.mark(combatantId);
    return {
      targets: target ? [{ name: target.name, amount: 0 }] : [],
      text: `${c.name} применяет «${ability.name}»${onWhom}. ${params.description ?? ""} Эффект разыгрывает мастер.`.trim(),
    };
  }

  if (abilityId === "revert_wild_shape" || ability.name.toLowerCase().includes("выйти из облика")) {
    payActionCost(state, c, params.actionCost);
    revertWildShape(state, combatantId);
    state.mark(combatantId);
    return { targets: [], text: `${c.name} возвращается в истинный облик` };
  }

  // --- ХИТРОУМНЫЕ ДЕЙСТВИЯ ПЛУТА (CUNNING ACTION) ---
  const lowId = abilityId.toLowerCase();
  const lowName = ability.name.toLowerCase();
  if (lowId.includes("cunning_action_hide") || (lowName.includes("скрытность") && (params.actionCost === "bonus" || c.className?.toLowerCase().includes("плут")))) {
    payActionCost(state, c, params.actionCost || "bonus");
    const hideRes = attemptHide(state, combatantId, { skipTurnCheck: opts.skipTurnCheck });
    if (ability.usesMax > 0) {
      ability.usesUsed += 1;
      c.abilities = [...c.abilities];
    }
    state.mark(combatantId);
    return { targets: [], text: hideRes.text };
  }

  if (lowId.includes("cunning_action_dash") || (lowName.includes("рывок") && (params.actionCost === "bonus" || c.className?.toLowerCase().includes("плут")))) {
    payActionCost(state, c, params.actionCost || "bonus");
    if (!c.conditions.some((cond) => cond.type === "dashing")) {
      c.conditions.push({ type: "dashing", duration: 1 });
    }
    if (ability.usesMax > 0) {
      ability.usesUsed += 1;
      c.abilities = [...c.abilities];
    }
    state.mark(combatantId);
    state.addLog(`${c.name} совершает Рывок бонусным действием (Хитроумное действие)`, "move", c.name);
    return { targets: [], text: `${c.name} совершает Рывок (удваивает скорость на ход)` };
  }

  if (lowId.includes("cunning_action_disengage") || (lowName.includes("отход") && (params.actionCost === "bonus" || c.className?.toLowerCase().includes("плут")))) {
    payActionCost(state, c, params.actionCost || "bonus");
    if (!c.conditions.some((cond) => cond.type === "disengaging")) {
      c.conditions.push({ type: "disengaging", duration: 1 });
    }
    if (ability.usesMax > 0) {
      ability.usesUsed += 1;
      c.abilities = [...c.abilities];
    }
    state.mark(combatantId);
    state.addLog(`${c.name} совершает Отход бонусным действием (Хитроумное действие)`, "ability", c.name);
    return { targets: [], text: `${c.name} совершает Отход (движение не провоцирует атак)` };
  }

  // --- ДЕЙСТВИЕ ОСВОБОЖДЕНИЯ (ESCAPE ACTION) ---
  if (lowId === "escape_restrained" || lowName.includes("освободиться из пут")) {
    payActionCost(state, c, params.actionCost || "action");
    const restrainedCond = c.conditions.find((cond) => cond.type === "restrained");
    if (!restrainedCond) {
      c.abilities = c.abilities.filter((a) => a.id !== "escape_restrained");
      state.mark(combatantId);
      return { targets: [], text: `${c.name} не находится под действием пут` };
    }

    const dc = restrainedCond.saveDC ?? 13;
    const strMod = c.abilityMods?.STR ?? 0;
    const prof = c.saves?.STR?.prof ? c.profBonus : 0;
    const d20 = rollD20();
    const total = d20.total + strMod + prof;

    state.addLog(
      `🎲 ${c.name} совершает проверку Силы для освобождения: ${d20.total} + ${strMod + prof} = ${total} против СЛ ${dc}`,
      "ability",
      c.name
    );

    if (total >= dc) {
      c.conditions = c.conditions.filter((cond) => cond !== restrainedCond);
      if (!c.conditions.some((cond) => cond.type === "restrained")) {
        c.abilities = c.abilities.filter((a) => a.id !== "escape_restrained");
      }
      state.addLog(`✨ ${c.name} успешно вырывается из пут!`, "system", c.name);
      state.mark(combatantId);
      return { targets: [{ name: c.name, saved: true, amount: 0 }], text: `${c.name} освобождается из пут` };
    } else {
      state.addLog(`❌ ${c.name} не удаётся вырваться из пут!`, "system", c.name);
      state.mark(combatantId);
      return { targets: [{ name: c.name, saved: false, amount: 0 }], text: `${c.name} не удаётся вырваться` };
    }
  }

  payActionCost(state, c, params.actionCost);
  // Поворот бойца лицом к цели или к области
  if (opts.targetIds && opts.targetIds.length > 0) {
    const firstTarget = state.get(opts.targetIds[0]);
    if (firstTarget && firstTarget.id !== combatantId) {
      c.facing = determineFacingTowards(c, firstTarget);
    }
  } else if (opts.center) {
    c.facing = determineFacingTowards(c, opts.center);
  }

  // Заголовок пишем до применения, иначе эффекты («+действие», хиты) встают в логе раньше
  state.addLog(`${c.name} применяет «${ability.name}»`, "ability", c.name);

  const result = applyActionParameters(state, {
    casterId: combatantId,
    params,
    targetIds: opts.targetIds ?? [],
    center: opts.center ?? null,
    label: ability.name,
  });

  if (ability.usesMax > 0) {
    ability.usesUsed += 1;
    c.abilities = [...c.abilities];
  }
  state.mark(combatantId);
  return result;
}
