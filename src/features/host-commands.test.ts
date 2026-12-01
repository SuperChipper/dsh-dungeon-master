import { describe, expect, it, vi } from 'vitest';
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import type { ImQQBotConfig } from '../config.ts';
import type { HostCommandDescriptor } from '../host-adapter/index.ts';
import {
  authorizeHostCommand,
  createHostCommandBridgeMiddleware,
  filterBridgeableHostCommands,
  formatHostCommandOutput,
  parseHostSlashInput,
  resolveHostCommand,
  type HostCommandManagerLike,
} from './host-commands.ts';
import { dshCommand } from '../commands/dsh.ts';
import { helpCommand } from '../commands/help.ts';

const config = {
  ownerOpenid: 'owner-1',
  adminOpenids: ['admin-1'],
  textChunkLimit: 1500,
} as unknown as ImQQBotConfig;

const SAMPLE_CATALOG: readonly HostCommandDescriptor[] = [
  { definitionId: '@deepseek-ai/dsh-command-compact', name: 'compact', description: 'Compact session history' },
  { definitionId: '@deepseek-ai/dsh-session-log-export', name: 'export', description: 'Download Session log as ZIP' },
  { definitionId: '@deepseek-ai/dsh-command-feedback', name: 'feedback', description: 'Record feedback', input: { hint: '<text>' } },
  { definitionId: '@deepseek-ai/dsh-command-goal', name: 'goal', description: 'Set or view long-running goal', input: { hint: '[<objective>|clear|pause|resume]' } },
  { definitionId: '@deepseek-ai/dsh-permission-presets', name: 'permission', description: 'Switch permission preset', input: { hint: '<preset>' } },
  { definitionId: '@deepseek-ai/dsh-plan-mode', name: 'plan', description: 'Enter or leave plan mode', input: { hint: '[off|message]', attachments: true } },
  { name: 'custom-plugin', description: 'Custom host plugin command' },
];

function makeMiddlewareCtx(content: string, senderId = 'owner-1') {
  const replies: string[] = [];
  const markdownReplies: string[] = [];
  const stop = vi.fn();
  const mCtx = {
    message: { kind: 'c2c', senderId, content, messageId: 'm1' },
    replyTarget: { scope: 'c2c', targetId: senderId, msgId: 'm1' },
    bot: {
      sendText: vi.fn(async (_target: unknown, text: string) => { replies.push(text); }),
      sendMarkdown: vi.fn(async (_target: unknown, text: string) => { markdownReplies.push(text); }),
    },
    stop,
  } as unknown as MiddlewareContext;
  return { mCtx, replies, markdownReplies, stop };
}

