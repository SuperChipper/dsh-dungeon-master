/**
 * 对外公开的 Cordis 服务（`ctx.qqbot`）：
 *
 * 将 QQ 通道会话上下文、受控媒体投递与可插拔 TTS Provider 注册口暴露给同 profile 下的伴生插件，
 * 使 ElevenLabs / DeepSeek TTS / GPT-SoVITS / 点歌等私人化服务可作为独立插件挂载，
 * 无需修改 dsh-dungeon-master 源码。
 */
import { statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Service, type Context } from '@deepseek-ai/cordis';
import type { ImQQBotConfig } from '../config.ts';
import type { DshAgent, SessionManager } from '../session/index.ts';
import { MEDIA_ROOT } from '../media/media-cleaner.ts';
import { parseTarget, withFreshReplyTarget } from '../media/send-file-tool.ts';
import { resolveTmpDir } from '../media/tmp-dir.ts';
import { deriveProjectsFromCwd } from '../notes/note-metadata.ts';
import { chatKeyOf, planNoteInjection, type NoteQueryContext, type NotesStore } from '../notes/notes-store.ts';
import type { NoteMetricsStore } from '../notes/note-metrics.ts';
import { boundedRecall } from '../notes/operation-recall.ts';
import { createNotesRecallMessage, summarizeNotesHint } from '../shared/message-source.ts';
import { privilegedOpenids } from '../shared/permissions.ts';
import type { ChatScope, Logger, ReplyTarget } from '../types.ts';
import type { GatewaySenders } from './senders.ts';

export interface QQBotSessionInfo {
  readonly sessionKey: string;
  readonly scope: ChatScope;
  readonly peerId: string;
  readonly personaId: string;
  readonly personaVoiceId?: string;
  readonly isOwner: boolean;
  readonly isAdmin: boolean;
}

export interface QQBotExplicitTarget {
  readonly scope: ChatScope;
  readonly peerId: string;
}

/** 可传 DSH agent 实例、显式 `{ scope, peerId }` 异步目标，或 `"group:openid"` / `"c2c:openid"` 字符串 */
export type QQBotSendTarget = QQBotExplicitTarget | string | unknown;

export interface QQBotSendResult {
  readonly fileUuid: string;
  readonly messageId?: string;
}

export interface QQBotTtsRequest {
  readonly text: string;
  readonly personaId: string;
  readonly personaVoiceId?: string;
  readonly voice?: string;
  readonly role?: string;
  readonly lang?: string;
  readonly style?: string;
  readonly rate?: string;
  readonly speed?: number;
  readonly session?: QQBotSessionInfo;
  readonly signal?: AbortSignal;
}

export type QQBotTtsResult =
  | { readonly audio: Buffer; readonly format: 'mp3' | 'wav' | 'ogg'; readonly label?: string }
  | { readonly localPath: string; readonly format?: 'mp3' | 'wav' | 'ogg'; readonly label?: string };

export interface QQBotTtsProvider {
  /** 唯一标识，用于日志与 /bot-doctor 展示 */
  readonly id: string;
  /** 优先级（越大越先尝试；默认 100，高于内置 openai/webhook 的 50 与 edge-tts 的 0） */
  readonly priority?: number;
  /** 返回 undefined 表示跳过本次请求，自动回退到下一个 provider 或 edge-tts */
  synthesize(req: QQBotTtsRequest): Promise<QQBotTtsResult | undefined>;
}

export interface QQBotServicePaths {
  readonly mediaDir: string;
  readonly tmpDir: string;
  readonly cwd: string;
}

export interface QQBotPersonaSnapshot {
  readonly id: string;
  readonly name: string;
  readonly names: readonly string[];
  readonly prompt: string;
}

export interface QQBotLocalNotesOptions {
  readonly cwd?: string;
  readonly includeOwnerNotes?: boolean;
  readonly persona?: string;
  readonly maxChars?: number;
}

export interface QQBotLocalNotesRecallOptions {
  readonly cwd?: string;
  readonly includeOwnerNotes?: boolean;
  readonly persona?: string;
  readonly topK?: number;
  readonly maxChars?: number;
  readonly perNoteMaxChars?: number;
  readonly minCoverage?: number;
  readonly signal?: AbortSignal;
}

export interface QQBotNotesRecallResult {
  readonly text: string;
  readonly summary: string;
}

