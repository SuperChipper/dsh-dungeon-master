import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { AdventureLibrary, validateAdventure } from './adventure.ts';
import { CampaignStore, addSummary, applyDamage, createCampaign, playerStatus, resourceTag, startInitiative, summarize, summarizeCombat, upsertCharacter } from './campaign.ts';
import { DndService, DndSnapshotGate } from '../plugins/dnd/dnd-service.ts';
import { DndCombatAgents } from '../plugins/dnd/combat-agent.ts';
import { agentUserTurnTag, dndStateText, isRuntimeContextEvent, promptEpoch } from '../session/session-manager.ts';
import type { DshAgent, SessionRecord } from '../session/index.ts';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'dnd-snapshot-'));
  const service = new DndService({ store: new CampaignStore(join(root, 'campaigns')), library: new AdventureLibrary(), mapDir: root });
  const key = 'qqbot:app:group:G1';
  service.start(key, 'sunken-bell', false);
  service.store.update(key, (c) => {
    upsertCharacter(c, { name: '卡厄斯', maxHp: 12 });
    upsertCharacter(c, { name: '巨鼠1', kind: 'monster', maxHp: 7, room: c.currentRoom });
  });
  return { service, key };
}

describe('团况快照', () => {
  it('扣血、推进回合只改快照，system prompt 一个字不变（否则后面的历史全部失去缓存）', () => {
    const { service, key } = setup();
    const sections = service.promptSections(key);
    const snapshot = service.stateSnapshot(key);

    service.store.update(key, (c) => {
      startInitiative(c, () => 10);
      applyDamage(c, '巨鼠1', 3);
    });

    expect(service.promptSections(key)).toEqual(sections);
    const after = service.stateSnapshot(key);
    expect(after).not.toBe(snapshot);
    expect(after).toContain('战斗第 1 轮');
  });

  it('局面没变时快照文字不变：宿主据此不追加新消息', () => {
    const { service, key } = setup();
    expect(service.stateSnapshot(key)).toBe(service.stateSnapshot(key));
  });

  it('快照放会变的团况，上次进度和守则留在 system prompt', () => {
    const { service, key } = setup();
    service.store.update(key, (c) => addSummary(c, '队伍在门口'));
    const system = service.promptSections(key).map((s) => s.text).join('\n');
    const snapshot = service.stateSnapshot(key);
    expect(system).toContain('上次进度：队伍在门口');
    expect(system).toContain('Current runtime context');
    expect(system).not.toContain('【团况 · DM 视角】\n');
    expect(snapshot).toContain('【团况 · DM 视角】');
    expect(snapshot).not.toContain('上次进度');
  });

  it('结团后快照为空：宿主会发一条作废旧快照的消息', () => {
    const { service, key } = setup();
    service.stop(key);
    expect(service.stateSnapshot(key)).toBe('');
  });
});

describe('system prompt 背景按 epoch 锁住', () => {
  const background = (service: DndService, key: string, epoch?: string) =>
    service.promptSections(key, epoch).find((s) => s.name === 'qqbot:dnd-background')?.text ?? '';

  it('存档不改 system prompt（模型刚写过，在对话里），压缩后 epoch 变了才换新', () => {
    const { service, key } = setup();
    service.store.update(key, (c) => addSummary(c, '第一版进度'));
    const first = service.promptSections(key, 's:0');
    service.store.update(key, (c) => addSummary(c, '第二版进度'));
    expect(service.promptSections(key, 's:0')).toEqual(first);
    expect(service.stateSnapshot(key)).not.toContain('第二版进度');
    expect(background(service, key, 's:1')).toContain('第二版进度');
  });

  it('开团时还没有存档：第一次存档也不让 system prompt 变', () => {
    const { service, key } = setup();
    const first = service.promptSections(key, 's:0');
    service.store.update(key, (c) => addSummary(c, '第一版进度'));
    expect(service.promptSections(key, 's:0')).toEqual(first);
  });

  it('换场景后 system prompt 不变，新规则写进快照', () => {
    const root = mkdtempSync(join(tmpdir(), 'dnd-snapshot-'));
    const service = new DndService({ store: new CampaignStore(join(root, 'campaigns')), library: new AdventureLibrary(), mapDir: root });
    const key = 'qqbot:app:group:G2';
    service.start(key, 'sunken-bell', false);
    const adventure = service.require(key).adventure;
    adventure.sites[0]!.features = '旧场景规则';
    const first = service.promptSections(key, 's:0');
    adventure.sites[0]!.features = '新场景规则';
    expect(service.promptSections(key, 's:0')).toEqual(first);
    expect(service.stateSnapshot(key)).toContain('新场景规则');
    expect(service.stateSnapshot(key)).not.toContain('旧场景规则');
    expect(background(service, key, 's:1')).toContain('新场景规则');
    expect(service.stateSnapshot(key)).not.toContain('新场景规则');
  });

  it('切到超长 dmGuide 新章后，stateSnapshot 仅注入精简预览避免每轮 runtime-context 膨胀', () => {
    const root = mkdtempSync(join(tmpdir(), 'dnd-snapshot-guide-'));
    const service = new DndService({ store: new CampaignStore(join(root, 'campaigns')), library: new AdventureLibrary(), mapDir: root });
    const key = 'qqbot:app:group:G3';
    service.start(key, 'sunken-bell', false);
    const adventure = service.require(key).adventure;
    service.promptSections(key, 's:0');
    const longGuide = '九神之墓核心总览：' + '规则细则。'.repeat(200);
    adventure.chapters[0]!.dmGuide = longGuide;
    const snap = service.stateSnapshot(key);
    expect(snap).toContain('本章要点（已切至');
    expect(snap).toContain('dnd_lookup kind="source"');
    expect(snap.length).toBeLessThan(longGuide.length);
  });

  it('重新开团不沿用上一次锁住的进度', () => {
    const { service, key } = setup();
    service.store.update(key, (c) => addSummary(c, '旧进度'));
    service.promptSections(key, 's:0');
    service.stop(key);
    service.start(key, 'sunken-bell', false);
    service.store.update(key, (c) => addSummary(c, '新进度'));
    expect(background(service, key, 's:0')).toContain('新进度');
  });
});

