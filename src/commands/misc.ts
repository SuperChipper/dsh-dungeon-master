/**
 * 杂项命令
 *
 * - /bot-ping /bot-version：QQBot 插件特有（连通性测试、版本信息）
 * - /stop：停止本会话当前轮次（通用能力）
 */
import type { CommandDeps, CategorizedCommand } from './types.ts';
import { getScopePeer, PLUGIN_VERSION, sendMarkdownChunked } from '../shared/index.ts';

/** /bot-ping — 测试当前 dsh 与 QQ 连接的网络延迟 */
export function pingCommand(): CategorizedCommand {
  return {
    name: 'bot-ping',
    category: 'qqbot',
    description: '测试当前 dsh 与 QQ 连接的网络延迟',
    usage: [
      '/bot-ping',
      '',
      '测试 dsh 主机与 QQ 服务器之间的网络延迟。',
      '返回网络传输耗时和插件处理耗时。',
    ].join('\n'),
    handler: (ctx) => {
      const now = Date.now();
      const ts = ctx.message.timestamp;
      const eventTime = ts ? new Date(ts).getTime() : NaN;
      if (Number.isNaN(eventTime)) {
        return '✅ pong!';
      }
      const totalMs = now - eventTime;
      const qqToPlugin = ctx.receivedAt - eventTime;
      const pluginProcess = now - ctx.receivedAt;
      return [
        '✅ pong！',
        `⏱ 延迟: ${totalMs}ms`,
        `  ├ 网络传输: ${qqToPlugin}ms`,
        `  └ 插件处理: ${pluginProcess}ms`,
      ].join('\n');
    },
  };
}

/** /bot-version — 查看版本信息 */
export function versionCommand({ manager }: CommandDeps): CategorizedCommand {
  return {
    name: 'bot-version',
    category: 'qqbot',
    description: '查看版本信息',
    handler: () => {
      const current = manager.getEffectiveModel('c2c', '');
      const modelInfo = current ? `${current.provider}/${current.model}` : '宿主默认';
      return `dsh-qqbot v${PLUGIN_VERSION} | model: ${modelInfo}`;
    },
  };
}

/** /bot-me — 查自己的 openid（加管理员名单时要用），群里顺带给出群 openid */
export function meCommand({ config }: CommandDeps): CategorizedCommand {
  return {
    name: 'bot-me',
    category: 'qqbot',
    description: '查看你的 OpenID',
    handler: async (cmdCtx) => {
      const lines = [`你的 OpenID：${cmdCtx.message.senderId ?? 'unknown'}`];
      const groupId = (cmdCtx.message as { groupOpenid?: string }).groupOpenid;
      if (groupId) lines.push(`本群 OpenID：${groupId}`);
      await sendMarkdownChunked(cmdCtx, lines.join('\n'), config.textChunkLimit);
      return { kind: 'noop' as const };
    },
  };
}

/** /stop — 停止本会话当前轮次 */
export function stopCommand({ manager }: CommandDeps): CategorizedCommand {
  return {
    name: 'stop',
    category: 'agent',
    description: '停止当前对话轮次',
    handler: (cmdCtx) => {
      const { scope, peerId } = getScopePeer(cmdCtx);
      const agent = manager.getRunningAgent(scope, peerId);
      if (agent === undefined) {
        return '当前没有进行中的对话轮次';
      }

      // 保留尚未处理的宿主 inbox 消息，供后续轮次处理。
      agent.cancel({ kind: 'user' }, { keepInbox: true });
      return '已请求停止当前轮次 ⛔';
    },
  };
}
