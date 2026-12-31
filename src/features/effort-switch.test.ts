import { describe, expect, it, vi } from 'vitest';
import type { InteractionEvent } from '@tencent-connect/qqbot-nodejs';
import type { ImQQBotConfig } from '../config.ts';
import type { ReasoningEffortSnapshot } from '../session/types.ts';
import {
  buildEffortKeyboard,
  EffortSwitch,
  type EffortCardSender,
  formatEffortCard,
  formatEffortChangeOutcome,
} from './effort-switch.ts';
import { effortCommand } from '../commands/effort.ts';
import { modelCommand } from '../commands/model.ts';
import { createSessionManagerHarness } from '../../tests/session-manager-harness.ts';

const config = {
  ownerOpenid: 'owner-1',
  adminOpenids: ['admin-1'],
  textChunkLimit: 1500,
} as unknown as ImQQBotConfig;
const binding = 'session-a';
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

const SNAPSHOT: ReasoningEffortSnapshot = {
  route: { provider: 'deepseek-official', model: 'deepseek-v4' },
  explicitEffort: 'high',
  defaultEffort: 'medium',
  effectiveEffort: 'high',
  efforts: [
    { id: 'low', name: 'Low', description: '快速响应' },
    { id: 'medium', name: 'Medium', description: '均衡推理' },
    { id: 'high', name: 'High', description: '深度思考' },
  ],
  metadataKnown: true,
};

function makeInteraction(buttonData: unknown, clicker = 'owner-1'): InteractionEvent {
  return {
    id: 'evt-effort-1',
    scene: 'group',
    group_openid: 'G1',
    group_member_openid: clicker,
    user_openid: clicker,
    data: { resolved: { button_data: JSON.stringify(buttonData) } },
  } as unknown as InteractionEvent;
}

