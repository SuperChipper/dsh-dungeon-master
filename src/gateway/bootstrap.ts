/**
 * 网关组装 — 创建 bot、编排中间件、注册事件、出站、生命周期
 *
 * 将 QQ 消息平台作为 dsh 前端协议驱动：入站消息 → handleInbound → dsh agent，
 * dsh session/event → createOutboundHandler → QQ 出站。
 */
import type { Context } from '@deepseek-ai/cordis';
import { QQBot } from '@tencent-connect/qqbot-nodejs';
import type { GatewayDisconnect, MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { SessionManager, type DshAgent, type DshAgentRegistry } from '../session/index.ts';
import { pendingScheduleMigrationsPath } from '../session/schedule-migration.ts';
import { handleInbound, createOutboundHandler } from '../transport/index.ts';
import { SelfSentIndex } from '../transport/self-sent.ts';
import { parseStreamFrame } from '../transport/events.ts';
import { isAutoSteerTurnEnd } from '../transport/turn-steer.ts';
import { cacheMsgId } from '../transport/msgid-cache.ts';
import type { ToolsRegistryLike } from '../transport/tool-presenter.ts';
import { QuestionChannel } from '../features/question-channel.ts';
import { ApprovalChannel } from '../features/approval-channel.ts';
import { MediaReviewCoordinator } from '../features/media-review-coordinator.ts';
import { PersonaStore, resolvePersonasDir } from '../features/persona-store.ts';
import { PersonaSwitch } from '../features/persona-switch.ts';
import { EffortSwitch } from '../features/effort-switch.ts';
import { ToolAccess, ToolAccessStore } from '../features/tool-access.ts';
import { GroupAccess, type GroupAccessFeature } from '../features/group-access.ts';
import { registerAccessTool } from '../features/access-tool.ts';
import { SessionToolScope } from '../features/session-tool-scope.ts';
import type { JudgeLlm } from '../features/reply-judge.ts';
import { NoteJudge } from '../features/note-judge.ts';
import { collectLegacyConfigWarnings } from '../features/bot-doctor.ts';
import { NoteMetricsStore } from '../notes/note-metrics.ts';
import { DndTurnButtons } from '../dnd/turn-buttons.ts';
import { MEDIA_ROOT } from '../media/media-cleaner.ts';
import { startCleanup } from '../media/cleanup.ts';
import { ensureTmpDir, resolveTmpDir } from '../media/tmp-dir.ts';
import { PLUGIN_ROOT, buildUserAgent, isPrivilegedSender, privilegedOpenids, qqbotPromptLatchPath, resolveProfileDir } from '../shared/index.ts';
import { createToolGuard } from '../shared/tool-guard.ts';
import { updateProfileAllowedGroups } from '../setup/persist.ts';
import { NOTE_JUDGE_DEFAULTS, type ImQQBotConfig } from '../config.ts';
import {
  getHostLlmStream,
  getHostService,
  onHostAgentLifecycle,
  onHostAgentTurnStopping,
  onHostAssistantStream,
  onHostScheduleResolveAgent,
  onHostSessionEvent,
  readHostDefaultModelSelection,
  registerHostEffect,
} from '../host-adapter/index.ts';
import type { ProbeLlmStreamLike } from '../model/status-watch.ts';
import type { Logger } from '../types.ts';
import { setupMiddlewares } from './middleware-setup.ts';
import { bindInteractionHandler, dispatchInteraction } from './interaction.ts';
import { createDndService, createNotesStore, createStickerStore } from './stores.ts';
import { createGatewaySenders } from './senders.ts';
import { createQQBotExtensionBridge, QQBotService } from './public-service.ts';
import { registerGatewayTools } from './media-tools.ts';
import type { MountTools } from './tool-host.ts';
import { startModelWatch } from './model-watch.ts';
import { wireDndTools } from './dnd-wiring.ts';
import { wireLearnInbox } from './learn-wiring.ts';
import { PERSONA_ASK, registerPersonaConsult } from '../session/persona-consult.ts';
import type { ConnectionStatus } from './connection-status.ts';

/**
 * 注册宿主 `session/event` 监听：
 * 1) 外部 `model/selection` 反向同步回 model-prefs；
 * 2) 出站事件路由与媒体审查收尾。
 * 独立导出以便单测直接覆盖生产接线。
 */
export function wireHostSessionEvents(
  ctx: Context,
  manager: Pick<SessionManager, 'syncHostModelSelection' | 'personaConsult'>,
  outbound: Pick<ReturnType<typeof createOutboundHandler>, 'isSilentCapturing' | 'routeSessionEvent'>,
  mediaReview?: Pick<MediaReviewCoordinator, 'ended'>,
): void {
  onHostSessionEvent<
    Parameters<typeof outbound.routeSessionEvent>[0],
    Parameters<typeof outbound.routeSessionEvent>[1]
  >(ctx, (session, event) => {
    // 旧人设 ID 也可能被旧会话路由表识别；内部回合不经过 QQ 出站。
    if (manager.personaConsult?.receiving(session.header.id)) return;
    if (event.type === 'model/selection') {
      manager.syncHostModelSelection(session.header.id, event.data);
    }
    const silentCapturing = outbound.isSilentCapturing(session.header.id);
    outbound.routeSessionEvent(session, event);
    if (!silentCapturing && event.type === 'turn/end' && !isAutoSteerTurnEnd((event as unknown as { data?: { reason?: unknown }; reason?: unknown }).data?.reason
      ?? (event as unknown as { reason?: unknown }).reason)) mediaReview?.ended(session.header.id);
  });
}

export { dispatchInteraction };

export async function bootstrapGateway(
  ctx: Context,
  agents: DshAgentRegistry,
  config: ImQQBotConfig,
  logger: Logger,
  connection?: ConnectionStatus,
  mountTools?: MountTools,
): Promise<void> {
  const manager = new SessionManager(ctx, agents, config, logger, {
    promptLatchFile: qqbotPromptLatchPath(),
    pendingScheduleMigrationsFile: pendingScheduleMigrationsPath(),
  });

  // 配置权限：owner/admin 为空时保持旧行为，但明确提示风险
  if (privilegedOpenids(config).length === 0) {
    logger.warn('im-qqbot: 未配置 ownerOpenid/adminOpenids，配置命令与审批对所有通过访问控制的用户开放');
  }
  // 启动时主动提示已下线或已迁出的旧版配置字段，避免静默回退难以排查
  for (const warning of collectLegacyConfigWarnings(config)) {
    logger.warn(`im-qqbot: [配置迁移提醒] ${warning}`);
  }

  // ── 核心存储（表情收藏 / 共享笔记 / 跑团） ──
  const stickerStore = createStickerStore(config, logger);
  manager.stickerStore = stickerStore;

  const notesStore = createNotesStore(config, logger);
  manager.notesStore = notesStore;
  // 注入账本：只观察「哪几段真的进了提示词」，先跑一周看分布再谈调权
  if (notesStore !== undefined) manager.noteMetrics = new NoteMetricsStore(undefined, logger);

  const profileDir = resolveProfileDir(ctx.baseUrl);

  const dndService = createDndService(config, logger);
  manager.dndService = dndService;

  // ── 初始化 QQ Bot SDK ──
  const userAgent = buildUserAgent();
  const bot = new QQBot({
    appId: config.appId,
    appSecret: config.appSecret,
    transport: 'websocket',
    baseUrl: process.env.QQBOT_BASE_URL?.replace(/\/+$/, '') || 'https://api.bot.qq.com',
    tokenBaseUrl: process.env.QQBOT_TOKEN_BASE_URL?.replace(/\/+$/, '') || 'https://api.bot.qq.com',
    userAgent,
    logger,
  } as ConstructorParameters<typeof QQBot>[0]);
  logger.info(`QQBot SDK initialized (UA: ${userAgent})`);

  // ── 中间件链（llm 给回复欲望的模型打分用，可选） ──
  let llm: JudgeLlm | undefined;
  try {
    llm = ctx.get('llm') as JudgeLlm | undefined;
  } catch {
    llm = undefined;
  }
  // 笔记相关性打分和回复欲望打分共用同一个 llm 服务；开关在 notes.judge.enabled，每轮结算时读
  if (manager.noteMetrics !== undefined && llm?.stream !== undefined) {
    manager.noteJudge = new NoteJudge(llm, () => config.notes?.judge ?? NOTE_JUDGE_DEFAULTS, logger);
  }
  if (profileDir) wireLearnInbox(ctx, manager, config, profileDir, logger);
  // 自己发出去的消息不进 SDK 的 ref 索引，这里单独记一份，引用解析时才能认出「你自己」
  const selfSent = new SelfSentIndex();
  // 所有文字发送（回复、DnD 卡片、审批、提问……）都经 messageApi，在这里统一按 ref_idx 记
  bot.messageApi.onMessageSent((refIdx, meta) => {
    selfSent.record(refIdx, meta.text ?? meta.ttsText ?? '');
  });
  const extensionBridge = createQQBotExtensionBridge();
  const peerQueued = setupMiddlewares(bot, config, manager, logger, llm, selfSent, extensionBridge.groupTurnHooks);

  // ── 入站：经过中间件链后的消息交给 dsh agent ──
  bot.on('message', async (mCtx: MiddlewareContext) => {
    const msg = mCtx.message;
    // 记录最近 msgId，供无上下文的出站发送（文件发送显式 target、主动推送等）获取被动回复目标
    cacheMsgId(mCtx.replyTarget.scope, mCtx.replyTarget.targetId, mCtx.replyTarget.msgId);
    if (config.debug) {
      logger.debug(`← message (post-middleware): ${JSON.stringify(msg, null, 2).slice(0, 500)}`);
    }
    await handleInbound(mCtx, manager, config, logger);
  });

  // ── 出站：dsh session/event → QQ 消息 ──
  let toolsRegistry: ToolsRegistryLike | undefined;
  try {
    toolsRegistry = ctx.get('tools') as ToolsRegistryLike | undefined;
  } catch {
    toolsRegistry = undefined;
  }

  const senders = createGatewaySenders({ bot, config, manager, selfSent });
  const { sender, mediaSender } = senders;

  const outbound = createOutboundHandler(manager, sender, config, logger, toolsRegistry, stickerStore);
  const mediaReview = new MediaReviewCoordinator(outbound, (message) => logger.warn(message));
  manager.mediaReview = mediaReview;
  wireHostSessionEvents(ctx, manager, outbound, mediaReview);
  onHostAgentTurnStopping<DshAgent>(ctx, async ({ agent, signal }) => {
    if (outbound.isSilentCapturing(agent.session.id)) return;
    const record = manager.findByAgent(agent);
    if (!record) return;
    await mediaReview.stopping(agent, signal);
    // compactRegion 要求 turn 仍处于打开状态；必须等待事务结束再让宿主写 turn/end。
    if (record.scope === 'group') await manager.maybeAutoCompact(record, signal);
  });

  // ── 出站流式：agent/assistant-stream → 流式帧路由 ──
  onHostAssistantStream(ctx, (payload: unknown) => {
    const parsed = parseStreamFrame(payload);
    if (parsed !== undefined && !manager.personaConsult?.receiving(parsed.agentId)) {
      outbound.routeStreamFrame(parsed.agentId, parsed.delta);
    }
  });

  // ── 互动通道（问答 / 审批 / 跑团回合 / 人设 / 权限授权） ──
  const questionChannel = new QuestionChannel(manager, sender, config, logger);
  manager.questionChannel = questionChannel;
  questionChannel.install(ctx);

  const approvalChannel = new ApprovalChannel(
    manager,
    sender,
    logger,
    (senderId) => isPrivilegedSender(senderId, config),
  );
  manager.approvalChannel = approvalChannel;
  approvalChannel.install(ctx);

  const dndButtons = dndService !== undefined && config.dnd?.turnButtons !== false
    ? new DndTurnButtons(dndService, manager, sender, logger)
    : undefined;
  manager.dndButtons = dndButtons;

  const personasDir = resolvePersonasDir({ root: config.personas?.root, cwd: config.cwd, pluginRoot: PLUGIN_ROOT });
  const personaStore = new PersonaStore({ dir: personasDir, logger });
  logger.info(`im-qqbot: 聊天人设已就绪 dir=${personaStore.dir}`);
  const personaSwitch = new PersonaSwitch(manager, personaStore, sender, config, logger);
  manager.personaStore = personaStore;
  manager.personaSwitch = personaSwitch;
  const consult = registerPersonaConsult(ctx, manager, config, logger);
  if (consult) {
    manager.personaConsult = consult;
    extensionBridge.registerToolGate(PERSONA_ASK, (agent) => consult.accepts(agent as DshAgent));
  }

  const effortSwitch = new EffortSwitch(manager, sender, config, logger);
  manager.effortSwitch = effortSwitch;

  const toolAccess = new ToolAccess(config, new ToolAccessStore(), manager, sender, logger);
  manager.toolAccess = toolAccess;
  toolAccess.onChange = (kind, id) => manager.syncSessionTools(kind === 'group' ? 'group' : 'c2c', id);
  try {
    const guardTools = ctx.get('tools') as { guard?: (guard: unknown) => unknown } | undefined;
    if (guardTools?.guard === undefined) {
      logger.warn('im-qqbot: tools.guard 不可用，工具权限拦截未启用');
    } else {
      guardTools.guard(createToolGuard({
        config,
        isFullAccess: (session) => toolAccess.isFullAccess(session),
        findSession: (agent) => manager.findByAgent(agent as never),
        roots: [MEDIA_ROOT, resolveTmpDir(config), ...(stickerStore !== undefined ? [stickerStore.root] : []), ...(config.toolAccess?.readRoots ?? [])],
        readOnlyRootsFor: (session) => {
          if (dndService === undefined) return [];
          const dir = dndService.adventureDir(manager.sessionKey(session.scope, session.peerId));
          return dir !== undefined ? [dir] : [];
        },
        noWriteRoots: dndService !== undefined ? [dndService.store.root] : [],
        cwd: config.cwd || process.cwd(),
      }));
      logger.info(`im-qqbot: 工具权限拦截已启用 白名单群=${config.toolAccess?.fullAccessGroups.length ?? 0}+${toolAccess.store.groups.length}`);
    }
  } catch (err) {
    logger.warn(`im-qqbot: 工具权限拦截注册失败: ${err instanceof Error ? err.message : String(err)}`);
  }
  const registerGroupAccess = (feature: GroupAccessFeature): GroupAccess | undefined => {
    if (!config[feature]?.enabled || !config.ownerOpenid?.trim()) return undefined;
    const access = new GroupAccess(feature, config, manager, sender, logger, (groups) => updateProfileAllowedGroups(
      feature, groups, resolveProfileDir(ctx.baseUrl) ?? undefined, logger, config[feature]?.allowedGroups,
    ));
    access.onChange = (group) => manager.syncSessionTools('group', group);
    return access;
  };
  const groupAccess = { imageGen: registerGroupAccess('imageGen') };
  registerAccessTool(ctx, { terminal: toolAccess, imageGen: groupAccess.imageGen }, logger);

  bindInteractionHandler(bot, manager, dndButtons, toolAccess, groupAccess, personaSwitch, effortSwitch);

  bot.on('connection', (state, previous) => {
    logger.info(`Gateway connection: ${previous} → ${state}`);
  });

  bot.on('error', (err: unknown) => {
    logger.error(`bot error: ${err instanceof Error ? err.message : String(err)}`);
  });

  // 掉线可观测：willReconnect=false 表示不会再重连（随后 bot.start() 的 Promise 会失败）
  bot.on('disconnected', (event: GatewayDisconnect) => {
    const detail = `code=${event.code}${event.reason ? ` reason=${event.reason}` : ''}`;
    if (event.willReconnect) {
      logger.warn(`Bot disconnected (${detail}), reconnecting...`);
    } else {
      logger.error(`Bot disconnected permanently (${detail}), giving up`);
    }
  });

  bot.on('ready', () => {
    console.log(`[im-qqbot] Bot ready! appId=${config.appId}`);
  });

  // ── 临时目录、定期清理、对外 Cordis 服务、工具集、上游健康监测、跑团装配 ──
  ensureTmpDir(resolveTmpDir(config), logger);
  startCleanup(ctx, config, logger);
  const qqbotService = new QQBotService(ctx, {
    manager,
    senders,
    config,
    logger,
    notesStore,
    noteMetrics: manager.noteMetrics,
    extensions: extensionBridge,
    runtime: {
      findByAgent: (agent) => (agent ? manager.findByAgent(agent as DshAgent) : undefined),
      getSessionRecord: (scope, peerId) => manager.getSessionRecord(scope, peerId),
      sessionKey: (scope, peerId) => manager.sessionKey(scope, peerId),
      sessionIdFor: (scope, peerId) => manager.sessionIdFor(scope, peerId),
      getPersonaSwitchState: (scope, peerId) => manager.getPersonaSwitchState(scope, peerId),
      isSessionArchived: (sessionId) => manager.isSessionArchived(sessionId),
      isCombatAgent: (agent) => (agent ? manager.combatAgents?.isCombatAgent(agent as DshAgent) === true : false),
      getPersonaId: (scope, peerId) => manager.personaStore?.currentId(peerId, scope),
      getEffectiveModel: (scope, peerId) => manager.getEffectiveModel(scope, peerId),
      supportsImageInput: (provider, model) => manager.supportsImageInput(provider, model),
      isPeerBusy: (scope, peerId) => manager.isPeerBusy(scope, peerId),
      isGroupQueued: (peerId) => peerQueued(peerId, 'group'),
      isDirectQueued: (peerId) => peerQueued(peerId, 'c2c'),
      listPeerScheduleBindings: () => manager.listPeerScheduleBindings(),
      resolveScheduleAgent: (sessionId, next) => manager.resolveScheduleAgent(sessionId, next),
      silentCapture: {
        armSilentCapture: (sessionId) => outbound.armSilentCapture(sessionId),
        clearSilentCapture: (sessionId) => outbound.clearSilentCapture(sessionId),
        isSilentCapturing: (sessionId) => outbound.isSilentCapturing(sessionId),
      },
      onAgentDisposed: (listener) => extensionBridge.onAgentDisposed(listener),
    },
  });
  manager.qqbotService = qqbotService;
  logger.info('im-qqbot: 对外 Cordis 服务 ctx.qqbot 已就绪（支持外部 TTS Provider 与受控媒体投递）');
  await registerGatewayTools({
    ctx, config, manager, senders, qqbotService, stickerStore, notesStore, logger, mountTools,
    recordSentCaption: outbound.recordSentCaption,
  });
  const modelWatch = startModelWatch({
    bot,
    config,
    manager,
    logger,
    llm: getHostLlmStream<ProbeLlmStreamLike>(ctx),
    defaultPrimary: readHostDefaultModelSelection(ctx),
    resolveKey: async (ref) => {
      const credentials = getHostService<{ resolve?(name: string): Promise<{ value?: string } | undefined> }>(ctx, 'credentials');
      return (await credentials?.resolve?.(ref))?.value;
    },
  });
  if (dndService !== undefined) {
    wireDndTools({
      ctx,
      agents,
      config,
      manager,
      dndService,
      dndButtons,
      mediaSender,
      silentCapture: outbound,
      isSilentToolAllowed: extensionBridge.isSilentToolAllowed,
      logger,
    });
  }

  // L0 按会话/宿主作用域隐藏确定不可用的非跑团工具（须在全部工具与 combatAgents 就绪后挂接）
  const sessionToolScope = new SessionToolScope({
    config,
    isFullAccess: (session) => toolAccess.isFullAccess(session),
    isCombatAgent: (agent) => manager.combatAgents?.isCombatAgent(agent as DshAgent) === true,
    logger,
  });
  manager.sessionToolScope = sessionToolScope;
  extensionBridge.attachToolScope(sessionToolScope);
  onHostAgentLifecycle<DshAgent>(ctx, 'agent/created', ({ agent }) => { if (agent !== undefined) sessionToolScope.hideForNonQq(agent); });
  onHostAgentLifecycle<DshAgent>(ctx, 'agent/disposed', ({ agent }) => {
    if (agent !== undefined) {
      sessionToolScope.release(agent);
      extensionBridge.notifyAgentDisposed(agent);
    }
  });
  try {
    for (const agent of (agents as { list?(): DshAgent[] }).list?.() ?? []) sessionToolScope.hideForNonQq(agent);
  } catch (err) {
    logger.debug(`im-qqbot: 列不出现有 agent，会话工具仅对之后新建的隐藏: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ── 宿主定时任务唤醒接管（仅恢复本 bot 当前活跃绑定的 QQ 会话，其余交由 next() 放行） ──
  if (onHostScheduleResolveAgent<DshAgent>(ctx, (sessionId, next) => manager.resolveScheduleAgent(sessionId, next))) {
    logger.info('im-qqbot: 宿主 schedule/resolve-agent 唤醒接管已启用');
  }

  // ── 生命周期 ──
  registerHostEffect(ctx, () => {
    logger.info(`Starting bot (appId=${config.appId})`);
    // 紧挨 start() 之前同步接管：避免 attach 与 start() 之间被轮询读到 idle
    connection?.attach(bot);
    bot.start().catch((err: unknown) => {
      connection?.recordStartFailure(err);
      logger.error(`Bot start failed: ${err instanceof Error ? err.message : String(err)}`);
    });

    return async () => {
      logger.info('Shutting down');
      senders.dispose();
      modelWatch?.stop();
      // 待答问题挂在旧实例上，重载后没人能答：先让它们以 ASK_ABORTED 结束
      questionChannel.uninstall();
      manager.sessionToolScope?.disposeAll();
      manager.dndToolScope?.disposeAll();
      await manager.disposeAll();
      // 停掉账本的定时器并把最后一分钟刷盘，否则每次重组都留下一个还在写同一个文件的旧实例
      manager.noteMetrics?.dispose();
      bot.stop();
    };
  }, 'im-qqbot.lifecycle');
}
