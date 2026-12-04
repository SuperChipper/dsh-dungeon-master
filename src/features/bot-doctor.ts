/**
 * /bot-doctor 运行时自检（人设唯一真源、触发门控一致性、会话压缩锁、存储与外部服务可达性）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import type { ImQQBotConfig, SpeakMode } from '../config.ts';
import type { SessionRecord } from '../session/types.ts';
import type { ChatScope } from '../types.ts';
import { defaultEnvFiles } from '../shared/paths.ts';
import { resolveGroupTriggerMode, type GroupTriggerMode } from './group-trigger.ts';
import type { Persona, PersonaSwitchState } from './persona-store.ts';
import type { HandoffState } from './persona-handoff.ts';
import {
  listAllActiveScheduleTasks,
  retargetScheduleTask,
  scheduleStorageHome,
  type NormalizedScheduleTask,
  type PeerScheduleBinding,
  type ScheduleServiceLike,
} from '../session/schedule-migration.ts';
import {
  auditSchedules,
  collectScheduleAuditWarnings,
  fixSchedules,
  formatScheduleAuditSummaryLine,
  type FixSchedulesReport,
  type ScheduleAuditReport,
  type ScheduleRetargetExecutor,
} from './schedule-audit.ts';

export type TtsProbeStatus = 'disabled' | 'reachable' | 'offline';

export interface BotDoctorManagerLike {
  readonly size: number;
  readonly notesStore?: unknown;
  readonly qqbotService?: {
    listTtsProviders(): ReadonlyArray<{ id: string; priority: number }>;
  };
  readonly personaStore?: {
    readonly dir?: string;
    list(scope?: ChatScope): Persona[];
    defaultPersona?(scope?: ChatScope): Persona | undefined;
    currentId(peerId: string, scope?: ChatScope): string;
    handoffs?: { read(chatKey: string): HandoffState };
  };
  sessionKey(scope: ChatScope, peerId: string): string;
  sessionIdFor(scope: ChatScope, peerId: string): string;
  getEffectiveModel(scope: ChatScope, peerId: string): { provider?: string; model?: string } | undefined;
  getSessionRecord(scope: ChatScope, peerId: string): SessionRecord | undefined;
  getPersonaSwitchState?(scope: ChatScope, peerId: string): PersonaSwitchState;
  getContextLockStatus?(record: SessionRecord): { locked: boolean; reasons: string[] };
  listPeerScheduleBindings?(): PeerScheduleBinding[];
  getScheduleServiceForAudit?(): ScheduleServiceLike | undefined;
  probeSessionHealth?(sessionId: string): Promise<'ok' | 'missing' | 'corrupt'>;
}

export interface BotDoctorReport {
  scope: ChatScope;
  peerId: string;
  personas: {
    enabled: boolean;
    dir?: string;
    count: number;
    currentId: string;
    switchState: PersonaSwitchState;
    hasDefaultGroup: boolean;
    hasDefaultDirect: boolean;
    defaultGroupNames: number;
    defaultDirectNames: number;
    pendingHandoffStatus?: 'generating' | 'failed';
  };
  triggerMode: GroupTriggerMode;
  modelRoute?: string;
  activeSessions: number;
  sessionId: string;
  contextLock: { locked: boolean; reasons: string[] };
  notesEnabled: boolean;
  scheduleCount: number;
  scheduleAudit?: ScheduleAuditReport;
  tts: {
    enabled: boolean;
    mode: SpeakMode;
    endpoint: string;
    status: TtsProbeStatus;
    hasKey: boolean;
    configuredVoices: number;
    externalProviders: string[];
  };
  warnings: string[];
}

export type UrlProbe = (url: string, timeoutMs: number) => Promise<'reachable' | 'offline'>;

const DEFAULT_PROBE_TIMEOUT_MS = 1500;

/**
 * 检查配置中已下线或已迁出的旧版顶层/子级字段，供插件启动日志与 /bot-doctor 共用。
 */
