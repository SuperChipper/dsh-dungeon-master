/**
 * 跑团网关装配：dnd_* 工具注册、独立战斗子代理路由、按团作用域隐藏工具
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ImQQBotConfig } from '../../config.ts';
import { dndStateText, type SystemPromptLike } from '../../session/session-prompts.ts';
import { injectHostService, onHostAgentLifecycle } from '../../host-adapter/index.ts';
import type { DshAgent, DshAgentRegistry, SessionManager } from '../../session/index.ts';
import type { Logger } from '../../types.ts';
import { getSenderAliases, memberIdsFor } from '../../features/sender-alias.ts';
import type { MediaSenderLike } from '../../media/send-file-tool.ts';
import { withFreshReplyTarget } from '../../media/send-file-tool.ts';
import { DndService } from './dnd-service.ts';
import { registerDndTools } from './dnd-tools.ts';
import { DndCombatAgents, resolveCombatPersonaPrompt } from './combat-agent.ts';
import { DndToolScope } from './tool-scope.ts';
import { DndTurnButtons, type TurnButtonSender } from './turn-buttons.ts';
import type { SilentCaptureChannel } from '../../transport/outbound.ts';
import type { SessionRecord } from '../../session/types.ts';

import { join, resolve } from 'node:path';
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { resolveTmpDir } from '../../media/tmp-dir.ts';
import { CampaignStore, reactionWindow } from '../../dnd/campaign.ts';
import { AdventureLibrary } from '../../dnd/adventure.ts';
import { classifyReactionReply, recordReactionReply, reactionReplyNote } from '../../dnd/pending-attack.ts';

export type { DndService, DndCombatAgents, DndToolScope, DndTurnButtons };
export type { DndSnapshotGate } from './dnd-service.ts';
export { runDndCommand } from './command.ts';

/** 这条群消息是不是在回应待结算攻击的反应询问 */
export function pendingReactionReply(
  message: MiddlewareContext['message'],
  manager: Pick<SessionManager, 'sessionKey' | 'dndService'>,
  commit = false,
): { note: string } | undefined {
  const groupId = message.groupOpenid;
  if (message.kind !== 'group' || groupId === undefined) return undefined;
  const campaign = manager.dndService?.active(manager.sessionKey('group', groupId))?.campaign;
  if (campaign === undefined || reactionWindow(campaign) === undefined) return undefined;
  const reply = classifyReactionReply(campaign, message.senderId, String(message.content ?? ''));
  if (reply === undefined) return undefined;
  if (commit && message.messageId) {
    return manager.dndService!.store.update(manager.sessionKey('group', groupId), (c) => {
      const decision = recordReactionReply(c, message.senderId, reply, message.messageId);
      return { note: reactionReplyNote(c, decision) };
    }, '玩家反应答复', { recordHistory: reply.kind !== 'question' });
  }
  return { note: reactionReplyNote(campaign, reply) };
}

export interface ConsultToolGuardExec {
  readonly name: string;
  readonly arguments?: unknown;
  readonly agent?: unknown;
}

/**
 * 战斗私下咨询期的运行态工具守卫：当主 DM 处于 `consulting` 或静默捕获期间，
 * 严禁调用任何外发/写档/终端/非只读工具（如 qqbot_speak、qqbot_send_file、ask_user_question、
 * qqbot_notes、pwsh/write/edit 及所有写类 dnd_*），仅放行 dnd_lookup、dnd_srd 与只读 dnd_chronicle / dnd_faction。
 */
export function createConsultToolGuard(deps: {
  findByAgent(agent: DshAgent): SessionRecord | undefined;
  isConsulting(sessionKey: string, agent: DshAgent): boolean;
  isSilentCapturing?(sessionId: string): boolean;
  isSilentToolAllowed?(agent: DshAgent, toolName: string, args: unknown): boolean;
}): (exec: ConsultToolGuardExec) => string | undefined {
  return (exec) => {
    if (exec.agent === undefined) return undefined;
    const agent = exec.agent as DshAgent;
    const record = deps.findByAgent(agent);
    if (record === undefined) return undefined;
    const consulting = deps.isConsulting(record.sessionKey, agent);
    if (!consulting && (!deps.isSilentCapturing?.(record.sessionId)
      || deps.isSilentToolAllowed?.(agent, exec.name, exec.arguments))) return undefined;
    if (exec.name === 'dnd_lookup' || exec.name === 'dnd_srd') return undefined;
    const action = (exec.arguments as { action?: unknown } | undefined)?.action;
    if (exec.name === 'dnd_chronicle') {
      if (action === 'search' || action === 'list') return undefined;
      return '战斗私下咨询期间仅允许只读查询 dnd_chronicle（search / list），严禁写入或关闭账本条目';
    }
    if (exec.name === 'dnd_faction') {
      if (action === 'list' || action === 'show') return undefined;
      return '战斗私下咨询期间仅允许只读查询 dnd_faction（list / show），严禁修改或写入势力表';
    }
    return `战斗私下咨询期间主 DM 处于严格只读静默模式，仅允许调用 dnd_lookup / dnd_srd / dnd_chronicle(search|list) / dnd_faction(list|show)，已拦截「${exec.name}」`;
  };
}

