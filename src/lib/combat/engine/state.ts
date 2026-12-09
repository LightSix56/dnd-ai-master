import {
  type ActionParameters,
  type Combat,
  type CombatStatus,
  type Combatant,
  type LogEntry,
  type MapElement,
} from "../types";

// ============ СНИМОК БОЯ ============

/**
 * Мутабельная копия боя. Все операции меняют её, помечая изменённых бойцов,
 * чтобы роут записал в БД ровно то, что поменялось.
 */
export class CombatState {
  id: string;
  name: string;
  status: CombatStatus;
  combatants: Combatant[];
  mapElements: MapElement[];
  round: number;
  turnOrder: string[];
  currentTurnIndex: number;
  log: LogEntry[];
  gridWidth: number;
  gridHeight: number;

  private dirty = new Set<string>();
  private dirtyElements = new Set<string>();
  private combatDirty = false;
  private removed = new Set<string>();

  constructor(combat: Combat) {
    this.id = combat.id;
    this.name = combat.name;
    this.status = combat.status;
    this.combatants = combat.combatants.map((c) => ({ ...c }));
    this.mapElements = combat.mapElements;
    this.round = combat.round;
    this.turnOrder = [...combat.turnOrder];
    this.currentTurnIndex = combat.currentTurnIndex;
    this.log = [...combat.log];
    this.gridWidth = combat.gridWidth;
    this.gridHeight = combat.gridHeight;
  }

  get(id: string): Combatant | undefined {
    return this.combatants.find((c) => c.id === id);
  }

  require(id: string): Combatant {
    const c = this.get(id);
    if (!c) throw new EngineError(`Боец не найден: ${id}`);
    return c;
  }

  mark(id: string): void {
    this.dirty.add(id);
  }

  markCombat(): void {
    this.combatDirty = true;
  }

  /** Элемент карты изменён (дверь открыта или закрыта) — роут сохранит его */
  markElement(id: string): void {
    this.dirtyElements.add(id);
    this.combatDirty = true;
  }

  private addedElementList: MapElement[] = [];
  private removedElementList = new Set<string>();

  addElement(el: MapElement): void {
    this.mapElements.push(el);
    this.addedElementList.push(el);
    this.combatDirty = true;
  }

  removeElement(id: string): void {
    this.mapElements = this.mapElements.filter((e) => e.id !== id);
    this.addedElementList = this.addedElementList.filter((e) => e.id !== id);
    this.removedElementList.add(id);
    this.dirtyElements.delete(id);
    this.combatDirty = true;
  }

  get addedElements(): MapElement[] {
    return [...this.addedElementList];
  }

  get removedElementIds(): string[] {
    return [...this.removedElementList];
  }

  get dirtyElementIds(): string[] {
    return [...this.dirtyElements];
  }

  get dirtyIds(): string[] {
    return [...this.dirty];
  }

  get isCombatDirty(): boolean {
    return this.combatDirty;
  }

  /** Бойцы, покинувшие бой (сбежали) — роут удаляет их строки из БД */
  get removedIds(): string[] {
    return [...this.removed];
  }

  /** Убирает бойца из боя и очереди ходов, сохраняя «чей сейчас ход» */
  removeCombatant(id: string): void {
    const currentId = this.turnOrder[this.currentTurnIndex];
    const removedIdx = this.turnOrder.indexOf(id);
    this.combatants = this.combatants.filter((c) => c.id !== id);
    this.turnOrder = this.turnOrder.filter((t) => t !== id);
    if (currentId && currentId !== id) {
      const idx = this.turnOrder.indexOf(currentId);
      if (idx >= 0) this.currentTurnIndex = idx;
    } else if (removedIdx >= 0) {
      // Ушёл тот, чей был ход: индекс ставим на предыдущего, чтобы endTurn передал ход следующему
      this.currentTurnIndex =
        this.turnOrder.length === 0
          ? 0
          : (removedIdx - 1 + this.turnOrder.length) % this.turnOrder.length;
    }
    this.dirty.delete(id);
    this.removed.add(id);
    this.combatDirty = true;
  }

