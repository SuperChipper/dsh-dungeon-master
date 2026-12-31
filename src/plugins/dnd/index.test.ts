import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context, Service, type Fiber } from '@deepseek-ai/cordis';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createSessionManagerHarness } from '../../../tests/session-manager-harness.ts';
import { ConfigSchema } from '../../config.ts';
import { createDndPlugin } from './index.ts';

function fixture(enabled: boolean) {
  const root = new Context();
  const cwd = mkdtempSync(join(tmpdir(), 'qqbot-dnd-'));
  onTestFinished(async () => {
    await root.fiber.dispose();
    rmSync(cwd, { recursive: true, force: true });
  });
  const config = ConfigSchema({ cwd, dnd: { enabled } } as never);
  const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const active = new Set<string>();
  const hidden = new Set<string>();
  const agent = { ctx: { get: () => ({ restrict: ({ deny }: { deny: string[] }) => {
    for (const name of deny) hidden.add(name);
    return () => { for (const name of deny) hidden.delete(name); };
  } }) } };
  const agents = { get: vi.fn(), resume: vi.fn(), create: vi.fn(), list: () => [agent] };
  const manager = createSessionManagerHarness({ config, agents, logger });
  const plugin = createDndPlugin({
    config, manager, agents, logger, sender: { sendMarkdown: vi.fn() },
    mediaSender: { sendImage: vi.fn(), sendFile: vi.fn(), sendVoice: vi.fn(), sendVideo: vi.fn() },
  });
  function add(name: string) {
    if (active.has(name)) throw new Error('重复注册 ' + name);
    active.add(name);
    return () => { active.delete(name); };
  }
  class Tools extends Service {
    constructor(ctx: Context) { super(ctx, 'tools'); }
    register({ name }: { name: string }) { this.ctx.effect(() => add(name)); }
    guard() { this.ctx.effect(() => add('guard')); }
  }
  class Prompt extends Service {
    constructor(ctx: Context) { super(ctx, 'systemPrompt'); }
    context({ name }: { name: string }) { this.ctx.effect(() => add(name)); }
  }
  return { root, cwd, plugin, active, hidden, Tools, Prompt, manager };
}

it('关闭时不创建跑团目录或绑定服务', () => {
  const { cwd, plugin, manager } = fixture(false);
  expect(plugin).toBeUndefined();
  expect(manager.dndService).toBeUndefined();
  expect(readdirSync(cwd)).toEqual([]);
});

it('子插件和父级分别重载时，团档复用，工具、限制、提示和按钮跟随作用域撤销', async () => {
  const { root, plugin, active, hidden, Tools, Prompt, manager } = fixture(true);
  await root.plugin(Tools);
  await root.plugin(Prompt);
  let child!: Fiber;
  const parent = await root.plugin(async ctx => { child = await ctx.plugin(plugin!); });
  const check = () => {
    const names = [...active].filter(name => name.startsWith('dnd_'));
    expect(names).toHaveLength(25);
    expect(hidden).toEqual(new Set(names));
    expect(active).toContain('guard');
    expect(active).toContain('qqbot:dnd-state');
    expect(manager.dndButtons).toBeDefined();
    expect(manager.combatAgents).toBeDefined();
  };
  check();
  const key = 'qqbot:test:group:fixture';
  const first = manager.dndService!;
  const stopButtons = vi.spyOn(manager.dndButtons!, 'dispose');
  const stopCombat = vi.spyOn(manager.combatAgents!, 'dispose');
  first.start(key, 'sunken-bell', true);
  await child.restart();
  check();
  expect(stopButtons).toHaveBeenCalledOnce();
  expect(stopCombat).toHaveBeenCalledOnce();
  expect(first.onStateChange).toBeUndefined();
  expect(manager.dndService).not.toBe(first);
  expect(manager.dndService?.active(key)?.campaign.adventureId).toBe('sunken-bell');
  await parent.restart();
  check();
  await parent.dispose();
  expect(active.size).toBe(0);
  expect(hidden.size).toBe(0);
  expect(manager.dndService).toBeUndefined();
  expect(manager.combatAgents).toBeUndefined();
  expect(manager.dndToolScope).toBeUndefined();
  expect(manager.dndButtons).toBeUndefined();
});