export function collectLegacyConfigWarnings(config: Partial<ImQQBotConfig> | Record<string, unknown>): string[] {
  const warnings: string[] = [];
  const raw = config as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(raw, 'browser') && raw.browser !== undefined) {
    warnings.push('配置仍含已下线的 browser 字段（Playwright 已于 0.9.0 移除），保存一次设置会自动清理或可手动删除');
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'bili') && raw.bili !== undefined) {
    warnings.push('配置仍含已下线的 bili 字段（B 站视频读取已统一并入 qqbot_describe_video，由 video 开关控制），保存一次设置会自动清理或可手动删除');
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'sing') && raw.sing !== undefined) {
    warnings.push('配置仍含已迁出的 sing 字段（点歌工具已从公共包移出，可改用基于 ctx.qqbot 的独立 Cordis 伴生插件，见 docs/AGENT_GUIDE.md），保存一次设置会自动清理或可手动删除');
  }
  const rawSpeak = raw.speak as Record<string, unknown> | undefined;
  if (rawSpeak !== undefined && typeof rawSpeak === 'object' && rawSpeak !== null) {
    const legacySpeakKeys: string[] = [];
    if (rawSpeak.elevenlabs !== undefined) legacySpeakKeys.push('elevenlabs');
    if (rawSpeak.deepseek !== undefined) legacySpeakKeys.push('deepseek');
    if (typeof rawSpeak.gsvUrl === 'string' && rawSpeak.gsvUrl.trim() !== '') legacySpeakKeys.push('gsvUrl');
    if (rawSpeak.gsvSpeed !== undefined && legacySpeakKeys.length === 0) legacySpeakKeys.push('gsvSpeed');
    if (legacySpeakKeys.length > 0) {
      warnings.push(
        `speak 仍含已迁出的私有厂商字段（${legacySpeakKeys.join(' / ')}），现已统一收口为 mode=openai|webhook 或通过 ctx.qqbot.registerTtsProvider() 挂载外部 Cordis 插件（见 docs/AGENT_GUIDE.md），保存一次设置会自动清理`,
      );
    }
  }
  return warnings;
}

function hasEnvKeyInFiles(envFiles: readonly string[], keyRef: string): boolean {
  for (const file of envFiles) {
    try {
      if (!existsSync(file)) continue;
      const parsed = parseEnv(readFileSync(file, 'utf8'));
      if (parsed[keyRef]?.trim()) return true;
    } catch {
      // 忽略异常环境文件
    }
  }
  return false;
}

async function defaultProbeUrl(url: string, timeoutMs: number): Promise<'reachable' | 'offline'> {
  try {
    await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(timeoutMs) });
    return 'reachable';
  } catch {
    return 'offline';
  }
}

