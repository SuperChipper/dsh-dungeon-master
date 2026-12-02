/**
 * DSH 宿主原生命令动态桥接（基于 `@deepseek-ai/dsh-commands`）
 *
 * 职责：
 * - 将宿主 `ctx.commands` 注册的斜杠命令（如 `/goal`、`/plan`、`/permission`、`/feedback`
 *   及未来任意新插件注册的命令）动态暴露到 QQ 会话窗口；
 * - 对本地已接管命令（如 `/compact`）去重让位；
 * - 对依赖 Web 浏览器端拦截的命令（如 `/export`）明确拦截并说明原因；
 * - 按最小权限原则做权限门控（只读查询按名单放行，状态修改与未知新命令默认仅主人/管理员可执行）。
 */
import type { Middleware, MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import type { ImQQBotConfig } from '../config.ts';
import type { HostCommandDescriptor, HostCommandResult } from '../host-adapter/index.ts';
import { getScopePeer, sendMarkdownChunked } from '../shared/index.ts';
import { isPrivilegedSender } from '../shared/permissions.ts';
import type { ChatScope, Logger, ReplyTarget } from '../types.ts';

/** 宿主命令执行超时上限，防止异常 handler 永久悬挂 */
export const HOST_COMMAND_TIMEOUT_MS = 30_000;

/** 已知第一方命令的稳定 definitionId（对齐 `@deepseek-ai/dsh-commands/builtin`） */
const BUILTIN_IDS = {
  goal: '@deepseek-ai/dsh-command-goal',
  plan: '@deepseek-ai/dsh-plan-mode',
  feedback: '@deepseek-ai/dsh-command-feedback',
  compact: '@deepseek-ai/dsh-command-compact',
  permission: '@deepseek-ai/dsh-permission-presets',
  export: '@deepseek-ai/dsh-session-log-export',
} as const;

/** 中文别名映射（对齐宿主 `builtinCommandTokens.zh`） */
const ZH_COMMAND_ALIASES: Readonly<Record<string, { readonly name: string; readonly definitionId: string }>> = {
  '目标': { name: 'goal', definitionId: BUILTIN_IDS.goal },
  '计划': { name: 'plan', definitionId: BUILTIN_IDS.plan },
  '反馈': { name: 'feedback', definitionId: BUILTIN_IDS.feedback },
  '权限': { name: 'permission', definitionId: BUILTIN_IDS.permission },
  '导出': { name: 'export', definitionId: BUILTIN_IDS.export },
};

/** QQ 本地已有专属实现的命令（保留本地实现，不从宿主桥接重复暴露） */
const LOCAL_OWNED_NAMES = new Set(['compact']);
const LOCAL_OWNED_DEFINITION_IDS = new Set<string>([BUILTIN_IDS.compact]);

/** 强依赖 Web 前端的宿主命令（屏蔽直通并给出明确原因） */
const UNSUPPORTED_BY_NAME: Readonly<Record<string, string>> = {
  export: '⚠️ `/export` 依赖 Web 端浏览器下载，暂不支持在 QQ 窗口直通执行。',
};
const UNSUPPORTED_BY_DEFINITION_ID: Readonly<Record<string, string>> = {
  [BUILTIN_IDS.export]: '⚠️ `/export` 依赖 Web 端浏览器下载，暂不支持在 QQ 窗口直通执行。',
};

/** 无参数时允许普通成员只读查看的宿主命令 */
const READ_ONLY_EMPTY_ARGS_NAMES = new Set(['goal', 'permission']);
const READ_ONLY_EMPTY_ARGS_IDS = new Set<string>([BUILTIN_IDS.goal, BUILTIN_IDS.permission]);

/** 解析后的斜杠命令输入 */
export interface ParsedHostSlashInput {
  /** 不含前导 `/` 的命令名（英文小写或中文别名） */
  readonly token: string;
  /** 命令名后面的原始参数（保留前导空白，便于原样拼回宿主 `execute`） */
  readonly rawInput: string;
}

/** 解析单个宿主命令的匹配结果 */
export type ResolvedHostCommand =
  | { readonly kind: 'matched'; readonly descriptor: HostCommandDescriptor }
  | { readonly kind: 'unsupported'; readonly name: string; readonly reason: string }
  | { readonly kind: 'local-owned'; readonly name: string }
  | { readonly kind: 'none' };

/** 宿主命令执行结果 */
export type HostCommandDispatchResult =
  | { readonly status: 'ok'; readonly reply: string; readonly markdown?: boolean }
  | { readonly status: 'denied'; readonly reply: string }
  | { readonly status: 'unsupported'; readonly reply: string }
  | { readonly status: 'not-found' }
  | { readonly status: 'unavailable'; readonly reply: string }
  | { readonly status: 'error'; readonly reply: string };

/** 桥接器依赖的 SessionManager 最小子集 */
export interface HostCommandManagerLike {
  hasHostCommands?(): boolean;
  listHostCommands(scope: ChatScope, peerId: string): readonly HostCommandDescriptor[];
  executeHostCommand(
    scope: ChatScope,
    peerId: string,
    senderId: string,
    replyTarget: ReplyTarget,
    line: string,
    timeoutMs?: number,
  ): Promise<{ descriptor: HostCommandDescriptor; result: HostCommandResult } | undefined>;
}

/**
 * 解析以 `/` 开头的候选命令行。
 * 允许 ASCII 命令名（`[a-z][a-z0-9_-]*`）以及内置中文别名；其余文本（如路径 `/usr/bin/env`）返回 `undefined`。
 */
export function parseHostSlashInput(text: string): ParsedHostSlashInput | undefined {
  const trimmedStart = text.trimStart();
  if (!trimmedStart.startsWith('/')) return undefined;
  const match = /^\/([A-Za-z][A-Za-z0-9_-]*|[\u4e00-\u9fff]+)(?=$|[\t\n\r ])/u.exec(trimmedStart);
  if (match === null) return undefined;
  const rawToken = match[1];
  if (rawToken === undefined) return undefined;
  const token = /^[A-Za-z]/.test(rawToken) ? rawToken.toLowerCase() : rawToken;
  return {
    token,
    rawInput: trimmedStart.slice(match[0].length),
  };
}

/** 判断某个宿主命令描述符是否已被 QQ 本地命令接管 */
export function isLocalOwnedHostCommand(descriptor: HostCommandDescriptor): boolean {
  if (descriptor.definitionId !== undefined && LOCAL_OWNED_DEFINITION_IDS.has(descriptor.definitionId)) {
    return true;
  }
  return LOCAL_OWNED_NAMES.has(descriptor.name);
}

/** 判断某个宿主命令描述符是否因依赖 Web 前端而不支持在 QQ 直通 */
export function unsupportedHostCommandReason(descriptor: HostCommandDescriptor): string | undefined {
  if (descriptor.definitionId !== undefined && descriptor.definitionId in UNSUPPORTED_BY_DEFINITION_ID) {
    return UNSUPPORTED_BY_DEFINITION_ID[descriptor.definitionId];
  }
  return UNSUPPORTED_BY_NAME[descriptor.name];
}

/** 过滤出适合在 QQ 端展示与执行的宿主命令列表 */
export function filterBridgeableHostCommands(
  descriptors: readonly HostCommandDescriptor[],
): HostCommandDescriptor[] {
  return descriptors.filter(
    (descriptor) => !isLocalOwnedHostCommand(descriptor) && unsupportedHostCommandReason(descriptor) === undefined,
  );
}

/**
 * 按用户输入 token（含英文精确名与内置中文别名）在宿主命令目录中解析目标命令。
 * 精确名称优先于别名，避免覆盖 scoped 自定义命令。
 */
export function resolveHostCommand(
  token: string,
  descriptors: readonly HostCommandDescriptor[],
): ResolvedHostCommand {
  const normalized = /^[A-Za-z]/.test(token) ? token.toLowerCase() : token;

  const exact = descriptors.find((d) => d.name === normalized);
  if (exact !== undefined) {
    if (isLocalOwnedHostCommand(exact)) return { kind: 'local-owned', name: exact.name };
    const unsupported = unsupportedHostCommandReason(exact);
    if (unsupported !== undefined) return { kind: 'unsupported', name: exact.name, reason: unsupported };
    return { kind: 'matched', descriptor: exact };
  }

  const alias = ZH_COMMAND_ALIASES[normalized];
  if (alias !== undefined) {
    const byId = descriptors.find((d) => d.definitionId === alias.definitionId)
      ?? descriptors.find((d) => d.name === alias.name);
    if (byId !== undefined) {
      if (isLocalOwnedHostCommand(byId)) return { kind: 'local-owned', name: byId.name };
      const unsupported = unsupportedHostCommandReason(byId);
      if (unsupported !== undefined) return { kind: 'unsupported', name: byId.name, reason: unsupported };
      return { kind: 'matched', descriptor: byId };
    }
    if (alias.name in UNSUPPORTED_BY_NAME) {
      return { kind: 'unsupported', name: alias.name, reason: UNSUPPORTED_BY_NAME[alias.name]! };
    }
  }

  // 即便宿主目录尚未加载出具体条目，已知被屏蔽的命令名仍直接给出提示（仅在明确知道宿主命令服务存在时才被调用）
  if (normalized in UNSUPPORTED_BY_NAME && descriptors.some((d) => d.name === normalized)) {
    return { kind: 'unsupported', name: normalized, reason: UNSUPPORTED_BY_NAME[normalized]! };
  }

  return { kind: 'none' };
}

/**
 * 权限校验（fail-closed）：
 * - `/goal`、`/permission` 无参数查看放行所有人；
 * - 其余状态修改命令以及所有未知第三方宿主命令仅主人/管理员可执行。
 */
export function authorizeHostCommand(
  descriptor: HostCommandDescriptor,
  rawInput: string,
  senderId: string | undefined,
  config: ImQQBotConfig,
): true | string {
  const isEmptyArgs = rawInput.trim() === '';
  const isReadOnly = isEmptyArgs && (
    READ_ONLY_EMPTY_ARGS_NAMES.has(descriptor.name)
    || (descriptor.definitionId !== undefined && READ_ONLY_EMPTY_ARGS_IDS.has(descriptor.definitionId))
  );
  if (isReadOnly) return true;
  if (isPrivilegedSender(senderId, config)) return true;
  return `⚠️ 只有 bot 主人或管理员可以执行 /${descriptor.name}。`;
}

/**
 * 将宿主 `CommandResult` 格式化为适合 QQ 窗口阅读的 Markdown/文本。
 * 对 `/permission` 无参查看额外补充可点击切换按钮，降低手打预设名成本。
 */
export function formatHostCommandOutput(
  descriptor: HostCommandDescriptor,
  rawInput: string,
  result: HostCommandResult,
): { text: string; markdown: boolean } {
  if (result.kind === 'error') {
    return { text: `❌ /${descriptor.name} 执行失败：${result.text}`, markdown: false };
  }

  const body = (result.text ?? '').trim();
  const isPermissionQuery = rawInput.trim() === '' && (
    descriptor.name === 'permission' || descriptor.definitionId === BUILTIN_IDS.permission
  );
  if (isPermissionQuery && body !== '') {
    const match = /^current preset\s+(\S+)\s*\(available:\s*([^)]+)\)/i.exec(body);
    if (match?.[1] && match?.[2]) {
      const current = match[1].trim();
      const options = match[2].split(',').map((item) => item.trim()).filter(Boolean);
      if (options.length > 0) {
        const lines = [
          `**当前权限：** \`${current}\``,
          '',
          ...options.map((opt) => {
            const mark = opt === current ? ' ✓' : '';
            return `<qqbot-cmd-input text="/permission ${opt}" show="/permission ${opt}${mark}"/>`;
          }),
        ];
        return { text: lines.join('\n'), markdown: true };
      }
    }
  }

  if (body === '') {
    return { text: `✅ /${descriptor.name} 已执行。`, markdown: false };
  }
  return { text: body, markdown: false };
}