describe('promptEpoch', () => {
  const recordOf = (session: object) => ({ agent: { session } }) as unknown as SessionRecord;

  it('由会话和 contentGeneration 决定；宿主没暴露时按 0', () => {
    expect(promptEpoch(recordOf({ id: 's', surface: { contentGeneration: 3 } }))).toBe('s:3');
    expect(promptEpoch(recordOf({ id: 's' }))).toBe('s:0');
  });

  it('无轮次事件时按真实用户消息回退，区分未提供事件与空历史', () => {
    expect(agentUserTurnTag(recordOf({ id: 's' }))).toBeUndefined();
    expect(agentUserTurnTag(recordOf({ id: 's', events: [] }))).toBe('s:0#u0:0');
    const events = [
      { type: 'user/message', message: { source: { kind: 'user' } } },
      { type: 'user/message', seq: 42 },
      { type: 'user/message', data: { source: { kind: 'runtime-context' } } },
      { type: 'user/message', data: { message: { source: { kind: 'notes-recall' } } } },
    ];
    expect(agentUserTurnTag(recordOf({ id: 's', events, surface: { contentGeneration: 7 } }))).toBe('s:7#u2:42');
  });

  it('真实宿主事件流中 system/message replace 递增 contentGeneration 不改 epoch，仅 compaction 变更', () => {
    const events: Array<Record<string, unknown>> = [
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'step/start', data: { turn: 1, step: 1 } },
      { seq: 3, type: 'system/message', surfaceOp: 'append' },
    ];
    const surface = { contentGeneration: 1 };
    const rec = recordOf({ id: 's', events, surface });
    expect(promptEpoch(rec)).toBe('s:c0');

    // Step 1 写入 system/message replace 后宿主的 contentGeneration 递增，epoch 仍须保持不变（避免 Step 2 击穿缓存）
    events.push({ seq: 4, type: 'system/message', surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 } });
    surface.contentGeneration += 1;
    expect(promptEpoch(rec)).toBe('s:c0');

    // 真正压缩后 epoch 递增
    events.push({ seq: 5, type: 'compaction/summary' }, { seq: 6, type: 'compaction/end' });
    surface.contentGeneration += 1;
    expect(promptEpoch(rec)).toBe('s:c1');

    // 压缩后首步再次重写 system/message，Step 2 仍保持 s:c1
    events.push({ seq: 7, type: 'system/message', surfaceOp: { op: 'replace', startSeq: 4, endSeq: 4 } });
    surface.contentGeneration += 1;
    expect(promptEpoch(rec)).toBe('s:c1');
  });

  it('agentUserTurnTag 优先锚定 turn/start，同轮 Step 1（user/message 前）与 Step 2 标识一致', () => {
    const events: Array<Record<string, unknown>> = [
      { seq: 679, type: 'turn/start', data: { turn: 45 } },
      { seq: 681, type: 'step/start', data: { turn: 45, step: 1 } },
    ];
    const rec = recordOf({ id: 's', events, surface: { contentGeneration: 1 } });
    const step1BeforeUser = agentUserTurnTag(rec);
    events.push(
      { seq: 682, type: 'system/message', surfaceOp: { op: 'replace', startSeq: 31, endSeq: 31 } },
      { seq: 683, type: 'user/message', data: { source: { kind: 'user' } } },
      { seq: 684, type: 'user/message', data: { source: { kind: 'runtime-context' } } },
      { seq: 694, type: 'step/start', data: { turn: 45, step: 2 } },
    );
    const step2 = agentUserTurnTag(rec);
    expect(step2).toBe(step1BeforeUser);

    events.push({ seq: 702, type: 'turn/start', data: { turn: 46 } });
    expect(agentUserTurnTag(rec)).not.toBe(step2);
  });

  it('DndService 传入 latchFile 后跨重载复用同一 epoch 的背景锁', () => {
    const root = mkdtempSync(join(tmpdir(), 'dnd-latch-persist-'));
    const latchFile = join(root, 'prompt-latch.json');
    const store = new CampaignStore(join(root, 'campaigns'));
    const library = new AdventureLibrary();
    const key = 'group:persist';

    const s1 = new DndService({ store, library, mapDir: root, latchFile });
    s1.start(key, 'sunken-bell', false);
    s1.store.update(key, (c) => addSummary(c, '初始进度'));
    const before = s1.promptSections(key, 'sess:c1').find((s) => s.name === 'qqbot:dnd-background')!.text;
    expect(before).toContain('初始进度');

    // 写入新进度后模拟插件重启（重建 DndService）
    s1.store.update(key, (c) => addSummary(c, '重启前写入的新进度'));
    const s2 = new DndService({ store, library, mapDir: root, latchFile });
    const afterReload = s2.promptSections(key, 'sess:c1').find((s) => s.name === 'qqbot:dnd-background')!.text;
    expect(afterReload).toBe(before);

    // 压缩后 epoch 变为 sess:c2 时才刷新到新进度
    const afterCompact = s2.promptSections(key, 'sess:c2').find((s) => s.name === 'qqbot:dnd-background')!.text;
    expect(afterCompact).toContain('重启前写入的新进度');
  });
});

