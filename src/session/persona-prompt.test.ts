import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { PromptLatch } from '../features/prompt-latch.ts';
import { NotesStore } from '../notes/notes-store.ts';
import type { ChatScope } from '../types.ts';
import { createSessionManagerHarness } from '../../tests/session-manager-harness.ts';

type Prompt = { sections: Array<{ name: string; text: string }> };
type Assemble = (assembly: unknown, context: { agent: unknown }, next: () => Promise<Prompt>) => Promise<Prompt>;

describe('人设提示词注入', () => {
  it('只向可发起咨询的私聊提示查人设和提问的方法，收件方仍仅回信', async () => {
    const owner = {}, recipient = {};
    let assemble!: Assemble;
    const manager = createSessionManagerHarness({
      ctx: { on: (_event: string, callback: Assemble) => { assemble = callback; } },
      findByAgent: (agent: unknown) => ({ scope: 'c2c', peerId: 'peer', agent }),
      personaConsult: {
        accepts: (agent: unknown) => agent === owner,
        promptFor: (agent: unknown) => agent === recipient ? '收件人设' : undefined,
      },
    });
    manager['services'].prompts.registerScopePromptInjection();
    const sections = async (agent: unknown) => (await assemble(undefined, { agent }, async () => ({ sections: [] }))).sections;
    expect((await sections(owner)).find(s => s.name === 'qqbot:persona-consult')?.text)
      .toMatch(/qqbot_persona_query.*qqbot_persona_ask/);
    expect((await sections({})).some(s => s.name === 'qqbot:persona-consult')).toBe(false);
    expect((await sections(recipient)).map(s => s.name)).toEqual(['qqbot:scope-prompt', 'qqbot:internal-consult']);
  });

  it.each(['group', 'c2c'] as const)('%s 每轮读取当前人设，切回默认或文件删除时使用对应默认提示词', async (scope) => {
    const agent = { session: { id: 's1' } };
    const current = vi.fn((_peer: string, _scope: ChatScope): { prompt: string } | undefined => ({ prompt: '女仆正文' }));
    let assemble!: Assemble;
    const manager = createSessionManagerHarness({
      ctx: { on: (_event: string, callback: Assemble) => { assemble = callback; } },
      config: { groupPrompt: '群聊默认', directPrompt: '私聊默认' },
      personaStore: { current },
      findByAgent: (value: unknown) => value === agent ? { scope, peerId: 'peer', agent } : undefined,
    });
    manager['services'].prompts.registerScopePromptInjection();
    const next = async (): Promise<Prompt> => ({ sections: [{ name: 'host', text: '宿主提示词' }] });
    const first = await assemble(undefined, { agent }, next);
    expect(current).toHaveBeenLastCalledWith('peer', scope);
    expect(first.sections).toContainEqual({ name: 'qqbot:scope-prompt', order: 90, text: '女仆正文' });
    expect(first.sections).toContainEqual({ name: 'host', text: '宿主提示词' });
    expect(first.sections.some((s) => s.name === 'qqbot:shared-notes')).toBe(false);
    if (scope === 'c2c') expect(first.sections.some((s) => s.name === 'qqbot:group-focus')).toBe(false);

    current.mockReturnValue({ prompt: '修改后的正文' });
    expect((await assemble(undefined, { agent }, next)).sections)
      .toContainEqual({ name: 'qqbot:scope-prompt', order: 90, text: '修改后的正文' });
    current.mockReturnValue(undefined);
    expect((await assemble(undefined, { agent }, next)).sections)
      .toContainEqual({ name: 'qqbot:scope-prompt', order: 90, text: scope === 'group' ? '群聊默认' : '私聊默认' });
  });

  it.each(['group', 'c2c'] as const)('%s 分别注入正式笔记和观察日记的记录条件', async (scope) => {
    const agent = { session: { id: 's1' } };
    let assemble!: Assemble;
    const manager = createSessionManagerHarness({
      ctx: { on: (_event: string, callback: Assemble) => { assemble = callback; } },
      config: {},
      notesStore: { formatNotesIndex: () => '' },
      getEffectiveModel: () => undefined,
      findByAgent: (value: unknown) => value === agent ? { scope, peerId: 'peer', agent } : undefined,
    });
    manager['services'].prompts.registerScopePromptInjection();
    const { sections } = await assemble(undefined, { agent }, async () => ({ sections: [] }));
    const memory = sections.filter((s) => s.name === 'qqbot:shared-notes');
    expect(memory).toHaveLength(1);
    expect(memory[0]!.text).toContain('正式结论默认自动召回');
    expect(memory[0]!.text).toContain('inject="index"，并用 when');
    expect(memory[0]!.text).toContain('用户的纠正确实推翻了它');
    expect(memory[0]!.text).toContain('当时已有信息');
    expect(memory[0]!.text).toContain('不得利用用户事后补充的信息倒推');
    expect(memory[0]!.text).toContain('多种合理解释，且当时没有足够线索区分，则不记');
    expect(memory[0]!.text).toContain('幽默、反讽和闲聊不因其性质而免于记录');
    expect(memory[0]!.text).toContain('只记漏掉的确认步骤');
    expect(memory[0]!.text).toContain('普通同意、补充未知条件、观点不同不记');
    expect(memory[0]!.text).toContain('file="人类观察日记.md", inject="search-only"');
    expect(memory[0]!.text).toContain('不抄私聊原话');
    expect(sections.some((s) => s.name === 'qqbot:notes-index')).toBe(false);
  });

  it.each([['group', 'owner', false], ['c2c', 'visitor', false], ['c2c', 'owner', true]] as const)(
    '日终候选提示仅用于主人普通私聊：%s %s', async (scope, peerId, allowed) => {
      const agent = { session: { id: 'private' } };
      let assemble!: Assemble;
      const manager = createSessionManagerHarness({
        ctx: { on: (_event: string, callback: Assemble) => { assemble = callback; } },
        config: {}, getEffectiveModel: () => undefined,
        findByAgent: () => ({ scope, peerId, agent }),
        learnInbox: { allows: (chat: { scope: string; peerId: string }) => chat.scope === 'c2c' && chat.peerId === 'owner' },
      });
      manager['services'].prompts.registerScopePromptInjection();
      const { sections } = await assemble(undefined, { agent }, async () => ({ sections: [] }));
      expect(sections.some(s => s.name === 'qqbot:learn-candidates' && s.text.includes('action="suggest"'))).toBe(allowed);
    });

  it('区分主人普通项目经验和审批草稿，不向群聊开放项目经验提示', async () => {
    const agent = { session: { id: 'project-owner' } };
    let assemble!: Assemble;
    const manager = createSessionManagerHarness({
      ctx: { on: (_event: string, callback: Assemble) => { assemble = callback; } },
      config: {}, getEffectiveModel: () => undefined,
      findByAgent: () => ({ scope: 'c2c', peerId: 'owner', agent }),
      notesStore: { formatNotesIndex: () => '' }, learnInbox: { allows: () => true },
    });
    manager['services'].prompts.registerScopePromptInjection();
    const { sections } = await assemble(undefined, { agent }, async () => ({ sections: [] }));
    const entry = sections.find(s => s.name === 'qqbot:learn-candidates')!.text;
    expect(entry).toContain('action="experience"');
    expect(entry).toContain('PITFALLS.md');
    expect(entry).toContain('当时本可避免的误判（correction）');
    expect(entry).toContain('待审箱不自动转正');
  });

  it('方法论目录在群聊、主人私聊、跑团和战斗子 agent 之间隔离；同一范围同一 epoch 锁住', async () => {
    const root = mkdtempSync(join(tmpdir(), 'persona-index-'));
    try {
      const notesStore = new NotesStore(root);
      const add = (title: string, scope: Partial<Parameters<NotesStore['save']>[0]> = {}) =>
        notesStore.save({ title, content: '不可自动展示的正文', when: '需要参考时', inject: 'index', ...scope });
      add('通用手册');
      add('私聊手册', { scenes: ['c2c'] });
      add('本群手册', { chatKey: 'group_G' });
      add('跑团手册', { scenes: ['dnd'] });
      add('项目手册', { projects: ['PROJECT'] });
      const group = { scope: 'group', peerId: 'G', sessionKey: 'group:G', agent: { session: { id: 'same-epoch' } } };
      const c2c = { scope: 'c2c', peerId: 'OWNER', sessionKey: 'c2c:OWNER', agent: { session: { id: 'same-epoch' } } };
      const child = { session: { id: 'child' } };
      let campaign = false;
      let assemble!: Assemble;
      const manager = createSessionManagerHarness({
        ctx: { on: (_: unknown, cb: Assemble) => { assemble = cb; } },
        config: { ownerOpenid: 'OWNER' },
        notesStore,
        promptLatch: new PromptLatch(),
        toolAccess: { isFullAccess: () => false },
        dndService: { active: (key: string) => campaign && key === group.sessionKey ? {} : undefined, promptSections: () => [] },
        combatAgents: { isChild: (agent: unknown) => agent === child, toolView: () => 'full' },
        findByAgent: (agent: unknown) => agent === c2c.agent ? c2c : group,
        sessionKey: (scope: string, peer: string) => `${scope}:${peer}`,
        getEffectiveModel: () => undefined,
      });
      manager['services'].prompts.registerScopePromptInjection();
      const next = async () => ({ sections: [] });
      const sections = (agent: unknown) => assemble(undefined, { agent }, next).then((p) => p.sections);
      const catalog = (items: Prompt['sections']) => items.find((s) => s.name === 'qqbot:notes-index');
      const groupSections = await sections(group.agent);
      const base = catalog(groupSections)!;
      expect(base).toMatchObject({ order: 92 });
      expect(groupSections[groupSections.indexOf(base) - 1]?.name).toBe('qqbot:shared-notes');
      expect(base.text).toContain('通用手册（何时：需要参考时）');
      expect(base.text).toContain('本群手册');
      expect(base.text).not.toMatch(/私聊手册|跑团手册|项目手册|不可自动展示的正文/);
      const owner = catalog(await sections(c2c.agent))!.text;
      expect(owner).toContain('私聊手册');
      expect(owner).toContain('项目手册');
      expect(owner).not.toMatch(/本群手册|跑团手册/);

      add('刚新增的手册');
      expect(catalog(await sections(group.agent))!.text).toBe(base.text);
      expect(catalog(await sections(c2c.agent))!.text).toBe(owner);
      campaign = true;
      expect(catalog(await sections(group.agent))!.text).toContain('跑团手册');
      expect(catalog(await sections(c2c.agent))!.text).not.toContain('跑团手册');
      campaign = false;
      const normal = catalog(await sections(group.agent))!.text;
      expect(normal).not.toContain('跑团手册');
      expect(normal).toContain('刚新增的手册');
      expect(catalog(await sections(child))).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['group', 'c2c'] as const)('%s 图片路由约束纯发图不逐项描述画面细节', async (scope) => {
    const agent = { session: { id: 's1' } };
    let assemble!: Assemble;
    const manager = createSessionManagerHarness({
      ctx: { on: (_event: string, callback: Assemble) => { assemble = callback; } },
      config: {},
      findByAgent: (value: unknown) => value === agent ? { scope, peerId: 'peer', agent } : undefined,
    });
    manager['services'].prompts.registerScopePromptInjection();
    const { sections } = await assemble(undefined, { agent }, async () => ({ sections: [] }));
    const imageRouting = sections.find((s) => s.name === 'qqbot:image-routing');
    expect(imageRouting).toBeDefined();
    expect(imageRouting!.text).toContain('不要靠逐项描述画面细节');
    expect(imageRouting!.text).toContain('收藏表情填进 look 的描述也别顺手抄进正文');
  });
});