  /** Снимок для отката: действие, упавшее с EngineError, не должно оставлять следов */
  snapshot(): CombatSnapshot {
    return {
      combatants: structuredClone(this.combatants),
      mapElements: structuredClone(this.mapElements),
      addedElements: [...this.addedElementList],
      removedElements: new Set(this.removedElementList),
      turnOrder: [...this.turnOrder],
      currentTurnIndex: this.currentTurnIndex,
      round: this.round,
      log: [...this.log],
      dirty: new Set(this.dirty),
      removed: new Set(this.removed),
      combatDirty: this.combatDirty,
    };
  }

  /** Откат к снимку. Объекты бойцов сохраняют идентичность — ссылки у вызывающих остаются живыми */
  restore(snap: CombatSnapshot): void {
    const live = new Map(this.combatants.map((c) => [c.id, c]));
    this.combatants = snap.combatants.map((saved) => {
      const target = live.get(saved.id);
      if (!target) return saved;
      for (const key of Object.keys(target)) delete (target as unknown as Record<string, unknown>)[key];
      Object.assign(target, saved);
      return target;
    });
    if (snap.mapElements) this.mapElements = structuredClone(snap.mapElements);
    this.addedElementList = snap.addedElements ? [...snap.addedElements] : [];
    this.removedElementList = snap.removedElements ? new Set(snap.removedElements) : new Set();
    this.turnOrder = [...snap.turnOrder];
    this.currentTurnIndex = snap.currentTurnIndex;
    this.round = snap.round;
    this.log = [...snap.log];
    this.dirty = new Set(snap.dirty);
    this.removed = new Set(snap.removed);
    this.combatDirty = snap.combatDirty;
  }

  /** Боец, чей сейчас ход */
  current(): Combatant | null {
    const id = this.turnOrder[this.currentTurnIndex];
    return id ? this.get(id) ?? null : null;
  }

  addLog(text: string, kind: LogEntry["kind"], actor?: string): void {
    this.log.push({ round: this.round, actor, text, kind });
    // Лог не растим бесконечно — старые записи никому не нужны
    if (this.log.length > 400) this.log = this.log.slice(-400);
    this.combatDirty = true;
  }
}

export interface CombatSnapshot {
  combatants: Combatant[];
  mapElements?: MapElement[];
  addedElements?: MapElement[];
  removedElements?: Set<string>;
  turnOrder: string[];
  currentTurnIndex: number;
  round: number;
  log: LogEntry[];
  dirty: Set<string>;
  removed: Set<string>;
  combatDirty: boolean;
}

/** Ошибка правил: роут превращает её в 400, а не в 500 */
export class EngineError extends Error {}

/** Выполняет операцию атомарно: при любой ошибке состояние боя возвращается к исходному */
export function atomic<T>(state: CombatState, fn: () => T): T {
  // Тесты иногда передают упрощённый объект вместо CombatState — для него откат недоступен
  if (typeof state.snapshot !== "function" || typeof state.restore !== "function") return fn();
  const snap = state.snapshot();
  try {
    return fn();
  } catch (e) {
    state.restore(snap);
    throw e;
  }
}

export function assertTurn(state: CombatState, id: string): void {
  const current = state.current();
  if (!current) throw new EngineError("Очередь ходов не определена — бросьте инициативу");
  if (current.id !== id) {
    throw new EngineError(`Сейчас ход ${current.name}, а не этого бойца`);
  }
}

// ============ ВСПОМОГАТЕЛЬНОЕ: КУБЫ ============

/** Умножает количество кубов: "1d10" ×3 → "3d10". Модификатор в нотации сохраняется. */
export function scaleDice(dice: string, multiplier: number): string {
  if (!dice || multiplier <= 1) return dice;
  const m = dice.toLowerCase().replace(/к/g, "d").match(/^(\d*)d(\d+)(.*)$/);
  if (!m) return dice;
  const count = (m[1] ? parseInt(m[1], 10) : 1) * multiplier;
  return `${count}d${m[2]}${m[3] ?? ""}`;
}

