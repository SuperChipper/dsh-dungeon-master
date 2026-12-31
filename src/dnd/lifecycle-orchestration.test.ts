import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DND_COMBAT_AGENT_DEFAULTS } from '../config.ts';
import { ContextLockManager } from '../features/compact-policy.ts';
import { createSessionManagerHarness } from '../../tests/session-manager-harness.ts';
import type { DshAgent, SessionRecord } from '../session/types.ts';
import { AdventureLibrary } from './adventure.ts';
import { CampaignStore, startInitiative, upsertCharacter } from './campaign.ts';
import { DndCombatAgents } from '../plugins/dnd/combat-agent.ts';
import { DndService } from '../plugins/dnd/dnd-service.ts';
import { registerDndTools } from '../plugins/dnd/dnd-tools.ts';
import { DndTurnButtons } from '../plugins/dnd/turn-buttons.ts';

interface ControllableAgent {
  agent: DshAgent;
  setRunning(): () => void;
  dispose: ReturnType<typeof vi.fn<() => Promise<void>>>;
}

function makeControllableAgent(id: string, cwd: string): ControllableAgent {
  let idlePromise: Promise<void> = Promise.resolve();
  let resolveIdle: (() => void) | undefined;
  const dispose = vi.fn(async () => {});
  const agent = {
    id,
    status: 'idle',
    ctx: { get: vi.fn() },
    session: { id, header: { cwd }, events: [] },
    followup: vi.fn(),
    cancel: vi.fn(),
    whenIdle: vi.fn(() => idlePromise),
  } as unknown as DshAgent;

  const setRunning = (): (() => void) => {
    (agent as { status: string }).status = 'running';
    let finished = false;
    idlePromise = new Promise<void>((resolve) => {
      resolveIdle = () => {
        if (finished) return;
        finished = true;
        (agent as { status: string }).status = 'idle';
        idlePromise = Promise.resolve();
        resolve();
      };
    });
    return () => resolveIdle?.();
  };

  return { agent, setRunning, dispose };
}

function createSecondAdventureDir(root: string): string {
  const advRoot = join(root, 'adventures');
  const modDir = join(advRoot, 'second-mod');
  mkdirSync(modDir, { recursive: true });
  writeFileSync(join(modDir, 'adventure.json'), JSON.stringify({
    id: 'second-mod',
    name: '第二模组',
    truth: ['秘密'],
    hook: '踏入第二模组',
    start: 'r1',
    chapters: [{ id: 'ch1', name: '第一章', mode: 'dungeon', goal: '探索' }],
    sites: [{
      id: 's1',
      name: '地穴',
      chapter: 'ch1',
      entry: 'r1',
      rooms: [{ id: 'r1', name: '入口', x: 0, y: 0, w: 2, h: 2, playerView: '入口', dmNotes: '', exits: [] }],
    }],
    npcs: [],
    leads: [],
    quests: [],
    flags: [],
  }));
  return advRoot;
}

