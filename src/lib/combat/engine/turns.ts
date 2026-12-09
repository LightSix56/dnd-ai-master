import { rollDice } from "@/lib/dnd/dice";
import { distanceFt } from "../grid";
import { classFeature, hasCondition, rollDamage, rollDeathSave, rollSave } from "../rules";
import { buildTurnOrder, getNextTurn, reconcileTurnOrder, rollInitiativeForAll } from "../initiative";
import { coversCell, isLavaTerrain, isWaterTerrain } from "../movement";
import { triggerAILegendaryActions } from "../legendary";
import { classHooks } from "../class-hooks";
import { CONDITION_EFFECTS, isHostile, type Combatant } from "../types";
import { CombatState, dropConcentrationEffects } from "./state";
import { auraSaveBonus, rollEffectSave } from "./primitives";
import { applyEffect, dealDamage, heal } from "./damage";

// ============ ЦИКЛ ХОДОВ ============

export function rollInitiative(state: CombatState): void {
  if (!state.combatants || state.combatants.length === 0) {
    state.turnOrder = [];
    state.currentTurnIndex = 0;
    state.round = 1;
    state.markCombat();
    state.addLog("Нет участников для броска инициативы.", "system");
    return;
  }
  const rolls = rollInitiativeForAll(state.combatants);
  for (const r of rolls) {
    const c = state.get(r.id);
    if (!c) continue;
    c.initiative = Number.isFinite(r.initiative) ? Math.round(r.initiative) : 0;
    c.initiativeTiebreak = Number.isFinite(r.tiebreak) ? Math.round(r.tiebreak) : 0;
    c.hasActed = false;
    state.mark(c.id);
  }
  state.turnOrder = buildTurnOrder(state.combatants);
  state.currentTurnIndex = 0;
  state.round = 1;
  state.markCombat();

  const order = state.turnOrder
    .map((id, i) => `${i + 1}. ${state.get(id)?.name ?? "Боец"} (${state.get(id)?.initiative ?? 0})`)
    .join(", ");
  state.addLog(`Инициатива брошена: ${order}`, "system");
  startTurn(state);
}

/** Синхронизирует очередь с составом боя — вызывается после добавления/удаления */
export function syncTurnOrder(state: CombatState): void {
  const { turnOrder, currentTurnIndex } = reconcileTurnOrder(
    state.turnOrder,
    state.combatants,
    state.currentTurnIndex
  );
  state.turnOrder = turnOrder;
  state.currentTurnIndex = currentTurnIndex;
  state.markCombat();
}

/** Персонаж (не монстр) при 0 HP, который ещё борется за жизнь */
export function needsDeathSave(c: Combatant): boolean {
  return (
    c.hpCurrent <= 0 &&
    c.type !== "enemy" &&
    c.conditions.some((cond) => cond.type === "unconscious" || cond.type === "death_save") &&
    !c.conditions.some((cond) => cond.type === "stable" || cond.type === "dead" || cond.type === "strength_before_death")
  );
}

/** Спасбросок от смерти: единая реализация для начала хода и для ручного броска из роута */
export function performDeathSave(state: CombatState, combatantId: string): void {
  const c = state.require(combatantId);
  if (c.hpCurrent > 0 || c.conditions.some((cond) => cond.type === "stable" || cond.type === "dead")) return;
  const ds = rollDeathSave(c);
  state.addLog(`${c.name}: ${ds.text}`, "save", c.name);
  if (ds.criticalSuccess) {
    c.hpCurrent = 1;
    c.conditions = c.conditions.filter(
      (cond) => cond.type !== "unconscious" && cond.type !== "death_save"
    );
    state.addLog(`${c.name} восстанавливает 1 HP и приходит в себя!`, "system", c.name);
  } else {
    const dsCond = c.conditions.find((cond) => cond.type === "death_save");
    let successes = dsCond?.duration ?? 0;
    let failures = dsCond?.value ?? 0;
    if (ds.success) successes += 1;
    else failures += ds.criticalFailure ? 2 : 1;

    if (failures >= 3) {
      c.conditions = [
        ...c.conditions.filter((cond) => cond.type !== "death_save"),
        { type: "dead" },
      ];
      state.addLog(`💀 ${c.name} погибает (3 проваленных спасброска от смерти)!`, "damage", c.name);
    } else if (successes >= 3) {
      c.conditions = [
        ...c.conditions.filter((cond) => cond.type !== "death_save"),
        { type: "stable" },
      ];
      state.addLog(`🛡️ ${c.name} стабилизируется (3 успешных спасброска от смерти)!`, "system", c.name);
    } else {
      c.conditions = [
        ...c.conditions.filter((cond) => cond.type !== "death_save"),
        { type: "death_save", duration: successes, value: failures },
      ];
      state.addLog(
        `${c.name}: спасброски от смерти: ${successes}/3 успехов, ${failures}/3 провалов`,
        "system",
        c.name
      );
    }
  }
  state.mark(c.id);
}