describe('EffortSwitch 按钮与卡片', () => {
  it('buildEffortKeyboard 高亮当前已选档位并附带恢复默认按钮', () => {
    const kb = buildEffortKeyboard(SNAPSHOT, binding);
    const buttons = kb!.content.rows.flatMap((r) => r.buttons);
    expect(buttons.map((b) => b.id)).toEqual(['effort-low', 'effort-medium', 'effort-high', 'effort-reset']);
    const highBtn = buttons.find((b) => b.id === 'effort-high')!;
    expect(highBtn.render_data.style).toBe(1);
    expect(highBtn.render_data.label).toContain('✓');
    expect(JSON.parse(highBtn.action.data)).toEqual({ t: 'effort', a: 'set', e: 'high', b: binding });

    const resetBtn = buttons.find((b) => b.id === 'effort-reset')!;
    expect(resetBtn.render_data.style).toBe(0);
    expect(JSON.parse(resetBtn.action.data)).toEqual({ t: 'effort', a: 'reset', b: binding });
  });

  it('sendCard 对管理员发送按钮，按钮发送失败时自动降级为可点击指令卡片，普通用户只发只读文案', async () => {
    const sent: Array<{ text: string; keyboard?: unknown }> = [];
    const manager = {
      modelBinding: () => binding,
      inspectReasoningEffort: vi.fn(async () => SNAPSHOT),
      setReasoningEffort: vi.fn(),
    };

    // 1. 管理员正常带按钮：不重复罗列档位列表与手动命令说明
    const sw1 = new EffortSwitch(
      manager,
      { sendMarkdown: vi.fn(async (_t, text, opts) => { sent.push({ text, keyboard: opts?.keyboard }); }) },
      config,
      logger,
    );
    await sw1.sendCard({ scope: 'group', targetId: 'G1' }, 'owner-1');
    expect(sent[0]!.keyboard).toBeDefined();
    expect(sent[0]!.text).toContain('**推理强度：** high');
    expect(sent[0]!.text).toContain('**当前模型：** deepseek-official/deepseek-v4');
    expect(sent[0]!.text).not.toContain('手动指定');
    expect(sent[0]!.text).not.toContain('(Low)');

    // 2. 按钮发送失败自动降级纯 Markdown 指令
    const fallbackSent: Array<{ text: string; keyboard?: unknown }> = [];
    const sw2 = new EffortSwitch(
      manager,
      {
        sendMarkdown: vi.fn(async (_t, text, opts) => {
          if (opts?.keyboard) throw new Error('no button permission');
          fallbackSent.push({ text, keyboard: opts?.keyboard });
        }),
      },
      config,
      logger,
    );
    await sw2.sendCard({ scope: 'group', targetId: 'G1' }, 'owner-1');
    expect(fallbackSent).toHaveLength(1);
    expect(fallbackSent[0]!.keyboard).toBeUndefined();
    expect(fallbackSent[0]!.text).toContain('<qqbot-cmd-input text="/effort high"');

    // 3. 普通用户无按钮也无切换指令
    const readonlySent: Array<{ text: string; keyboard?: unknown }> = [];
    const sw3 = new EffortSwitch(
      manager,
      { sendMarkdown: vi.fn(async (_t, text, opts) => { readonlySent.push({ text, keyboard: opts?.keyboard }); }) },
      config,
      logger,
    );
    await sw3.sendCard({ scope: 'group', targetId: 'G1' }, 'stranger');
    expect(readonlySent[0]!.keyboard).toBeUndefined();
    expect(readonlySent[0]!.text).not.toContain('<qqbot-cmd-input');
  });

  it('同卡可连续换档和重置，模型变更才失效，非管理员不能操作', async () => {
    const sent: string[] = [];
    let route = { ...SNAPSHOT.route!, reasoningEffort: SNAPSHOT.explicitEffort };
    const manager = createSessionManagerHarness({
      logger, currentSessionId: () => 'card-session',
      modelResolver: {
        getEffectiveRoute: () => route, hasOverride: () => true,
        setOverride: (_key: string, next: typeof route) => { route = next; },
        resolveModelInfo: async () => ({ reasoning: SNAPSHOT }), validateCallConfig: async () => ({ ok: true }),
      },
    });
    const setReasoningEffort = vi.spyOn(manager, 'setReasoningEffort');
    const sendMarkdown = vi.fn<EffortCardSender['sendMarkdown']>(async (_t, text) => { sent.push(text); });
    const sw = new EffortSwitch(
      manager, { sendMarkdown }, config, logger,
    );
    await sw.sendCard({ scope: 'group', targetId: 'G1' }, 'owner-1');
    const buttons = sendMarkdown.mock.calls[0]![2]!.keyboard!.content.rows.flatMap(r => r.buttons);
    const click = (id: string, who?: string) => sw.handleInteraction(makeInteraction(
      JSON.parse(buttons.find(b => b.id === 'effort-' + id)!.action.data), who));

    expect(click('low', 'stranger')).toBe(4);
    expect(sw.handleInteraction(makeInteraction({ t: 'effort', a: 'other', b: binding }))).toBe(1);
    expect(sw.handleInteraction(makeInteraction({ t: 'effort', a: 'set', e: 1, b: binding }))).toBe(1);
    expect(setReasoningEffort).not.toHaveBeenCalled();

    expect(click('low', 'admin-1')).toBe(0);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(setReasoningEffort).toHaveBeenCalledWith('group', 'G1', 'low');
    expect(sent[1]).toContain('推理强度已切换为 `low`');

    expect(click('reset')).toBe(0);
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    expect(setReasoningEffort).toHaveBeenLastCalledWith('group', 'G1', undefined);
    expect(route.reasoningEffort).toBeUndefined();
    route.model = 'different';
    expect(click('high')).toBe(0);
    await Promise.resolve();
    expect(sent[3]).toContain('已失效');
    expect(setReasoningEffort).toHaveBeenCalledTimes(2);
  });

  it('查档期间换绑后，旧卡的切换、重置和无绑定标记的历史按钮都只提示重新发卡', async () => {
    let current = binding;
    const manager = {
      modelBinding: vi.fn(() => current),
      inspectReasoningEffort: async () => { current = 'session-b'; return SNAPSHOT; },
      setReasoningEffort: vi.fn(),
    };
    const sendMarkdown = vi.fn<EffortCardSender['sendMarkdown']>().mockResolvedValue(undefined);
    const sw = new EffortSwitch(manager, { sendMarkdown }, config, logger);
    await sw.sendCard({ scope: 'group', targetId: 'G1' }, 'owner-1');
    const rows = sendMarkdown.mock.calls[0]![2]!.keyboard!.content.rows;
    const buttons = rows.flatMap(row => row.buttons.map(button => JSON.parse(button.action.data)));
    expect(buttons.every(data => data.b === binding)).toBe(true);
    for (const data of [buttons[0], buttons.at(-1), { t: 'effort', a: 'reset' }]) {
      expect(sw.handleInteraction(makeInteraction(data))).toBe(0);
    }
    await Promise.resolve();
    expect(manager.modelBinding).toHaveBeenCalledWith('group', 'G1');
    expect(manager.setReasoningEffort).not.toHaveBeenCalled();
    expect(sendMarkdown).toHaveBeenCalledTimes(4);
    for (const [, text] of sendMarkdown.mock.calls.slice(1)) expect(text).toContain('/effort');
  });

  it('formatEffortCard 与 formatEffortChangeOutcome 覆盖不支持推理、大小写去重与错误可选档位提示', () => {
    const text = formatEffortCard({ route: { provider: 'p', model: 'm' }, efforts: [], metadataKnown: true }, true, false);
    expect(text).toContain('当前模型不支持调节推理强度');

    // 大小写一致的 name 不再拼 `low (Low)`，实质不同时才附括号说明
    const listText = formatEffortCard(
      {
        route: { provider: 'p', model: 'm' },
        efforts: [{ id: 'low', name: 'Low' }, { id: 'xhigh', name: 'Extra' }],
        metadataKnown: true,
      },
      false,
      false,
    );
    expect(listText).toContain('- `low`');
    expect(listText).not.toContain('(Low)');
    expect(listText).toContain('- `xhigh` (Extra)');

    const err = formatEffortChangeOutcome({
      ok: false,
      reason: 'invalid',
      message: '不支持档位 "ultra"',
      available: ['low', 'high'],
    });
    expect(err).toContain('`low` · `high`');
  });
});

