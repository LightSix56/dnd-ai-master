// Ядро боя: операции над снимком (CombatState), которыми пользуются
// и игрок (через API), и бот. Никаких обращений к БД — роут сам сохраняет
// изменённых бойцов. Это единственное место, где меняется состояние боя.

export {
  CombatState,
  type CombatSnapshot,
  EngineError,
  turnKey,
  payActionCost,
  dropConcentration,
} from "./engine/state";

export {
  isSneakAttackAbility,
  isUndeadOrConstruct,
  lastAttackThisTurn,
  rollEffectSave,
  pushCombatantAway,
} from "./engine/primitives";

export {
  transformWildShape,
  revertWildShape,
} from "./engine/wildshape";

export {
  dealDamage,
  heal,
  grantTempHp,
  drinkPotion,
  applyEffect,
  removeCondition,
} from "./engine/damage";

export {
  type AttackOutcome,
  performAttack,
  type MultiattackResult,
  performMultiattack,
} from "./engine/attack";

export {
  type MoveOutcome,
  moveCombatant,
} from "./engine/movement";

export {
  type CastResult,
  type SpellDefinitionLike,
  castSpell,
} from "./engine/spells";

export {
  attemptHide,
  standUp,
  dropProne,
  setFacing,
  teleportCombatant,
  type ToggleDoorOutcome,
  toggleDoor,
  type ShoveOutcome,
  shoveCombatant,
} from "./engine/actions";

export {
  spendAbilityUse,
  useAbility,
} from "./engine/abilities";

export {
  rollInitiative,
  syncTurnOrder,
  needsDeathSave,
  performDeathSave,
  startTurn,
  endTurn,
  checkCombatOver,
} from "./engine/turns";

import "./classes/combat-index";
