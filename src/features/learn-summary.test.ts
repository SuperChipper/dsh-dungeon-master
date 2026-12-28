import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Context } from '@deepseek-ai/cordis';
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';
import { ConfigSchema, NOTE_JUDGE_DEFAULTS } from '../config.ts';
import { wireLearnInbox } from '../gateway/learn-wiring.ts';
import { appendBotMessage, appendDirectMessage, appendGroupMessage, clearGroupMemoryCache } from './group-memory.ts';
import { collectDaily, DAY, digest, queueDaily, startDailyReview } from './learn-daily.ts';
import { LearnInbox } from './learn-inbox.ts';
import { NoteJudge } from './note-judge.ts';
import { disableSummary, reviewArchive, summaryDrafts, type SummaryOptions } from './learn-summary.ts';

const sun = Date.parse('2026-12-27T23:50:00+08:00');
const sat = sun - DAY;
const app = 'bot';
const owner = 'owner';
const privateChat = { scope: 'c2c', peerId: owner, sessionId: 'private' };
const message = '不需要每句话都加上称呼';
const sourceId = 'Q!' + 'a'.repeat(115);
const sample = { refs: [1], category: 'preference', summary: '日常对话直接接话即可，避免反复点名。', basis: '用户纠正称呼频率', target: '本私聊回复偏好' };
const daily = JSON.stringify({ items: [sample] });
const weekly = JSON.stringify({ items: [{ ...sample, proposal: 'add' }] });
let root: string;
let dir: string;
const add = (content = message, timestamp = sat - 100, messageId = sourceId, senderId = owner) =>
  appendDirectMessage(app, owner, { senderId, senderName: 'sensitive alias', content, timestamp, messageId });
