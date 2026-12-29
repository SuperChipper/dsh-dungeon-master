import type * as Config from '../../config.ts';
import { DEFAULT_TURN_MESSAGE_MODE, TURN_MESSAGE_MODES, type TurnMessageMode } from '../../features/turn-message.ts';

// 表单只显式选取可见字段。嵌套配置单独投影，保留旧配置可能缺组的兼容性。
export type AccessControlWire = Pick<Config.AccessControlConfig,
  'c2cMode' | 'c2cAllow' | 'groupMode' | 'groupAllow'
>;
export type AccessMode = AccessControlWire['c2cMode'];

export type FileAccessWire = Pick<Config.FileAccessConfig, 'sensitivePaths'>;
export type StickersWire = Pick<Config.StickersConfig,
  'enabled' | 'root' | 'extraRoots' | 'maxBytes' | 'maxAutoEntries'
>;
export type PersonasWire = Pick<Config.PersonasConfig, 'root'>;
export type MediaWire = Required<Pick<Config.MediaConfig, 'enabled' | 'maxMB' | 'ttlHours' | 'maxTotalMB'>>;

export type VisionWire = Pick<Config.VisionConfig,
  'enabled' | 'native' | 'provider' | 'model' | 'defaultPrompt'
  | 'maxBytes' | 'maxTokens' | 'timeoutMs'
>;

export type AsrFallbackWire = Pick<Config.AsrFallbackConfig,
  'enabled' | 'baseUrl' | 'apiKeyEnv' | 'model' | 'timeoutMs'
>;
export type AsrWire = Pick<Config.AsrConfig,
  'native' | 'enabled' | 'baseUrl' | 'apiKeyEnv' | 'model' | 'chatBaseUrl' | 'chatModel' | 'chatApiKeyEnv'
  | 'chatReasoningEffort' | 'preferQQ' | 'timeoutMs'
> & {
  /** 允许旧配置中未识别的模式原样回显。 */
  mode: string;
  fallback?: AsrFallbackWire;
};

export type VideoWire = Pick<Config.VideoConfig,
  'enabled' | 'ffmpegPath' | 'maxFrames' | 'maxSeconds' | 'directEnabled' | 'baseUrl' | 'model'
  | 'apiKeyEnv' | 'reasoningEffort'
>;
export type ImageGenWire = Pick<Config.ImageGenConfig,
  'enabled' | 'baseUrl' | 'apiKeyEnv' | 'model' | 'standardModel' | 'defaultQuality'
  | 'defaultSize' | 'defaultComplexity' | 'timeoutMs' | 'allowAllGroups' | 'allowedGroups'
>;
export type SendFileWire = Pick<Config.SendFileConfig, 'restrictPaths' | 'extraRoots'>;
export type SpeakWire = Pick<Config.SpeakConfig,
  'enabled' | 'mode' | 'endpoint' | 'apiKeyEnv' | 'model' | 'defaultVoice' | 'roleVoices'
  | 'speed' | 'timeoutMs' | 'fallbackToEdge' | 'voice' | 'rate' | 'maxChars' | 'command'
>;

export type NoteJudgeWire = Pick<Config.NoteJudgeConfig,
  'enabled' | 'timeoutMs' | 'sampleRate' | 'minSamples' | 'muteBelow'
>;
export type NotesSemanticWire = Pick<Config.NotesSemanticConfig,
  'enabled' | 'baseUrl' | 'model' | 'minSimilarity' | 'minMargin' | 'timeoutMs'
>;
export type NotesWire = Pick<Config.NotesConfig,
  'enabled' | 'dailySummary' | 'dailySummaryModel' | 'weeklyReviewModel'
  | 'root' | 'autoInject' | 'injectTopK' | 'injectMaxChars' | 'injectPerNoteChars'
  | 'groupInjectMaxChars' | 'injectMinCoverage'
> & {
  semantic?: NotesSemanticWire;
  judge?: NoteJudgeWire;
};