export interface DndPluginDeps {
  agents: DshAgentRegistry;
  config: ImQQBotConfig;
  manager: SessionManager;
  sender: TurnButtonSender;
  mediaSender: MediaSenderLike;
  silentCapture?: SilentCaptureChannel;
  isSilentToolAllowed?(agent: DshAgent, toolName: string, args: unknown): boolean;
  logger: Logger;
}

/** 解析跑团目录，构建 DndService；数据放在 agent 工作目录下，不进插件仓库 */
function createDndService(config: ImQQBotConfig, logger: Logger): DndService {
  const dnd = config.dnd;
  const cwd = config.cwd || process.cwd();
  const root = resolve(cwd, dnd.root.trim() || 'dnd');
  logger.info(`im-qqbot: 跑团已启用 root=${root}`);
  return new DndService({
    store: new CampaignStore(join(root, 'campaigns')),
    library: new AdventureLibrary({ dungeons: join(root, 'dungeons'), adventures: join(root, 'adventures') }, logger),
    mapDir: join(resolveTmpDir(config), 'dnd-maps'),
    cwd,
    latchFile: join(root, 'prompt-latch.json'),
    defaultRuleset: dnd.defaultRuleset ?? '5e',
  });
}

/** 跑团关闭时不创建目录、注册工具或订阅宿主事件。每次重载重新绑定当前会话。 */
export function createDndPlugin(deps: DndPluginDeps) {
  const { config, logger, manager, sender } = deps;
  if (!config.dnd?.enabled) return;
  return {
    name: 'qqbot-dnd',
    apply(ctx: Context) {
      if (manager.dndService) throw new Error('qqbot-dnd 已挂载');
      const service = createDndService(config, logger);
      const buttons = config.dnd.turnButtons === false ? undefined : new DndTurnButtons(service, manager, sender, logger);
      manager.dndService = service;
      manager.dndButtons = buttons;
      ctx.effect(() => async () => {
        buttons?.dispose();
        service.onStateChange = undefined;
        service.sendImage = undefined;
        if (manager.dndService !== service) return;
        const combat = manager.combatAgents;
        const scope = manager.dndToolScope;
        manager.dndToolScope = undefined;
        manager.dndButtons = undefined;
        manager.dndService = undefined;
        manager.combatAgents = undefined;
        try { await combat?.dispose(); } finally { scope?.disposeAll(); }
      });
      injectHostService<SystemPromptLike>(ctx, 'systemPrompt', prompt => {
        prompt.context({
          name: 'qqbot:dnd-state', order: 1000, required: true, interpolate: false,
          text: ({ agent }) => dndStateText(agent, a => manager.findByAgent(a), service, logger,
            a => manager.combatAgents?.isCombatAgent(a) === true,
            { gate: service.snapshotGate, intervalTurns: config.dnd.snapshotIntervalTurns }),
        });
      });
      wireDndTools(ctx, deps, service, buttons);
    },
  };
}