describe('host-commands 纯策略', () => {
  it('parseHostSlashInput 正确区分斜杠命令、中文别名与普通路径文本', () => {
    expect(parseHostSlashInput('/plan   重构鉴权')).toEqual({ token: 'plan', rawInput: '   重构鉴权' });
    expect(parseHostSlashInput('/GOAL')).toEqual({ token: 'goal', rawInput: '' });
    expect(parseHostSlashInput('/计划 off')).toEqual({ token: '计划', rawInput: ' off' });
    expect(parseHostSlashInput('/usr/bin/env node')).toBeUndefined();
    expect(parseHostSlashInput('hello /plan')).toBeUndefined();
  });

  it('filterBridgeableHostCommands 排除本地 compact 与 Web 专属 export，保留其它及第三方命令', () => {
    const names = filterBridgeableHostCommands(SAMPLE_CATALOG).map((c) => c.name);
    expect(names).toEqual(['feedback', 'goal', 'permission', 'plan', 'custom-plugin']);
  });

  it('resolveHostCommand 支持英文精确名、中文别名、本地命令识别与 Web 专属拦截', () => {
    expect(resolveHostCommand('plan', SAMPLE_CATALOG)).toMatchObject({ kind: 'matched', descriptor: { name: 'plan' } });
    expect(resolveHostCommand('计划', SAMPLE_CATALOG)).toMatchObject({ kind: 'matched', descriptor: { name: 'plan' } });
    expect(resolveHostCommand('目标', SAMPLE_CATALOG)).toMatchObject({ kind: 'matched', descriptor: { name: 'goal' } });
    expect(resolveHostCommand('权限', SAMPLE_CATALOG)).toMatchObject({ kind: 'matched', descriptor: { name: 'permission' } });
    expect(resolveHostCommand('compact', SAMPLE_CATALOG)).toEqual({ kind: 'local-owned', name: 'compact' });
    expect(resolveHostCommand('export', SAMPLE_CATALOG)).toMatchObject({ kind: 'unsupported', name: 'export' });
    expect(resolveHostCommand('导出', SAMPLE_CATALOG)).toMatchObject({ kind: 'unsupported', name: 'export' });
    expect(resolveHostCommand('unknown', SAMPLE_CATALOG)).toEqual({ kind: 'none' });
  });

  it('authorizeHostCommand 仅放行 goal/permission 无参只读查看，其余状态修改及未知命令 fail-closed', () => {
    const goal = SAMPLE_CATALOG.find((c) => c.name === 'goal')!;
    const perm = SAMPLE_CATALOG.find((c) => c.name === 'permission')!;
    const plan = SAMPLE_CATALOG.find((c) => c.name === 'plan')!;
    const custom = SAMPLE_CATALOG.find((c) => c.name === 'custom-plugin')!;

    expect(authorizeHostCommand(goal, '', 'stranger', config)).toBe(true);
    expect(authorizeHostCommand(perm, '   ', 'stranger', config)).toBe(true);
    expect(authorizeHostCommand(goal, ' build app', 'stranger', config)).toMatch(/只有/);
    expect(authorizeHostCommand(perm, ' danger-full-access', 'stranger', config)).toMatch(/只有/);
    expect(authorizeHostCommand(plan, '', 'stranger', config)).toMatch(/只有/);
    expect(authorizeHostCommand(custom, '', 'stranger', config)).toMatch(/只有/);

    expect(authorizeHostCommand(plan, '', 'owner-1', config)).toBe(true);
    expect(authorizeHostCommand(perm, ' workspace-write', 'admin-1', config)).toBe(true);
    expect(authorizeHostCommand(custom, '', 'admin-1', config)).toBe(true);
  });

  it('formatHostCommandOutput 为 /permission 无参查询附加可点击切换指令', () => {
    const perm = SAMPLE_CATALOG.find((c) => c.name === 'permission')!;
    const out = formatHostCommandOutput(perm, '', {
      kind: 'success',
      text: 'current preset workspace-write (available: workspace-write, danger-full-access)',
    });
    expect(out.markdown).toBe(true);
    expect(out.text).toContain('<qqbot-cmd-input text="/permission workspace-write"');
    expect(out.text).toContain('<qqbot-cmd-input text="/permission danger-full-access"');

    const err = formatHostCommandOutput(perm, ' bad', { kind: 'error', text: 'unknown preset "bad"' });
    expect(err.markdown).toBe(false);
    expect(err.text).toContain('❌ /permission 执行失败');
  });
});

