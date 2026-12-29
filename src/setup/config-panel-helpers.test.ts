import { describe, expect, it, vi } from 'vitest';
import { ConfigSchema } from '../config.ts';
import {
  filterAndRankCatalogGroups,
  findCatalogModel,
  formatEffortDisplay,
  modelExplicitlyLacksImage,
  modelInputLabel,
  notifyHostModelCatalogInvalidated,
  orderCatalogGroups,
  reconcileEffortForModel,
  scoreTextMatch,
  subscribeModelCatalogInvalidation,
} from '../client/config-panel/model-catalog.ts';
import type { ModelsCatalogResponse } from '../shared/bind-protocol.ts';
import {
  bindFields,
  cleanRoleVoicesMap,
  combatPersonaModeOf,
  formatRoleVoices,
  normalizeChangedConfig,
  parseRoleVoices,
  patchConfigField,
  shallowEqual,
  SPEAK_WIRE_DEFAULTS,
  summarizeDndAdvanced,
  summarizeExtrasDrawer,
  summarizeMediaDrawer,
  summarizeTurnMessages,
  TURN_MESSAGE_OPTIONS,
  type ConfigWire,
} from '../client/config-panel/types.ts';

describe('config-panel helpers', () => {
  it('主人额外文件开关随工具权限提交，未修改时不写入', () => {
    const toolAccess = ConfigSchema({} as never).toolAccess;
    const initial = { toolAccess };
    expect(normalizeChangedConfig(initial, initial)).toEqual({});
    const save = vi.fn();
    const toggle = bindFields(toolAccess, save).toggle('ownerPrivateFiles');
    expect(toggle.checked).toBe(false);
    toggle.onChange(true);
    const edited = { toolAccess: save.mock.calls[0]![0] };
    expect(normalizeChangedConfig(edited, initial)).toEqual({ toolAccess: { ...toolAccess, ownerPrivateFiles: true } });
    expect(normalizeChangedConfig(initial, edited)).toEqual(initial);
  });

  it('修改回复欲望阈值时不回写旧服务端返回的别名', () => {
    const current = ConfigSchema({} as never).replyDesire;
    const initial = { replyDesire: { ...current, names: ['legacy'] } };
    const edited = { replyDesire: { ...initial.replyDesire, threshold: 0.73 } };
    expect(normalizeChangedConfig(edited, initial)).toEqual({ replyDesire: { ...current, threshold: 0.73 } });
  });

  it('轮中消息策略仅在短时插话模式下提交编辑的窗口，切换后沿用原值', () => {
    expect(TURN_MESSAGE_OPTIONS.map(o => o.value)).toEqual(['queue', 'steer', 'window']);
    expect(summarizeTurnMessages({})).toBe('短时插话');
    expect(summarizeTurnMessages({ steerWindowMs: 0 })).toBe('排队');
    const initial: ConfigWire = { turnMessageMode: 'window', steerWindowMs: 3_500 };
    const edited = patchConfigField(initial, initial, 'steerWindowMs', 10_000);
    expect(normalizeChangedConfig(edited, initial)).toEqual({ steerWindowMs: 10_000 });
    for (const mode of ['queue', 'steer'] as const) {
      const switched = patchConfigField(edited, initial, 'turnMessageMode', mode);
      expect(normalizeChangedConfig(switched, initial)).toEqual({ turnMessageMode: mode });
      expect(patchConfigField(switched, initial, 'turnMessageMode', 'window')).toEqual(initial);
    }
    const legacy = patchConfigField(edited, {}, 'turnMessageMode', 'steer');
    expect(legacy).toEqual({ turnMessageMode: 'steer' });
    expect(summarizeTurnMessages(legacy)).toBe('插话');
  });

  it('关闭私聊后台压缩不提交隐藏比例，重新打开仍是已保存的值', () => {
    const initial = { autoCompactPrivate: true, autoCompactPrivateRatio: 0.33 };
    const edited = patchConfigField(initial, initial, 'autoCompactPrivateRatio', 1);
    const off = patchConfigField(edited, initial, 'autoCompactPrivate', false);
    expect(normalizeChangedConfig(off, initial)).toEqual({ autoCompactPrivate: false });
    expect(patchConfigField(off, initial, 'autoCompactPrivate', true)).toEqual(initial);
    const legacy = { autoCompactPrivate: false };
    expect(patchConfigField(edited, legacy, 'autoCompactPrivate', false)).toEqual(legacy);
  });

  it('字段绑定读写同一键，更新不修改原对象或相邻字段', () => {
    const initial = { enabled: true, maxMB: 200, paths: ['A'] };
    Object.freeze(initial);
    const update = vi.fn();
    const fields = bindFields(initial, update);
    expect(fields.toggle('enabled').checked).toBe(true);
    expect(fields.value('maxMB').value).toBe(200);
    fields.toggle('enabled').onChange(false);
    fields.value('maxMB').onChange(0);
    fields.value('paths').onChange(['B']);
    expect(update.mock.calls).toEqual([
      [{ ...initial, enabled: false }],
      [{ ...initial, maxMB: 0 }],
      [{ ...initial, paths: ['B'] }],
    ]);
  });

  it('shallowEqual 与 normalizeChangedConfig 只提取并清洗变更键', () => {
    const initial: ConfigWire = {
      streaming: true,
      adminOpenids: ['U1'],
      access: { c2cMode: 'open', c2cAllow: [], groupMode: 'allowlist', groupAllow: ['G1'] },
      personas: { root: 'personas' },
    };
    expect(shallowEqual(initial, { ...initial })).toBe(true);
    expect(normalizeChangedConfig(initial, initial)).toEqual({});

    const edited: ConfigWire = {
      ...initial,
      adminOpenids: [' U1 ', '', 'U2 '],
      access: { c2cMode: 'open', c2cAllow: [], groupMode: 'allowlist', groupAllow: [' G1 ', ' ', 'G2'] },
      personas: { root: '  custom-personas  ' },
      speak: {
        ...SPEAK_WIRE_DEFAULTS,
        enabled: true,
        mode: 'openai',
        endpoint: ' https://api.openai.com/v1 ',
        apiKeyEnv: ' OPENAI_API_KEY ',
        model: ' tts-1 ',
        defaultVoice: ' alloy ',
        roleVoices: { ' narrator ': ' nova ', empty: '  ' },
        speed: 1.1,
        timeoutMs: 90000,
        fallbackToEdge: true,
        voice: ' zh-CN-XiaoyiNeural ',
        rate: ' +5% ',
        maxChars: 1500,
        command: ' ',
      },
    };

    const changed = normalizeChangedConfig(edited, initial);
    expect(changed.streaming).toBeUndefined();
    expect(changed.adminOpenids).toEqual(['U1', 'U2']);
    expect(changed.access).toEqual({ c2cMode: 'open', c2cAllow: [], groupMode: 'allowlist', groupAllow: ['G1', 'G2'] });
    expect(changed.personas).toEqual({ root: 'custom-personas' });
    expect(changed.speak).toMatchObject({
      mode: 'openai',
      endpoint: 'https://api.openai.com/v1',
      apiKeyEnv: 'OPENAI_API_KEY',
      model: 'tts-1',
      defaultVoice: 'alloy',
      roleVoices: { narrator: 'nova' },
      voice: 'zh-CN-XiaoyiNeural',
      rate: '+5%',
      command: '',
    });
  });

  it('roleVoices 格式化、解析与空白清洗保持任意 personaId 通用映射', () => {
    const map: Record<string, string> = { ' narrator ': ' v-narrator ', dm: 'v-dm', empty: '   ' };
    expect(formatRoleVoices(map)).toBe('narrator=v-narrator\ndm=v-dm');
    expect(parseRoleVoices('narrator = v1\ndm=tide\nbadline\nemptyValue=\n=emptyKey')).toEqual({
      narrator: 'v1',
      dm: 'tide',
    });
    expect(cleanRoleVoicesMap({ ' a ': ' 1 ', b: ' ' })).toEqual({ a: '1' });
  });

  it('折叠抽屉摘要按当前启用状态准确汇总', () => {
    expect(summarizeDndAdvanced({})).toBe('数据目录 · 快照间隔 · 战斗代理');
    expect(summarizeDndAdvanced({ dnd: { enabled: true, root: '', turnButtons: true, interjections: true, combatAgent: { enabled: true, provider: 'p', model: 'm', reasoningEffort: '', contextChars: 8000 } } })).toBe('战斗代理已开启');

    expect(summarizeMediaDrawer({})).toBe('原生语音优先');
    expect(summarizeMediaDrawer({
      media: { enabled: false, maxMB: 10, ttlHours: 24, maxTotalMB: 100 },
    })).not.toContain('原生语音');
    expect(summarizeMediaDrawer({
      vision: { enabled: false, native: true, provider: '', model: '', defaultPrompt: '', maxBytes: 1, maxTokens: 1, timeoutMs: 1 },
      speak: { ...SPEAK_WIRE_DEFAULTS, enabled: true },
    })).toBe('视觉 · 原生语音优先 · 语音合成');

    expect(summarizeExtrasDrawer({})).toBe('笔记 · 故障切换 · 搜图/以图搜图');
    expect(summarizeExtrasDrawer({
      notes: { enabled: true, root: '', autoInject: true, injectTopK: 2, injectMaxChars: 600, injectMinCoverage: 0.4 },
      reverseImage: { enabled: true },
      fanart: { enabled: true, proxy: '', poolDir: '' },
    })).toBe('笔记已开 · 2 项扩展已开启');
  });

  it('combatPersonaModeOf 准确区分内置模式与 standalone 自定义人设', () => {
    expect(combatPersonaModeOf(undefined)).toBe('default');
    expect(combatPersonaModeOf('')).toBe('default');
    expect(combatPersonaModeOf('  default  ')).toBe('default');
    expect(combatPersonaModeOf('INHERIT')).toBe('inherit');
    expect(combatPersonaModeOf('none')).toBe('none');
    expect(combatPersonaModeOf('white-dragon')).toBe('standalone');
    expect(combatPersonaModeOf('自定义猫猫')).toBe('standalone');
  });
});