/** Добавляет кубы того же типа: "2d6" + 3 куба → "5d6" */
export function addDiceCount(dice: string, extra: number): string {
  if (!dice || extra <= 0) return dice;
  const m = dice.toLowerCase().replace(/к/g, "d").match(/^(\d*)d(\d+)(.*)$/);
  if (!m) return dice;
  const count = (m[1] ? parseInt(m[1], 10) : 1) + extra;
  return `${count}d${m[2]}${m[3] ?? ""}`;
}

/** Снимает эффекты, которые держались концентрацией погибшего/сбитого заклинателя */
export function dropConcentrationEffects(state: CombatState, casterId: string): void {
  for (const c of state.combatants) {
    const before = c.conditions.length;
    // Снимаем только то, что держалось концентрацией: собственные «Уклонение», «Помощь»,
    // «Доспех Агатиса» заклинателя от потери концентрации пропадать не должны
    const dropped = c.conditions.filter((cond) => cond.source === casterId && cond.concentration);
    c.conditions = c.conditions.filter((cond) => !(cond.source === casterId && cond.concentration));
    if (c.conditions.length !== before) {
      state.mark(c.id);
      for (const cond of dropped) {
        if (cond.type === "shillelagh") c.attacks = c.attacks.filter((a) => a.id !== "shillelagh_attack");
        if (cond.type === "flame_blade") c.attacks = c.attacks.filter((a) => a.id !== "flame_blade_attack");
        if (cond.type === "shadow_blade") c.attacks = c.attacks.filter((a) => a.id !== "shadow_blade_attack");
      }
    }

    if (c.id === casterId) {
      const beforeAb = c.abilities.length;
      c.abilities = c.abilities.filter((a) => !a.id.startsWith("conc_") && !a.id.startsWith("heat_metal_burn"));
      if (c.abilities.length !== beforeAb) state.mark(c.id);

      const beforeAtk = c.attacks.length;
      c.attacks = c.attacks.filter((a) => a.id !== "shadow_blade_attack" && a.id !== "flame_blade_attack");
      if (c.attacks.length !== beforeAtk) state.mark(c.id);
    }
  }

  // Снимаем зоны заклинаний, державшиеся концентрацией заклинателя
  const droppedZones = state.mapElements.filter(
    (el) => el.properties?.isSpellZone && el.properties.casterId === casterId && el.properties.concentration
  );
  for (const zone of droppedZones) {
    if (typeof state.removeElement === "function") {
      state.removeElement(zone.id);
    } else {
      state.mapElements = state.mapElements.filter((e) => e.id !== zone.id);
    }
  }
}

/** Прерывает концентрацию бойца и снимает всё, что на ней держалось */
export function dropConcentration(state: CombatState, casterId: string): void {
  const caster = state.require(casterId);
  if (!caster.concentration) return;
  caster.concentration = null;
  dropConcentrationEffects(state, casterId);
  state.mark(casterId);
}

/** Ключ текущего хода: Скрытая атака доступна один раз за ход (в т.ч. реакцией в чужой ход) */
export function turnKey(state: CombatState): string {
  return `${state.round}:${state.currentTurnIndex}`;
}

/** Платит за действие согласно actionCost */
export function payActionCost(state: CombatState, c: Combatant, cost: ActionParameters["actionCost"]): void {
  if (cost === "action" || cost === "action+bonus") {
    if (c.actionUsed && c.extraActions <= 0) {
      throw new EngineError("Действие уже использовано");
    }
    if (c.actionUsed && c.extraActions > 0) {
      c.extraActions -= 1;
      c.attacksMadeThisAction = 0;
    } else {
      c.actionUsed = true;
    }
    // Действие целиком израсходовано — атаки за него больше не доступны
    c.attacksMadeThisAction = c.attacksPerAction;
  }
  if (cost === "bonus" || cost === "action+bonus") {
    if (c.bonusActionUsed) throw new EngineError("Бонусное действие уже использовано");
    c.bonusActionUsed = true;
  }
  if (cost === "reaction") {
    if (c.reactionUsed) throw new EngineError("Реакция уже использована");
    c.reactionUsed = true;
  }
  state.mark(c.id);
}