describe('/effort 与 /model 联动命令', () => {
  it('/effort 支持查看、切换与 reset', async () => {
    const sendCard = vi.fn(async () => {});
    const setReasoningEffort = vi.fn(async (_s, _p, effort: string | undefined) => ({
      ok: true as const,
      provider: 'p',
      model: 'm',
      ...(effort ? { effort } : {}),
      defaultEffort: 'medium',
      activeSession: true,
      busy: false,
    }));
    const cmd = effortCommand({
      manager: { effortSwitch: { sendCard }, setReasoningEffort } as never,
      config,
    });

    const c0 = {
      command: { name: 'effort', args: [], raw: '' },
      message: { kind: 'c2c', senderId: 'owner-1', messageId: 'm1' },
    };
    await expect(cmd.handler(c0 as never)).resolves.toEqual({ kind: 'noop' });
    expect(sendCard).toHaveBeenCalledTimes(1);

    const c1 = {
      command: { name: 'effort', args: ['high'], raw: 'high' },
      message: { kind: 'c2c', senderId: 'owner-1', messageId: 'm2' },
    };
    await expect(cmd.handler(c1 as never)).resolves.toContain('推理强度已切换为 `high`');
    expect(setReasoningEffort).toHaveBeenCalledWith('c2c', 'owner-1', 'high');

    const c2 = {
      command: { name: 'effort', args: ['reset'], raw: 'reset' },
      message: { kind: 'c2c', senderId: 'owner-1', messageId: 'm3' },
    };
    await expect(cmd.handler(c2 as never)).resolves.toContain('已恢复默认推理强度');
    expect(setReasoningEffort).toHaveBeenCalledWith('c2c', 'owner-1', undefined);
  });

  it('/model provider/model [effort] 校验并联动切换 reasoningEffort', async () => {
    const setModelOverride = vi.fn(async () => true);
    const validateModelEffort = vi.fn(async (_p: string, _m: string, e: string) =>
      e === 'high'
        ? { ok: true as const, effort: 'high' }
        : { ok: false as const, reason: 'invalid' as const, message: '不支持该档位', available: ['low', 'high'] },
    );
    const manager = {
      modelBinding: () => binding,
      getPersonaSwitchState: () => 'idle',
      getEffectiveModel: () => ({ provider: 'deepseek-official', model: 'deepseek-v4' }),
      listProviders: () => ['deepseek-official', 'hapi'],
      listAvailableModels: async () => [
        { provider: 'deepseek-official', id: 'deepseek-v4', name: 'DeepSeek V4' },
        { provider: 'hapi', id: 'gpt-6.1-sol', name: 'GPT 6.1' },
      ],
      validateModelEffort,
      setModelOverride,
      clearModelOverride: vi.fn(async () => undefined),
    };
    const cmd = modelCommand({ manager: manager as never, config });

    // 合法 /model provider/model high
    const okRes = await cmd.handler({
      command: { name: 'model', args: ['deepseek-official/deepseek-v4', 'high'], raw: 'deepseek-official/deepseek-v4 high' },
      message: { kind: 'c2c', senderId: 'owner-1' },
    } as never);
    expect(okRes).toContain('deepseek-official/deepseek-v4');
    expect(okRes).toContain('推理强度: high');
    expect(setModelOverride).toHaveBeenCalledWith('c2c', 'owner-1', {
      provider: 'deepseek-official',
      model: 'deepseek-v4',
      reasoningEffort: 'high',
    });

    // 非法 effort 被拦截，不写 override
    const badRes = await cmd.handler({
      command: { name: 'model', args: ['hapi', 'gpt-6.1-sol', 'turbo'], raw: 'hapi gpt-6.1-sol turbo' },
      message: { kind: 'c2c', senderId: 'owner-1' },
    } as never);
    expect(badRes).toContain('❌ 不支持该档位');
    expect(badRes).toContain('`low` · `high`');
    expect(setModelOverride).toHaveBeenCalledTimes(1);

    const reset = { command: { raw: 'reset' }, message: { kind: 'c2c', senderId: 'owner-1' } };
    await expect(cmd.handler(reset as never)).resolves.toContain('回到默认');
    expect(manager.clearModelOverride).toHaveBeenCalledWith('c2c', 'owner-1');
  });

  it.each(['目录查询时换绑', '档位校验时换绑', '切换中', '恢复中'])('/model %s 不能改动新绑定', async scenario => {
    let current = binding;
    let state = 'idle';
    const manager = {
      modelBinding: () => current,
      getPersonaSwitchState: () => state,
      listProviders: () => ['p'],
      listAvailableModels: async () => {
        if (scenario === '目录查询时换绑') current = 'session-b';
        return [{ provider: 'p', id: 'm' }];
      },
      validateModelEffort: async () => {
        if (scenario === '档位校验时换绑') current = 'session-b';
        if (scenario === '切换中') state = 'transitioning';
        if (scenario === '恢复中') state = 'recovering';
        return { ok: true, effort: 'high' };
      },
      setModelOverride: vi.fn(),
      clearModelOverride: vi.fn(),
    };
    const cmd = modelCommand({ manager: manager as never, config });
    const run = (raw: string) => cmd.handler({ command: { raw }, message: { kind: 'c2c', senderId: 'owner-1' } } as never);
    await expect(run('p/m high')).resolves.toContain('稍后重试');
    expect(manager.setModelOverride).not.toHaveBeenCalled();
    if (state !== 'idle') {
      await expect(run('reset')).resolves.toContain('稍后重试');
      expect(manager.clearModelOverride).not.toHaveBeenCalled();
    }
  });
});
