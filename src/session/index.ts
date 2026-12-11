/**
 * 会话管理层
 *
 * 管理 QQ peer → dsh Agent 的映射和生命周期。
 */
export { SessionManager, type EndDndSessionOutcome, type NoteTurnSummary } from './session-manager.ts';
export { IdleEvictor } from './idle-evictor.ts';
export {
  SessionArchivedError,
  SessionBusyError,
  classifySessionError,
  isSessionOwnedError,
  type SessionErrorKind,
} from './errors.ts';
export type {
  AgentSetup,
  SessionEventLike,
  DshAgent,
  DshAgentHandle,
  DshAgentRegistry,
  AgentPresetsLike,
  PresetComposition,
  PresetEntry,
  PresetSwitchOutcome,
  UnarchiveOutcome,
  CompactOutcome,
  SessionRecord,
  SessionStatus,
  ReasoningEffortSnapshot,
  ReasoningEffortChangeOutcome,
  TokenUsageStats,
} from './types.ts';
