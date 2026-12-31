import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { writeJsonAtomic, writeTextAtomic } from '../shared/atomic-fs.ts';
import { AdventureLibrary } from './adventure.ts';
import {
  CampaignStore,
  type CampaignStoreFsOps,
  type CampaignTxRecord,
  createCampaign,
  upsertCharacter,
} from './campaign.ts';
import { DndService } from '../plugins/dnd/dnd-service.ts';

function setupEnv(prefix = 'dnd-tx-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const storeRoot = join(root, 'campaigns');
  const library = new AdventureLibrary();
  const mapDir = join(root, 'maps');
  const latchFile = join(root, 'latch.json');
  return { root, storeRoot, library, mapDir, latchFile };
}

function seedTwoCampaigns(storeRoot: string, library: AdventureLibrary, mapDir: string) {
  const store = new CampaignStore(storeRoot);
  const service = new DndService({ store, library, mapDir });
  const key = 'group:TX1';

  // 1) 主线 5e 团档（带 undo 历史、命名检查点与角色卡）
  service.start(key, 'sunken-bell', false, { ruleset: '5e' });
  store.update(key, (c) => {
    upsertCharacter(c, { name: '恩佐', player: '薯条', playerId: 'U1', maxHp: 30, ac: 16 });
  }, '建卡恩佐');
  store.saveCheckpoint(key, '5e基石');
  service.stop(key, '【位置】5e营地');

  // 2) 新开第二个 5r 团档（旧 5e 团档进归档，当前 5r 团档也有自己的历史与检查点）
  service.start(key, 'sunken-bell', true, { keepParty: false, ruleset: '5r' });
  store.update(key, (c) => {
    upsertCharacter(c, { name: '晓', player: '小晓', playerId: 'U2', maxHp: 24, ac: 15 });
  }, '建卡晓');
  store.saveCheckpoint(key, '5r起点');
  service.stop(key, '【位置】5r港口');

  const archives = store.listArchives(key);
  expect(archives).toHaveLength(1);
  return { key, store, service, archive5e: archives[0]! };
}

function makeFaultingStore(
  storeRoot: string,
  overrides: Partial<CampaignStoreFsOps>,
): CampaignStore {
  return new CampaignStore(storeRoot, { fs: overrides });
}

