/**
 * /bot-help — 查看所有指令，按「通用能力 / DSH 宿主命令 / QQ 机器人特有」分组展示
 *
 * 通用能力：对应底层 dsh agent 能力（new/compact/model/effort/preset/dsh/stop），无前缀
 * DSH 宿主命令：动态从宿主 `ctx.commands` 发现（如 goal/plan/permission/feedback 及插件扩展）
 * QQBot 特有：插件自身封装（bot-ping/bot-version/bot-status/bot-help），带 bot- 前缀
 */
import type { CommandDeps, CategorizedCommand } from './types.ts';
import { getScopePeer, sendMarkdownChunked, PLUGIN_VERSION } from '../shared/index.ts';
import { renderHostCommandCatalogLines } from '../features/host-commands.ts';
import { QUEUE_PREFIX } from './queue.ts';

/** /bot-help — 分组查看所有指令 */
export function helpCommand(
  { manager, config }: CommandDeps,
  allCommands: () => CategorizedCommand[],
): CategorizedCommand {
  return {
    name: 'bot-help',
    category: 'qqbot',
    description: '查看所有指令',
    handler: async (cmdCtx) => {
      const { scope, peerId } = getScopePeer(cmdCtx);
      const agentCmds: CategorizedCommand[] = [];
      const qqbotCmds: CategorizedCommand[] = [];
      for (const cmd of allCommands()) {
        if (cmd.hidden) continue;
        (cmd.category === 'agent' ? agentCmds : qqbotCmds).push(cmd);
      }

      const render = (cmds: Pick<CategorizedCommand, 'name' | 'description'>[]): string[] => {
        const out: string[] = [];
        for (const cmd of cmds) {
          const name = Array.isArray(cmd.name) ? cmd.name[0] : cmd.name;
          out.push(`<qqbot-cmd-input text="/${name}" show="/${name}"/> ${cmd.description ?? ''}`);
        }
        return out;
      };

      const hostLines = typeof manager.listHostCommands === 'function'
        ? renderHostCommandCatalogLines(manager.listHostCommands(scope, peerId))
        : [];

      const lines: string[] = ['### 🤖 QQ 机器人指令', ''];

      if (agentCmds.length > 0) {
        lines.push('**通用能力**', '', ...render([...agentCmds, QUEUE_PREFIX]), '');
      }
      if (hostLines.length > 0) {
        lines.push('**DSH 宿主命令（动态发现）**', '', ...hostLines, '');
      }
      if (qqbotCmds.length > 0) {
        lines.push('**插件内置指令**', '', ...render(qqbotCmds), '');
      }

      lines.push('', `> dsh-qqbot v${PLUGIN_VERSION}`);
      await sendMarkdownChunked(cmdCtx, lines.join('\n'), config.textChunkLimit);
      return { kind: 'noop' as const };
    },
  };
}