/** 渲染可桥接的宿主命令目录卡片（供 `/dsh` 无参和 `/bot-help` 复用） */
export function renderHostCommandCatalogLines(descriptors: readonly HostCommandDescriptor[]): string[] {
  const bridgeable = filterBridgeableHostCommands(descriptors);
  const lines: string[] = [];
  for (const cmd of bridgeable) {
    const hint = cmd.input?.hint ? ` \`${cmd.input.hint}\`` : '';
    lines.push(`<qqbot-cmd-input text="/${cmd.name}" show="/${cmd.name}"/> ${cmd.description}${hint}`);
  }
  return lines;
}

/**
 * 统一调度一条宿主命令（供直通中间件与 `/dsh <cmd>` 共用）。
 */
export async function dispatchHostCommand(
  deps: {
    manager: HostCommandManagerLike;
    config: ImQQBotConfig;
    logger?: Logger;
  },
  params: {
    scope: ChatScope;
    peerId: string;
    senderId: string;
    replyTarget: ReplyTarget;
    token: string;
    rawInput: string;
  },
): Promise<HostCommandDispatchResult> {
  if (deps.manager.hasHostCommands && !deps.manager.hasHostCommands()) {
    return { status: 'unavailable', reply: '当前 DSH 宿主未启用原生命令服务（ctx.commands 不可用）。' };
  }

  const descriptors = deps.manager.listHostCommands(params.scope, params.peerId);
  const resolved = resolveHostCommand(params.token, descriptors);
  if (resolved.kind === 'none' || resolved.kind === 'local-owned') {
    return { status: 'not-found' };
  }
  if (resolved.kind === 'unsupported') {
    return { status: 'unsupported', reply: resolved.reason };
  }

  const auth = authorizeHostCommand(resolved.descriptor, params.rawInput, params.senderId, deps.config);
  if (auth !== true) {
    return { status: 'denied', reply: auth };
  }

  const normalizedLine = `/${resolved.descriptor.name}${params.rawInput}`;
  try {
    const executed = await deps.manager.executeHostCommand(
      params.scope,
      params.peerId,
      params.senderId,
      params.replyTarget,
      normalizedLine,
      HOST_COMMAND_TIMEOUT_MS,
    );
    if (executed === undefined) {
      return { status: 'not-found' };
    }
    const formatted = formatHostCommandOutput(executed.descriptor, params.rawInput, executed.result);
    return { status: 'ok', reply: formatted.text, markdown: formatted.markdown };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.logger?.warn(`im-qqbot: 宿主命令 /${resolved.descriptor.name} 执行异常: ${message}`);
    return { status: 'error', reply: `❌ /${resolved.descriptor.name} 执行出错：${message}` };
  }
}