/** Начало хода: сброс ресурсов, спасброски от смерти, урон от состояний */
export function startTurn(state: CombatState): void {
  const c = state.current();
  if (!c) return;

  c.movementUsed = 0;
  c.actionUsed = false;
  c.bonusActionUsed = false;
  // Реакция восстанавливается в начале хода самого бойца (правило D&D 5e)
  c.reactionUsed = false;
  c.attacksMadeThisAction = 0;
  c.extraActions = 0;
  c.hasActed = false;
  // Реакция «Щит» держится до начала следующего хода носителя
  // Безрассудная атака даёт врагам преимущество до начала следующего хода варвара
  c.conditions = c.conditions.filter(
    (cond) =>
      cond.type !== "shielded" &&
      cond.type !== "sneak_used" &&
      cond.type !== "reckless" &&
      cond.type !== "action_surge_used" &&
      cond.type !== "divine_strike_used" &&
      cond.type !== "colossus_slayer_used"
  );
  // Способности, обновляющиеся каждый ход (Скрытая атака)
  c.abilities = c.abilities.map((a) => (a.refresh === "turn" ? { ...a, usesUsed: 0 } : a));
  classHooks.startTurn(state, c);

  // При броске инициативы (в первый ход героя в бою): Превосходное вдохновение барда, Совершенство монаха,
  // Неослабевающий Мастера боевых искусств и родственные умения подклассов Воина
  if (!hasCondition(c, "battle_start_done")) {
    c.conditions = [...c.conditions, { type: "battle_start_done" }];
    const restore = (key: string, poolKey: string, amount: number) => {
      if (!classFeature(c, key)) return;
      const pool = c.abilities.find((a) => a.parameters?.srdKey === poolKey);
      if (pool && pool.usesMax > 0 && pool.usesUsed >= pool.usesMax) {
        pool.usesUsed = Math.max(0, pool.usesMax - amount);
        state.addLog(`${c.name}: ${classFeature(c, key)!.name} — восстановлено ${amount} «${pool.name}»`, "ability", c.name);
      }
    };
    classHooks.battleStart(state, c);
    restore("bard/superior-inspiration", "bard/bardic-inspiration", 1);
    restore("monk/perfect-focus", "monk/monks-focus", 4);
    // Подклассы Воина: бросок инициативы без запаса возвращает одно использование
    restore("battlemaster/relentless", "battlemaster/combat-superiority", 1);
    restore("arcane-archer/ever-ready-shot", "arcane-archer/arcane-shot", 1);
    restore("samurai/tireless-spirit", "samurai/fighting-spirit", 1);
    restore("echo-knight/legion-of-one", "echo-knight/unleash-incarnation", 1);
  }

  // Уцелевший (Чемпион 18): в начале хода при половине хитов или меньше — 5 + мод. Телосложения
  const survivor = classFeature(c, "champion/survivor")?.parameters?.featureValue;
  if (survivor && c.hpCurrent > 0 && c.hpCurrent <= Math.floor(c.hpMax / 2)) {
    heal(state, c.id, survivor);
    state.addLog(`${c.name}: Уцелевший восстанавливает ${survivor} хитов`, "ability", c.name);
  }

  // Восстановление очков легендарных действий босса
  if (c.legendaryState) {
    c.legendaryState.remainingActions = c.legendaryState.actionsPerRound;
  }

  // Перезарядка способностей монстра (бросок 1d6)
  if (c.rechargeAbilities && c.rechargeAbilities.length > 0) {
    for (const ability of c.rechargeAbilities) {
      if (!ability.isCharged) {
        const d6 = rollDice("1d6").total;
        const required = ability.recharge === "6" ? 6 : 5;
        if (d6 >= required) {
          ability.isCharged = true;
          state.addLog(`⚡ Способность «${ability.name}» восстановила заряд (бросок d6: ${d6})!`, "system", c.name);
        }
      }
    }
  }

  // Регенерация монстра
  if (c.hpCurrent > 0 && c.hpCurrent < c.hpMax) {
    const regenTrait = c.monsterTraits?.find((t) => {
      const n = (t.name || "").toLowerCase();
      return n.includes("регенерация") || n.includes("regeneration");
    });
    if (regenTrait) {
      // Флаг ставится уроном огнём/кислотой и гасит ровно одну — ближайшую — регенерацию.
      // Сравнение с номером раунда пропускало урон, нанесённый после хода монстра.
      if (!c.suppressRegenerationUntilRound) {
        const match = regenTrait.description.match(/(\d+)\s*(хит|hp|жизн)/i) || regenTrait.description.match(/(\d+)/);
        const regenAmount = match ? parseInt(match[1], 10) : 10;
        const healed = Math.min(c.hpMax - c.hpCurrent, regenAmount);
        c.hpCurrent += healed;
        state.addLog(`💚 ${c.name} восстанавливает ${healed} HP благодаря Регенерации (${c.hpCurrent}/${c.hpMax})`, "ability", c.name);
      } else {
        state.addLog(`🔥 Регенерация ${c.name} временно подавлена уроном огнём или кислотой!`, "system", c.name);
        c.suppressRegenerationUntilRound = 0;
      }
    }
  }

  state.mark(c.id);

  state.addLog(`— Ход ${c.name} (раунд ${state.round}) —`, "turn", c.name);

  // Спасбросок от смерти при 0 HP (если не стабилизирован и не погиб)
  if (needsDeathSave(c)) performDeathSave(state, c.id);

  // Урон от состояний вроде «Горит»
  for (const cond of [...c.conditions]) {
    const dmg = CONDITION_EFFECTS[cond.type]?.effects.damagePerTurn;
    if (!dmg) continue;
    const rolled = rollDice(dmg.dice).total;
    state.addLog(
      `${c.name} получает ${rolled} урона (${CONDITION_EFFECTS[cond.type].name})`,
      "damage",
      c.name
    );
    dealDamage(state, c.id, rolled);
  }

  // D&D 5e: Урон от лавы в начале хода (DMG p.249)
  if (isLavaTerrain({ x: c.x, y: c.y }, state.mapElements) && c.hpCurrent > 0) {
    const lavaDmg = rollDice("2d10").total;
    dealDamage(state, c.id, lavaDmg, { isAttack: false, damageType: "fire" });
    state.addLog(`🔥 ${c.name} начинает ход в раскаленной лаве и получает ${lavaDmg} урона огнём!`, "damage", c.name);
  }

  // D&D 5e: Проверка зон заклинаний в начале хода (Web и др.)
  if (c.hpCurrent > 0) {
    const standingZones = state.mapElements.filter(
      (el) => el.properties?.isSpellZone && coversCell(el, { x: c.x, y: c.y })
    );
    for (const zone of standingZones) {
      if (zone.properties?.zoneType === "web") {
        const isRestrained = c.conditions.some((cond) => cond.type === "restrained");
        if (!isRestrained) {
          const saveDC = zone.properties.saveDC ?? 13;
          const save = rollEffectSave(state, c, "DEX", saveDC, true, "Паутина");
          if (!save.success) {
            applyEffect(state, c.id, { condition: "restrained", concentration: zone.properties.concentration }, zone.properties.casterId);
            state.addLog(`🕸️ ${c.name} начинает ход в паутине, проваливает спасбросок ЛОВ (${save.text}) и опутывается!`, "system", c.name);
          } else {
            state.addLog(`🕸️ ${c.name} начинает ход в паутине и успешно проходит спасбросок ЛОВ (${save.text})`, "save", c.name);
          }
        }
      }
      if (zone.properties?.damageOnTurnStart && zone.properties.damageOnTurnStart.length > 0) {
        const rolled = rollDamage(zone.properties.damageOnTurnStart, false);
        dealDamage(state, c.id, rolled.total, {
          damageType: zone.properties.damageOnTurnStart[0]?.type,
          parts: rolled.parts,
          source: zone.properties.casterId,
        });
      }
    }
  }
}

