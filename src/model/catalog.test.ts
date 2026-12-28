import type { Context } from '@deepseek-ai/cordis';
import { describe, expect, it, vi } from 'vitest';
import { buildHostModelCatalog, orderCatalogProviderGroups } from './catalog.ts';
import type { SettingsReader } from './settings-reader.ts';

function fakeSettingsReader(data: {
  defaultRoute?: { provider: string; model: string; reasoningEffort?: string };
  models?: Array<{ provider: string; id: string; name?: string }>;
} = {}): SettingsReader {
  return {
    readDefaultRoute: () => data.defaultRoute,
    readModels: () => data.models ?? [],
    readProviders: () => [...new Set((data.models ?? []).map((m) => m.provider))],
  } as unknown as SettingsReader;
}

describe('buildHostModelCatalog', () => {
  it('精确路由补充的音频模态优先于静态模型目录', async () => {
    const llm = {
      listProviders: () => ['test'],
      listModels: () => [{ id: 'm', inputModalities: ['text'] }],
      resolveModelInfo: async () => ({ provider: 'test', id: 'm', inputModalities: ['text', 'audio'] }),
    };
    const ctx = { get: (name: string) => name === 'llm' ? llm : undefined } as unknown as Context;
    const catalog = await buildHostModelCatalog(ctx, { settingsReader: fakeSettingsReader() });
    expect(catalog.groups[0]?.models[0]?.inputModalities).toEqual(['text', 'audio']);
  });

  it('按宿主规则排序 Provider 并组装模型、角标、模态、推理档位与默认路由', async () => {
    const llm = {
      listProviders: () => [
        { id: 'third-party', name: '第三方渠道' },
        { id: 'deepseek-official', name: 'DeepSeek' },
        { id: 'deepseek-account', name: 'DeepSeek Account' },
        { id: 'empty-provider', name: '空渠道' },
      ],
      listModels: async (providerId: string) => {
        if (providerId === 'deepseek-account') {
          return [{
            id: 'deepseek-chat',
            name: 'DeepSeek Chat',
            badge: { text: { en: 'Free', zh: '账号' }, tone: 'success' },
            inputModalities: ['text', 'image', 'IMAGE'],
          }];
        }
        if (providerId === 'deepseek-official') {
          return [{
            id: 'deepseek-reasoner',
            name: 'DeepSeek R1',
            description: '深度思考模型',
            badge: { text: 'Beta', tone: 'info' },
            inputModalities: ['text'],
          }];
        }
        if (providerId === 'third-party') {
          return [{ id: 'gpt-5', name: 'GPT-5' }];
        }
        return [];
      },
      resolveModelInfo: async (providerId: string, modelId: string) => {
        if (providerId === 'deepseek-official' && modelId === 'deepseek-reasoner') {
          return {
            provider: providerId,
            id: modelId,
            reasoning: {
              defaultEffort: 'medium',
              efforts: [
                { id: 'low', name: '低', description: '更快响应' },
                { id: 'medium', name: '中' },
                { id: 'high', name: '高' },
              ],
            },
          };
        }
        if (providerId === 'third-party') {
          throw new Error('resolveModelInfo unsupported');
        }
        return undefined;
      },
    };
    const agentDefaultModel = {
      currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'medium' }),
    };
    const ctx = {
      get: (name: string) => (name === 'llm' ? llm : name === 'agentDefaultModel' ? agentDefaultModel : undefined),
    } as unknown as Context;

    const catalog = await buildHostModelCatalog(ctx, { settingsReader: fakeSettingsReader() });
    expect(catalog.source).toBe('host');
    expect(catalog.default).toEqual({
      provider: 'deepseek-official',
      model: 'deepseek-reasoner',
      reasoningEffort: 'medium',
    });
    expect(catalog.failures).toEqual([]);
    expect(catalog.groups.map((g) => [g.id, g.name])).toEqual([
      ['deepseek-account', 'DeepSeek 账号'],
      ['deepseek-official', 'DeepSeek'],
      ['third-party', '第三方渠道'],
    ]);
    expect(catalog.groups[0]?.models[0]).toEqual({
      id: 'deepseek-chat',
      name: 'DeepSeek Chat',
      inputModalities: ['text', 'image'],
      badge: { text: '账号', tone: 'success' },
    });
    expect(catalog.groups[1]?.models[0]).toEqual({
      id: 'deepseek-reasoner',
      name: 'DeepSeek R1',
      description: '深度思考模型',
      inputModalities: ['text'],
      badge: { text: 'Beta', tone: 'info' },
      reasoning: {
        defaultEffort: 'medium',
        efforts: [
          { id: 'low', name: '低', description: '更快响应' },
          { id: 'medium', name: '中' },
          { id: 'high', name: '高' },
        ],
      },
    });
    // 单个模型 resolveModelInfo 失败不影响模型保留
    expect(catalog.groups[2]?.models).toEqual([{ id: 'gpt-5', name: 'GPT-5' }]);
  });

  it('单个 Provider 拉取失败时隔离至 failures，其余渠道正常返回', async () => {
    const llm = {
      listProviders: () => [
        { id: 'broken', name: '异常渠道' },
        { id: 'good', name: '正常渠道' },
      ],
      listModels: async (providerId: string) => {
        if (providerId === 'broken') throw new Error('missing api key');
        return [{ id: 'm1', name: 'Model 1' }];
      },
    };
    const ctx = { get: (name: string) => (name === 'llm' ? llm : undefined) } as unknown as Context;

    const catalog = await buildHostModelCatalog(ctx, { settingsReader: fakeSettingsReader() });
    expect(catalog.source).toBe('host');
    expect(catalog.groups).toEqual([{ id: 'good', name: '正常渠道', models: [{ id: 'm1', name: 'Model 1' }] }]);
    expect(catalog.failures).toEqual([{ id: 'broken', name: '异常渠道', message: 'missing api key' }]);
  });

  it('宿主 ctx.llm 不可用时回退 SettingsReader 静态列表与默认路由', async () => {
    const reader = fakeSettingsReader({
      defaultRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
      models: [
        { provider: 'custom', id: 'c1', name: 'Custom 1' },
        { provider: 'deepseek-official', id: 'deepseek-chat', name: 'DeepSeek Chat' },
      ],
    });
    const catalog = await buildHostModelCatalog(undefined, { settingsReader: reader });
    expect(catalog.source).toBe('settings');
    expect(catalog.default).toEqual({ provider: 'deepseek-official', model: 'deepseek-chat' });
    expect(catalog.groups.map((g) => g.id)).toEqual(['deepseek-official', 'custom']);
  });

  it('宿主与静态配置均无模型时返回 source=empty 且记录降级日志', async () => {
    const warn = vi.fn();
    const ctx = {
      get: (name: string) => (name === 'llm' ? {
        listProviders: () => { throw new Error('boom'); },
        listModels: async () => [],
      } : undefined),
    } as unknown as Context;
    const catalog = await buildHostModelCatalog(ctx, {
      logger: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() },
      settingsReader: fakeSettingsReader(),
    });
    expect(catalog).toEqual({ groups: [], failures: [], source: 'empty' });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('orderCatalogProviderGroups 保持非官方渠道原始相对顺序', () => {
    const ordered = orderCatalogProviderGroups([
      { id: 'zeta' },
      { id: 'alpha' },
      { id: 'deepseek-official' },
      { id: 'deepseek-account' },
      { id: 'beta' },
    ]);
    expect(ordered.map((x) => x.id)).toEqual(['deepseek-account', 'deepseek-official', 'zeta', 'alpha', 'beta']);
  });
});