function wireDndTools(ctx: Context, deps: DndPluginDeps, dndService: DndService, dndButtons?: DndTurnButtons): void {
  const { agents, config, manager, mediaSender, silentCapture, isSilentToolAllowed, logger } = deps;
  // /dnd map 发的是被动回复：target 就是那条 /dnd 消息，不用换新的 msgId
  dndService.sendImage = async (target, path, caption) => {
    await mediaSender.sendImage(target, { localPath: path }, caption !== undefined ? { content: caption } : undefined);
  };

  const dndToolNames = registerDndTools(ctx, {
    service: dndService,
    manager,
    logger,
    sendImage: async (record, path, caption) => {
      await mediaSender.sendImage(
        withFreshReplyTarget(record.replyTarget),
        { localPath: path },
        caption !== undefined ? { content: caption } : undefined,
      );
    },
    onTurnChange: (record) => dndButtons?.schedule(record),
    ...(dndButtons === undefined ? {} : { onBattlePlacement: (record) => dndButtons.sendOpeningImage(record) }),
    onCombatStart: (record, field) => {
      const starting = manager.combatAgents?.startAfterReply(record, field);
      if (starting === undefined) return false;
      void starting.then((child) => { if (child !== undefined) dndButtons?.schedule(child); })
        .catch((err: unknown) => logger.warn(`im-qqbot: 自动战斗交接失败: ${String(err)}`));
      return true;
    },
    onPendingAttack: (record) => dndButtons?.scheduleReaction(record),
    members: memberIdsFor(getSenderAliases(), config.appId),
  });

  // 没开团的会话不带跑团工具：开团、停团时跟着换
  if (dndToolNames.length === 0) return;

  const toolScope = new DndToolScope(dndService, dndToolNames, logger, (record) => manager.combatAgents?.toolView(record) ?? 'full');
  manager.dndToolScope = toolScope;
  // 无法限制主 DM 的写入和外发工具时，不开放私下咨询。
  let guardedCapture: SilentCaptureChannel | undefined;
  try {
    const guardTools = ctx.get('tools') as { guard?: (guard: unknown) => unknown } | undefined;
    if (guardTools?.guard) {
      guardTools.guard(createConsultToolGuard({
        findByAgent: (agent) => manager.findByAgent(agent),
        isConsulting: (sessionKey, agent) => manager.combatAgents?.isConsulting(sessionKey, agent) === true,
        ...(silentCapture !== undefined ? { isSilentCapturing: (sessionId) => silentCapture.isSilentCapturing(sessionId) } : {}),
        isSilentToolAllowed,
      }));
      guardedCapture = silentCapture;
    }
  } catch (err) {
    logger.warn(`im-qqbot: 战斗咨询只读工具守卫注册失败: ${err instanceof Error ? err.message : String(err)}`);
  }
  manager.combatAgents = new DndCombatAgents(
    agents, dndService, () => config.dnd?.combatAgent,
    (record) => { if (manager.dndToolScope === toolScope) toolScope.sync(record); }, logger, undefined,
    (main) => {
      const mainRoute = manager.getEffectiveSessionRoute(main);
      const fo = config.modelFailover;
      if (!fo?.enabled) return mainRoute ? { mainRoute } : undefined;
      const cur = config.dnd?.combatAgent;
      const pProv = fo.primaryProvider.trim() || (config.provider ?? '').trim();
      const pMod = fo.primaryModel.trim() || (config.model ?? '').trim();
      const bProv = fo.backupProvider.trim();
      const bMod = fo.backupModel.trim();
      const activeFailover = cur?.provider.trim() === pProv ? manager.getFailoverRoute() : undefined;
      const isBackupConfiguredAsPrimary = cur?.provider.trim() === bProv && cur?.model.trim() === bMod;
      const cand = isBackupConfiguredAsPrimary
        ? (pProv && pMod ? { provider: pProv, model: pMod } : undefined)
        : (bProv && bMod ? { provider: bProv, model: bMod } : undefined);
      const backup = cand && (cand.provider !== cur?.provider.trim() || cand.model !== cur?.model.trim())
        ? cand
        : undefined;
      return { activeFailover, backup, mainRoute };
    },
    () => config.dnd?.snapshotIntervalTurns ?? 4,
    (main, personaId) => resolveCombatPersonaPrompt(personaId, manager.personaStore, main, logger),
    guardedCapture,
  );
  manager.combatAgents.installCompactionGuard(ctx);
  dndService.onStateChange = (key) => manager.syncDndTools(key);

  // 不是 QQ 会话的 agent 也不带跑团工具：每个 agent 出现时先全藏，QQ 会话建好记录后再按团的状态放开。
  onHostAgentLifecycle<DshAgent>(ctx, 'agent/created', ({ agent }) => { if (agent !== undefined) toolScope.hideAll(agent); });
  onHostAgentLifecycle<DshAgent>(ctx, 'agent/disposed', ({ agent }) => {
    if (agent !== undefined) {
      toolScope.release(agent);
      manager.combatAgents?.onAgentDisposed(agent);
    }
  });

  // 插件加载前就活着的 agent 收不到 created
  try {
    for (const agent of (agents as { list?(): DshAgent[] }).list?.() ?? []) {
      const record = manager.findByAgent(agent);
      if (record) toolScope.sync(record);
      else toolScope.hideAll(agent);
    }
  } catch (err) {
    logger.debug(`im-qqbot: 列不出现有 agent，跑团工具只对之后新建的隐藏: ${err instanceof Error ? err.message : String(err)}`);
  }
}