/** Конец хода: спасброски на снятие эффектов (Save Ends), тикают таймеры */
export function endTurn(state: CombatState, depth = 0): { nextId: string | null } {
  const current = state.current();
  if (current) {
    current.hasActed = true;
    classHooks.endTurn(state, current, "before");

    // Повторные спасброски для снятия эффектов (Save Ends) по правилам D&D 5e
    if (current.hpCurrent > 0) {
      for (const cond of [...current.conditions]) {
        if (cond.saveType && cond.saveDC && cond.type !== "restrained") {
          const endRoll = () =>
            rollSave(current, cond.saveType!, cond.saveDC!, {
              condition: cond.type,
              bonus: auraSaveBonus(state, current),
              bonusText: "Аура защиты",
              all: state.combatants,
            });
          let save = endRoll();
          if (!save.success && !save.autoFail) {
            save = classHooks.saveFailed(state, current, cond.saveType, cond.saveDC, endRoll, save, cond.type) ?? save;
          }
          const label = CONDITION_EFFECTS[cond.type]?.name || cond.type;
          state.addLog(
            `${current.name}: спасбросок от «${label}» (${save.text})`,
            "save",
            current.name
          );
          if (save.success) {
            current.conditions = current.conditions.filter((c) => c !== cond);
            state.addLog(`✨ ${current.name} избавляется от «${label}»!`, "system", current.name);
          }
        }
      }
    }

    // Состояние "surprised" (Застигнут врасплох) спадает в конце первого хода существа
    current.conditions = current.conditions
      .filter((cond) => cond.type !== "surprised")
      .map((cond) =>
        // death_save хранит счётчик успехов в duration — это не таймер, его не тикаем
        cond.duration !== undefined && cond.type !== "death_save"
          ? { ...cond, duration: cond.duration - 1 }
          : cond
      )
      .filter((cond) => cond.type === "death_save" || cond.duration === undefined || cond.duration > 0);
    state.mark(current.id);
    classHooks.endTurn(state, current, "after");

    if (current.concentration) {
      const left = current.concentration.durationRounds - 1;
      if (left <= 0) {
        state.addLog(
          `${current.name}: «${current.concentration.spellName}» закончилось`,
          "system",
          current.name
        );
        current.concentration = null;
        dropConcentrationEffects(state, current.id);
      } else {
        current.concentration = { ...current.concentration, durationRounds: left };
      }
    }

    // D&D 5e: Проверка окончания хода в зоне Grease
    const standingGrease = state.mapElements.find(
      (el) => el.properties?.isSpellZone && el.properties.zoneType === "grease" && coversCell(el, { x: current.x, y: current.y })
    );
    if (standingGrease && current.hpCurrent > 0 && !current.conditions.some((c) => c.type === "prone")) {
      const saveDC = standingGrease.properties?.saveDC ?? 13;
      const save = rollEffectSave(state, current, "DEX", saveDC, true, "Скольжение");
      if (!save.success) {
        applyEffect(state, current.id, { condition: "prone" }, standingGrease.properties?.casterId);
        state.addLog(`🧈 ${current.name} завершает ход на жире, проваливает спасбросок (${save.text}) и падает ничком!`, "system", current.name);
      }
    }
  }

  // Легендарные действия ИИ-боссов в конце хода других существ
  if (current) {
    triggerAILegendaryActions(state, current.id);
  }

  // Персонаж при 0 HP ход не пропускает: в начале хода он бросает спасбросок от смерти.
  // Раньше очередь перескакивала через него, и спасброски не бросались никогда.
  const next = getNextTurn(
    state.turnOrder,
    state.combatants,
    state.currentTurnIndex,
    state.round,
    (c) => c.hpCurrent > 0 || needsDeathSave(c) || hasCondition(c, "strength_before_death")
  );

  const newRound = next.nextRound > state.round;
  state.currentTurnIndex = next.nextIndex;
  state.round = next.nextRound;
  state.markCombat();

  if (newRound) {
    state.addLog(`=== Раунд ${state.round} ===`, "system");
  }

  startTurn(state);

  // Если боец после спасброска всё ещё без сознания, действовать ему нечем — ход идёт дальше.
  // Ограничение глубины страхует от зацикливания, когда на ногах не осталось никого.
  const now = state.current();
  if (now && now.hpCurrent <= 0 && !hasCondition(now, "strength_before_death") && next.nextId && depth < state.turnOrder.length) {
    const anyoneStanding = state.combatants.some((c) => c.hpCurrent > 0);
    if (anyoneStanding) return endTurn(state, depth + 1);
  }
  return { nextId: state.current()?.id ?? next.nextId };
}

/** Бой закончен, если у одной из сторон не осталось стоящих на ногах */
export function checkCombatOver(state: CombatState): "players" | "enemies" | null {
  const aliveEnemies = state.combatants.filter((c) => c.type === "enemy" && c.hpCurrent > 0);
  const aliveOthers = state.combatants.filter((c) => c.type !== "enemy" && c.hpCurrent > 0);
  if (aliveEnemies.length === 0 && aliveOthers.length > 0) return "players";
  if (aliveOthers.length === 0 && aliveEnemies.length > 0) return "enemies";
  return null;
}