function createHarness(options?: { withSecondAdventure?: boolean }) {
  const root = mkdtempSync(join(tmpdir(), 'dnd-orch-'));
  const advDir = options?.withSecondAdventure ? createSecondAdventureDir(root) : undefined;
  const library = new AdventureLibrary(advDir !== undefined ? { adventures: advDir } : undefined);
  const service = new DndService({
    store: new CampaignStore(join(root, 'campaigns')),
    library,
    mapDir: root,
  });
  const key = 'qqbot:app:group:G1';
  const mainCtrl = makeControllableAgent('main-1', root);
  const main: SessionRecord = {
    sessionKey: key,
    sessionId: 'main-1',
    agent: mainCtrl.agent,
    handle: { agent: mainCtrl.agent, dispose: mainCtrl.dispose },
    replyTarget: { scope: 'group', targetId: 'G1', msgId: 'M0' },
    scope: 'group',
    peerId: 'G1',
    senderId: 'U1',
    lastActivity: Date.now(),
  };

  const childCtrls: ControllableAgent[] = [];
  const agentsRegistry = {
    create: vi.fn(async ({ setup }: { setup?: (scope: unknown) => void }) => {
      const ctrl = makeControllableAgent(`child-${childCtrls.length + 1}`, root);
      childCtrls.push(ctrl);
      const fakeScope = {
        get: (n: string) => (n === 'tools'
          ? { restrict: vi.fn(() => vi.fn()), guard: vi.fn() }
          : { section: vi.fn(), suppressRuntimeContext: vi.fn() }),
      };
      setup?.(fakeScope);
      return { agent: ctrl.agent, dispose: ctrl.dispose };
    }),
    resume: vi.fn(),
    get: vi.fn((sid: string) => (sid === 'main-1' ? mainCtrl.agent : undefined)),
  };

  const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
  const syncTools = vi.fn();
  const combatAgents = new DndCombatAgents(
    agentsRegistry as never,
    service,
    () => ({ ...DND_COMBAT_AGENT_DEFAULTS, enabled: true, provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }),
    syncTools,
    logger,
    join(root, 'combat-runs'),
  );

  const sessions = new Map([[key, main]]);
  const contextLocks = new ContextLockManager();
  const sender = { sendMarkdown: vi.fn(async () => {}) };
  const manager = createSessionManagerHarness({
    sessions,
    agents: agentsRegistry,
    contextLocks,
    dndService: service,
    combatAgents,
    dndToolScope: { sync: syncTools },
    personaTransitions: new Map(),
    dndTransitions: new Map(),
    dndEndPreparing: new Map(),
    recoveredDndKeys: new Set(),
    personaStore: undefined,
    config: { appId: 'app' },
    logger,
    sessionKey: (s: string, p: string) => `qqbot:app:${s}:${p}`,
    sessionIdFor: () => 'main-1',
  });
  const dndButtons = new DndTurnButtons(service, manager, sender, logger);
  manager.dndButtons = dndButtons;
  service.onStateChange = (k) => manager.syncDndTools(k);

  return {
    root,
    key,
    service,
    main,
    mainCtrl,
    childCtrls,
    combatAgents,
    dndButtons,
    sender,
    manager,
    sessions,
    contextLocks,
    logger,
    syncTools,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('D&D 生命周期统一编排与并发互斥', () => {
  it('/dnd end 主动中止运行中的战斗子代理并等待 idle 收敛后再 dispose 与落盘，同时中止运行中的主 DM 回合', async () => {
    const h = createHarness();
    h.service.start(h.key, 'sunken-bell', false);
    h.service.store.update(h.key, (c) => {
      upsertCharacter(c, { name: '甲', playerId: 'U1', maxHp: 20 });
      upsertCharacter(c, { name: '狼', kind: 'monster', maxHp: 12, room: c.currentRoom });
      startInitiative(c, () => 10);
    });

    await h.combatAgents.select(h.main);
    const childCtrl = h.childCtrls[0]!;
    const finishChild = childCtrl.setRunning();
    const order: string[] = [];

    vi.mocked(childCtrl.agent.cancel).mockImplementation(() => {
      order.push('child.cancel');
      setTimeout(() => {
        order.push('child.idle');
        finishChild();
      }, 20);
    });
    childCtrl.dispose.mockImplementation(async () => {
      order.push('child.dispose');
    });

    const finishMainRunning = h.mainCtrl.setRunning();
    vi.mocked(h.mainCtrl.agent.cancel).mockImplementation(() => {
      order.push('main.cancel');
      setTimeout(() => {
        order.push('main.idle');
        finishMainRunning();
      }, 15);
    });
    vi.mocked(h.mainCtrl.agent.followup).mockImplementation(() => {
      order.push('main.followup');
    });

    const resetSpy = vi.spyOn(h.dndButtons, 'resetSession');
    const target = { scope: 'group' as const, targetId: 'G1', msgId: 'M-END' };
    const outcome = await h.manager.endDndSession({
      scope: 'group',
      peerId: 'G1',
      senderId: 'U1',
      target,
      cancelWaitMs: 500,
    });

    expect(outcome).toEqual({ status: 'handed_off' });
    expect(order).toEqual([
      'child.cancel',
      'child.idle',
      'child.dispose',
      'main.cancel',
      'main.idle',
      'main.followup',
    ]);
    expect(resetSpy).toHaveBeenCalledWith(h.key);
    expect(h.service.store.load(h.key)!.active).toBe(false);
    expect(h.combatAgents.current(h.key)).toBeUndefined();
  });

  it('/dnd start 与 /dnd switch 撞上 dndEndPreparing 或主 Agent 运行回合：收敛后顺延执行，超时返回明确忙碌提示', async () => {
    const h = createHarness();
    // 先产生一个归档用于 switch 测试
    h.service.start(h.key, 'sunken-bell', false);
    h.service.store.update(h.key, (c) => {
      upsertCharacter(c, { name: '恩佐', playerId: 'U1', maxHp: 30 });
    });
    h.service.start(h.key, 'sunken-bell', true, { keepParty: false });

    // 让 main DM 在 end 唤醒的备团回合里保持 running
    let finishPrepTurn!: () => void;
    vi.mocked(h.mainCtrl.agent.followup).mockImplementation(() => {
      finishPrepTurn = h.mainCtrl.setRunning();
    });

    const target = { scope: 'group' as const, targetId: 'G1', msgId: 'M-END' };
    expect(await h.manager.endDndSession({ scope: 'group', peerId: 'G1', senderId: 'U1', target })).toEqual({ status: 'handed_off' });
    expect(h.service.lifecyclePhase(h.key)).toBe('preparing');

    // 1. 备团期间重入 /dnd end 返回明确忙碌提示
    const dupEnd = await h.manager.endDndSession({ scope: 'group', peerId: 'G1', senderId: 'U1', target });
    expect(dupEnd.status).toBe('busy');
    expect(dupEnd.status === 'busy' && dupEnd.message).toContain('备团');

    // 2. 备团期间 /dnd start 与 /dnd switch 超时（waitMs=30）均返回忙碌提示，且绝不撕毁备团
    const startBusy = await h.manager.startDndSession({ scope: 'group', peerId: 'G1', fresh: false, waitMs: 30 });
    expect(startBusy.status).toBe('busy');
    expect(startBusy.status === 'busy' && startBusy.message).toContain('备团');
    const switchBusy = await h.manager.switchDndSession({ scope: 'group', peerId: 'G1', target: '1', waitMs: 30 });
    expect(switchBusy.status).toBe('busy');
    expect(h.service.lifecyclePhase(h.key)).toBe('preparing');

    // 3. 备团在 waitMs 内收敛：等待中的 /dnd switch 自动接续成功，并清理残留 combatAgents 与按钮状态
    const clearCombatSpy = vi.spyOn(h.combatAgents, 'clearSessionState');
    const resetButtonsSpy = vi.spyOn(h.dndButtons, 'resetSession');
    const switchWait = h.manager.switchDndSession({ scope: 'group', peerId: 'G1', target: '1', waitMs: 500 });
    setTimeout(() => finishPrepTurn(), 25);
    const switched = await switchWait;
    expect(switched.status).toBe('switched');
    if (switched.status === 'switched') {
      expect(switched.switchedTo.characters.map((c) => c.name)).toContain('恩佐');
    }
    expect(clearCombatSpy).toHaveBeenCalledWith(h.key, expect.objectContaining({ reason: 'dnd_switch' }));
    expect(resetButtonsSpy).toHaveBeenCalledWith(h.key);

    // 4. 主 Agent 正在运行普通回合时，/dnd start 会等待其收敛后再加锁开团
    const finishNormalTurn = h.mainCtrl.setRunning();
    const startWait = h.manager.startDndSession({ scope: 'group', peerId: 'G1', fresh: false, waitMs: 500 });
    setTimeout(() => finishNormalTurn(), 25);
    const started = await startWait;
    expect(started.status).toBe('started');
    expect(h.service.active(h.key)).toBeDefined();
  });

  it('并发 /dnd start 串行化，第二次命中 alreadyActive 幂等返回；/dnd new 与换模组先中止并释放活跃战斗子代理再换团', async () => {
    const h = createHarness({ withSecondAdventure: true });
    const [r1, r2] = await Promise.all([
      h.manager.startDndSession({ scope: 'group', peerId: 'G1', adventureId: 'sunken-bell', fresh: false, waitMs: 500 }),
      h.manager.startDndSession({ scope: 'group', peerId: 'G1', adventureId: 'sunken-bell', fresh: false, waitMs: 500 }),
    ]);
    expect(r1.status).toBe('started');
    expect(r2.status).toBe('started');
    const alreadyFlags = [
      r1.status === 'started' ? r1.alreadyActive : false,
      r2.status === 'started' ? r2.alreadyActive : false,
    ].sort();
    expect(alreadyFlags).toEqual([false, true]);

    // 入战并挂上活跃战斗子代理
    h.service.store.update(h.key, (c) => {
      upsertCharacter(c, { name: '甲', playerId: 'U1', maxHp: 20 });
      upsertCharacter(c, { name: '狼', kind: 'monster', maxHp: 12, room: c.currentRoom });
      startInitiative(c, () => 10);
    });
    await h.combatAgents.select(h.main);
    expect(h.combatAgents.current(h.key)).toBeDefined();

    // 无效模组名不得误杀活跃战斗子代理
    const bad = await h.manager.startDndSession({ scope: 'group', peerId: 'G1', adventureId: 'no-such-mod', fresh: true, waitMs: 200 });
    expect(bad.status).toBe('error');
    expect(h.combatAgents.current(h.key)).toBeDefined();

    // 换模组开团：先取消并释放战斗子代理（不触发主 DM 备团 followup），再换团
    const child1 = h.childCtrls[0]!;
    const switchedMod = await h.manager.startDndSession({ scope: 'group', peerId: 'G1', adventureId: 'second-mod', fresh: false, waitMs: 200 });
    expect(switchedMod.status).toBe('started');
    expect(child1.agent.cancel).toHaveBeenCalled();
    expect(child1.dispose).toHaveBeenCalledOnce();
    expect(h.combatAgents.current(h.key)).toBeUndefined();
    expect(h.mainCtrl.agent.followup).not.toHaveBeenCalled();
    expect(h.service.active(h.key)?.adventure.id).toBe('second-mod');
  });

  it('dnd_end 工具经由 commitToolDndEnd 收口：主 DM 与战斗子代理路径均登记 endPrep/contextLocks 并在 finish(paused) 衔接主 DM 备团回合', async () => {
    const h = createHarness();
    const tools = new Map<string, { execute(args: unknown, exec: { agent?: unknown }): Promise<{ text: string }> }>();
    registerDndTools({ get: () => ({ register: (t: { name: string; execute: (args: unknown, exec: { agent?: unknown }) => Promise<{ text: string }> }) => tools.set(t.name, t) }) } as never, {
      service: h.service,
      manager: h.manager,
      sendImage: vi.fn(),
      logger: h.logger,
    });

    // 路径 A：主 DM 直接调 dnd_end
    h.service.start(h.key, 'sunken-bell', false);
    const finishMainTurn = h.mainCtrl.setRunning();
    const resMain = (await tools.get('dnd_end')!.execute({ summary: '【位置】山坡营地' }, { agent: h.mainCtrl.agent })).text;
    expect(resMain).toContain('已暂停');
    expect(h.service.lifecyclePhase(h.key)).toBe('preparing');
    expect(h.manager.getContextLockStatus(h.main).reasons).toContain('dnd-end-prep');
    // 备团期间 /dnd start 超时返回 busy
    const busyWhileMainPrep = await h.manager.startDndSession({ scope: 'group', peerId: 'G1', fresh: false, waitMs: 25 });
    expect(busyWhileMainPrep.status).toBe('busy');
    // 主 DM 回合内补充停团交接不破坏 endPrep
    const supplement = (await tools.get('dnd_end')!.execute({ summary: '【位置】山坡营地\n【下次接续】出发' }, { agent: h.mainCtrl.agent })).text;
    expect(supplement).toContain('已补充停团交接');
    expect(h.service.lifecyclePhase(h.key)).toBe('preparing');
    // 主 DM 回合结束 -> 释放锁与 endPrep
    finishMainTurn();
    await vi.waitFor(() => expect(h.service.lifecyclePhase(h.key)).toBe('paused'));
    expect(h.manager.getContextLockStatus(h.main).reasons).not.toContain('dnd-end-prep');

    // 路径 B：战斗子代理调 dnd_end -> finish(active, 'paused') 衔接保护主 DM 备团回合
    h.service.start(h.key, 'sunken-bell', false);
    h.service.store.update(h.key, (c) => {
      upsertCharacter(c, { name: '甲', playerId: 'U1', maxHp: 20 });
      upsertCharacter(c, { name: '狼', kind: 'monster', maxHp: 12, room: c.currentRoom });
      startInitiative(c, () => 10);
    });
    const childRecord = await h.combatAgents.select(h.main);
    const childCtrl = h.childCtrls[0]!;
    const finishChildTurn = childCtrl.setRunning();
    let finishMainHandoffPrep!: () => void;
    vi.mocked(h.mainCtrl.agent.followup).mockImplementationOnce(() => {
      finishMainHandoffPrep = h.mainCtrl.setRunning();
    });

    const resChild = (await tools.get('dnd_end')!.execute({}, { agent: childCtrl.agent })).text;
    expect(resChild).toContain('自动交回主 DM');
    expect(h.service.lifecyclePhase(h.key)).toBe('preparing');
    expect(h.manager.getContextLockStatus(h.main).reasons).toContain('dnd-end-prep');

    // 模拟子代理回复完毕触发 turn/end -> observe -> finish(active, 'paused') 唤醒主 DM
    h.combatAgents.observe(childRecord, { type: 'turn/end', seq: 1, data: { reason: { kind: 'completed' } } });
    finishChildTurn();
    await vi.waitFor(() => expect(h.mainCtrl.agent.followup).toHaveBeenCalledTimes(1));

    // 主 DM 备团回合进行中：仍受 dndEndPreparing 与 contextLocks 保护
    expect(h.service.lifecyclePhase(h.key)).toBe('preparing');
    expect(h.manager.getContextLockStatus(h.main).reasons).toContain('dnd-end-prep');
    const busyWhileHandoffPrep = await h.manager.startDndSession({ scope: 'group', peerId: 'G1', fresh: false, waitMs: 25 });
    expect(busyWhileHandoffPrep.status).toBe('busy');

    // 主 DM 备团回合结束 -> 锁释放、endPrep 清除
    finishMainHandoffPrep();
    await vi.waitFor(() => expect(h.service.lifecyclePhase(h.key)).toBe('paused'));
    expect(h.manager.getContextLockStatus(h.main).reasons).not.toContain('dnd-end-prep');

    // 路径 C：战斗子代理调 dnd_end 后本轮流式报错（turn/end reason=error）也不泄漏 dndEndPreparing
    h.service.start(h.key, 'sunken-bell', false);
    const childRecord2 = await h.combatAgents.select(h.main);
    const childCtrl2 = h.childCtrls[1]!;
    const finishChildTurn2 = childCtrl2.setRunning();
    let finishMainErrorHandoff!: () => void;
    vi.mocked(h.mainCtrl.agent.followup).mockImplementationOnce(() => {
      finishMainErrorHandoff = h.mainCtrl.setRunning();
    });
    await tools.get('dnd_end')!.execute({}, { agent: childCtrl2.agent });
    h.combatAgents.observe(childRecord2, { type: 'turn/end', seq: 2, data: { reason: { kind: 'error', message: 'stream reset' } } });
    finishChildTurn2();
    await vi.waitFor(() => expect(h.mainCtrl.agent.followup).toHaveBeenCalledTimes(2));
    expect(h.service.lifecyclePhase(h.key)).toBe('preparing');
    finishMainErrorHandoff();
    await vi.waitFor(() => expect(h.service.lifecyclePhase(h.key)).toBe('paused'));
    expect(h.manager.getContextLockStatus(h.main).reasons).not.toContain('dnd-end-prep');
  });

  it('personaTransitions 与 dndTransitions/dndEndPreparing 双向互斥且无死锁；过渡期间阻止 compact', async () => {
    const h = createHarness();
    h.service.start(h.key, 'sunken-bell', false);
    h.manager.personaStore = {
      currentId: () => 'default',
      sessionFor: () => 'sess-p2',
      rememberSession: vi.fn(),
      select: vi.fn(),
    } as never;

    let finishPrep!: () => void;
    vi.mocked(h.mainCtrl.agent.followup).mockImplementation(() => {
      finishPrep = h.mainCtrl.setRunning();
    });

    // 同 tick 同时发起 endDndSession 与 switchPersona：零死锁，switchPersona 等待 endDndSession 后因 dndEndPreparing 返回 'busy'
    const endP = h.manager.endDndSession({
      scope: 'group',
      peerId: 'G1',
      senderId: 'U1',
      target: { scope: 'group', targetId: 'G1', msgId: 'M-END' },
    });
    const personaP = h.manager.switchPersona('G1', 'maid', 'group');

    const [endRes, personaRes] = await Promise.all([endP, personaP]);
    expect(endRes).toEqual({ status: 'handed_off' });
    expect(personaRes).toBe('busy');

    // 备团期间 compact 也返回 busy
    expect(await h.manager.compact('group', 'G1')).toEqual({ ok: false, reason: 'busy' });

    finishPrep();
    await vi.waitFor(() => expect(h.service.lifecyclePhase(h.key)).toBe('paused'));
  });

  it('DndTurnButtons.resetSession 取消签到攒批定时器并递增 epoch 作废延时回合按钮回调', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.service.start(h.key, 'sunken-bell', false);
    h.service.store.update(h.key, (c) => {
      upsertCharacter(c, { name: '甲', kind: 'pc', player: '小甲', playerId: 'U1', maxHp: 20 });
      upsertCharacter(c, { name: '乙', kind: 'pc', player: '小乙', playerId: 'U2', maxHp: 20 });
      upsertCharacter(c, { name: '狼', kind: 'monster', maxHp: 12, room: c.currentRoom });
      startInitiative(c, () => 10);
    });

    // 1. 触发签到攒批定时器（ARRIVAL_BATCH_MS = 4000）与回合按钮延时（FLUSH_DELAY_MS = 1500）
    await h.dndButtons.openCheckIn(h.key, h.main.replyTarget, '开团', true);
    h.sender.sendMarkdown.mockClear();
    h.dndButtons.handleInteraction({
      id: 'evt-1',
      group_openid: 'G1',
      group_member_openid: 'U1',
      data: { resolved: { button_data: JSON.stringify({ t: 'dnd', a: 'in' }) } },
    } as never);
    h.dndButtons.schedule(h.main);

    // 2. 在延时到期前调用 resetSession（模拟 /dnd end 或 /dnd new）
    await vi.advanceTimersByTimeAsync(500);
    h.dndButtons.resetSession(h.key);

    // 推进超过所有定时器（1500ms & 4000ms），旧回调必须全部作废，0 次发送
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.sender.sendMarkdown).not.toHaveBeenCalled();

    // 3. 新 epoch 重新 schedule，按钮恢复正常发送
    h.dndButtons.schedule(h.main);
    await vi.advanceTimersByTimeAsync(1_600);
    expect(h.sender.sendMarkdown).toHaveBeenCalledTimes(1);
  });

  it('卸载取消签到攒批、回合及反应计时，旧 agent 稍后空闲也不会再次排队', async () => {
    vi.useFakeTimers();
    const { service, key, dndButtons, main, mainCtrl, sender } = createHarness();
    service.start(key, 'sunken-bell', false);
    service.store.update(key, (c) => {
      upsertCharacter(c, { name: '甲', kind: 'pc', player: '小甲', playerId: 'U1', maxHp: 20 });
      upsertCharacter(c, { name: '乙', kind: 'pc', player: '小乙', playerId: 'U2', maxHp: 20 });
      startInitiative(c, () => 10);
    });
    const click = {
      id: 'evt-close', group_openid: 'G1', group_member_openid: 'U1',
      data: { resolved: { button_data: JSON.stringify({ t: 'dnd', a: 'in' }) } },
    } as never;
    const before = vi.getTimerCount();
    dndButtons.handleInteraction(click);
    dndButtons.schedule(main);
    dndButtons.scheduleReaction(main);
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(before + 3);
    const finish = mainCtrl.setRunning();
    dndButtons.scheduleReaction(main);
    dndButtons.dispose();
    dndButtons.dispose();
    expect(vi.getTimerCount()).toBe(before);
    finish();
    dndButtons.schedule(main);
    expect(dndButtons.handleInteraction(click)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(before);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sender.sendMarkdown).not.toHaveBeenCalled();
  });

  it('重启孤儿恢复：磁盘残留 endPrep 且无进程内 dndEndPreparing 时，openSession 与生命周期入口自动清理', async () => {
    const h = createHarness();
    h.service.start(h.key, 'sunken-bell', false);
    h.service.stop(h.key, undefined, { endPrepId: 'orphan-prep-1' });
    expect(h.service.lifecyclePhase(h.key)).toBe('preparing');

    // 模拟重启后的全新 SessionManager（无内存 dndEndPreparing）
    const restarted = createSessionManagerHarness({
      sessions: new Map([[h.key, h.main]]),
      contextLocks: new ContextLockManager(),
      dndService: h.service,
      personaTransitions: new Map(),
      dndTransitions: new Map(),
      dndEndPreparing: new Map(),
      recoveredDndKeys: new Set(),
      config: { appId: 'app' },
      logger: h.logger,
      sessionKey: (s: string, p: string) => `qqbot:app:${s}:${p}`,
    });

    await restarted.getOrCreate('group', 'G1', 'U1', h.main.replyTarget);
    expect(h.service.lifecyclePhase(h.key)).toBe('paused');
    expect(h.service.store.load(h.key)!.endPrep).toBeUndefined();

    // 即使未经过 openSession，直接调 switchDndSession / endDndSession 等生命周期入口也会自动清理孤儿 endPrep
    h.service.start(h.key, 'sunken-bell', false);
    h.service.stop(h.key, undefined, { endPrepId: 'orphan-prep-2' });
    expect(h.service.lifecyclePhase(h.key)).toBe('preparing');

    const coldManager = createSessionManagerHarness({
      sessions: new Map(),
      contextLocks: new ContextLockManager(),
      dndService: h.service,
      personaTransitions: new Map(),
      dndTransitions: new Map(),
      dndEndPreparing: new Map(),
      recoveredDndKeys: new Set(),
      config: { appId: 'app' },
      logger: h.logger,
      sessionKey: (s: string, p: string) => `qqbot:app:${s}:${p}`,
    });
    const endCheck = await coldManager.endDndSession({
      scope: 'group',
      peerId: 'G1',
      senderId: 'U1',
      target: h.main.replyTarget,
    });
    expect(endCheck).toEqual({ status: 'inactive' });
    expect(h.service.lifecyclePhase(h.key)).toBe('paused');
    expect(h.service.store.load(h.key)!.endPrep).toBeUndefined();
  });
});