export interface QQBotServiceDeps {
  manager: Pick<SessionManager, 'findByAgent' | 'personaStore'>;
  senders: Pick<GatewaySenders, 'sender' | 'mediaSender' | 'rawSendVoice' | 'rememberMedia'>;
  config: ImQQBotConfig;
  logger: Logger;
  paths?: QQBotServicePaths;
  notesStore?: NotesStore;
  noteMetrics?: Pick<NoteMetricsStore, 'mutedManually' | 'mutedAt'>;
}

interface RegisteredTtsEntry {
  readonly provider: QQBotTtsProvider;
  readonly priority: number;
  readonly order: number;
}

function isExplicitTarget(value: unknown): value is QQBotExplicitTarget {
  if (typeof value !== 'object' || value === null) return false;
  const obj = value as { scope?: unknown; peerId?: unknown };
  return (obj.scope === 'group' || obj.scope === 'c2c')
    && typeof obj.peerId === 'string'
    && obj.peerId.trim() !== '';
}

export class QQBotService extends Service {
  private readonly deps: QQBotServiceDeps;
  private readonly ttsEntries = new Map<string, RegisteredTtsEntry>();
  private nextOrder = 0;

  public readonly paths: QQBotServicePaths;

  public constructor(ctx: Context, deps: QQBotServiceDeps) {
    super(ctx, 'qqbot');
    this.deps = deps;
    this.paths = deps.paths ?? {
      mediaDir: MEDIA_ROOT,
      tmpDir: resolveTmpDir(deps.config),
      cwd: deps.config.cwd || process.cwd(),
    };
  }

  /** 解析 agent 对应的 QQ 会话只读信息（不暴露内部 SessionManager 或凭据） */
  public resolveSession(agent: unknown): QQBotSessionInfo | undefined {
    if (agent === undefined || agent === null) return undefined;
    const record = this.deps.manager.findByAgent(agent as DshAgent);
    if (record === undefined) return undefined;
    const store = this.deps.manager.personaStore;
    const personaId = store?.currentId(record.peerId, record.scope) ?? 'default';
    const personaVoiceId = !personaId || personaId === 'default'
      ? store?.defaultPersona?.(record.scope)?.voiceId
      : store?.current?.(record.peerId, record.scope)?.voiceId;
    const owner = (this.deps.config.ownerOpenid ?? '').trim();
    const isOwner = record.scope === 'c2c' && owner !== '' && record.peerId === owner;
    const isAdmin = record.scope === 'c2c' && privilegedOpenids(this.deps.config).includes(record.peerId);
    return {
      sessionKey: record.sessionKey,
      scope: record.scope,
      peerId: record.peerId,
      personaId,
      ...(personaVoiceId ? { personaVoiceId } : {}),
      isOwner,
      isAdmin,
    };
  }

  /** 注册外部 TTS Provider，返回幂等注销函数（建议配合外部插件的 ctx.effect 使用） */
  public registerTtsProvider(provider: QQBotTtsProvider): () => void {
    const id = typeof provider?.id === 'string' ? provider.id.trim() : '';
    if (id === '' || typeof provider?.synthesize !== 'function') {
      throw new Error('qqbot.registerTtsProvider: provider 需要非空 id 与 synthesize 方法');
    }
    const priority = typeof provider.priority === 'number' && Number.isFinite(provider.priority)
      ? provider.priority
      : 100;
    const entry: RegisteredTtsEntry = { provider: { ...provider, id }, priority, order: this.nextOrder++ };
    this.ttsEntries.set(id, entry);
    this.deps.logger.info(`im-qqbot: 已注册外部 TTS Provider "${id}" (priority=${priority})`);
    return () => {
      if (this.ttsEntries.get(id) === entry) {
        this.ttsEntries.delete(id);
        this.deps.logger.info(`im-qqbot: 已注销外部 TTS Provider "${id}"`);
      }
    };
  }

  /** 列出当前已注册的外部 TTS Provider（按优先级降序） */
  public listTtsProviders(): ReadonlyArray<{ id: string; priority: number }> {
    return this.sortedTtsEntries().map(({ provider, priority }) => ({ id: provider.id, priority }));
  }

  /** 按优先级返回已注册外部 TTS Provider 实例快照（供 qqbot_speak 内部调度） */
  public getTtsProviders(): readonly QQBotTtsProvider[] {
    return this.sortedTtsEntries().map((entry) => entry.provider);
  }