describe('CampaignStore 2PC 事务与同步回滚', () => {
  it('switchToArchive 在任意步骤抛错（目标 checkpoints/history 迁入、或删除目标归档）均同步回滚且零丢档零串档', () => {
    const { storeRoot, library, mapDir } = setupEnv('dnd-tx-sw-fail-');
    const { key, store, archive5e } = seedTwoCampaigns(storeRoot, library, mapDir);

    const beforeLive = store.load(key)!;
    const beforeLiveHist = store.snapshots(key);
    const beforeLiveCps = store.checkpoints(key);
    const beforeArchList = store.listArchives(key);

    // 故障点 1：迁入目标 checkpoints 时失败（此时 stagePrev 已迁到新归档且 stageTargetMain/Hist 已覆写 live）
    const failOnTargetCps = makeFaultingStore(storeRoot, {
      renameSync(oldPath, newPath) {
        if (oldPath.includes('.target-cps.') && newPath.includes('checkpoints')) {
          throw new Error('simulated EPERM on target checkpoints rename');
        }
        renameSync(oldPath, newPath);
      },
    });
    expect(() => failOnTargetCps.switchToArchive(key, archive5e.archiveId)).toThrow(/target checkpoints/);

    expect(store.load(key)).toEqual(beforeLive);
    expect(store.snapshots(key)).toEqual(beforeLiveHist);
    expect(store.checkpoints(key)).toEqual(beforeLiveCps);
    expect(store.listArchives(key)).toEqual(beforeArchList);
    expect(existsSync(join(storeRoot, '.tx', 'group_TX1.json'))).toBe(false);

    // 故障点 2：目标主档与附件就位后，在 unlink 目标归档主档或附件时抛错 → 目标归档完整恢复且原主档完整回滚
    let unlinkTargetHistArmed = true;
    const failOnUnlinkTargetHist = makeFaultingStore(storeRoot, {
      unlinkSync(p) {
        if (unlinkTargetHistArmed && p.includes('history') && p.includes(archive5e.archiveId)) {
          unlinkTargetHistArmed = false;
          throw new Error('simulated EBUSY on unlink target history');
        }
        unlinkSync(p);
      },
    });
    expect(() => failOnUnlinkTargetHist.switchToArchive(key, archive5e.archiveId)).toThrow(/EBUSY/);

    expect(store.load(key)).toEqual(beforeLive);
    expect(store.snapshots(key)).toEqual(beforeLiveHist);
    expect(store.checkpoints(key)).toEqual(beforeLiveCps);
    const archivesAfterFail = store.listArchives(key);
    expect(archivesAfterFail).toHaveLength(1);
    expect(archivesAfterFail[0]!.archiveId).toBe(archive5e.archiveId);
    expect(archivesAfterFail[0]!.hasHistory).toBe(true);
    expect(archivesAfterFail[0]!.hasCheckpoints).toBe(true);
    expect(existsSync(join(storeRoot, '.tx', 'group_TX1.json'))).toBe(false);
  });

  it('switchToArchive 切向无 history/checkpoints 的历史裸归档时清掉旧残留，失败时原主档与历史不丢', () => {
    const { storeRoot, library, mapDir } = setupEnv('dnd-tx-bare-');
    const { key, store } = seedTwoCampaigns(storeRoot, library, mapDir);

    const legacy = structuredClone(store.load(key)!);
    legacy.ruleset = '5e';
    legacy.characters = [upsertCharacter(createCampaign(key, library.get('sunken-bell')!), { name: '老兵', maxHp: 40 }).character];
    const bareId = '1700000000000';
    writeFileSync(join(storeRoot, `group_TX1.${bareId}.json`), JSON.stringify(legacy), 'utf8');

    // 先模拟在删除旧 live history 时失败：原主档与原 history/checkpoints 须完好
    const failUnlinkLiveHist = makeFaultingStore(storeRoot, {
      unlinkSync(p) {
        if (p.endsWith('history\\group_TX1.json') || p.endsWith('history/group_TX1.json')) {
          throw new Error('simulated EACCES on clearing old live history');
        }
        unlinkSync(p);
      },
    });
    expect(() => failUnlinkLiveHist.switchToArchive(key, bareId)).toThrow(/EACCES/);
    expect(store.load(key)!.characters.map((c) => c.name)).toEqual(['晓']);
    expect(store.snapshots(key).some((s) => s.label === '建卡晓')).toBe(true);
    expect(store.checkpoints(key).some((cp) => cp.name === '5r起点')).toBe(true);
    expect(store.listArchives(key).some((a) => a.archiveId === bareId)).toBe(true);

    // 正常切换到裸归档后：新主档为「老兵」，history/checkpoints 干净不串入「晓」的数据
    const switched = store.switchToArchive(key, bareId);
    expect(switched.switchedTo.characters.map((c) => c.name)).toEqual(['老兵']);
    expect(store.snapshots(key)).toHaveLength(0);
    expect(store.checkpoints(key)).toHaveLength(0);
  });

  it('replaceWithNew 与 resumeWithBaselineCheckpoint 与 archive 在半途抛错时同步回滚', () => {
    const { storeRoot, library, mapDir } = setupEnv('dnd-tx-ops-');
    const { key, store } = seedTwoCampaigns(storeRoot, library, mapDir);

    // 1) replaceWithNew 在最终将 stageNextMain 移入 mainPath 时抛错：旧主档、history、checkpoints 完整还原且不留半成品归档
    const liveBefore = store.load(key)!;
    const histBefore = store.snapshots(key);
    const cpsBefore = store.checkpoints(key);
    const archCountBefore = store.listArchives(key).length;

    const failReplace = makeFaultingStore(storeRoot, {
      renameSync(oldPath, newPath) {
        if (oldPath.includes('.next-main.') && newPath.endsWith('group_TX1.json')) {
          throw new Error('simulated disk error on next-main');
        }
        renameSync(oldPath, newPath);
      },
    });
    const nextCamp = createCampaign(key, library.get('sunken-bell')!, undefined, '5e');
    expect(() => failReplace.replaceWithNew(key, nextCamp)).toThrow(/next-main/);
    expect(store.load(key)).toEqual(liveBefore);
    expect(store.snapshots(key)).toEqual(histBefore);
    expect(store.checkpoints(key)).toEqual(cpsBefore);
    expect(store.listArchives(key)).toHaveLength(archCountBefore);

    // 2) resumeWithBaselineCheckpoint 在写 checkpoints 时抛错：main 与 checkpoints 同步回滚到暂停前状态
    const failResume = makeFaultingStore(storeRoot, {
      renameSync(oldPath, newPath) {
        if (oldPath.includes('.next-cps.') && newPath.includes('checkpoints')) {
          throw new Error('simulated error on baseline checkpoint');
        }
        renameSync(oldPath, newPath);
      },
    });
    expect(() => failResume.resumeWithBaselineCheckpoint(key, (c) => {
      c.active = true;
      c.sessionStartedAt = 999999;
    })).toThrow(/baseline checkpoint/);
    expect(store.load(key)!.active).toBe(false);
    expect(store.checkpoints(key)).toEqual(cpsBefore);

    // 3) archive 在搬运 checkpoints 时抛错：main 与 history 全部回滚到 live
    const failArchive = makeFaultingStore(storeRoot, {
      renameSync(oldPath, newPath) {
        if (oldPath.includes('checkpoints') && newPath.includes('checkpoints')) {
          throw new Error('simulated error on archive checkpoints');
        }
        renameSync(oldPath, newPath);
      },
    });
    expect(() => failArchive.archive(key)).toThrow(/archive checkpoints/);
    expect(store.load(key)).toEqual(liveBefore);
    expect(store.snapshots(key)).toEqual(histBefore);
    expect(store.checkpoints(key)).toEqual(cpsBefore);
    expect(store.listArchives(key)).toHaveLength(archCountBefore);
  });
});

