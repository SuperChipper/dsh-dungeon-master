import type { CommandDeps, CategorizedCommand } from './types.ts';

export function dndCommand(deps: CommandDeps): CategorizedCommand {
  return {
    name: 'dnd',
    category: 'qqbot',
    description: '跑团：开团/结团/切档/规则版本/团况/托管/检查点回退/战斗用量/玩法说明（用法: /dnd start|new|switch|ruleset|status|combat|map|scene|handouts|handout|checkpoint|undo|checkin|delegate|end|dungeons|search|spells|help）',
    handler: async (cmdCtx) => {
      if (!deps.manager.dndService) return '跑团功能未启用（配置 dnd.enabled）';
      const { runDndCommand } = await import('../plugins/dnd/index.ts');
      return runDndCommand(deps, cmdCtx);
    },
  };
}