/**
 * 中间件：接在 `slashCommand` 之后，动态截获宿主原生斜杠命令并转发给 `ctx.commands.execute`。
 * 未命中任何宿主命令的 `/` 消息保持透明放行给 `next()`。
 */
export function createHostCommandBridgeMiddleware(deps: {
  manager: HostCommandManagerLike;
  config: ImQQBotConfig;
  logger?: Logger;
}): Middleware {
  return async (mCtx: MiddlewareContext, next) => {
    const content = String(mCtx.message.content ?? '');
    const parsed = parseHostSlashInput(content);
    if (parsed === undefined) {
      await next();
      return;
    }

    // 快速跳过：宿主未挂载 commands 服务时不截获任何消息
    if (deps.manager.hasHostCommands && !deps.manager.hasHostCommands()) {
      await next();
      return;
    }

    const { scope, peerId } = getScopePeer(mCtx);
    const outcome = await dispatchHostCommand(deps, {
      scope,
      peerId,
      senderId: mCtx.message.senderId,
      replyTarget: mCtx.replyTarget,
      token: parsed.token,
      rawInput: parsed.rawInput,
    });

    if (outcome.status === 'not-found' || outcome.status === 'unavailable') {
      await next();
      return;
    }

    if (outcome.status === 'ok' && outcome.markdown) {
      await sendMarkdownChunked(mCtx, outcome.reply, deps.config.textChunkLimit);
      mCtx.stop?.('host-command');
      return;
    }
    await mCtx.bot.sendText(mCtx.replyTarget, outcome.reply);
    mCtx.stop?.('host-command');
  };
}