export type ToolAccessWire = Pick<Config.ToolAccessConfig,
  'enabled' | 'ownerPrivateFiles' | 'fullAccessGroups' | 'fullAccessUsers' | 'readRoots'
>;
export type ModelFailoverWire = Pick<Config.ModelFailoverConfig,
  'enabled' | 'intervalMinutes' | 'failThreshold' | 'recoverThreshold' | 'primaryProvider'
  | 'primaryModel' | 'primaryApiKeyEnv' | 'backupProvider' | 'backupModel' | 'backupApiKeyEnv'
  | 'ttftThresholdMs' | 'notify'
>;

export type CleanupWire = Pick<Config.CleanupConfig, 'dryRun'>;
export type ReverseImageWire = Pick<Config.ReverseImageConfig, 'enabled'>;
export type FanartWire = Pick<Config.FanartConfig, 'enabled' | 'proxy' | 'poolDir'>;

export type ReplyJudgeWire = Pick<Config.ReplyJudgeConfig,
  'enabled' | 'provider' | 'model' | 'reasoningEffort' | 'debounceMs' | 'maxWaitMs'
  | 'contextMessages' | 'timeoutMs'
>;
export type ReplyDesireWire = Pick<Config.ReplyDesireConfig,
  'enabled' | 'threshold' | 'engagedMs' | 'engagedMaxTurns'
> & { judge: ReplyJudgeWire };

/** 跑团（与 src/config.ts 的 DndConfig 对应） */
export type CombatPersonaMode = 'default' | 'inherit' | 'none' | 'standalone';

export const COMBAT_PERSONA_MODE_OPTIONS: Array<{ value: CombatPersonaMode; label: string }> = [
  { value: 'default', label: '默认人设（default / 肥鱼）' },
  { value: 'inherit', label: '跟随当前群人设（inherit）' },
  { value: 'none', label: '不加载人设（none / 纯战斗主持）' },
  { value: 'standalone', label: '指定独立人设（standalone）' },
];

export function combatPersonaModeOf(persona: string | undefined): CombatPersonaMode {
  const normalized = (persona ?? '').trim().toLowerCase();
  if (normalized === '' || normalized === 'default') return 'default';
  if (normalized === 'inherit') return 'inherit';
  if (normalized === 'none') return 'none';
  return 'standalone';
}

export const DND_RULESET_OPTIONS: Array<{ value: Config.DndRulesetConfig; label: string }> = [
  { value: '5e', label: 'D&D 5e（2014 经典版 · 默认）' },
  { value: '5r', label: 'D&D 5R（2024 修订版）' },
];

export type DndWire = Pick<Config.DndConfig,
  'enabled' | 'root' | 'turnButtons' | 'interjections' | 'defaultRuleset' | 'snapshotIntervalTurns'
> & {
  combatAgent?: Pick<Config.DndCombatAgentConfig,
    'enabled' | 'provider' | 'model' | 'reasoningEffort' | 'contextChars'
  > & { persona?: string };
};

/** GET 回显的生效配置（appSecret / asr.apiKey 已剔除） */
export type ConfigWire = Partial<Pick<Config.ImQQBotConfig,
  'groupTriggerMode' | 'requireMention' | 'streaming' | 'showToolResults' | 'debug'
  | 'provider' | 'model' | 'preset' | 'groupPrompt' | 'directPrompt' | 'groupReplyProbability'
  | 'personaConsult'
  | 'historyLimit' | 'sessionIdleTimeout' | 'textChunkLimit' | 'maxQueue' | 'turnMessageMode' | 'steerWindowMs'
  | 'processingTimeoutMs' | 'askTimeoutMs' | 'autoCompactTokens' | 'autoCompactPrivate' | 'autoCompactPrivateRatio'
  | 'autoCompactDeferOnTools' | 'idleCompactMinutes' | 'idleCompactTokens' | 'idleCompactProviders'
  | 'tmpDir' | 'tmpTtlHours' | 'tmpMaxTotalMB' | 'ownerOpenid' | 'adminOpenids' | 'cwd'
