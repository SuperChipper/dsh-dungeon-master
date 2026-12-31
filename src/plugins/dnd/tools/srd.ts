/** 规则查询：dnd_srd（支持 5e SRD 5.1 与 5R SRD 5.2 + 2014 回退）。 */
import type { DshAgent } from '../../../session/index.ts';
import { parseRuleset, rulesetOf, type DndRuleset } from '../../../dnd/rules.ts';
import { formatSrdForRuleset, lookupSrdForRuleset } from '../../../dnd/srd-lookup.ts';
import type { ToolKit } from './shared.ts';
import * as param from './parameters.ts';

export function registerSrdTools(kit: ToolKit): void {
  const { register, service, manager } = kit;

  register(
    'dnd_srd',
    'Look up official D&D SRD data (monster stat block or spell). Uses SRD 5.2 (2024, with automatic 2014 fallback) '
    + 'in 5R campaigns and SRD 5.1 (2014) in 5e campaigns. `index` takes the SRD slug ("goblin", "fire-bolt"), '
    + 'English name, or common Chinese name (地精, 火球术); typos, case and spaces/hyphens are tolerated.',
    {
      kind: param.choice(['monster', 'spell']),
      index: param.text('Slug, English name or Chinese name.'),
      ruleset: param.choice(['5e', '5r'], 'Optional override ("5e" or "5r"); defaults to campaign ruleset.'),
    },
    ['kind', 'index'],
    async (args, exec) => {
      const kind = args.kind === 'spell' ? 'spells' : 'monsters';
      const query = String(args.index ?? '');
      let ruleset: DndRuleset = parseRuleset(args.ruleset) ?? service.defaultRuleset ?? '5e';
      if (args.ruleset === undefined && exec.agent !== undefined) {
        const record = manager.findByAgent(exec.agent as DshAgent);
        if (record !== undefined) {
          const campaign = service.active(record.sessionKey)?.campaign ?? service.saved(record.sessionKey)?.campaign;
          if (campaign !== undefined) ruleset = rulesetOf(campaign);
        }
      }
      const found = await lookupSrdForRuleset(kind, query, ruleset);
      return formatSrdForRuleset(kind, found);
    },
  );
}
