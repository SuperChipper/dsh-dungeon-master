/**
 * 模型命令：/model — 查看或切换模型
 */
import type { CommandDeps, CategorizedCommand } from './types.ts';
import { getScopePeer, sendMarkdownChunked } from '../shared/index.ts';
import { isPrivilegedSender } from '../shared/permissions.ts';

export function modelCommand({ manager, config }: CommandDeps): CategorizedCommand {
  return {
    name: 'model',
    category: 'agent',
    description: '查看或切换模型（用法: /model [provider/model] [effort]｜/model reset 回到默认）',
    authorized: (ctx) => {
      // 无参数只是查看/列出模型，不限制；带参数才是修改
      const raw = (ctx.command?.raw ?? '').trim();
      if (raw === '') return true;
      return isPrivilegedSender(ctx.message.senderId, config)
        || '⚠️ 只有 bot 主人或管理员可以修改模型。';
    },
    handler: async (cmdCtx) => {
      const { scope, peerId } = getScopePeer(cmdCtx);
      const args = (cmdCtx.command?.raw ?? '').trim();

      // 无参数：显示当前模型 + 可用模型列表（可点击）
      if (!args) {
        const current = manager.getEffectiveModel(scope, peerId);
        const models = await manager.listAvailableModels();

        // 当前模型展示：优先用别名（name），找不到别名时回退到 provider/model id
        let currentDisplay = '宿主默认配置';
        if (current) {
          const matched = models.find((m) => m.provider === current.provider && m.id === current.model);
          currentDisplay = matched?.name ?? `${current.provider}/${current.model}`;
        }
        const effortInfo = typeof manager.inspectReasoningEffort === 'function'
          ? await manager.inspectReasoningEffort(scope, peerId)
          : undefined;
        const effortLabel = effortInfo?.explicitEffort !== undefined
          ? effortInfo.explicitEffort
          : effortInfo?.defaultEffort !== undefined
            ? `${effortInfo.defaultEffort}（默认）`
            : current?.reasoningEffort;

        const lines: string[] = [
          '### 🤖 模型配置',
          '',
          `**当前模型:** ${currentDisplay}`,
          ...(effortLabel ? [`**推理强度:** ${effortLabel}`] : []),
        ];

        if (models.length > 0) {
          lines.push('', '**可用模型（点击切换）:**');
          for (const m of models) {
            const modelPath = `${m.provider}/${m.id}`;
            const displayName = m.name ? `${m.name}` : modelPath;
            lines.push(`<qqbot-cmd-input text="/model ${modelPath}" show="/model ${displayName}"/>`);
          }
        }

        lines.push(
          '',
          '<qqbot-cmd-input text="/effort" show="/effort 切换推理强度"/>',
          '手动指定: `/model provider/model [effort]`',
        );

        await sendMarkdownChunked(cmdCtx, lines.join('\n'), config.textChunkLimit);
        return { kind: 'noop' as const };
      }

      const busy = '正在切换人设，模型未更改，请稍后重试。';
      if (manager.getPersonaSwitchState(scope, peerId) === 'transitioning') return busy;
      // /model reset：清掉这个会话的覆盖，回到配置默认路由。
      // 没有这一步，/model 写进去的 per-chat 覆盖就是单向的，永远回不去。
      if (args === 'reset' || args === 'clear' || args === '默认') {
        const route = await manager.clearModelOverride(scope, peerId);
        const label = route === undefined ? '宿主默认配置' : `${route.provider}/${route.model}`;
        return `✅ 已清掉本会话的模型覆盖，回到默认：${label}
下一条消息起生效，会话和上下文都不动。`;
      }
      // 解析 provider/model [effort]（同时兼容空格写法 `/model hapi gpt-6.1-sol [effort]`）
      const tokens = args.split(/\s+/).filter(Boolean);
      const knownProviders = manager.listProviders();
      const models = await manager.listAvailableModels();
      let provider: string;
      let model: string;
      let rawEffort: string | undefined;

      if (tokens[0]?.includes('/')) {
        const parts = tokens[0].split('/');
        provider = parts[0] ?? '';
        model = parts.slice(1).join('/');
        if (tokens.length > 1) rawEffort = tokens.slice(1).join(' ');
      } else if (tokens.length >= 2 && knownProviders.includes(tokens[0]!)) {
        // `/model hapi gpt-6.1-sol` 这种空格写法也认；若最后一段是额外 effort（且前缀已匹配模型目录），一并解析。
        provider = tokens[0]!;
        const fullModel = tokens.slice(1).join(' ');
        const prefixModel = tokens.length >= 3 ? tokens.slice(1, -1).join(' ') : undefined;
        if (
          prefixModel !== undefined
          && models.length > 0
          && !models.some((m) => m.provider === provider && m.id === fullModel)
          && models.some((m) => m.provider === provider && m.id === prefixModel)
        ) {
          model = prefixModel;
          rawEffort = tokens[tokens.length - 1];
        } else {
          model = fullModel;
        }
      } else {
        // 仅指定 model 名，provider 从当前路由继承；两段参数且首段命中目录时，第二段按 effort 解析
        const current = manager.getEffectiveModel(scope, peerId);
        provider = current?.provider ?? 'deepseek-official';
        if (
          tokens.length === 2
          && models.length > 0
          && !models.some((m) => m.provider === provider && m.id === args)
          && models.some((m) => m.provider === provider && m.id === tokens[0])
        ) {
          model = tokens[0]!;
          rawEffort = tokens[1];
        } else {
          model = args;
        }
      }

      if (!provider || !model) {
        return '用法: /model provider/model [effort]\n示例: /model deepseek-official/deepseek-v4-flash';
      }

      // 对不上目录就不写进去：写进去也只会变成一个谁也解析不了的字符串
      if (models.length > 0 && !models.some((m) => m.provider === provider && m.id === model)) {
        const sameProvider = models.filter((m) => m.provider === provider);
        const near = (sameProvider.length > 0 ? sameProvider : models)
          .slice(0, 8)
          .map((m) => `\`${m.provider}/${m.id}\``)
          .join(' · ');
        return `❌ 没有这个模型: ${provider}/${model}
${sameProvider.length > 0 ? `${provider} 下可选` : '全部可选'}: ${near || '（无）'}`;
      }

      let reasoningEffort: string | undefined;
      if (rawEffort !== undefined) {
        const trimmedEffort = rawEffort.trim();
        const isReset = /^(reset|default|clear|auto|默认|重置)$/i.test(trimmedEffort);
        if (!isReset && typeof manager.validateModelEffort === 'function') {
          const checked = await manager.validateModelEffort(provider, model, trimmedEffort);
          if (!checked.ok) {
            const avail = checked.available && checked.available.length > 0
              ? `\n可选档位：${checked.available.map((id) => `\`${id}\``).join(' · ')}`
              : '';
            return `❌ ${checked.message}${avail}`;
          }
          reasoningEffort = checked.effort;
        } else if (!isReset) {
          reasoningEffort = trimmedEffort;
        }
      }

      if (manager.getPersonaSwitchState(scope, peerId) === 'transitioning') return busy;
      await manager.setModelOverride(scope, peerId, {
        provider,
        model,
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      });
      const effortNote = reasoningEffort !== undefined ? `（推理强度: ${reasoningEffort}）` : '';
      return `✅ 模型已切换: ${provider}/${model}${effortNote}
下一条消息起生效，会话和上下文都不动。`;
    },
  };
}