>> & {
  access?: AccessControlWire;
  fileAccess?: FileAccessWire;
  stickers?: StickersWire;
  personas?: PersonasWire;
  notes?: NotesWire;
  toolAccess?: ToolAccessWire;
  modelFailover?: ModelFailoverWire;
  media?: MediaWire;
  vision?: VisionWire;
  asr?: AsrWire;
  video?: VideoWire;
  imageGen?: ImageGenWire;
  sendFile?: SendFileWire;
  speak?: SpeakWire;
  cleanup?: CleanupWire;
  reverseImage?: ReverseImageWire;
  fanart?: FanartWire;
  dnd?: DndWire;
  replyDesire?: ReplyDesireWire;
};

export type PatchFn = <K extends keyof ConfigWire>(key: K, value: ConfigWire[K]) => void;

export function patchConfigField<K extends keyof ConfigWire>(
  form: ConfigWire, initial: ConfigWire, key: K, value: ConfigWire[K],
): ConfigWire {
  const next = { ...form, [key]: value };
  // 比例输入框隐藏时丢弃未保存的编辑，避免不可见的越界值挡住整个表单。
  if (key === 'autoCompactPrivate' && value === false) {
    if (initial.autoCompactPrivateRatio === undefined) delete next.autoCompactPrivateRatio;
    else next.autoCompactPrivateRatio = initial.autoCompactPrivateRatio;
  }
  if (key === 'turnMessageMode' && value !== 'window') {
    if (initial.steerWindowMs === undefined) delete next.steerWindowMs;
    else next.steerWindowMs = initial.steerWindowMs;
  }
  return next;
}

/** 让控件读写同一字段。需要换算单位、清理文本或联动其他字段时仍显式传 onChange。 */
export function bindFields<T extends object>(group: T, update: (next: T) => void) {
  const set = <K extends keyof T>(key: K) => (next: T[K]) => update({ ...group, [key]: next });
  return {
    value: <K extends keyof T>(key: K) => ({ value: group[key], onChange: set(key) }),
    toggle: <K extends keyof T>(key: K) => ({ checked: group[key], onChange: set(key) }),
  };
}

export const SPEAK_WIRE_DEFAULTS: SpeakWire = {
  enabled: true,
  mode: 'edge',
  endpoint: '',
  apiKeyEnv: '',
  model: '',
  defaultVoice: '',
  roleVoices: {},
  speed: 1.0,
  timeoutMs: 60000,
  fallbackToEdge: true,
  voice: 'zh-CN-XiaoyiNeural',
  rate: '+8%',
  maxChars: 1500,
  command: '',
};

export const SPEAK_MODE_OPTIONS: Array<{ value: Config.SpeakMode; label: string }> = [
  { value: 'edge', label: '内置免费（edge-tts）' },
  { value: 'openai', label: 'OpenAI 兼容接口（/audio/speech）' },
  { value: 'webhook', label: '通用 HTTP Webhook（tts/v1）' },
];

export const REPLY_JUDGE_DEFAULTS: ReplyJudgeWire = {
  enabled: true, provider: '', model: '', reasoningEffort: '',
  debounceMs: 2500, maxWaitMs: 15000, contextMessages: 20, timeoutMs: 15000,
};

export const MODE_OPTIONS: ReadonlyArray<{ value: AccessMode; label: string }> = [
  { value: 'open', label: '所有人' },
  { value: 'allowlist', label: '白名单' },
  { value: 'disabled', label: '禁用' },
];

const TURN_MESSAGE_LABELS = { queue: '排队', steer: '插话', window: '短时插话' } satisfies Record<TurnMessageMode, string>;
export const TURN_MESSAGE_OPTIONS = TURN_MESSAGE_MODES.map(value => ({ value, label: TURN_MESSAGE_LABELS[value] }));

export function summarizeTurnMessages(form: ConfigWire): string {
  const mode = form.turnMessageMode ?? DEFAULT_TURN_MESSAGE_MODE;
  return mode === 'window' && form.steerWindowMs === 0 ? '排队' : TURN_MESSAGE_LABELS[mode];
}