describe('dndStateText', () => {
  const agent = {} as DshAgent;
  const record = { sessionKey: 'k' } as SessionRecord;

  it('按 agent 找到会话取快照', () => {
    const dnd = { stateSnapshot: vi.fn(() => '团况') };
    expect(dndStateText(agent, () => record, dnd, logger as never)).toBe('团况');
    expect(dnd.stateSnapshot).toHaveBeenCalledWith('k');
  });

  it('一次团况判断只取一次事件快照，下一次判断可见新压缩与轮次', () => {
    const snapshotEvents = vi.fn()
      .mockReturnValueOnce([{ type: 'turn/start', seq: 4, data: { turn: 'first' } }])
      .mockReturnValue([{ type: 'turn/start' }, { type: 'compaction/summary' }, { type: 'turn/start' }]);
    const current = { sessionKey: 'k', agent: { session: { id: 's', snapshotEvents } } } as unknown as SessionRecord;
    const gate = new DndSnapshotGate();
    const resolve = vi.spyOn(gate, 'resolve');
    const dnd = { stateSnapshot: () => '团况' };
    const read = () => dndStateText(current.agent, () => current, dnd, logger, undefined, { gate });
    read();
    expect(snapshotEvents).toHaveBeenCalledOnce();
    expect(resolve).toHaveBeenLastCalledWith(expect.objectContaining({ epoch: 's:c0', turnTag: 's:c0#t1:first@4' }));
    read();
    expect(snapshotEvents).toHaveBeenCalledTimes(2);
    expect(resolve).toHaveBeenLastCalledWith(expect.objectContaining({ epoch: 's:c1', turnTag: 's:c1#t2:2@2' }));
  });

  it('没有 agent、不是 QQ 会话（如子 agent）、没启用跑团都返回空串', () => {
    const dnd = { stateSnapshot: vi.fn(() => '团况') };
    expect(dndStateText(undefined, () => record, dnd, logger as never)).toBe('');
    expect(dndStateText(agent, () => undefined, dnd, logger as never)).toBe('');
    expect(dndStateText(agent, () => record, undefined, logger as never)).toBe('');
    expect(dnd.stateSnapshot).not.toHaveBeenCalled();
  });

  it('读团档出错不影响这次请求', () => {
    const dnd = { stateSnapshot: () => { throw new Error('坏档'); } };
    expect(dndStateText(agent, () => record, dnd, logger as never)).toBe('');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('坏档'));
  });
});