describe('CampaignStore 崩溃后 recoverTransaction 幂等恢复', () => {
  it('switch_archive 在 preparing 崩溃回滚、在 committing 崩溃前向补完，且二次恢复幂等', () => {
    const { storeRoot, library, mapDir } = setupEnv('dnd-tx-crash-sw-');
    const { key, store, archive5e } = seedTwoCampaigns(storeRoot, library, mapDir);
    const txDir = join(storeRoot, '.tx');
    const journalPath = join(txDir, 'group_TX1.json');

    // A) 模拟 preparing 阶段崩溃（暂存已写，目标归档和 live 未动）
    const stageTargetMain = join(txDir, 'group_TX1.tx-prep.target-main.json');
    const backupTargetMain = join(txDir, 'group_TX1.tx-prep.backup-target-main.json');
    const backupLiveMain = join(txDir, 'group_TX1.tx-prep.backup-live-main.json');
    mkdirSync(txDir, { recursive: true });
    writeJsonAtomic(stageTargetMain, { ...store.load(key)!, adventureId: 'broken' });
    writeTextAtomic(backupTargetMain, '{}');
    writeTextAtomic(backupLiveMain, '{}');
    const prepTx: CampaignTxRecord = {
      version: 1,
      txId: 'tx-prep',
      key,
      kind: 'switch_archive',
      phase: 'preparing',
      startedAt: Date.now(),
      targetArchiveId: archive5e.archiveId,
      targetMainSha256: 'dummy-sha256-prep',
      hasTargetHistory: true,
      hasTargetCheckpoints: true,
      stageTargetMain,
      backupTargetMain,
      hasLive: true,
      prevArchiveId: '1999999999997',
      hasLiveHistory: true,
      hasLiveCheckpoints: true,
      backupLiveMain,
    };
    writeJsonAtomic(journalPath, prepTx);

    expect(store.recoverTransaction(key)).toEqual({ recovered: true, action: 'rolled_back' });
    expect(existsSync(journalPath)).toBe(false);
    expect(existsSync(stageTargetMain)).toBe(false);
    expect(store.load(key)!.characters.map((c) => c.name)).toEqual(['晓']);
    expect(store.recoverTransaction(key)).toEqual({ recovered: false });

    // B) 模拟 committing 阶段崩溃（live 主档已被 stageTargetMain 覆盖，但 targetHistory/targetCheckpoints 与目标归档删除尚未完成）
    const txId = 'tx-commit';
    const targetMainPath = join(storeRoot, `group_TX1.${archive5e.archiveId}.json`);
    const targetHistPath = join(storeRoot, 'history', `group_TX1.${archive5e.archiveId}.json`);
    const targetCpsPath = join(storeRoot, 'checkpoints', `group_TX1.${archive5e.archiveId}.json`);
    const prevId = '1999999999999';

    const stTargetMain = join(txDir, `group_TX1.${txId}.target-main.json`);
    const stTargetHist = join(txDir, `group_TX1.${txId}.target-hist.json`);
    const stTargetCps = join(txDir, `group_TX1.${txId}.target-cps.json`);
    const stPrevMain = join(txDir, `group_TX1.${txId}.prev-main.json`);
    const stPrevHist = join(txDir, `group_TX1.${txId}.prev-hist.json`);
    const stPrevCps = join(txDir, `group_TX1.${txId}.prev-cps.json`);
    const bkTargetMain = join(txDir, `group_TX1.${txId}.backup-target-main.json`);
    const bkLiveMain = join(txDir, `group_TX1.${txId}.backup-live-main.json`);

    // 假设 prev 已归档一半（prevMain 已到位，prevHist/Cps 还在 stage），targetMain 仍在 stage
    writeTextAtomic(join(storeRoot, `group_TX1.${prevId}.json`), readFileSync(join(storeRoot, 'group_TX1.json'), 'utf8'));
    writeTextAtomic(stPrevHist, readFileSync(join(storeRoot, 'history', 'group_TX1.json'), 'utf8'));
    writeTextAtomic(stPrevCps, readFileSync(join(storeRoot, 'checkpoints', 'group_TX1.json'), 'utf8'));
    const targetRaw = readFileSync(targetMainPath, 'utf8');
    writeTextAtomic(stTargetMain, targetRaw);
    writeTextAtomic(stTargetHist, readFileSync(targetHistPath, 'utf8'));
    writeTextAtomic(stTargetCps, readFileSync(targetCpsPath, 'utf8'));
    writeTextAtomic(bkTargetMain, targetRaw);
    writeTextAtomic(bkLiveMain, readFileSync(join(storeRoot, 'group_TX1.json'), 'utf8'));

    const commitTx: CampaignTxRecord = {
      version: 1,
      txId,
      key,
      kind: 'switch_archive',
      phase: 'committing',
      startedAt: Date.now(),
      targetArchiveId: archive5e.archiveId,
      targetMainSha256: createHash('sha256').update(targetRaw, 'utf8').digest('hex'),
      hasTargetHistory: true,
      hasTargetCheckpoints: true,
      stageTargetMain: stTargetMain,
      stageTargetHistory: stTargetHist,
      stageTargetCheckpoints: stTargetCps,
      backupTargetMain: bkTargetMain,
      hasLive: true,
      prevArchiveId: prevId,
      hasLiveHistory: true,
      hasLiveCheckpoints: true,
      stagePrevMain: stPrevMain,
      stagePrevHistory: stPrevHist,
      stagePrevCheckpoints: stPrevCps,
      backupLiveMain: bkLiveMain,
    };
    writeJsonAtomic(journalPath, commitTx);

    expect(store.recoverTransaction(key)).toEqual({ recovered: true, action: 'completed' });
    expect(existsSync(journalPath)).toBe(false);
    expect(existsSync(targetMainPath)).toBe(false);
    expect(existsSync(targetHistPath)).toBe(false);
    expect(existsSync(targetCpsPath)).toBe(false);
    expect(store.load(key)!.characters.map((c) => c.name)).toEqual(['恩佐']);
    expect(store.checkpoints(key).some((cp) => cp.name === '5e基石')).toBe(true);
    expect(store.checkpoints(key).some((cp) => cp.name === '5r起点')).toBe(false);

    const archivesNow = store.listArchives(key);
    expect(archivesNow.map((a) => a.archiveId)).toEqual([prevId]);
    expect(archivesNow[0]!.hasHistory).toBe(true);
    expect(archivesNow[0]!.hasCheckpoints).toBe(true);
    expect(store.recoverTransaction(key)).toEqual({ recovered: false });
  });

  it('replace_new 与 resume_baseline 在 committing 崩溃后可前向补完', () => {
    const { storeRoot, library, mapDir } = setupEnv('dnd-tx-crash-rn-');
    const { key, store } = seedTwoCampaigns(storeRoot, library, mapDir);
    const txDir = join(storeRoot, '.tx');
    const journalPath = join(txDir, 'group_TX1.json');

    // A) replace_new 在归档旧主档后、落盘新主档前崩溃（模拟主档暂时被搬走）
    const nextCamp = createCampaign(key, library.get('sunken-bell')!, 123456, '5e');
    const stNext = join(txDir, 'group_TX1.rn1.next-main.json');
    writeJsonAtomic(stNext, nextCamp);
    const oldMain = join(storeRoot, 'group_TX1.json');
    const archMain = join(storeRoot, 'group_TX1.1888888888888.json');
    renameSync(oldMain, archMain);
    const rnTx: CampaignTxRecord = {
      version: 1,
      txId: 'rn1',
      key,
      kind: 'replace_new',
      phase: 'committing',
      startedAt: 123456,
      stageNextMain: stNext,
      archiveCurrent: true,
      archiveId: '1888888888888',
      hasLiveMain: true,
      hasLiveHistory: true,
      hasLiveCheckpoints: true,
    };
    writeJsonAtomic(journalPath, rnTx);

    expect(store.recoverTransaction(key)).toEqual({ recovered: true, action: 'completed' });
    expect(store.load(key)!.ruleset).toBe('5e');
    expect(store.snapshots(key)).toHaveLength(0);
    expect(store.checkpoints(key)).toHaveLength(0);
    const oldArch = store.listArchives(key).find((a) => a.archiveId === '1888888888888');
    expect(oldArch?.hasHistory).toBe(true);
    expect(oldArch?.hasCheckpoints).toBe(true);

    // B) resume_baseline 在写入新主档后、写入基线检查点前崩溃
    const paused = store.load(key)!;
    paused.active = false;
    store.save(paused);
    const resumedMain = { ...paused, active: true, sessionStartedAt: 777 };
    const stResumeMain = join(txDir, 'group_TX1.rb1.next-main.json');
    const stResumeCps = join(txDir, 'group_TX1.rb1.next-cps.json');
    const bkResumeMain = join(txDir, 'group_TX1.rb1.backup-main.json');
    writeJsonAtomic(stResumeMain, resumedMain);
    writeJsonAtomic(stResumeCps, [{ id: 'cp-1', name: '开团基线', at: 777, room: paused.currentRoom, auto: true, state: JSON.stringify(paused) }]);
    writeTextAtomic(bkResumeMain, JSON.stringify(paused));
    const rbTx: CampaignTxRecord = {
      version: 1,
      txId: 'rb1',
      key,
      kind: 'resume_baseline',
      phase: 'committing',
      startedAt: 777,
      stageNextMain: stResumeMain,
      stageNextCheckpoints: stResumeCps,
      backupLiveMain: bkResumeMain,
      hadLiveCheckpoints: false,
    };
    writeJsonAtomic(journalPath, rbTx);

    expect(store.recoverTransaction(key)).toEqual({ recovered: true, action: 'completed' });
    expect(store.load(key)!.active).toBe(true);
    expect(store.checkpoints(key).some((cp) => cp.name === '开团基线')).toBe(true);
    expect(existsSync(journalPath)).toBe(false);
    expect(readdirSync(txDir).filter((f) => f.startsWith('group_TX1.'))).toHaveLength(0);
  });
});