  private sortedTtsEntries(): RegisteredTtsEntry[] {
    return [...this.ttsEntries.values()].sort((a, b) => b.priority - a.priority || a.order - b.order);
  }

  private resolveReplyTarget(target: QQBotSendTarget): ReplyTarget {
    if (typeof target === 'string') {
      const parsed = parseTarget(target.trim());
      if (parsed === undefined) {
        throw new Error(`qqbot: 无效的发送目标字符串 "${target}"，需要 group:openid 或 c2c:openid`);
      }
      return parsed;
    }
    if (isExplicitTarget(target)) {
      return { scope: target.scope, targetId: target.peerId.trim() };
    }
    const record = this.deps.manager.findByAgent(target as DshAgent);
    if (record === undefined) {
      throw new Error('qqbot: 无法从该 agent 解析 QQ 会话，请传入显式 { scope, peerId } 或 "group:openid"');
    }
    return withFreshReplyTarget(record.replyTarget);
  }

  public async sendVoice(
    target: QQBotSendTarget,
    localPath: string,
    opts?: { spokenText?: string },
  ): Promise<QQBotSendResult> {
    const resolved = this.resolveReplyTarget(target);
    const res = await this.deps.senders.rawSendVoice(resolved, { localPath });
    this.deps.senders.rememberMedia(resolved, '语音', opts?.spokenText)(res);
    return {
      fileUuid: res.upload.file_uuid,
      ...(res.message?.id !== undefined ? { messageId: res.message.id } : {}),
    };
  }

  public async sendImage(
    target: QQBotSendTarget,
    localPath: string,
    opts?: { caption?: string },
  ): Promise<QQBotSendResult> {
    const resolved = this.resolveReplyTarget(target);
    const res = await this.deps.senders.mediaSender.sendImage(
      resolved,
      { localPath },
      opts?.caption ? { content: opts.caption } : undefined,
    );
    return {
      fileUuid: res.upload.file_uuid,
      ...(res.message?.id !== undefined ? { messageId: res.message.id } : {}),
    };
  }

  public async sendVideo(
    target: QQBotSendTarget,
    localPath: string,
    opts?: { caption?: string },
  ): Promise<QQBotSendResult> {
    const resolved = this.resolveReplyTarget(target);
    const res = await this.deps.senders.mediaSender.sendVideo(
      resolved,
      { localPath },
      opts?.caption ? { content: opts.caption } : undefined,
    );
    return {
      fileUuid: res.upload.file_uuid,
      ...(res.message?.id !== undefined ? { messageId: res.message.id } : {}),
    };
  }

  public async sendFile(
    target: QQBotSendTarget,
    localPath: string,
    opts?: { fileName?: string; caption?: string },
  ): Promise<QQBotSendResult> {
    const resolved = this.resolveReplyTarget(target);
    const res = await this.deps.senders.mediaSender.sendFile(resolved, { localPath }, {
      ...(opts?.fileName ? { fileName: opts.fileName } : {}),
      ...(opts?.caption ? { content: opts.caption } : {}),
    });
    return {
      fileUuid: res.upload.file_uuid,
      ...(res.message?.id !== undefined ? { messageId: res.message.id } : {}),
    };
  }

  public async sendText(target: QQBotSendTarget, content: string): Promise<void> {
    const resolved = this.resolveReplyTarget(target);
    await this.deps.senders.sender.sendMarkdown(resolved, content);
  }

  /** 按 id 或显示名解析只读人设快照（含正文与别名），供自定义本地预设复用同一真源 */
  public resolvePersona(idOrName: string, scope: ChatScope = 'c2c'): QQBotPersonaSnapshot | undefined {
    const trimmed = idOrName.trim();
    if (trimmed === '') return undefined;
    const store = this.deps.manager.personaStore;
    if (store === undefined) return undefined;
    const found = trimmed === 'default'
      ? store.defaultPersona(scope)
      : store.find(trimmed, scope);
    if (found === undefined) return undefined;
    return {
      id: found.id,
      name: found.name,
      names: [...found.names],
      prompt: found.prompt,
    };
  }