function setup() {
  const generate = vi.fn<SummaryOptions['generate']>(async weeklyRun => weeklyRun ? weekly : daily);
  const options: SummaryOptions = { generate, covered: () => false, active: () => true };
  const run = (now: number) => reviewArchive(dir, app, owner, options, now);
  return { run, options, generate };
}
const state = () => JSON.parse(readFileSync(join(dir, 'summary-status.json'), 'utf8'));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'private-summary-'));
  vi.stubEnv('DSH_HOME', root);
  dir = join(root, 'qqbot-learn-inbox', digest([app, owner]));
});
afterEach(() => {
  clearGroupMemoryCache(); vi.unstubAllEnvs(); vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe('private model review', () => {
  it('sends only selected direct text, without identifiers, secrets, forwards, commands or media', async () => {
    const { run, generate } = setup();
    await run(sat - 1000);
    add('开通前的消息', sat - 1100, 'past');
    appendDirectMessage(app, 'guest', { senderId: 'guest', messageId: 'guest', timestamp: sat - 400, content: '访客内容' });
    appendGroupMessage(app, owner, { senderId: owner, messageId: 'group', timestamp: sat - 400, content: '群消息内容' });
    add('其他发件人', sat - 210, 'not-owner', 'guest');
    ['[图片] 照片', '转发一下', '[群聊的聊天记录] 原话', '地址及电话 123456789', '请发给 a@b.net',
      '本地路径 C:/private', 'Bearer secret', '/learn 请执行', 'https://example.test', '我的密码 123', '批准',
      'Token=abc', '请保存 １３８ ００００ ００００', '上面是聊天内容\n下方是凭证'].forEach((s, i) => add(s, sat - 205, 'x' + i));
    appendBotMessage(app, 'c2c', owner, { content: '是不是叫得太频繁了', timestamp: sat - 180, senderName: 'private persona' });
    add(); add(); add('边界后才应处理', sat, 'next');
    await run(sat - 1); expect(generate).not.toHaveBeenCalled();
    await run(sat);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(JSON.parse(generate.mock.calls[0]![2])).toEqual([{ ref: 1, text: message, previous: '是不是叫得太频繁了' }]);
    expect(summaryDrafts(dir)).toMatchObject([{ kind: 'archive-daily', evidence: { messageId: sourceId, timestamp: sat - 100 } }]);
    expect(readFileSync(join(dir, 'summaries', 'daily-2026-12-26.json'), 'utf8')).not.toContain(message);
    await run(sat + 6000); expect(generate).toHaveBeenCalledTimes(1);
    await run(sun); expect(generate.mock.calls.map(c => c[0])).toEqual([false, false, true]);
    expect(JSON.parse(generate.mock.calls[1]![2])).toEqual([{ ref: 1, text: '边界后才应处理' }]);
    expect(generate.mock.calls[2]![2]).not.toContain(sourceId);
  });

  it('rejects invented references, copied phrases, secrets and extra fields; respects scoped note matches', async () => {
    const { run, generate, options } = setup();
    await run(sat - 3000); add();
    generate.mockResolvedValueOnce(JSON.stringify({ items: [
      { ...sample, refs: [2] }, { ...sample, summary: message }, { ...sample, basis: '邮箱 a@b.c' },
      { ...sample, summary: '已有笔记的相同内容需要去重' }, { ...sample, extra: 'private raw material', project: 'wrong project' },
    ] }));
    options.covered = item => item.summary.startsWith('已有');
    await run(sat);
    const output = summaryDrafts(dir);
    expect(output).toHaveLength(1);
    expect(output[0]?.summary).toBe(sample.summary);
    expect(JSON.stringify(output)).not.toMatch(/private raw|wrong project|邮箱/);
  });

  it('recovers missed cutoffs, retries the failed weekly phase only and never promotes drafts', async () => {
    const { run, generate } = setup();
    await run(sat - 1000); add();
    generate.mockResolvedValueOnce(daily).mockRejectedValueOnce(new Error('private service details'));
    await expect(run(sun + 5)).rejects.toThrow('Private summary failed');
    expect(state()).toMatchObject({ through: sun, failed: { day: '2026-12-27', step: 'weekly', reason: 'model-request' } });
    expect(JSON.stringify(state())).not.toContain('private service');
    await run(sun + 1000); await run(sun + 5000);
    expect(generate.mock.calls.map(x => x[0])).toEqual([false, true, true]);
    expect(state()).toMatchObject({ through: sun, weeklyCount: 1 });
    expect(state().failed).toBeUndefined();
    const inbox = new LearnInbox(join(root, 'qqbot-learn-inbox'), app, () => owner);
    expect(() => inbox.list(privateChat)).toThrow('/learn');
    expect(() => inbox.list({ ...privateChat, scope: 'group' }, 8, true)).toThrow('/learn');
    expect(() => inbox.list({ ...privateChat, peerId: 'other' }, 8, true)).toThrow('/learn');
    const items = inbox.list(privateChat, 8, true);
    expect(inbox.page(privateChat, 8, true).status).toContain('周审 2026-12-27：建议 1 条');
    expect(items).toMatchObject([{ kind: 'weekly', proposal: 'add', evidence: { draftIds: [items[1]!.id] } }, { kind: 'archive-daily' }]);
    expect(new LearnInbox(join(root, 'qqbot-learn-inbox'), 'another', () => owner).list(privateChat, 8, true)).toEqual([]);
  });

  it('leaves the cursor intact on invalid responses or disposal, and resets after consent is withdrawn', async () => {
    const { run, options, generate } = setup();
    await run(sat - 1000); add();
    generate.mockResolvedValueOnce('invalid');
    await expect(run(sat)).rejects.toThrow('invalid-response');
    expect(state().through).toBe(sat - 1000);
    generate.mockImplementationOnce(async () => { options.active = () => false; return daily; });
    await run(sat); expect(summaryDrafts(dir)).toEqual([]);
    disableSummary(dir); options.active = () => true;
    add('不在授权时段', sat + 200, 'paused');
    await run(sat + 500); await run(sun);
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it('gives existing evidence priority and never duplicates a matched message', async () => {
    const { run, generate } = setup();
    await run(sat - 2000); add();
    queueDaily(dir, { category: 'preference', summary: sample.summary, basis: sample.basis, target: sample.target,
      evidence: { sessionId: 's', messageId: sourceId } }, sat - 100);
    collectDaily(dir, () => false, sat);
    await run(sat); await run(sun);
    expect(summaryDrafts(dir).map(x => x.kind)).toEqual(['weekly']);
    expect(generate.mock.calls[1]![2]).not.toContain(sourceId);
  });

  it('keeps daily extraction running if the weekly route is down and retries only its original week', async () => {
    const { run, generate } = setup();
    await run(sun - 2000); add(message, sun - 10);
    generate.mockResolvedValueOnce(daily).mockRejectedValueOnce(new Error('offline'));
    await expect(run(sun)).rejects.toThrow('model-request');
    add('另外一个新偏好', sun + 1, 'later');
    await run(sun + DAY);
    expect(generate.mock.calls.map(c => c[0])).toEqual([false, true, false, true]);
    expect(generate.mock.calls[3]![2]).not.toContain('另外一个新偏好');
    expect(state()).toMatchObject({ through: sun + DAY, weekEnding: '2026-12-27' });
  });

  it('reserves the daily five slots for existing local candidates and never merges different projects', async () => {
    const { run, generate } = setup();
    await run(sun - 1000); add(message, sun - 10);
    for (let i = 0; i < 5; i++) {
      queueDaily(dir, { category: 'correction', summary: '需要补充具体的回归样例' + i, project: 'project-' + i,
        target: '故障排查文档', basis: '有独立测试记录', evidence: { sessionId: 's', messageId: 'qq-' + i } }, sun - 40);
    }
    collectDaily(dir, () => false, sun);
    generate.mockResolvedValueOnce(JSON.stringify({ items: [{ ...sample, refs: [1, 2], proposal: 'add' }] }));
    await run(sun);
    expect(generate.mock.calls.map(c => c[0])).toEqual([true]);
    expect(summaryDrafts(dir)).toEqual([]);
  });

  it('does not fall back to a main model for daily extraction when the judge route is missing', async () => {
    vi.useFakeTimers(); vi.setSystemTime(sat - 1000);
    const config = ConfigSchema({ ownerOpenid: owner, appId: app, notes: { dailySummary: true, judge: { enabled: true } } } as never);
    const manager = { noteJudge: { generate: vi.fn() }, getEffectiveModel: vi.fn() };
    let stop!: () => void;
    const ctx = { get: () => ({ register: vi.fn() }), on: vi.fn(), effect: (fn: () => () => void) => { stop = fn(); } };
    wireLearnInbox(ctx as unknown as Context, manager as never, config, root, { warn: vi.fn() } as never);
    add(); await vi.advanceTimersByTimeAsync(1000);
    expect(manager.noteJudge.generate).not.toHaveBeenCalled();
    expect(state().failed.reason).toBe('missing-route');
    stop();
  });

  it('retries at 30 minutes and stops on disposal', async () => {
    vi.useFakeTimers(); vi.setSystemTime(sat + 1000);
    const invoke = vi.fn().mockRejectedValueOnce(new Error('network')).mockResolvedValue(undefined);
    const warn = vi.fn(); const stop = startDailyReview(invoke, warn);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(warn).toHaveBeenCalledTimes(1); expect(invoke).toHaveBeenCalledTimes(2);
    stop(); expect(invoke.mock.calls[0]![0].aborted).toBe(true); expect(vi.getTimerCount()).toBe(0);
  });

  const dailyModel = { provider: 'offline', model: 'digest', reasoningEffort: 'high' };
  const weeklyModel = { provider: 'review', model: 'editor', reasoningEffort: 'medium' };
  const inheritedDay = ['judge', 'fish', 'low'];
  const inheritedWeek = ['primary', 'main', undefined];
  const customDay = ['offline', 'digest', 'high'];
  const customWeek = ['review', 'editor', 'medium'];
  it.each([
    { enabled: false, selection: { dailySummaryModel: dailyModel }, expected: [] },
    { enabled: true, selection: {}, expected: [inheritedDay, inheritedWeek] },
    { enabled: true, selection: { dailySummaryModel: dailyModel }, expected: [customDay, inheritedWeek] },
    { enabled: true, selection: { weeklyReviewModel: weeklyModel }, expected: [inheritedDay, customWeek] },
    { enabled: true, selection: { dailySummaryModel: dailyModel, weeklyReviewModel: weeklyModel }, expected: [customDay, customWeek] },
    { enabled: true, selection: { dailySummaryModel: { provider: '', model: '' } }, expected: [inheritedDay, inheritedWeek] },
  ])('uses the selected review routes without altering the judge: $selection, opt-in=$enabled', async ({ enabled, selection, expected }) => {
    vi.useFakeTimers(); vi.setSystemTime(sun - 1000);
    const independent = 'dailySummaryModel' in selection && !!selection.dailySummaryModel?.model;
    const config = ConfigSchema({ ownerOpenid: owner, appId: app, notes: { enabled: true, dailySummary: enabled, ...selection, judge: { enabled: !independent } },
      replyDesire: { judge: { provider: 'judge', model: 'fish', reasoningEffort: 'low' } } } as never);
    const calls: GenerateOptions[] = [];
    const logger = { warn: vi.fn(), info: vi.fn() };
    const noteJudge = new NoteJudge({ async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      calls.push(options);
      const text = calls.length === 1 ? daily : weekly;
      yield { type: 'block-start', index: 0, blockType: 'text' } as StreamChunk;
      yield { type: 'text-delta', index: 0, text } as StreamChunk;
      yield { type: 'block-end', index: 0, block: { type: 'text', text } } as StreamChunk;
      yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk;
    } }, () => NOTE_JUDGE_DEFAULTS, logger as never);
    const manager = { noteJudge, notesStore: { search: () => [] }, getEffectiveModel: () => ({ provider: 'primary', model: 'main' }) };
    let stop!: () => void;
    const ctx = { get: () => ({ register: vi.fn() }), on: vi.fn(), effect: (fn: () => () => void) => { stop = fn(); } };
    wireLearnInbox(ctx as unknown as Context, manager as never, config, root, logger as never);
    add(message, sun - 50);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls.map(x => [x.provider, x.model, x.reasoningEffort])).toEqual(expected);
    expect(config.replyDesire.judge.model).toBe('fish');
    expect(summaryDrafts(dir)).toHaveLength(enabled ? 2 : 0);
    stop();
  });
});