describe('DndService 幂等保护、先落盘后改内存与孤儿恢复', () => {
  it('同模组且已 active 时重复 start 返回 alreadyActive:true，不清空 absent/delegated/sessionStartedAt/checkpoints/checkIns', () => {
    const { storeRoot, library, mapDir, latchFile } = setupEnv('dnd-svc-idemp-');
    const store = new CampaignStore(storeRoot);
    const service = new DndService({ store, library, mapDir, latchFile });
    const key = 'group:IDEMP';
    const onStateChange = vi.fn();
    service.onStateChange = onStateChange;

    service.start(key, 'sunken-bell', false);
    service.store.update(key, (c) => {
      const { character } = upsertCharacter(c, { name: '艾琳', player: '小鱼', playerId: 'P1' });
      character.absent = true;
      character.delegated = { mode: 'dm', since: 1000 };
      c.sessionStartedAt = 123456;
    });
    service.store.saveCheckpoint(key, '已有检查点');
    const checkInSentinel = { openedAt: 1, started: true, arrived: new Map([['P1', 1]]) };
    service.checkIns.set(key, checkInSentinel as never);
    service.promptSections(key, 'epoch-1');
    const forceBefore = service.snapshotForceSeq(key);
    onStateChange.mockClear();

    const repeat = service.start(key, 'sunken-bell', false);
    expect(repeat.resumed).toBe(true);
    expect(repeat.alreadyActive).toBe(true);
    expect(repeat.carried).toEqual([]);
    expect(onStateChange).not.toHaveBeenCalled();
    expect(service.snapshotForceSeq(key)).toBe(forceBefore);
    expect(service.checkIns.get(key)).toBe(checkInSentinel);

    const loaded = service.store.load(key)!;
    expect(loaded.sessionStartedAt).toBe(123456);
    expect(loaded.characters[0]!.absent).toBe(true);
    expect(loaded.characters[0]!.delegated).toEqual({ mode: 'dm', since: 1000 });
    expect(service.store.checkpoints(key)).toHaveLength(1);
  });

  it('磁盘事务失败时绝不提前修改 PromptLatch / forceSnapshotSeq / checkIns / onStateChange', () => {
    const { storeRoot, library, mapDir, latchFile } = setupEnv('dnd-svc-memorder-');
    let armed = false;
    const failStore = makeFaultingStore(storeRoot, {
      renameSync(oldPath, newPath) {
        if (armed && oldPath.includes('.next-main.') && newPath.endsWith('group_MEM.json')) {
          throw new Error('disk write blocked');
        }
        renameSync(oldPath, newPath);
      },
      writeJsonAtomic(filePath, value, options) {
        if (armed && filePath.endsWith('group_MEM.json') && !filePath.includes('.tx')) {
          throw new Error('stop disk write blocked');
        }
        writeJsonAtomic(filePath, value, options);
      },
    });
    const service = new DndService({ store: failStore, library, mapDir, latchFile });
    const key = 'group:MEM';
    service.start(key, 'sunken-bell', false);
    service.promptSections(key, 'ep-1');
    expect(readFileSync(latchFile, 'utf8')).toContain(key);
    const forceBefore = service.snapshotForceSeq(key);
    const checkIn = { openedAt: 1, started: false, arrived: new Map() };
    service.checkIns.set(key, checkIn as never);
    const onStateChange = vi.fn();
    service.onStateChange = onStateChange;

    armed = true;
    expect(() => service.start(key, 'sunken-bell', true)).toThrow(/disk write blocked/);
    expect(readFileSync(latchFile, 'utf8')).toContain(key);
    expect(service.snapshotForceSeq(key)).toBe(forceBefore);
    expect(service.checkIns.get(key)).toBe(checkIn);
    expect(onStateChange).not.toHaveBeenCalled();

    expect(() => service.stop(key)).toThrow(/stop disk write blocked/);
    expect(readFileSync(latchFile, 'utf8')).toContain(key);
    expect(service.snapshotForceSeq(key)).toBe(forceBefore);
    expect(service.checkIns.get(key)).toBe(checkIn);
    expect(onStateChange).not.toHaveBeenCalled();
    armed = false;
  });

  it('stop 支持 skipStateChange，recoverOrphanEndPrep 清理孤儿 endPrep 且不破坏正常运行中的 preparing 语义', () => {
    const { storeRoot, library, mapDir } = setupEnv('dnd-svc-orphan-');
    const store = new CampaignStore(storeRoot);
    const service = new DndService({ store, library, mapDir });
    const key = 'group:ORP';
    const onStateChange = vi.fn();
    service.onStateChange = onStateChange;

    service.start(key, 'sunken-bell', false);
    onStateChange.mockClear();

    const stopped = service.stop(key, '【位置】山坡', { endPrepId: 'prep-1', skipStateChange: true });
    expect(stopped?.active).toBe(false);
    expect(onStateChange).not.toHaveBeenCalled();

    // store.load 与 saved 保留 preparing 语义（不盲清）
    expect(store.load(key)?.endPrep?.phase).toBe('preparing');
    expect(service.lifecyclePhase(key)).toBe('preparing');

    // 编排层确认无活跃过渡后调用 recoverOrphanEndPrep 清理
    expect(service.recoverOrphanEndPrep(key)).toBe(true);
    expect(service.lifecyclePhase(key)).toBe('paused');
    expect(store.load(key)?.endPrep).toBeUndefined();
    expect(service.recoverOrphanEndPrep(key)).toBe(false);
  });

  it('switchToArchive 回滚自身遇二次 EPERM 抛错时保留 rolling_back 日志与备份，后续 recoverTransaction 幂等完成回滚', () => {
    const { storeRoot, library, mapDir } = setupEnv('dnd-tx-rb-fail-');
    const { key, store, archive5e } = seedTwoCampaigns(storeRoot, library, mapDir);
    const beforeLive = store.load(key)!;
    const beforeHist = store.snapshots(key);
    const beforeCps = store.checkpoints(key);
    const beforeArch = store.listArchives(key);

    const faultStore = makeFaultingStore(storeRoot, {
      renameSync(oldPath, newPath) {
        // 1) step2 写目标 history 时首次抛错触发回滚
        if (oldPath.includes('.target-hist.') && newPath.includes('history')) {
          throw new Error('EPERM on target history');
        }
        // 2) 回滚恢复 main 时再次遇 Defender 锁 EPERM
        if (oldPath.includes('.backup-live-main.') && newPath.endsWith('group_TX1.json')) {
          throw new Error('EPERM on rollback main restore');
        }
        renameSync(oldPath, newPath);
      },
    });

    expect(() => faultStore.switchToArchive(key, archive5e.archiveId)).toThrow(/rollback main restore/);
    // 关键：日志与备份必须保留（不可被 finally 清空）
    const journalPath = join(storeRoot, '.tx', 'group_TX1.json');
    expect(existsSync(journalPath)).toBe(true);
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { phase: string };
    expect(journal.phase).toBe('rolling_back');

    // 下次使用正常 store 恢复，幂等完成回滚，零串档、零丢档
    expect(store.recoverTransaction(key)).toEqual({ recovered: true, action: 'rolled_back' });
    expect(existsSync(journalPath)).toBe(false);
    expect(store.load(key)).toEqual(beforeLive);
    expect(store.snapshots(key)).toEqual(beforeHist);
    expect(store.checkpoints(key)).toEqual(beforeCps);
    expect(store.listArchives(key)).toEqual(beforeArch);
    expect(store.recoverTransaction(key)).toEqual({ recovered: false });
  });

  it('回滚进行中崩溃（含 rolling_back 日志与极窄窗口 committing 未改回前崩溃）绝不误删目标归档', () => {
    const { storeRoot, library, mapDir } = setupEnv('dnd-tx-rb-crash-');
    const { key, store, archive5e } = seedTwoCampaigns(storeRoot, library, mapDir);
    const txDir = join(storeRoot, '.tx');
    const journalPath = join(txDir, 'group_TX1.json');
    mkdirSync(txDir, { recursive: true });

    const targetMainPath = join(storeRoot, `group_TX1.${archive5e.archiveId}.json`);
    const targetHistPath = join(storeRoot, 'history', `group_TX1.${archive5e.archiveId}.json`);
    const targetCpsPath = join(storeRoot, 'checkpoints', `group_TX1.${archive5e.archiveId}.json`);
    const targetRaw = readFileSync(targetMainPath, 'utf8');
    const liveRaw = readFileSync(join(storeRoot, 'group_TX1.json'), 'utf8');

    const prevId = '1999999999998';
    const prevMainPath = join(storeRoot, `group_TX1.${prevId}.json`);
    const prevHistPath = join(storeRoot, 'history', `group_TX1.${prevId}.json`);
    const prevCpsPath = join(storeRoot, 'checkpoints', `group_TX1.${prevId}.json`);
    const bkTargetMain = join(txDir, 'group_TX1.rbc1.backup-target-main.json');
    const bkTargetHist = join(txDir, 'group_TX1.rbc1.backup-target-hist.json');
    const bkTargetCps = join(txDir, 'group_TX1.rbc1.backup-target-cps.json');
    const bkLiveMain = join(txDir, 'group_TX1.rbc1.backup-live-main.json');
    const stTargetMain = join(txDir, 'group_TX1.rbc1.target-main.json');

    // 模拟极窄窗口崩溃：
    // step3 已删 targetMain，回滚刚把 targetMain 与 liveMain 恢复成旧团 L，但还没来得及写 rolling_back 日志就崩溃
    // （此时日志仍为 committing，stageTargetMain 已不在，live history/cps 仍残留在 prevHist/prevCps）
    writeTextAtomic(prevMainPath, liveRaw);
    renameSync(join(storeRoot, 'history', 'group_TX1.json'), prevHistPath);
    renameSync(join(storeRoot, 'checkpoints', 'group_TX1.json'), prevCpsPath);
    writeTextAtomic(bkTargetMain, targetRaw);
    writeTextAtomic(bkTargetHist, readFileSync(targetHistPath, 'utf8'));
    writeTextAtomic(bkTargetCps, readFileSync(targetCpsPath, 'utf8'));
    writeTextAtomic(bkLiveMain, liveRaw);

    const txRecord: CampaignTxRecord = {
      version: 1,
      txId: 'rbc1',
      key,
      kind: 'switch_archive',
      phase: 'committing',
      startedAt: Date.now(),
      targetArchiveId: archive5e.archiveId,
      targetMainSha256: createHash('sha256').update(`${targetRaw}\n`, 'utf8').digest('hex'),
      hasTargetHistory: true,
      hasTargetCheckpoints: true,
      stageTargetMain: stTargetMain,
      backupTargetMain: bkTargetMain,
      backupTargetHistory: bkTargetHist,
      backupTargetCheckpoints: bkTargetCps,
      hasLive: true,
      prevArchiveId: prevId,
      hasLiveHistory: true,
      hasLiveCheckpoints: true,
      backupLiveMain: bkLiveMain,
    };
    writeJsonAtomic(journalPath, txRecord);

    // 关键断言：recoverTransaction 检测到 main 不是 targetMainSha256，绝不删除 target 归档，转为回滚！
    expect(store.recoverTransaction(key)).toEqual({ recovered: true, action: 'rolled_back' });
    expect(existsSync(targetMainPath)).toBe(true);
    expect(existsSync(targetHistPath)).toBe(true);
    expect(existsSync(targetCpsPath)).toBe(true);
    expect(existsSync(prevMainPath)).toBe(false);
    expect(store.load(key)!.characters.map((c) => c.name)).toEqual(['晓']);
    expect(store.snapshots(key).some((s) => s.label === '建卡晓')).toBe(true);
    expect(store.checkpoints(key).some((cp) => cp.name === '5r起点')).toBe(true);
  });

  it('损坏主档文件在 start(replaceWithNew) 与 switchToArchive 中原文归档保留而非被静默删毁', () => {
    const { storeRoot, library, mapDir } = setupEnv('dnd-tx-corrupt-main-');
    const store = new CampaignStore(storeRoot);
    const service = new DndService({ store, library, mapDir });
    const key = 'group:CORR';

    service.start(key, 'sunken-bell', false);
    store.update(key, (c) => { upsertCharacter(c, { name: '恩佐', maxHp: 30 }); }, '建卡恩佐');
    store.saveCheckpoint(key, '归档前检查点');
    service.stop(key);
    service.start(key, 'sunken-bell', true, { keepParty: false });
    store.update(key, (c) => { upsertCharacter(c, { name: '新卡', maxHp: 18 }); }, '新卡记录');
    store.saveCheckpoint(key, '损坏主档检查点');
    const archivesBefore = store.listArchives(key);
    expect(archivesBefore).toHaveLength(1);

    // 1) 人为损坏当前主档 JSON 后调用 service.start(..., true) → 原损坏主档连同 history/checkpoints 一起归档
    const corruptRaw = '{corrupt-main-json';
    writeFileSync(join(storeRoot, 'group_CORR.json'), corruptRaw, 'utf8');
    expect(store.load(key)).toBeUndefined();
    service.start(key, 'sunken-bell', true, { keepParty: false });
    const rawFilesAfterStart = readdirSync(storeRoot).filter((f) => /^group_CORR\.\d+\.json$/.test(f));
    expect(rawFilesAfterStart.some((f) => readFileSync(join(storeRoot, f), 'utf8') === corruptRaw)).toBe(true);
    const archivedWithCorrupt = rawFilesAfterStart.find((f) => readFileSync(join(storeRoot, f), 'utf8') === corruptRaw)!;
    const corruptArchiveId = /^group_CORR\.(\d+)\.json$/.exec(archivedWithCorrupt)![1]!;
    expect(existsSync(join(storeRoot, 'history', `group_CORR.${corruptArchiveId}.json`))).toBe(true);
    expect(existsSync(join(storeRoot, 'checkpoints', `group_CORR.${corruptArchiveId}.json`))).toBe(true);

    // 2) 再次损坏主档 JSON 后调用 service.switchArchive → 同样原文归档保留而非静默删毁
    service.stop(key);
    const corruptRaw2 = '{corrupt-main-json-2';
    writeFileSync(join(storeRoot, 'group_CORR.json'), corruptRaw2, 'utf8');
    service.switchArchive(key, archivesBefore[0]!.archiveId);
    const rawFilesAfterSwitch = readdirSync(storeRoot).filter((f) => /^group_CORR\.\d+\.json$/.test(f));
    expect(rawFilesAfterSwitch.some((f) => readFileSync(join(storeRoot, f), 'utf8') === corruptRaw2)).toBe(true);
    expect(store.load(key)!.characters.map((c) => c.name)).toEqual(['恩佐']);
  });

  it('非法/残缺事务日志自动隔离不卡死，且 recoverTransactions 仅在前向补完时触发 onStateChange', () => {
    const { storeRoot, library, mapDir } = setupEnv('dnd-tx-quarantine-');
    const store = new CampaignStore(storeRoot);
    const service = new DndService({ store, library, mapDir });
    const key = 'group:QUAR';
    const onStateChange = vi.fn();
    service.onStateChange = onStateChange;

    service.start(key, 'sunken-bell', false);
    onStateChange.mockClear();

    // 1) 缺字段的畸形日志与孤儿 stage 文件：被隔离为 .corrupt.*，不抛错、不卡死
    const txDir = join(storeRoot, '.tx');
    mkdirSync(txDir, { recursive: true });
    writeJsonAtomic(join(txDir, 'group_QUAR.json'), {
      version: 1, txId: 'bad', key, kind: 'switch_archive', phase: 'committing', startedAt: 1,
    });
    writeTextAtomic(join(txDir, 'group_QUAR.bad.target-main.json'), '{}');
    service.recoverTransactions(key);
    expect(existsSync(join(txDir, 'group_QUAR.json'))).toBe(false);
    expect(existsSync(join(txDir, 'group_QUAR.bad.target-main.json'))).toBe(false);
    expect(readdirSync(txDir).some((f) => f.startsWith('group_QUAR.json.corrupt.'))).toBe(true);
    expect(onStateChange).not.toHaveBeenCalled();

    // 2) preparing 回滚不触发 onStateChange、不清 checkIns；committing 前向补完触发 onStateChange
    const checkIn = { openedAt: 1, started: false, arrived: new Map() };
    service.checkIns.set(key, checkIn as never);
    writeJsonAtomic(join(txDir, 'group_QUAR.json'), {
      version: 1, txId: 'p1', key, kind: 'archive', phase: 'preparing', startedAt: 1,
      archiveId: '1700000000001', hasHistory: false, hasCheckpoints: false,
    });
    service.recoverTransactions(key);
    expect(onStateChange).not.toHaveBeenCalled();
    expect(service.checkIns.get(key)).toBe(checkIn);

    const nextCamp = createCampaign(key, library.get('sunken-bell')!, 200, '5r');
    const stNext = join(txDir, 'group_QUAR.c1.next-main.json');
    writeJsonAtomic(stNext, nextCamp);
    writeJsonAtomic(join(txDir, 'group_QUAR.json'), {
      version: 1, txId: 'c1', key, kind: 'replace_new', phase: 'committing', startedAt: 200,
      stageNextMain: stNext, archiveCurrent: true, archiveId: '1700000000002',
      hasLiveMain: true, hasLiveHistory: false, hasLiveCheckpoints: false,
    });
    service.recoverTransactions(key);
    expect(onStateChange).toHaveBeenCalledWith(key);
    expect(service.checkIns.has(key)).toBe(false);
    expect(store.load(key)!.ruleset).toBe('5r');
  });
});