  private buildLocalNotesContext(opts?: { cwd?: string; includeOwnerNotes?: boolean; persona?: string }): {
    chatKey: string | undefined;
    queryCtx: NoteQueryContext;
  } {
    const store = this.deps.notesStore;
    const owner = (this.deps.config.ownerOpenid ?? '').trim();
    const includeOwner = (opts?.includeOwnerNotes ?? true) && owner !== '';
    const chatKey = includeOwner ? chatKeyOf('c2c', owner) : undefined;
    const workspaceRoot = store?.root ? dirname(store.root) : this.paths.cwd;
    const projects = deriveProjectsFromCwd(opts?.cwd, workspaceRoot);
    let personas: string[] | undefined;
    const requestedPersona = opts?.persona?.trim() ?? '';
    if (requestedPersona !== '') {
      const resolved = this.resolvePersona(requestedPersona, 'c2c');
      personas = resolved !== undefined
        ? [...new Set([resolved.id, resolved.name, ...resolved.names].map((s) => s.trim()).filter(Boolean))]
        : [requestedPersona];
    }
    const queryCtx: NoteQueryContext = {
      ...(chatKey !== undefined ? { chatKey } : { sharedOnly: true }),
      ...(projects.length > 0 ? { projects } : {}),
      ...(personas !== undefined && personas.length > 0 ? { personas } : {}),
      allowQueryProjectMatch: true,
      scenes: includeOwner ? ['local', 'c2c'] : ['local'],
    };
    return { chatKey, queryCtx };
  }

  private isLocalNoteMuted(file: string, heading: string): boolean {
    const metrics = this.deps.noteMetrics;
    const store = this.deps.notesStore;
    if (metrics === undefined || store === undefined) return false;
    if (metrics.mutedManually(file, heading)) return true;
    const judge = this.deps.config.notes?.judge;
    if (judge?.enabled !== true || judge.muteBelow <= 0) return false;
    const mutedAt = metrics.mutedAt(file, heading);
    if (mutedAt === undefined) return false;
    try {
      if (statSync(join(store.root, file)).mtimeMs > mutedAt) return false;
    } catch {
      /* 文件异常时仍按静音处理 */
    }
    return true;
  }

  /** 为本机会话（如自定义 Agent Preset）生成可读的方法论/索引笔记目录（共享区 + 可选主人私聊区） */
  public formatLocalNotesIndex(opts?: QQBotLocalNotesOptions): string {
    const store = this.deps.notesStore;
    if (store === undefined) return '';
    const { queryCtx } = this.buildLocalNotesContext(opts);
    return store.formatNotesIndex(
      queryCtx,
      opts?.maxChars !== undefined ? { maxChars: opts.maxChars } : undefined,
    );
  }

  /** 为本机会话执行共享/主人笔记混合自动召回，返回可直接注入的文本与折叠摘要 */
  public async recallLocalNotes(
    query: string,
    opts?: QQBotLocalNotesRecallOptions,
  ): Promise<QQBotNotesRecallResult | undefined> {
    const store = this.deps.notesStore;
    if (store === undefined || !query.trim() || opts?.signal?.aborted) return undefined;
    const notesCfg = this.deps.config.notes;
    const topK = opts?.topK ?? notesCfg?.injectTopK ?? 2;
    const maxChars = opts?.maxChars ?? notesCfg?.injectMaxChars ?? 600;
    const perNoteMaxChars = opts?.perNoteMaxChars ?? notesCfg?.injectPerNoteChars ?? 0;
    const minCoverage = opts?.minCoverage ?? notesCfg?.injectMinCoverage ?? 0.4;
    if (topK <= 0 || maxChars <= 0) return undefined;

    const { chatKey, queryCtx } = this.buildLocalNotesContext(opts);
    const { chatKey: _c, ...rest } = queryCtx;
    let found;
    try {
      found = await boundedRecall(
        store.searchHybrid(query, topK * 4, chatKey, { ...rest, forInjection: true }),
        1200,
        opts?.signal,
      );
    } catch {
      this.deps.logger.debug('im-qqbot: local notes recall unavailable; continuing without notes');
      return undefined;
    }
    if (!found || opts?.signal?.aborted) return undefined;

    const hits = found.filter((hit) => !this.isLocalNoteMuted(hit.file, hit.heading));
    const plan = planNoteInjection(hits, {
      topK,
      maxChars,
      perNoteMaxChars,
      minCoverage,
      query,
    });
    if (plan.items.length === 0 || !plan.text) return undefined;
    return { text: plan.text, summary: summarizeNotesHint(plan.text) };
  }

  /** 构造符合 DSH v4 持久化规范的 `qqbot-notes-recall` 上下文消息 */
  public formatNotesRecallMessage(text: string, summary?: string) {
    return createNotesRecallMessage(text, summary);
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    qqbot: QQBotService;
  }
}
