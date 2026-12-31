/** 纯规则与团档入口，无需加载 QQ、模型、工具或 Cordis。 */
export { AdventureLibrary, type Adventure } from './adventure.ts';
export { CampaignStore, createCampaign, type Campaign } from './campaign.ts';
export { parseRuleset, rulesetOf, type DndRuleset } from './rules.ts';
export { rollD20, rollExpression } from './dice.ts';