export const GROUP_TRIGGER_OPTIONS: Array<{ value: Config.GroupTriggerMode; label: string }> = [
  { value: 'mention', label: '仅 @ 回复（mention）' },
  { value: 'probability', label: '随机概率接话（probability）' },
  { value: 'desire', label: '回复欲望打分（desire）' },
  { value: 'all', label: '回复全部群消息（all）' },
];

export function formatRoleVoices(roleVoices: Record<string, string>): string {
  return Object.entries(roleVoices)
    .filter(([k, v]) => k.trim() !== '' && v.trim() !== '')
    .map(([k, v]) => `${k.trim()}=${v.trim()}`)
    .join('\n');
}

export function parseRoleVoices(raw: string): Record<string, string> {
  const next: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key === '' || val === '') continue;
    next[key] = val;
  }
  return next;
}

export function cleanRoleVoicesMap(raw: Record<string, string> | undefined): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw ?? {})) {
    const tk = k.trim();
    const tv = v.trim();
    if (tk !== '' && tv !== '') clean[tk] = tv;
  }
  return clean;
}

/** 深比较（表单值与初始回显值的 dirty 判断） */
export function shallowEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

const cleanLines = (values: readonly string[]): string[] => values.map((s) => s.trim()).filter(Boolean);

/**
 * 提取与 initial 相比发生变更的顶层配置键，并统一做空白清理与空行过滤。
 * 无任何变更时返回空对象。
 */
export function normalizeChangedConfig(form: ConfigWire, initial: ConfigWire): Record<string, unknown> {
  const changed: Record<string, unknown> = {};
  for (const key of Object.keys(form) as Array<keyof ConfigWire>) {
    if (!shallowEqual(form[key], initial[key])) {
      changed[key] = form[key];
    }
  }
  if (Object.keys(changed).length === 0) return changed;

  if (typeof changed.provider === 'string') {
    changed.provider = changed.provider.trim();
  }
  if (typeof changed.model === 'string') {
    changed.model = changed.model.trim();
  }
  if (changed.vision !== undefined) {
    const v = changed.vision as VisionWire;
    changed.vision = { ...v, provider: v.provider.trim(), model: v.model.trim() };
  }

  // 白名单编辑期间保留原始换行/空行（textarea 可正常回车），提交时才规范化
  if (changed.adminOpenids !== undefined) {
    changed.adminOpenids = cleanLines(changed.adminOpenids as string[]);
  }
  if (changed.access !== undefined) {
    const a = changed.access as AccessControlWire;
    changed.access = {
      ...a,
      c2cAllow: cleanLines(a.c2cAllow),
      groupAllow: cleanLines(a.groupAllow),
    };
  }
  if (changed.fileAccess !== undefined) {
    const f = changed.fileAccess as FileAccessWire;
    changed.fileAccess = { sensitivePaths: cleanLines(f.sensitivePaths) };
  }
  if (changed.stickers !== undefined) {
    const s = changed.stickers as StickersWire;
    changed.stickers = { ...s, extraRoots: cleanLines(s.extraRoots) };
  }
  if (changed.personas !== undefined) {
    const p = changed.personas as PersonasWire;
    changed.personas = { ...p, root: p.root.trim() };
  }
  if (changed.toolAccess !== undefined) {
    const t = changed.toolAccess as ToolAccessWire;
    changed.toolAccess = {
      enabled: t.enabled,
      ownerPrivateFiles: t.ownerPrivateFiles === true,
      fullAccessGroups: cleanLines(t.fullAccessGroups),
      fullAccessUsers: cleanLines(t.fullAccessUsers),
      readRoots: cleanLines(t.readRoots),
    } satisfies ToolAccessWire;
  }
  if (changed.modelFailover !== undefined) {
    const f = changed.modelFailover as ModelFailoverWire;
    changed.modelFailover = {
      ...f,
      primaryProvider: f.primaryProvider.trim(),
      primaryModel: f.primaryModel.trim(),
      backupProvider: f.backupProvider.trim(),
      backupModel: f.backupModel.trim(),
      primaryApiKeyEnv: f.primaryApiKeyEnv.trim(),
      backupApiKeyEnv: f.backupApiKeyEnv.trim(),
    };
  }
  if (changed.sendFile !== undefined) {
    const s = changed.sendFile as SendFileWire;
    changed.sendFile = { ...s, extraRoots: cleanLines(s.extraRoots) };
  }
  if (changed.replyDesire !== undefined) {
    const { enabled, threshold, engagedMs, engagedMaxTurns, judge } = changed.replyDesire as ReplyDesireWire;
    changed.replyDesire = { enabled, threshold, engagedMs, engagedMaxTurns, judge } satisfies ReplyDesireWire;
  }
  if (changed.imageGen !== undefined) {
    const g = changed.imageGen as ImageGenWire;
    changed.imageGen = {
      ...g,
      baseUrl: g.baseUrl.trim(),
      apiKeyEnv: g.apiKeyEnv.trim(),
      model: g.model.trim(),
      standardModel: g.standardModel.trim(),
      defaultSize: g.defaultSize.trim(),
      allowedGroups: cleanLines(g.allowedGroups),
    };
  }
  if (changed.speak !== undefined) {
    const s = changed.speak as SpeakWire;
    changed.speak = {
      ...s,
      endpoint: (s.endpoint ?? '').trim(),
      apiKeyEnv: (s.apiKeyEnv ?? '').trim(),
      model: (s.model ?? '').trim(),
      defaultVoice: (s.defaultVoice ?? '').trim(),
      roleVoices: cleanRoleVoicesMap(s.roleVoices),
      voice: (s.voice ?? '').trim(),
      rate: (s.rate ?? '').trim(),
      command: (s.command ?? '').trim(),
    };
  }

  return changed;
}