export async function runBotDoctor(deps: {
  manager: BotDoctorManagerLike;
  config: Partial<ImQQBotConfig>;
  scope: ChatScope;
  peerId: string;
  probeUrl?: UrlProbe;
  readScheduleCount?: (sessionId: string) => number;
  listActiveSchedules?: () => Promise<NormalizedScheduleTask[]>;
  dshHome?: string;
  env?: Record<string, string | undefined>;
  envFiles?: readonly string[];
}): Promise<BotDoctorReport> {
  const { manager, config, scope, peerId } = deps;
  const env = deps.env ?? process.env;
  const warnings: string[] = [];

  const key = manager.sessionKey(scope, peerId);
  const sessionId = manager.sessionIdFor(scope, peerId);
  const ps = manager.personaStore;
  const defaultGroup = ps?.defaultPersona?.('group');
  const defaultDirect = ps?.defaultPersona?.('c2c');
  const switchState = manager.getPersonaSwitchState?.(scope, peerId) ?? 'idle';

  let pendingHandoffStatus: 'generating' | 'failed' | undefined;
  try {
    pendingHandoffStatus = ps?.handoffs?.read(key).pending?.status;
  } catch {
    warnings.push('无法读取人设交接状态文件');
  }

  if (ps === undefined) {
    warnings.push('PersonaStore 未初始化');
  } else {
    if (!defaultGroup) warnings.push('缺少外置默认群聊人设（default.group.md）');
    if (!defaultDirect) warnings.push('缺少外置默认私聊人设（default.direct.md）');
  }
  const personaDirHint = ps?.dir ?? '~/.dsh-qqbot/personas/';
  if (typeof config.groupPrompt === 'string' && config.groupPrompt.trim() !== '') {
    warnings.push(`配置仍含内嵌 groupPrompt，建议移除并由 ${personaDirHint} 唯一托管`);
  }
  if (typeof config.directPrompt === 'string' && config.directPrompt.trim() !== '') {
    warnings.push(`配置仍含内嵌 directPrompt，建议移除并由 ${personaDirHint} 唯一托管`);
  }
  if (switchState !== 'idle') {
    warnings.push(`人设切换状态机处于 ${switchState}`);
  }
  if (pendingHandoffStatus !== undefined) {
    warnings.push(`存在未完成的人设交接（pending=${pendingHandoffStatus}）`);
  }

  const triggerMode = resolveGroupTriggerMode(config);
  if (config.groupTriggerMode !== undefined && config.groupTriggerMode !== 'desire' && config.replyDesire?.enabled === true) {
    warnings.push(`配置存在历史冲突：groupTriggerMode=${config.groupTriggerMode} 但 replyDesire.enabled=true（已按 groupTriggerMode 生效）`);
  }

  if (config.notes?.semantic?.enabled === true && !config.notes.semantic.apiKey && !env.QQBOT_EMBEDDING_API_KEY) {
    warnings.push('notes.semantic 已启用，但未设置 notes.semantic.apiKey 与 QQBOT_EMBEDDING_API_KEY');
  }
  const imageGenEnvRef = config.imageGen?.apiKeyEnv?.trim() || 'OPENAI_API_KEY';
  if (config.imageGen?.enabled === true && !config.imageGen.apiKey?.trim() && !env[imageGenEnvRef]) {
    warnings.push(`imageGen 已启用，但未设置 imageGen.apiKey 与环境变量 ${imageGenEnvRef}`);
  }

  const envFiles = deps.envFiles ?? (
    deps.env !== undefined
      ? []
      : defaultEnvFiles()
  );

  warnings.push(...collectLegacyConfigWarnings(config));
  const asrChatUrl = (config.asr?.chatBaseUrl ?? '').trim()
    || (env.QQBOT_TRANSCRIBE_BASE_URL ?? '').trim()
    || (hasEnvKeyInFiles(envFiles, 'QQBOT_TRANSCRIBE_BASE_URL') ? 'configured' : '');
  if (config.asr?.enabled === true && (config.asr.mode ?? 'chat') === 'chat' && asrChatUrl === '') {
    warnings.push('asr 已启用（chat 模式），但 0.9.0 已清空内置第三方转写网关，请在设置页补填 chatBaseUrl 或设置 QQBOT_TRANSCRIBE_BASE_URL');
  }
  if (
    config.modelFailover?.enabled === true
    && (!config.modelFailover.backupProvider?.trim() || !config.modelFailover.backupModel?.trim())
  ) {
    warnings.push('modelFailover 已启用，但 0.9.0 已清空默认备模，请补填自有 backupProvider/backupModel 或关闭该开关');
  }
  if (
    config.dnd?.combatAgent?.enabled === true
    && (!config.dnd.combatAgent.provider?.trim() || !config.dnd.combatAgent.model?.trim())
  ) {
    warnings.push('dnd.combatAgent 已启用，但 0.9.0 已清空默认战斗模型，请补填 provider/model 或关闭以继承主模型');
  }
  if (
    config.fanart?.enabled !== true
    && Boolean(config.fanart?.proxy?.trim() || config.fanart?.poolDir?.trim())
  ) {
    warnings.push('fanart 填有代理/标签池配置但当前未开启（0.9.0 起扩展工具默认关闭，如需继续使用请开启 fanart.enabled）');
  }
  if (
    typeof config.idleCompactMinutes === 'number'
    && config.idleCompactMinutes > 0
    && typeof config.sessionIdleTimeout === 'number'
    && config.sessionIdleTimeout > 0
    && config.idleCompactMinutes * 60_000 >= config.sessionIdleTimeout
  ) {
    warnings.push(
      `idleCompactMinutes (${config.idleCompactMinutes} 分钟) 不小于 sessionIdleTimeout (${Math.round(config.sessionIdleTimeout / 60_000)} 分钟)，会话会在触发空闲压缩前先被回收`,
    );
  }

  const route = manager.getEffectiveModel(scope, peerId);
  const record = manager.getSessionRecord(scope, peerId);
  const contextLock = record !== undefined && manager.getContextLockStatus !== undefined
    ? manager.getContextLockStatus(record)
    : { locked: false, reasons: [] };

  let scheduleCount = 0;
  let scheduleAudit: ScheduleAuditReport | undefined;
  const shouldAuditSchedules = deps.listActiveSchedules !== undefined
    || deps.dshHome !== undefined
    || manager.listPeerScheduleBindings !== undefined
    || manager.getScheduleServiceForAudit !== undefined
    || deps.readScheduleCount === undefined;

  if (shouldAuditSchedules) {
    try {
      const service = manager.getScheduleServiceForAudit?.();
      const tasks = deps.listActiveSchedules !== undefined
        ? await deps.listActiveSchedules()
        : await listAllActiveScheduleTasks(service, deps.dshHome ?? scheduleStorageHome());
      const bindings: PeerScheduleBinding[] = manager.listPeerScheduleBindings?.() ?? [
        {
          scope,
          peerId,
          activeSessionId: sessionId,
          activePersonaId: ps?.currentId(peerId, scope) ?? 'default',
          otherPersonaSessions: [],
        },
      ];
      scheduleCount = deps.readScheduleCount !== undefined
        ? deps.readScheduleCount(sessionId)
        : tasks.filter((t) => t.status === 'active' && t.targetKind === 'session' && t.sessionId === sessionId).length;
      const probe = manager.probeSessionHealth;
      const probeSessionHealth = probe !== undefined
        ? (sid: string) => probe.call(manager, sid)
        : undefined;
      scheduleAudit = await auditSchedules({
        tasks,
        bindings,
        ...(probeSessionHealth !== undefined ? { probeSessionHealth } : {}),
      });
      warnings.push(...collectScheduleAuditWarnings(scheduleAudit));
    } catch {
      warnings.push('定时任务目录读取失败');
    }
  } else if (deps.readScheduleCount !== undefined) {
    try {
      scheduleCount = deps.readScheduleCount(sessionId);
    } catch {
      warnings.push('定时任务目录读取失败');
    }
  }

  const ttsEnabled = config.speak?.enabled !== false;
  const ttsMode: SpeakMode = config.speak?.mode ?? 'edge';
  const ttsEndpoint = (config.speak?.endpoint ?? '').trim();
  const defaultTtsEnv = ttsMode === 'openai' ? 'OPENAI_API_KEY' : 'QQBOT_TTS_API_KEY';
  const ttsEnvRef = config.speak?.apiKeyEnv?.trim() || defaultTtsEnv;
  const ttsHasKey = Boolean(
    config.speak?.apiKey?.trim()
    || env[ttsEnvRef]?.trim()
    || hasEnvKeyInFiles(envFiles, ttsEnvRef),
  );
  const roleVoiceCount = Object.values(config.speak?.roleVoices ?? {})
    .filter((v) => typeof v === 'string' && v.trim() !== '').length;
  const personaVoiceCount = [defaultGroup, defaultDirect, ...(ps?.list(scope) ?? [])]
    .filter((p) => Boolean(p?.voiceId?.trim()))
    .length;
  const configuredVoices = roleVoiceCount + personaVoiceCount + (config.speak?.defaultVoice?.trim() ? 1 : 0);
  const externalProviders = manager.qqbotService?.listTtsProviders().map((p) => `${p.id}(p=${p.priority})`) ?? [];

  let ttsStatus: TtsProbeStatus = 'disabled';
  if (ttsEnabled && ttsMode === 'webhook' && ttsEndpoint !== '') {
    ttsStatus = await (deps.probeUrl ?? defaultProbeUrl)(ttsEndpoint, DEFAULT_PROBE_TIMEOUT_MS);
  } else if (ttsEnabled && ttsMode === 'openai' && ttsEndpoint !== '') {
    ttsStatus = 'reachable';
  }

  if (ttsEnabled) {
    if ((ttsMode === 'openai' || ttsMode === 'webhook') && ttsEndpoint === '') {
      warnings.push(`speak.mode=${ttsMode} 但未配置 speak.endpoint`);
    }
    if (ttsMode === 'openai' && !ttsHasKey) {
      warnings.push(`speak.mode=openai，但未设置 speak.apiKey、环境变量 ${ttsEnvRef} 或 .env`);
    }
    if (ttsMode === 'webhook' && ttsStatus === 'offline') {
      const fallbackHint = config.speak?.fallbackToEdge === false ? '直接报错' : '退回 edge-tts';
      warnings.push(`语音 Webhook 服务不可达（${ttsEndpoint}），qqbot_speak 将${fallbackHint}`);
    }
  }

  return {
    scope,
    peerId,
    personas: {
      enabled: ps !== undefined,
      ...(ps?.dir !== undefined ? { dir: ps.dir } : {}),
      count: ps?.list(scope).length ?? 0,
      currentId: ps?.currentId(peerId, scope) ?? 'default',
      switchState,
      hasDefaultGroup: defaultGroup !== undefined,
      hasDefaultDirect: defaultDirect !== undefined,
      defaultGroupNames: defaultGroup?.names.length ?? 0,
      defaultDirectNames: defaultDirect?.names.length ?? 0,
      ...(pendingHandoffStatus !== undefined ? { pendingHandoffStatus } : {}),
    },
    triggerMode,
    modelRoute: route?.provider && route?.model ? `${route.provider}/${route.model}` : undefined,
    activeSessions: manager.size,
    sessionId,
    contextLock,
    notesEnabled: manager.notesStore !== undefined,
    scheduleCount,
    ...(scheduleAudit !== undefined ? { scheduleAudit } : {}),
    tts: {
      enabled: ttsEnabled,
      mode: ttsMode,
      endpoint: ttsEndpoint,
      status: ttsStatus,
      hasKey: ttsHasKey,
      configuredVoices,
      externalProviders,
    },
    warnings,
  };
}