describe('model-catalog helpers', () => {
  const catalog: ModelsCatalogResponse = {
    source: 'host',
    default: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    failures: [],
    groups: [
      {
        id: 'third-party',
        name: 'OpenRouter',
        models: [
          {
            id: 'claude-sonnet-4',
            name: 'Claude Sonnet 4',
            inputModalities: ['text', 'image'],
            reasoning: {
              defaultEffort: 'medium',
              efforts: [
                { id: 'low', name: '低' },
                { id: 'medium', name: '中' },
                { id: 'high', name: '高' },
              ],
            },
          },
          {
            id: 'text-only-fast',
            name: 'Text Fast',
            inputModalities: ['text'],
          },
        ],
      },
      {
        id: 'deepseek-official',
        name: 'DeepSeek',
        models: [
          { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' },
          { id: 'deepseek-r1', name: 'DeepSeek R1' },
        ],
      },
      {
        id: 'deepseek-account',
        name: 'DeepSeek 账号',
        models: [
          { id: 'deepseek-chat', name: 'DeepSeek Chat' },
        ],
      },
    ],
  };

  it('orderCatalogGroups 与 filterAndRankCatalogGroups 对齐宿主排序并支持前缀/子串/子序列搜索', () => {
    expect(orderCatalogGroups(catalog.groups).map((g) => g.id)).toEqual([
      'deepseek-account',
      'deepseek-official',
      'third-party',
    ]);

    expect(scoreTextMatch('DeepSeek R1', 'deep')!).toBeLessThan(scoreTextMatch('My DeepSeek R1', 'deep')!);
    expect(scoreTextMatch('Claude Sonnet 4', 'cs4')).not.toBeNull();
    expect(scoreTextMatch('Claude Sonnet 4', 'zzz')).toBeNull();

    const bySubseq = filterAndRankCatalogGroups(catalog.groups, 'cs4');
    expect(bySubseq.map((g) => [g.id, g.models.map((m) => m.id)])).toEqual([
      ['third-party', ['claude-sonnet-4']],
    ]);

    const byProvider = filterAndRankCatalogGroups(catalog.groups, 'deepseek-official/r1');
    expect(byProvider.map((g) => [g.id, g.models.map((m) => m.id)])).toEqual([
      ['deepseek-official', ['deepseek-r1']],
    ]);
  });

  it('findCatalogModel、图像模态判定与推理档位和解准确处理边界情况', () => {
    const sonnet = findCatalogModel(catalog, 'third-party', 'claude-sonnet-4');
    expect(sonnet?.group.name).toBe('OpenRouter');
    expect(modelInputLabel(sonnet?.model, 'image')).toBe('支持看图');
    expect(modelInputLabel(sonnet?.model, 'audio')).toBeUndefined();
    expect(modelInputLabel({ id: 'a', name: 'A', inputModalities: ['text', 'audio'] }, 'audio')).toBe('支持音频');
    expect(modelExplicitlyLacksImage(sonnet?.model)).toBe(false);

    const textOnly = findCatalogModel(catalog, 'third-party', 'text-only-fast');
    expect(modelInputLabel(textOnly?.model, 'image')).toBeUndefined();
    expect(modelExplicitlyLacksImage(textOnly?.model)).toBe(true);

    // 未声明 inputModalities 视为未知，不误报缺少看图能力
    const unknownModality = findCatalogModel(catalog, 'deepseek-official', 'deepseek-v4-flash');
    expect(modelInputLabel(unknownModality?.model, 'image')).toBeUndefined();
    expect(modelInputLabel(unknownModality?.model, 'audio')).toBeUndefined();
    expect(modelExplicitlyLacksImage(unknownModality?.model)).toBe(false);

    expect(formatEffortDisplay('', sonnet?.model.reasoning, '沿用默认')).toBe('沿用默认 (中)');
    expect(formatEffortDisplay('high', sonnet?.model.reasoning, '沿用默认')).toBe('高');
    expect(formatEffortDisplay('custom-tier', sonnet?.model.reasoning, '沿用默认')).toBe('custom-tier');

    // 切换模型时合法档位保留，不合法档位或无推理模型自动重置为空
    expect(reconcileEffortForModel('high', sonnet?.model)).toBe('high');
    expect(reconcileEffortForModel('xhigh', sonnet?.model)).toBe('');
    expect(reconcileEffortForModel('high', textOnly?.model)).toBe('');
    expect(reconcileEffortForModel('', sonnet?.model)).toBe('');
  });

  it('宿主目录失效事件订阅器正确广播且清理后不再触发', () => {
    const fn = vi.fn();
    const unsub = subscribeModelCatalogInvalidation(fn);
    notifyHostModelCatalogInvalidated();
    expect(fn).toHaveBeenCalledTimes(1);
    unsub();
    notifyHostModelCatalogInvalidated();
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