/** 折叠抽屉徽标：跑团进阶与战斗代理 */
export function summarizeDndAdvanced(form: ConfigWire): string {
  return form.dnd?.combatAgent?.enabled ? '战斗代理已开启' : '数据目录 · 快照间隔 · 战斗代理';
}

/** 折叠抽屉徽标：富媒体、视觉、语音与生图 */
export function summarizeMediaDrawer(form: ConfigWire): string {
  const active: string[] = [];
  if (form.vision?.enabled || form.vision?.native) active.push('视觉');
  if (form.media?.enabled !== false && form.asr?.native !== false) active.push('原生语音优先');
  if (form.asr?.enabled) active.push('在线转写');
  if (form.speak?.enabled) active.push('语音合成');
  if (form.imageGen?.enabled) active.push('生图');
  return active.length > 0 ? active.join(' · ') : '默认仅基础下载';
}

export function summarizeArchiveDrawer(form: ConfigWire): string {
  const notes = form.notes;
  if (!notes?.dailySummary) return '已关闭';
  if (!notes.enabled) return '需开启共享笔记';
  if (!notes.dailySummaryModel?.model && !(notes.judge?.enabled && form.replyDesire?.judge?.provider && form.replyDesire.judge.model)) {
    return '请选择日终模型';
  }
  return '日终：' + (notes.dailySummaryModel?.model || '跟随打分') + ' · 周审：' + (notes.weeklyReviewModel?.model || '跟随主模型');
}

/** 折叠抽屉徽标：共享笔记、上游监测与扩展工具 */
export function summarizeExtrasDrawer(form: ConfigWire): string {
  const extCount = [
    form.reverseImage?.enabled,
    form.fanart?.enabled,
  ].filter(Boolean).length;
  const failoverEnabled = form.modelFailover?.enabled === true;
  if (extCount === 0 && !failoverEnabled) {
    return '笔记 · 故障切换 · 搜图/以图搜图';
  }
  const parts = [form.notes?.enabled !== false ? '笔记已开' : '笔记已关'];
  if (failoverEnabled) parts.push('故障切换已开');
  if (extCount > 0) parts.push(`${extCount} 项扩展已开启`);
  return parts.join(' · ');
}
