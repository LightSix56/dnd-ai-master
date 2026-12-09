import { canAct, hasPreventOffensiveActions, rollConcentrationSave } from "../rules";
import { getAvailableBeastForms, getBeastFormById } from "../beast-forms";
import { assertTurn, CombatState, dropConcentrationEffects, EngineError, payActionCost } from "./state";

// ============ ДИКИЙ ОБЛИК ДРУИДА (WILD SHAPE) ============

export function transformWildShape(
  state: CombatState,
  combatantId: string,
  formId: string,
  opts: { skipTurnCheck?: boolean } = {}
): void {
  if (!opts.skipTurnCheck) assertTurn(state, combatantId);
  const c = state.require(combatantId);

  if (!canAct(c)) throw new EngineError(`${c.name} не может действовать`);
  if (hasPreventOffensiveActions(c)) {
    throw new EngineError(`${c.name} не может менять облик в текущем состоянии`);
  }
  if (c.wildShape) throw new EngineError(`${c.name} уже находится в облике зверя`);

  const form = getBeastFormById(formId);
  if (!form) throw new EngineError(`Форма зверя «${formId}» не найдена`);

  // Проверяем способность «Дикий облик» (2 раза на отдых)
  const wildShapeAbility = c.abilities.find(
    (a) => a.id === "wild_shape" || a.id.includes("wild_shape") || a.name.toLowerCase().includes("дикий облик")
  );
  if (wildShapeAbility && wildShapeAbility.usesMax > 0 && wildShapeAbility.usesUsed >= wildShapeAbility.usesMax) {
    throw new EngineError("Использования «Дикого облика» исчерпаны (требуется короткий или длинный отдых)");
  }

  // Круг Луны превращается Бонусным действием, остальные — Основным Действием
  const isMoonDruid =
    c.className?.toLowerCase().includes("лун") ||
    c.className?.toLowerCase().includes("moon") ||
    c.abilities.some((a) => a.id.includes("combat_wild_shape") || a.name.toLowerCase().includes("боевой дикий облик"));

  // Звери по уровню друида (ПО, плавание, полёт), как в окне выбора облика
  if (c.type === "player" && !getAvailableBeastForms(c.level || 1, isMoonDruid).some((f) => f.id === form.id)) {
    throw new EngineError(`«${form.name}» недоступен друиду ${c.level || 1} уровня`);
  }

  const cost = isMoonDruid ? "bonus" : "action";
  payActionCost(state, c, cost);

  if (wildShapeAbility && wildShapeAbility.usesMax > 0) {
    wildShapeAbility.usesUsed += 1;
    c.abilities = [...c.abilities];
  }

  // Сохраняем исходные параметры друида
  c.wildShape = {
    formId: form.id,
    formName: form.name,
    formNameEn: form.nameEn,
    icon: form.icon,
    originalHpMax: c.hpMax,
    originalHpCurrent: c.hpCurrent,
    originalHpTemp: c.hpTemp,
    originalAc: c.ac,
    originalSpeed: c.speed,
    originalDexMod: c.dexMod,
    originalAbilityMods: { ...c.abilityMods },
    originalAttacks: [...c.attacks],
    originalAbilities: [...c.abilities],
    originalSize: c.size,
    originalName: c.name,
  };

  // Применяем параметры зверя
  c.hpMax = form.hpMax;
  c.hpCurrent = form.hpMax;
  c.hpTemp = 0;
  c.ac = form.ac;
  c.speed = form.speed;
  c.size = form.size;
  c.dexMod = form.abilityMods.DEX;
  c.abilityMods = {
    ...c.abilityMods,
    STR: form.abilityMods.STR,
    DEX: form.abilityMods.DEX,
    CON: form.abilityMods.CON,
  };

  // Атаки зверя
  c.attacks = form.attacks.map((atk) => ({
    ...atk,
    id: `${form.id}_${atk.id}`,
  }));

  // Добавляем способность выхода из облика
  const hasRevert = c.abilities.some((a) => a.id === "revert_wild_shape");
  if (!hasRevert) {
    c.abilities = [
      ...c.abilities,
      {
        id: "revert_wild_shape",
        name: "Выйти из облика зверя",
        usesMax: 0,
        usesUsed: 0,
        refresh: "none",
        parameters: {
          name: "Выйти из облика зверя",
          type: "ability",
          actionCost: "bonus",
          range: { type: "self" },
          damage: [],
          targeting: "self",
          description: "Бонусное действие: вернуться в свой истинный облик друида.",
        },
      },
    ];
  }

  // Состояние
  c.conditions = [
    ...c.conditions.filter((cond) => cond.type !== "wild_shape"),
    { type: "wild_shape", duration: 600 },
  ];

  state.addLog(
    `🌿 ${c.name} принимает Дикий облик: ${form.icon} ${form.name} (${form.hpMax} HP, КД ${form.ac}, Скорость ${form.speed} фт)!`,
    "ability",
    c.name
  );
  state.mark(c.id);
}

export function revertWildShape(
  state: CombatState,
  combatantId: string,
  options?: { overflowDamage?: number; skipTurnCheck?: boolean }
): void {
  const c = state.require(combatantId);
  if (!c.wildShape) return;

  const ws = c.wildShape;
  const overflow = options?.overflowDamage ?? 0;

  // Восстанавливаем параметры друида
  c.hpMax = ws.originalHpMax;
  c.hpCurrent = Math.max(0, ws.originalHpCurrent - overflow);
  c.hpTemp = ws.originalHpTemp;
  c.ac = ws.originalAc;
  c.speed = ws.originalSpeed;
  c.dexMod = ws.originalDexMod;
  c.abilityMods = ws.originalAbilityMods;
  c.attacks = ws.originalAttacks;
  c.abilities = ws.originalAbilities.filter((a) => a.id !== "revert_wild_shape");
  if (ws.originalSize) c.size = ws.originalSize as any;
  c.wildShape = null;
  c.conditions = c.conditions.filter((cond) => cond.type !== "wild_shape");

  if (overflow > 0) {
    state.addLog(
      `🐾 Облик «${ws.formName}» разрушен! ${c.name} возвращается в истинный облик, получив ${overflow} остаточного урона (Осталось ${c.hpCurrent}/${c.hpMax} HP)`,
      "damage",
      c.name
    );
    // Проверка спасброска концентрации от остаточного урона, если заклинатель концентрировался
    if (c.concentration && c.hpCurrent > 0) {
      const save = rollConcentrationSave(c, overflow);
      if (!save.success) {
        state.addLog(
          `${c.name} теряет концентрацию на «${c.concentration.spellName}» (${save.text})`,
          "save",
          c.name
        );
        c.concentration = null;
        dropConcentrationEffects(state, c.id);
      } else {
        state.addLog(`${c.name} удерживает концентрацию (${save.text})`, "save", c.name);
      }
    }
  } else {
    state.addLog(
      `🌿 ${c.name} возвращается в истинный облик друида (${c.hpCurrent}/${c.hpMax} HP)`,
      "ability",
      c.name
    );
  }

  state.mark(c.id);
}
