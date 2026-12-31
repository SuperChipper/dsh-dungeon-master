import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { NotesStore } from '../notes/notes-store.ts';
import * as groupMemory from '../features/group-memory.ts';
import { getEngagementTracker } from '../features/reply-desire.ts';
import { createSessionManagerHarness } from '../../tests/session-manager-harness.ts';
import type { SessionRecord } from './types.ts';

function makeManagerStub(enqueue: ReturnType<typeof vi.fn>, recordJudgement = vi.fn(() => [] as string[])) {
  const recordInjection = vi.fn();
  const stub = {
    config: {
      appId: 'app-note-settle',
      ownerOpenid: 'OWNER',
      provider: 'opencode-go',
      model: 'deepseek-v4.1-flash',
      notes: {
        autoInject: true,
        injectTopK: 2,
        injectMaxChars: 600,
        injectMinCoverage: 0.4,
        judge: { enabled: true, sampleRate: 1, minSamples: 8, muteBelow: 0, timeoutMs: 15000 },
      },
      replyDesire: {
        judge: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'low', contextMessages: 6 },
      },
    },
    notesStore: {
      searchHybrid: vi.fn(async () => [{
        file: '海报存档.md',
        heading: '九张海报的稳定存档路径',
        text: '深渊巨口第三版保存在 posters/abyss-v3.png',
        score: 0.9,
        coverage: 0.8,
        matched: 3,
      }]),
    },
    noteMetrics: { mutedManually: () => false, mutedAt: () => undefined, recordInjection, recordJudgement, recordOwnerUsage: vi.fn() },
    noteJudge: { enqueue },
    sessionKey: (scope: string, peerId: string) => `qqbot:app-note-settle:${scope}:${peerId}`,
    getEffectiveModel: () => undefined,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
  const manager = createSessionManagerHarness(stub);
  const pendingNoteInjections = manager['services'].notes['pendingNoteInjections'];
  const operationRecalls = manager['services'].notes['operationRecalls'];
  return { manager, stub: { ...stub, pendingNoteInjections, operationRecalls }, recordInjection, recordJudgement };
}