export function renderBotDoctorReport(report: BotDoctorReport): string {
  const defaultOk = report.personas.hasDefaultGroup && report.personas.hasDefaultDirect;
  const ttsParts: string[] = [];
  if (!report.tts.enabled) {
    ttsParts.push('已关闭');
  } else if (report.tts.mode === 'edge') {
    ttsParts.push('edge-tts');
  } else if (report.tts.mode === 'openai') {
    const ok = report.tts.endpoint !== '' && report.tts.hasKey;
    ttsParts.push(ok ? `openai (${report.tts.configuredVoices} 个音色配置)` : 'openai (待补齐配置)');
  } else {
    const statusLabel = report.tts.status === 'reachable'
      ? `在线 (${report.tts.endpoint})`
      : report.tts.status === 'offline'
        ? `离线 (${report.tts.endpoint})`
        : '未配置地址';
    ttsParts.push(`webhook ${statusLabel}`);
  }
  if (report.tts.externalProviders.length > 0) {
    ttsParts.push(`外部插件=${report.tts.externalProviders.join(',')}`);
  }
  const ttsText = ttsParts.join(' + ');
  const lockText = report.contextLock.locked
    ? `锁定 (${report.contextLock.reasons.join('、')})`
    : '空闲';

  const lines = [
    '🩺 Bot 自检报告 (/bot-doctor)',
    `人设: 当前=${report.personas.currentId} · 可选 ${report.personas.count} 项 · 状态机=${report.personas.switchState} · 默认文件=${defaultOk ? '完整' : '缺失'}`,
    `触发门控: groupTriggerMode=${report.triggerMode}`,
    `模型与会话: 路由=${report.modelRoute ?? '宿主默认'} · 活跃会话=${report.activeSessions} · 当前=${report.sessionId.slice(0, 8)} · 压缩锁=${lockText}`,
    `存储与服务: 共享笔记=${report.notesEnabled ? '已启用' : '未启用'} · 本会话定时任务=${report.scheduleCount} · TTS=${ttsText}`,
  ];
  if (report.scheduleAudit !== undefined) {
    lines.push(formatScheduleAuditSummaryLine(report.scheduleAudit));
  }
  if (report.warnings.length === 0) {
    lines.push('✅ 未发现异常或配置漂移');
  } else {
    lines.push(`⚠️ 发现 ${report.warnings.length} 项提醒：`);
    for (const warning of report.warnings) lines.push(`- ${warning}`);
  }
  return lines.join('\n');
}