describe('isRuntimeContextEvent', () => {
  it('认得宿主事件形态（source 在 data 上）和 message 形态', () => {
    expect(isRuntimeContextEvent({ type: 'user/message', data: { source: { kind: 'runtime-context' } } })).toBe(true);
    expect(isRuntimeContextEvent({ type: 'user/message', message: { source: { kind: 'runtime-context' } } })).toBe(true);
  });

  it('玩家消息不算', () => {
    expect(isRuntimeContextEvent({ type: 'user/message', data: { source: { kind: 'user' } } })).toBe(false);
    expect(isRuntimeContextEvent({ type: 'user/message', message: { content: [] } })).toBe(false);
  });
});

describe('DndSnapshotGate：同轮锁死 + 跨轮首步穿透 + 压缩/撤销同轮例外', () => {
  it('同一轮对话连续多次动作/换房/开结战均锁定不重发；压缩与撤销同轮例外；跨到下一轮第一步立即穿透同步最终态', () => {
    const { service, key } = setup();
    service.store.update(key, (c) => { startInitiative(c, () => 10); });

    const events: Array<Record<string, unknown>> = [];
    const surface = { contentGeneration: 0 };
    const agent = { session: { id: 'sess-1', events, surface } } as unknown as DshAgent;
    const record = { sessionKey: key, agent } as unknown as SessionRecord;
    const gate = new DndSnapshotGate();
    const evalState = () => dndStateText(agent, () => record, service, logger as never, undefined, { gate, intervalTurns: 4 });

    const pushUserTurn = (seq: number) => {
      events.push({ seq, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: `第${seq}句` }] } });
    };

    const toolMutate = (fn: (c: Parameters<typeof service.store.update>[1] extends (c: infer C) => unknown ? C : never) => void) => {
      service.store.update(key, fn);
      service.recordAgentToolSync(key);
    };

    // 第 1 轮用户发言（Step 0）：首次注入完整团况
    pushUserTurn(1);
    const snap0 = evalState();
    expect(snap0).toContain('战斗第 1 轮');

    // 第 1 轮内连续 4 次工具调用（如 move + 3 连击扣血），哪怕中间宿主写过 runtime-context 事件，返回值恒定 === snap0（0 次重发）
    events.push({ seq: 2, type: 'user/message', data: { source: { kind: 'runtime-context' } } });
    for (let hit = 1; hit <= 4; hit++) {
      toolMutate((c) => applyDamage(c, '巨鼠1', 1));
      expect(evalState()).toBe(snap0);
    }

    // 第 2、3、4 轮用户对话（距上次同步 1、2、3 轮 < 4）：Agent 自身工具产生的扣血继续节流，不重刷整份团况
    for (let u = 2; u <= 4; u++) {
      pushUserTurn(u * 10);
      toolMutate((c) => applyDamage(c, '卡厄斯', 1));
      expect(evalState()).toBe(snap0);
    }

    // 第 5 轮用户对话（距上次同步满 4 轮）：自动同步最新团况！
    pushUserTurn(50);
    const snap5 = evalState();
    expect(snap5).not.toBe(snap0);
    expect(snap5).toContain('卡厄斯 9/12');

    // 关键边界 1：下一轮刚过 1 轮，但执行了 dnd_undo（forceNextSnapshot）→ 同轮立即穿透节流！
    pushUserTurn(60);
    toolMutate((c) => applyDamage(c, '卡厄斯', 2));
    service.forceNextSnapshot(key);
    const snapUndo = evalState();
    expect(snapUndo).not.toBe(snap5);
    expect(snapUndo).toContain('卡厄斯 7/12');

    // 关键边界 2：同轮中途连续切换房间 / 结战 / 暂离变化 → 同轮严格锁死，返回值保持 === snapUndo（0 次重发）
    toolMutate((c) => { c.currentRoom = 'nave'; });
    expect(evalState()).toBe(snapUndo);
    toolMutate((c) => {
      c.initiative = undefined;
      c.characters[0]!.absent = true;
    });
    expect(evalState()).toBe(snapUndo);

    // 跨到下一轮用户对话开头（仅隔 1 轮 < 4）：由于 lastStructKey 仍停留在本轮初，首步立刻穿透节流并同步最终稳定团况！
    pushUserTurn(70);
    const snapRoom = evalState();
    expect(snapRoom).not.toBe(snapUndo);
    expect(snapRoom).toContain('暂离');
    expect(snapRoom).not.toContain('战斗第');

    // 关键边界 3：常规节流期内触发上下文压缩（contentGeneration 递增）→ 立即刷新！
    pushUserTurn(75);
    toolMutate((c) => applyDamage(c, '卡厄斯', 1));
    expect(evalState()).toBe(snapRoom); // 压缩前仅隔 1 轮仍在节流期内
    surface.contentGeneration += 1;
    const snapCompacted = evalState();
    expect(snapCompacted).not.toBe(snapRoom);
    expect(snapCompacted).toContain('7→6/12');

    // 关键边界 4：工具外改档（未走 dnd_* mutate，如斜杠命令/后台修改）→ 下一轮用户消息立即穿透节流！
    pushUserTurn(80);
    service.store.update(key, (c) => applyDamage(c, '卡厄斯', 1));
    const snapExternal = evalState();
    expect(snapExternal).not.toBe(snapCompacted);
    expect(snapExternal).toContain('6→5/12');

    // 关键边界 5：停团后立即返回空串作废旧快照
    service.stop(key);
    expect(evalState()).toBe('');
  });

  it('DndSnapshotGate 严格执行同轮锁死（仅 epoch 压缩 / forceSeq 撤销例外）与跨轮首步穿透', () => {
    const gate = new DndSnapshotGate();
    const agentKey = {};

    // 第 u1 轮初始注入
    expect(gate.resolve({
      agentKey,
      fresh: 'S1-roomA',
      turnTag: 'u1',
      epoch: 'e0',
      structKey: 'roomA|explore',
      forceSeq: 0,
      intervalTurns: 4,
    })).toBe('S1-roomA');

    // 同轮 u1 连续切换房间与开战（structKey 连续变化）→ 一律锁死返回 S1-roomA
    expect(gate.resolve({
      agentKey,
      fresh: 'S2-roomB',
      turnTag: 'u1',
      epoch: 'e0',
      structKey: 'roomB|explore',
      forceSeq: 0,
      intervalTurns: 4,
    })).toBe('S1-roomA');

    expect(gate.resolve({
      agentKey,
      fresh: 'S3-roomC-combat',
      turnTag: 'u1',
      epoch: 'e0',
      structKey: 'roomC|combat',
      forceSeq: 0,
      intervalTurns: 4,
    })).toBe('S1-roomA');

    // 跨到下一轮 u2 开头（仅隔 1 轮 < 4）：命中上轮遗留的 structKey 差异，首步直接穿透输出最终稳定态 S3-roomC-combat
    expect(gate.resolve({
      agentKey,
      fresh: 'S3-roomC-combat',
      turnTag: 'u2',
      epoch: 'e0',
      structKey: 'roomC|combat',
      forceSeq: 0,
      intervalTurns: 4,
    })).toBe('S3-roomC-combat');

    // 下一轮 u3（距上次 1 轮 < 4）：无结构边界变化，常规节流返回 S3-roomC-combat
    expect(gate.resolve({
      agentKey,
      fresh: 'S4-hp-down',
      turnTag: 'u3',
      epoch: 'e0',
      structKey: 'roomC|combat',
      forceSeq: 0,
      intervalTurns: 4,
    })).toBe('S3-roomC-combat');

    // 同轮 u3 发生上下文压缩（epoch: e0 -> e1）→ 例外立即穿透
    expect(gate.resolve({
      agentKey,
      fresh: 'S5-compacted',
      turnTag: 'u3',
      epoch: 'e1',
      structKey: 'roomC|combat',
      forceSeq: 0,
      intervalTurns: 4,
    })).toBe('S5-compacted');

    // 仍处同轮 u3：压缩后再次换房 → 重新被同轮锁死在 S5-compacted
    expect(gate.resolve({
      agentKey,
      fresh: 'S6-roomD',
      turnTag: 'u3',
      epoch: 'e1',
      structKey: 'roomD|combat',
      forceSeq: 0,
      intervalTurns: 4,
    })).toBe('S5-compacted');

    // 仍处同轮 u3：触发 dnd_undo（forceSeq: 0 -> 1）→ 例外立即穿透并同步当前 structKey
    expect(gate.resolve({
      agentKey,
      fresh: 'S7-undone',
      turnTag: 'u3',
      epoch: 'e1',
      structKey: 'roomD|combat',
      forceSeq: 1,
      intervalTurns: 4,
    })).toBe('S7-undone');

    // 后续 u4~u6 在 roomD|combat 下按 4 轮节流锁定 S7-undone，满 4 轮（u7）自动刷新为 S8-settled
    for (const turnTag of ['u4', 'u5', 'u6']) {
      expect(gate.resolve({
        agentKey,
        fresh: 'S8-settled',
        turnTag,
        epoch: 'e1',
        structKey: 'roomD|combat',
        forceSeq: 1,
        intervalTurns: 4,
      })).toBe('S7-undone');
    }
    expect(gate.resolve({
      agentKey,
      fresh: 'S8-settled',
      turnTag: 'u7',
      epoch: 'e1',
      structKey: 'roomD|combat',
      forceSeq: 1,
      intervalTurns: 4,
    })).toBe('S8-settled');
  });

  it('专用战斗子代理 decorateTurnText 同样按轮数节流，首轮注入、间隔轮次跳过、满轮或外部改档/撤销立即同步', async () => {
    const { service, key } = setup();
    service.store.update(key, (c) => { startInitiative(c, () => 10); });

    const mainAgent = {
      id: 'main',
      status: 'idle',
      session: { id: 'main', header: { cwd: process.cwd() }, events: [] },
      followup: vi.fn(),
      cancel: vi.fn(),
      whenIdle: async () => {},
    } as unknown as DshAgent;
    const main = {
      sessionKey: key,
      sessionId: 'main',
      agent: mainAgent,
      handle: { agent: mainAgent, dispose: async () => {} },
      scope: 'group',
      peerId: 'G1',
      senderId: 'U1',
      lastActivity: Date.now(),
      replyTarget: { scope: 'group', targetId: 'G1', msgId: 'M1' },
    } as unknown as SessionRecord;

    const agents = {
      create: vi.fn(async (opts: { sessionId?: string; setup?: (s: unknown) => void }) => {
        await opts.setup?.({
          get: (n: string) => (n === 'tools' ? { restrict: () => {}, guard: () => {} } : { section: () => {}, suppressRuntimeContext: () => {} }),
        });
        const a = { ...mainAgent, id: opts.sessionId ?? 'child', session: { id: 'child', events: [] } } as unknown as DshAgent;
        return { agent: a, dispose: async () => {} };
      }),
    };
    const router = new DndCombatAgents(
      agents as never,
      service,
      () => ({ enabled: true, provider: 'p', model: 'm', reasoningEffort: '', contextChars: 4000, persona: 'default' }),
      () => {},
      logger as never,
      undefined,
      undefined,
      () => 3, // 每 3 轮同步一次
    );
    const child = await router.select(main);

    // 第 1 轮：注入完整精简快照
    const t1 = router.decorateTurnText(child, '我砍第一刀');
    expect(t1).toContain(DndService.TURN_SNAPSHOT_HEADER);

    // 第 2、3 轮（距上次 1、2 轮 < 3）：子代理自身调用 dnd_* 工具产生的扣血不重复前置整份快照
    service.store.update(key, (c) => applyDamage(c, '巨鼠1', 2));
    service.recordAgentToolSync(key);
    expect(router.decorateTurnText(child, '我砍第二刀')).toBe('我砍第二刀');
    service.store.update(key, (c) => applyDamage(c, '巨鼠1', 1));
    service.recordAgentToolSync(key);
    expect(router.decorateTurnText(child, '结束回合')).toBe('结束回合');

    // 第 4 轮（满 3 轮间隔）：重新同步最新快照
    const t4 = router.decorateTurnText(child, '下一轮行动');
    expect(t4).toContain(DndService.TURN_SNAPSHOT_HEADER);

    // 紧接着下一轮若触发 dnd_undo（forceNextSnapshot）或外部改档，不等满 3 轮立即同步
    service.store.update(key, (c) => applyDamage(c, '卡厄斯', 3));
    service.forceNextSnapshot(key);
    const tForced = router.decorateTurnText(child, '重来');
    expect(tForced).toContain(DndService.TURN_SNAPSHOT_HEADER);
    expect(tForced).toContain('9/12');
    await router.dispose();
  });
});