describe('SessionManager 笔记注入与完成回复后结算打分', () => {
  it('日记提醒继承原小节的手动静音键，同轮不重复，未静音时只给短提醒', async () => {
    const { stub } = makeManagerStub(vi.fn());
    const store = new NotesStore(mkdtempSync(join(tmpdir(), 'diary-hint-')));
    const file = '人类观察日记.md';
    const title = '052 同名物品';
    store.save({ file, title, content: '预测：旧代号 Y100。\n实际：仓位 B402。\n差在哪：搬运之前核对标签和货架编号。', inject: 'search-only' });
    const mutedManually = vi.fn(() => true);
    const manager = createSessionManagerHarness({ ...stub, notesStore: store, noteMetrics: { ...stub.noteMetrics, mutedManually } });
    expect(await manager.notesHint('核对货架编号', 'c2c', 'OWNER')).toBe('');
    expect(mutedManually).toHaveBeenCalledWith(file, title);
    mutedManually.mockReturnValue(false);
    const hint = await manager.notesHint('核对货架编号', 'c2c', 'OWNER');
    expect(hint).toContain('搬运之前核对标签和货架编号。');
    expect(hint).not.toMatch(/Y100|B402/);
    expect(await manager.notesHint('核对货架编号', 'c2c', 'OWNER', undefined, true)).toBe('');
    expect(store.search('Y100')[0]?.text).toContain('仓位 B402');
  });

  it('主人零注入回合也有观测，失败和重复结束不计，旧评分不变', async () => {
    const { manager, stub, recordInjection } = makeManagerStub(vi.fn());
    const record = { sessionKey: stub.sessionKey('c2c', 'OWNER'), scope: 'c2c', peerId: 'OWNER' } as SessionRecord;
    stub.notesStore.searchHybrid.mockResolvedValue([]);
    await manager.notesHint('没命中', 'c2c', 'OWNER');
    expect(stub.notesStore.searchHybrid).toHaveBeenCalledWith('没命中', expect.any(Number), expect.anything(), expect.objectContaining({ forInjection: true }));
    manager.settleNoteInjection(record, true);
    manager.settleNoteInjection(record, true);
    await manager.notesHint('失败的回合', 'c2c', 'OWNER');
    manager.settleNoteInjection(record, false);
    expect(stub.noteMetrics.recordOwnerUsage).toHaveBeenCalledExactlyOnceWith('OWNER', { type: 'turn', hits: [] });
    expect(recordInjection).not.toHaveBeenCalled();
  });

  it('群聊复用群记忆 + bot 发言上下文，并在回复完成后连同实际回复与工具名送入 NoteJudge', async () => {
    const spy = vi.spyOn(groupMemory, 'readRecentGroupMessages').mockReturnValue([
      { messageId: 'm1', senderId: 'u1', senderName: '阿明', content: '深渊巨口海报改好没', timestamp: 1000 },
      { messageId: 'm2', senderId: 'u2', senderName: '小红', content: '发出来看看', timestamp: 2000 },
    ]);
    getEngagementTracker().noteBotSaid('g-settle', '第三版刚存好', 1500);

    const enqueue = vi.fn(async () => [1]);
    const { manager, recordInjection, recordJudgement } = makeManagerStub(enqueue);
    try {
      const hint = await manager.notesHint('发出来看看', 'group', 'g-settle', 'm2');
      expect(hint).toContain('海报存档.md');

      const record = {
        sessionKey: 'qqbot:app-note-settle:group:g-settle',
        scope: 'group',
        peerId: 'g-settle',
        agent: {},
      } as unknown as SessionRecord;
      manager.settleNoteInjection(record, true, {
        reply: '[配文] 第三版深渊巨口海报给你们端上来了',
        toolsUsed: ['qqbot_send_file'],
      });
      await Promise.resolve();

      expect(recordInjection).toHaveBeenCalledTimes(1);
      expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
        provider: 'opencode-go',
        model: 'deepseek-v4.1-flash',
        reasoningEffort: 'low',
        query: '发出来看看',
        contextLines: [
          { sender: '阿明', text: '深渊巨口海报改好没', timestamp: 1000 },
          { text: '第三版刚存好', timestamp: 1500 },
        ],
        reply: '[配文] 第三版深渊巨口海报给你们端上来了',
        toolsUsed: ['qqbot_send_file'],
      }));
      expect(recordJudgement).toHaveBeenCalledWith(expect.any(Array), [1], { minSamples: 8, muteBelow: 0 });
    } finally {
      spy.mockRestore();
    }
  });

  it('私聊没有群记忆时，从会话历史抽取本轮之前的对话作为打分背景', async () => {
    const enqueue = vi.fn(async () => [0.5]);
    const { manager } = makeManagerStub(enqueue);
    await manager.notesHint('第三张路径发我', 'c2c', 'u-owner');

    const record = {
      sessionKey: 'qqbot:app-note-settle:c2c:u-owner',
      scope: 'c2c',
      peerId: 'u-owner',
      agent: {
        session: {
          events: [
            { type: 'user/message', content: [{ type: 'text', text: '九张海报都归档了吗' }], source: { kind: 'user' } },
            { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '都写进海报存档笔记了' }] } } },
            { type: 'user/message', content: [{ type: 'text', text: '[共享笔记 · 可能相关]\n- 海报存档.md\n（来自笔记库，仅供参考；不带 [本会话] 的是所有群共享的笔记，不是这个群发生过的事。和当前话题无关就忽略；要看更多用 qqbot_notes_search。）\n第三张路径发我' }], source: { kind: 'user' } },
            { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'posters/abyss-v3.png' }] } } },
          ],
        },
      },
    } as unknown as SessionRecord;

    manager.settleNoteInjection(record, true, { reply: 'posters/abyss-v3.png' });
    await Promise.resolve();

    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
      query: '第三张路径发我',
      contextLines: [
        { sender: '对方', text: '九张海报都归档了吗', timestamp: 0 },
        { text: '都写进海报存档笔记了', timestamp: 0 },
      ],
      reply: 'posters/abyss-v3.png',
    }));
  });

  it('笔记按当前场景的默认人设匹配，不从旧设置或正文猜测称呼', () => {
    const { manager, stub } = makeManagerStub(vi.fn());
    Object.assign(stub.config.replyDesire, { names: ['旧称呼'] });
    Object.assign(stub.config, { groupPrompt: '你是「旧提示词」' });
    expect(manager.buildNoteQueryContext('group', 'g').personas).toEqual(['default']);
    Object.assign(manager, { personaStore: {
      current: () => undefined,
      defaultPersona: (scope: string) => ({
        id: 'default', name: scope === 'group' ? '群聊名' : '私聊名', names: ['小白', '小白'], prompt: '你是「正文名」',
      }),
    } });
    expect(manager.buildNoteQueryContext('group', 'g').personas).toEqual(['群聊名', '小白', 'default']);
    expect(manager.buildNoteQueryContext('c2c', 'u').personas).toEqual(['私聊名', '小白', 'default']);
  });

  it('notesHint 向 searchHybrid 传递人设与场景上下文，并在群聊使用 groupInjectMaxChars 预算', async () => {
    const enqueue = vi.fn(async () => [1]);
    const { manager, stub, recordInjection } = makeManagerStub(enqueue);
    (stub.config.notes as Record<string, unknown>).groupInjectMaxChars = 300;
    (stub.config.notes as Record<string, unknown>).injectPerNoteChars = 200;
    Object.assign(manager, { personaStore: {
      current: () => ({ id: 'hakimi', name: '哈基米', names: ['猫猫'], prompt: '...' }),
    } });
    (stub.notesStore.searchHybrid as ReturnType<typeof vi.fn>).mockResolvedValueOnce([{
      file: '人设梗.md',
      heading: '哈基米炸毛',
      text: '被叫小笨猫会哈气。'.repeat(15),
      score: 0.9,
      coverage: 0.8,
      matched: 2,
    }]);

    const hint = await manager.notesHint('小笨猫哈气', 'group', 'g-rp');
    expect(stub.notesStore.searchHybrid).toHaveBeenCalledWith(
      '小笨猫哈气',
      8,
      'group_g-rp',
      expect.objectContaining({
        personas: ['哈基米', '猫猫', 'hakimi'],
        scenes: ['group'],
        sharedOnly: false,
      }),
    );
    expect(hint).toContain('哈基米炸毛');
    expect(hint.length).toBeLessThanOrEqual(300);
    const pending = stub.pendingNoteInjections.get('qqbot:app-note-settle:group:g-rp')!;
    expect(pending.hits).toHaveLength(1);
    expect(pending.snippets).toHaveLength(1);
    expect(hint).toContain(pending.snippets[0]);
    expect(stub.operationRecalls.get('qqbot:app-note-settle:group:g-rp')!.usedChars).toBe(hint.length);
    manager.settleNoteInjection({
      sessionKey: 'qqbot:app-note-settle:group:g-rp', scope: 'group', peerId: 'g-rp', agent: {},
    } as unknown as SessionRecord, true, { reply: '哈气' });
    expect(recordInjection).toHaveBeenCalledWith(pending.hits);
  });

  it('同一轮多个 operation 共用版本去重、完整预算和实际注入账本', async () => {
    const { manager, stub, recordInjection } = makeManagerStub(vi.fn(async () => [1]));
    const key = 'qqbot:app-note-settle:c2c:u-dedup';
    const first = await manager.notesHint('海报路径', 'c2c', 'u-dedup', undefined, false, ['media.image.inspect']);
    const duplicate = await manager.notesHint('海报路径', 'c2c', 'u-dedup', undefined, true, ['media.video.inspect']);
    expect(first).toContain('海报存档.md');
    expect(duplicate).toBe('');
    expect(stub.notesStore.searchHybrid).toHaveBeenLastCalledWith(expect.stringContaining('海报路径\n视频理解 视频解析'), 8, 'c2c_u-dedup', expect.objectContaining({ operations: ['media.video.inspect'] }));

    const revision = { ...(await stub.notesStore.searchHybrid())[0]!, text: '第三版路径已修正为 posters/abyss-v4.png' };
    stub.notesStore.searchHybrid.mockResolvedValueOnce([revision]);
    const corrected = await manager.notesHint('海报路径更新', 'c2c', 'u-dedup', undefined, true, ['media.image.inspect']);
    expect(corrected).toContain('abyss-v4.png');
    expect(first.length + corrected.length).toBeLessThanOrEqual(stub.config.notes.injectMaxChars);
    const pending = stub.pendingNoteInjections.get(key)!;
    expect(pending.hits).toHaveLength(2);
    expect(pending.snippets).toHaveLength(2);
    expect(stub.operationRecalls.get(key)!.seen.size).toBe(2);
    expect(stub.operationRecalls.get(key)!.usedChars).toBe(first.length + corrected.length);
    manager.settleNoteInjection({
      sessionKey: key, scope: 'c2c', peerId: 'u-dedup', agent: {},
    } as unknown as SessionRecord, true, { reply: '已更新' });
    expect(recordInjection).toHaveBeenCalledTimes(1);
    expect(recordInjection).toHaveBeenCalledWith(pending.hits);
    expect(stub.operationRecalls.has(key)).toBe(false);
  });

  it('operation 检索超时后继续，迟到的结果不提交预算、去重集合或账本', async () => {
    vi.useFakeTimers();
    try {
      const { manager, stub, recordInjection } = makeManagerStub(vi.fn(async () => [1]));
      const key = 'qqbot:app-note-settle:c2c:u-timeout';
      const originalHits = await stub.notesStore.searchHybrid();
      let finishSearch!: (hits: typeof originalHits) => void;
      stub.notesStore.searchHybrid.mockReturnValueOnce(new Promise((resolve) => { finishSearch = resolve; }));
      const hintPromise = manager.notesHint('海报路径', 'c2c', 'u-timeout', undefined, false, ['media.image.inspect']);
      await vi.advanceTimersByTimeAsync(1201);
      expect(await hintPromise).toBe('');
      finishSearch(originalHits);
      await Promise.resolve();
      await Promise.resolve();
      expect(stub.operationRecalls.get(key)!.usedChars).toBe(0);
      expect(stub.operationRecalls.get(key)!.seen.size).toBe(0);
      expect(stub.pendingNoteInjections.has(key)).toBe(false);
      manager.settleNoteInjection({
        sessionKey: key, scope: 'c2c', peerId: 'u-timeout', agent: {},
      } as unknown as SessionRecord, true, { reply: '继续处理' });
      expect(recordInjection).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