/**
 * 执行 /bot-doctor fix-schedules：
 * 仅安全改绑可明确归属的 stale_persona 定时任务；
 * 若目标会话尚未落盘则安全跳过；绝不自动删除孤儿、损坏或重复任务。
 */
export async function runBotDoctorFixSchedules(deps: {
  manager: BotDoctorManagerLike;
  scope?: ChatScope;
  peerId?: string;
  dryRun?: boolean;
  dshHome?: string;
  listActiveSchedules?: () => Promise<NormalizedScheduleTask[]>;
  retargetTask?: ScheduleRetargetExecutor;
}): Promise<FixSchedulesReport> {
  const { manager, scope, peerId, dryRun } = deps;
  const service = manager.getScheduleServiceForAudit?.();
  const tasks = deps.listActiveSchedules !== undefined
    ? await deps.listActiveSchedules()
    : await listAllActiveScheduleTasks(service, deps.dshHome ?? scheduleStorageHome());

  const bindings: PeerScheduleBinding[] = manager.listPeerScheduleBindings?.() ?? (
    scope !== undefined && peerId !== undefined
      ? [{
          scope,
          peerId,
          activeSessionId: manager.sessionIdFor(scope, peerId),
          activePersonaId: manager.personaStore?.currentId(peerId, scope) ?? 'default',
          otherPersonaSessions: [],
        }]
      : []
  );

  const probe = manager.probeSessionHealth;
  const probeSessionHealth = probe !== undefined
    ? (sid: string) => probe.call(manager, sid)
    : undefined;

  const retargetTask = deps.retargetTask ?? (
    service !== undefined
      ? (taskId: string, targetSessionId: string) => retargetScheduleTask(service, taskId, targetSessionId)
      : undefined
  );

  return fixSchedules({
    tasks,
    bindings,
    ...(probeSessionHealth !== undefined ? { probeSessionHealth } : {}),
    ...(retargetTask !== undefined ? { retargetTask } : {}),
    ...(dryRun !== undefined ? { dryRun } : {}),
  });
}