describe('host-commands 中间件与 /dsh、/bot-help', () => {
  it('中间件转发匹配的宿主命令（含中文别名）、拦截 /export、拒绝无权者，未命中则透传 next()', async () => {
    const executeHostCommand = vi.fn(async (_s, _p, _u, _rt, line: string) => ({
      descriptor: SAMPLE_CATALOG.find((c) => line.startsWith(`/${c.name}`))!,
      result: { kind: 'success' as const, text: `ran:${line}` },
    }));
    const manager: HostCommandManagerLike = {
      hasHostCommands: () => true,
      listHostCommands: () => SAMPLE_CATALOG,
      executeHostCommand,
    };
    const mw = createHostCommandBridgeMiddleware({ manager, config });

    // 1. 中文别名 `/计划 off` -> `/plan off`
    const next1 = vi.fn(async () => {});
    const c1 = makeMiddlewareCtx('/计划 off', 'owner-1');
    await mw(c1.mCtx, next1);
    expect(next1).not.toHaveBeenCalled();
    expect(executeHostCommand).toHaveBeenCalledWith('c2c', 'owner-1', 'owner-1', c1.mCtx.replyTarget, '/plan off', 30_000);
    expect(c1.replies).toEqual(['ran:/plan off']);

    // 2. Web 专属 `/export` 明确拦截提示
    const next2 = vi.fn(async () => {});
    const c2 = makeMiddlewareCtx('/export', 'owner-1');
    await mw(c2.mCtx, next2);
    expect(next2).not.toHaveBeenCalled();
    expect(c2.replies[0]).toContain('Web 端浏览器下载');

    // 3. 普通用户尝试修改 `/permission danger-full-access` 被拒
    const next3 = vi.fn(async () => {});
    const c3 = makeMiddlewareCtx('/permission danger-full-access', 'stranger');
    await mw(c3.mCtx, next3);
    expect(next3).not.toHaveBeenCalled();
    expect(c3.replies[0]).toContain('只有 bot 主人或管理员');

    // 4. 未知命令 `/something` 透传给 next()
    const next4 = vi.fn(async () => {});
    const c4 = makeMiddlewareCtx('/something hello', 'owner-1');
    await mw(c4.mCtx, next4);
    expect(next4).toHaveBeenCalledTimes(1);
    expect(c4.replies).toEqual([]);
  });

  it('/dsh 无参列出宿主命令，带参执行指定宿主命令', async () => {
    const executeHostCommand = vi.fn(async () => ({
      descriptor: SAMPLE_CATALOG.find((c) => c.name === 'goal')!,
      result: { kind: 'success' as const, text: 'No goal is currently set.' },
    }));
    const manager = {
      hasHostCommands: () => true,
      listHostCommands: () => SAMPLE_CATALOG,
      executeHostCommand,
    };
    const cmd = dshCommand({ manager: manager as never, config });

    // 无参展示目录
    const mdSent: string[] = [];
    const listCtx = {
      command: { name: 'dsh', args: [], raw: '' },
      message: { kind: 'c2c', senderId: 'owner-1', content: '/dsh' },
      replyTarget: { scope: 'c2c', targetId: 'owner-1' },
      bot: { sendMarkdown: vi.fn(async (_t: unknown, text: string) => { mdSent.push(text); }) },
    };
    await expect(cmd.handler(listCtx as never)).resolves.toEqual({ kind: 'noop' });
    expect(mdSent[0]).toContain('DSH 宿主原生命令');
    expect(mdSent[0]).toContain('/goal');
    expect(mdSent[0]).toContain('/plan');
    expect(mdSent[0]).not.toContain('/export');

    // 带参执行
    const runCtx = {
      command: { name: 'dsh', args: ['goal'], raw: 'goal' },
      message: { kind: 'c2c', senderId: 'stranger', content: '/dsh goal' },
      replyTarget: { scope: 'c2c', targetId: 'stranger' },
    };
    await expect(cmd.handler(runCtx as never)).resolves.toBe('No goal is currently set.');
    expect(executeHostCommand).toHaveBeenCalledWith('c2c', 'stranger', 'stranger', runCtx.replyTarget, '/goal', 30_000);
  });

  it('/bot-help 动态展示 DSH 宿主命令分组', async () => {
    const mdSent: string[] = [];
    const manager = { listHostCommands: () => SAMPLE_CATALOG };
    const cmd = helpCommand({ manager: manager as never, config }, () => [
      { name: 'effort', category: 'agent', description: '查看或切换推理强度', handler: () => '' },
    ]);
    await cmd.handler({
      command: { name: 'bot-help', args: [], raw: '' },
      message: { kind: 'c2c', senderId: 'owner-1' },
      replyTarget: { scope: 'c2c', targetId: 'owner-1' },
      bot: { sendMarkdown: vi.fn(async (_t: unknown, text: string) => { mdSent.push(text); }) },
    } as never);
    expect(mdSent[0]).toContain('**DSH 宿主命令（动态发现）**');
    expect(mdSent[0]).toContain('/goal');
    expect(mdSent[0]).toContain('/plan');
    expect(mdSent[0]).not.toContain('/export');
  });
});
