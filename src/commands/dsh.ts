/**
 * DSH 原生命令总入口：/dsh — 查看所有可用宿主原生命令，或显式按名执行 `/dsh <cmd> [args]`
 */
import type { CommandDeps, CategorizedCommand } from './types.ts';
import { getScopePeer, sendMarkdownChunked } from '../shared/index.ts';
import {
  dispatchHostCommand,
  parseHostSlashInput,
  renderHostCommandCatalogLines,
} from '../features/host-commands.ts';

export function dshCommand({ manager, config }: CommandDeps): CategorizedCommand {
  return {
    name: 'dsh',
    category: 'agent',
    description: '查看或执行 DSH 宿主原生命令（用法: /dsh [命令 参数]）',
    handler: async (cmdCtx) => {
      const { scope, peerId } = getScopePeer(cmdCtx);
      const raw = (cmdCtx.command?.raw ?? '').trim();

      if (raw === '') {
        if (!manager.hasHostCommands()) {
          return '当前 DSH 宿主未启用原生命令服务（ctx.commands 不可用）。';
        }
        const descriptors = manager.listHostCommands(scope, peerId);
        const catalog = renderHostCommandCatalogLines(descriptors);
        if (catalog.length === 0) {
          return '当前会话没有可桥接的 DSH 宿主原生命令。';
        }
        const lines = [
          '### 🛠️ DSH 宿主原生命令',
          '',
          '以下命令既可以直接发送 `/命令`，也可以通过 `/dsh 命令 参数` 调用：',
          '',
          ...catalog,
          '',
          '> 状态修改类命令仅 bot 主人或管理员可执行。',
        ];
        await sendMarkdownChunked(cmdCtx, lines.join('\n'), config.textChunkLimit);
        return { kind: 'noop' as const };
      }

      const normalizedCandidate = raw.startsWith('/') ? raw : `/${raw}`;
      const parsed = parseHostSlashInput(normalizedCandidate);
      if (parsed === undefined) {
        return '用法: `/dsh` 查看列表，或 `/dsh <命令> [参数]` 执行宿主命令（如 `/dsh goal`、`/dsh plan off`）。';
      }

      const outcome = await dispatchHostCommand(
        { manager, config },
        {
          scope,
          peerId,
          senderId: cmdCtx.message.senderId,
          replyTarget: cmdCtx.replyTarget,
          token: parsed.token,
          rawInput: parsed.rawInput,
        },
      );

      switch (outcome.status) {
        case 'ok':
          if (outcome.markdown) {
            await sendMarkdownChunked(cmdCtx, outcome.reply, config.textChunkLimit);
            return { kind: 'noop' as const };
          }
          return outcome.reply;
        case 'denied':
        case 'unsupported':
        case 'unavailable':
        case 'error':
          return outcome.reply;
        case 'not-found':
          return `未找到可桥接的宿主命令 \`/${parsed.token}\`。发送 \`/dsh\` 查看当前可用命令。`;
      }
    },
  };
}