describe('P0 团况注入瘦身：resourceTag 模式分化与 flags 按章节分流', () => {
  it('resourceTag 过滤 0/0 与修复数字后缀粘连；DM 快照仅列已消耗项，玩家视角保留全量', () => {
    const { service, key } = setup();
    const adv = service.require(key).adventure;
    service.store.update(key, (c) => {
      const pc = c.characters.find((x) => x.name === '卡厄斯')!;
      pc.hitDie = 'd10';
      pc.resources = {
        '1环法术位': { current: 4, max: 4, reset: 'long' },
        圣疗池: { current: 15, max: 30, reset: 'long' },
        旧废弃槽: { current: 0, max: 0, reset: 'long' },
        生命骰: { current: 5, max: 5, reset: 'long' },
        '生命骰 d10': { current: 4, max: 5, reset: 'long' },
      };
    });

    // 非战斗探索：DM 快照只展示有消耗项（含消耗的生命骰，带正确空格），隐藏全满与 0/0
    const exploreSnap = summarize(service.store.load(key)!, adv);
    expect(exploreSnap).toContain('圣疗池15/30');
    expect(exploreSnap).toContain('生命骰 d10 4/5');
    expect(exploreSnap).not.toContain('1环法术位');
    expect(exploreSnap).not.toContain('旧废弃槽');
    expect(exploreSnap).not.toContain('生命骰5/5');
    expect(exploreSnap).not.toContain('生命骰 d104/5');

    // 玩家状态（默认 resourceTag）保留完整非 0 资源与去重后的带空格生命骰，过滤 0/0
    const pStatus = playerStatus(service.store.load(key)!, adv);
    expect(pStatus).toContain('1环法术位4/4');
    expect(pStatus).toContain('圣疗池15/30');
    expect(pStatus).toContain('生命骰 d10 4/5');
    expect(pStatus).not.toContain('旧废弃槽');
    expect(pStatus).not.toContain('生命骰5/5');

    // 进入战斗：DM 团况与战斗精简快照均去掉生命骰和冗余反应1/1，只保留已消耗的战斗资源
    service.store.update(key, (c) => startInitiative(c, () => 10));
    const combatMainSnap = summarize(service.store.load(key)!, adv);
    const combatChildSnap = summarizeCombat(service.store.load(key)!, adv);
    for (const snap of [combatMainSnap, combatChildSnap]) {
      expect(snap).toContain('圣疗池15/30');
      expect(snap).not.toContain('1环法术位');
      expect(snap).not.toContain('生命骰');
      expect(snap).not.toContain('反应1/1');
      expect(snap).not.toContain('旧废弃槽');
    }

    // 单查角色 brief / 默认 resourceTag 在战斗中依然带反应与带空格生命骰
    const defaultTag = resourceTag(service.store.load(key)!.characters.find((x) => x.name === '卡厄斯')!, service.store.load(key)!);
    expect(defaultTag).toContain('1环法术位4/4');
    expect(defaultTag).toContain('生命骰 d10 4/5');
    expect(defaultTag).toContain('反应1/1');
    expect(defaultTag).not.toContain('旧废弃槽');
  });

  it('多章节模组 flags 按章节分流：动态快照只保留本章、跨章引用及全局项，完整历史锁进背景', () => {
    const adv = validateAdventure({
      id: 'multi-ch-flags',
      name: '双章地城',
      start: 'ch1-hall',
      truth: ['测试真相'],
      chapters: [
        { id: 'ch1', name: '第一章', mode: 'dungeon', goal: '离开前厅', dmGuide: '' },
        { id: 'ch2', name: '第二章', mode: 'dungeon', goal: '打开密室', dmGuide: '' },
      ],
      flags: [
        { id: 'ch1-only', label: '第一章老进展' },
        { id: 'ch1-used-in-ch2', label: '第一章拿到的跨章钥匙' },
        { id: 'ch2-puzzle', label: '第二章解开了石碑' },
        { id: 'global-flag', label: '全局世界进展' },
      ],
      sites: [
        {
          id: 'site1', name: '前厅', chapter: 'ch1', entry: 'ch1-hall',
          rooms: [{
            id: 'ch1-hall', name: '前厅', x: 0, y: 0, w: 1, h: 1, playerView: 'p', dmNotes: 'd', exits: [],
            triggers: [
              { id: 't1', when: 'w1', then: 'ok', set: ['ch1-only'] },
              { id: 't2', when: 'w2', then: 'ok', set: ['ch1-used-in-ch2'] },
            ],
          }],
        },
        {
          id: 'site2', name: '密室', chapter: 'ch2', entry: 'ch2-vault',
          rooms: [{
            id: 'ch2-vault', name: '密室', x: 0, y: 0, w: 1, h: 1, playerView: 'p', dmNotes: 'd', exits: [],
            variants: [{ when: 'ch1-used-in-ch2', playerView: '锁孔匹配' }],
            triggers: [{ id: 't3', when: 'w3', then: 'ok', set: ['ch2-puzzle'] }],
          }],
        },
      ],
    });
    const c = createCampaign('k', adv);
    c.chapter = 'ch2';
    c.currentRoom = 'ch2-vault';
    c.flags = ['ch1-only', 'ch1-used-in-ch2', 'ch2-puzzle', 'global-flag'];

    const snap = summarize(c, adv);
    expect(snap).toContain('剧情进展（本章；前章 1 项见背景/账本）');
    expect(snap).toContain('第一章拿到的跨章钥匙');
    expect(snap).toContain('第二章解开了石碑');
    expect(snap).toContain('全局世界进展');
    expect(snap).not.toContain('第一章老进展');

    // 验证全量历史进入按 epoch 锁住的 dnd-background
    const root = mkdtempSync(join(tmpdir(), 'dnd-flags-bg-'));
    const store = new CampaignStore(join(root, 'campaigns'));
    const library = { get: () => adv, list: () => [adv] } as unknown as AdventureLibrary;
    const svc = new DndService({ store, library, mapDir: root });
    store.save(c);
    const bg = svc.promptSections('k', 's:0').find((s) => s.name === 'qqbot:dnd-background')!.text;
    expect(bg).toContain('剧情进展：第一章老进展、第一章拿到的跨章钥匙、第二章解开了石碑、全局世界进展');
  });

  it('P1 主 DM 同房间长 DM 笔记去重：常规刷新省略原文，换房、变体变化、压缩与撤销立即恢复完整笔记', () => {
    const { service, key } = setup();
    const adv = service.require(key).adventure;
    const room = adv.sites[0]!.rooms.find((r) => r.id === service.require(key).campaign.currentRoom)!;
    const longNotesV1 = '本房间隐藏的古钟机关细则：' + '拉动北侧铁链会触发感知 DC 15 暗格并唤醒地下守卫。'.repeat(6);
    const longNotesV2 = '古钟已被撬开后的新机关细则：' + '暗格内的青铜钥匙已露出来，但北门仍挂着警戒警铃。'.repeat(6);
    room.dmNotes = longNotesV1;
    service.store.update(key, (c) => { c.begun = true; });

    const events: Array<Record<string, unknown>> = [];
    const surface = { contentGeneration: 0 };
    const agent = { session: { id: 'sess-notes', events, surface } } as unknown as DshAgent;
    const record = { sessionKey: key, agent } as unknown as SessionRecord;
    const gate = new DndSnapshotGate();
    const evalState = () => dndStateText(agent, () => record, service, logger as never, undefined, { gate, intervalTurns: 2 });
    const pushTurn = (seq: number) => {
      events.push({ seq, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: `第${seq}轮` }] } });
    };

    // 第 1 轮：首次进入房间，必须注入完整长 DM 笔记
    pushTurn(1);
    const s1 = evalState();
    expect(s1).toContain(longNotesV1);

    // 第 2 轮（间隔 < 2）：节流锁定返回上次快照
    pushTurn(2);
    service.store.update(key, (c) => applyDamage(c, '卡厄斯', 1));
    service.recordAgentToolSync(key);
    expect(evalState()).toBe(s1);

    // 第 3 轮（满 2 轮触发常规刷新）：同房间同笔记，省略长笔记原文改用简短索引
    pushTurn(3);
    const s3 = evalState();
    expect(s3).not.toBe(s1);
    expect(s3).toContain('卡厄斯 11/12');
    expect(s3).toContain('本房间 DM 笔记：同前未变化（重查调 dnd_lookup room）');
    expect(s3).not.toContain(longNotesV1);

    // 第 4-5 轮（局面未变化）：返回 s3 自身，宿主 diff 零重发
    pushTurn(4);
    expect(evalState()).toBe(s3);
    pushTurn(5);
    expect(evalState()).toBe(s3);

    // 第 6 轮：房间变体导致 dmNotes 变化 → 立即恢复注入完整新版笔记
    room.dmNotes = longNotesV2;
    pushTurn(6);
    const s6 = evalState();
    expect(s6).toContain(longNotesV2);
    expect(s6).not.toContain('同前未变化');

    // 第 7 轮（距上次刷新仅 1 轮）：节流锁定；第 8 轮（满 2 轮）：再次同房常规刷新 → 省略新版长笔记
    pushTurn(7);
    service.store.update(key, (c) => applyDamage(c, '卡厄斯', 1));
    service.recordAgentToolSync(key);
    expect(evalState()).toBe(s6);
    pushTurn(8);
    const s8 = evalState();
    expect(s8).toContain('卡厄斯 10/12');
    expect(s8).toContain('同前未变化');
    expect(s8).not.toContain(longNotesV2);

    // 发生上下文压缩（epoch 变化）→ 立即重发完整笔记
    surface.contentGeneration += 1;
    const sCompact = evalState();
    expect(sCompact).toContain(longNotesV2);

    // 再触发一次常规省略，然后执行 dnd_undo（forceNextSnapshot）→ 立即重发完整笔记
    pushTurn(9);
    service.store.update(key, (c) => applyDamage(c, '卡厄斯', 1));
    service.recordAgentToolSync(key);
    expect(evalState()).toBe(sCompact);
    pushTurn(10);
    expect(evalState()).toContain('同前未变化');
    service.forceNextSnapshot(key);
    expect(evalState()).toContain(longNotesV2);
  });
});
