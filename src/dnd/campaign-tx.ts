/**
 * 跑团团档磁盘多文件两阶段提交（2PC）事务引擎：
 *
 * 将主档（`<safeKey>.json`）、回退历史（`history/<safeKey>.json`）与检查点（`checkpoints/<safeKey>.json`）
 * 的跨文件迁移、归档、换新与回滚统一收拢到 `.tx/<safeKey>.json` 事务日志 + `.tx/` 同盘暂存区，
 * 保证任意一步（含回滚自身）抛出同步异常或进程在任意阶段崩溃重启后，通过 `recoverCampaignTx`
 * 均可幂等回滚或前向补完，杜绝主档消失、目标归档误删或跨团串写 `history` / `checkpoints`。
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  type WriteAtomicOptions,
  type WriteJsonAtomicOptions,
  writeJsonAtomic,
  writeTextAtomic,
} from '../shared/atomic-fs.ts';

export interface CampaignStoreFsOps {
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: BufferEncoding): string;
  readdirSync(path: string): string[];
  mkdirSync(path: string, options?: { recursive?: boolean }): void;
  renameSync(oldPath: string, newPath: string): void;
  unlinkSync(path: string): void;
  rmSync(path: string, options?: { force?: boolean; recursive?: boolean }): void;
  writeJsonAtomic(filePath: string, value: unknown, options?: WriteJsonAtomicOptions): void;
  writeTextAtomic(filePath: string, content: string, options?: WriteAtomicOptions): void;
}

export const DEFAULT_CAMPAIGN_FS_OPS: CampaignStoreFsOps = {
  existsSync,
  readFileSync,
  readdirSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  rmSync,
  writeJsonAtomic,
  writeTextAtomic,
};

export type CampaignTxPhase = 'preparing' | 'committing' | 'rolling_back';

interface CampaignTxHeader {
  version: 1;
  txId: string;
  key: string;
  phase: CampaignTxPhase;
  startedAt: number;
}

export type CampaignTxRecord = CampaignTxHeader & (
  | {
      kind: 'archive';
      archiveId: string;
      hasHistory: boolean;
      hasCheckpoints: boolean;
    }
  | {
      kind: 'replace_new';
      stageNextMain: string;
      archiveCurrent: boolean;
      archiveId?: string;
      hasLiveMain: boolean;
      hasLiveHistory: boolean;
      hasLiveCheckpoints: boolean;
      backupLiveMain?: string;
      backupLiveHistory?: string;
      backupLiveCheckpoints?: string;
    }
  | {
      kind: 'resume_baseline';
      stageNextMain: string;
      stageNextCheckpoints?: string;
      backupLiveMain: string;
      backupLiveCheckpoints?: string;
      hadLiveCheckpoints: boolean;
    }
  | {
      kind: 'switch_archive';
      targetArchiveId: string;
      targetMainSha256: string;
      hasTargetHistory: boolean;
      hasTargetCheckpoints: boolean;
      stageTargetMain: string;
      stageTargetHistory?: string;
      stageTargetCheckpoints?: string;
      backupTargetMain: string;
      backupTargetHistory?: string;
      backupTargetCheckpoints?: string;
      hasLive: boolean;
      prevArchiveId?: string;
      hasLiveHistory: boolean;
      hasLiveCheckpoints: boolean;
      stagePrevMain?: string;
      stagePrevHistory?: string;
      stagePrevCheckpoints?: string;
      backupLiveMain?: string;
      backupOrphanHistory?: string;
      backupOrphanCheckpoints?: string;
    }
);

export interface CampaignTxRecoveryResult {
  recovered: boolean;
  action?: 'rolled_back' | 'completed';
}

export interface CampaignTxPaths {
  root: string;
  safeKey: string;
  mainPath: string;
  historyPath: string;
  checkpointsPath: string;
  txDir: string;
  journalPath: string;
  archivedMainPath(archiveId: string): string;
  archivedHistoryPath(archiveId: string): string;
  archivedCheckpointsPath(archiveId: string): string;
}

export function createCampaignTxPaths(root: string, safeKey: string): CampaignTxPaths {
  const txDir = join(root, '.tx');
  return {
    root,
    safeKey,
    mainPath: join(root, `${safeKey}.json`),
    historyPath: join(root, 'history', `${safeKey}.json`),
    checkpointsPath: join(root, 'checkpoints', `${safeKey}.json`),
    txDir,
    journalPath: join(txDir, `${safeKey}.json`),
    archivedMainPath: (archiveId) => join(root, `${safeKey}.${archiveId}.json`),
    archivedHistoryPath: (archiveId) => join(root, 'history', `${safeKey}.${archiveId}.json`),
    archivedCheckpointsPath: (archiveId) => join(root, 'checkpoints', `${safeKey}.${archiveId}.json`),
  };
}

function stageFile(paths: CampaignTxPaths, txId: string, role: string): string {
  return join(paths.txDir, `${paths.safeKey}.${txId}.${role}.json`);
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function safeRename(ops: CampaignStoreFsOps, src: string, dest: string): void {
  ops.mkdirSync(dirname(dest), { recursive: true });
  ops.renameSync(src, dest);
}

function cleanupFiles(ops: CampaignStoreFsOps, files: ReadonlyArray<string | undefined>): void {
  for (const file of files) {
    if (file === undefined) continue;
    try {
      ops.rmSync(file, { force: true });
    } catch {
      /* 清理暂存文件失败不覆盖主结果 */
    }
  }
}

function writeJournal(ops: CampaignStoreFsOps, paths: CampaignTxPaths, record: CampaignTxRecord): void {
  ops.writeJsonAtomic(paths.journalPath, record, { indent: 2 });
}

function markRollingBack(ops: CampaignStoreFsOps, paths: CampaignTxPaths, record: CampaignTxRecord): void {
  record.phase = 'rolling_back';
  try {
    writeJournal(ops, paths, record);
  } catch {
    /* 若写回滚日志本身失败，仍继续尝试物理回滚；若回滚失败则会保留原 committing 日志供重启恢复 */
  }
}

export function allocateArchiveId(
  ops: CampaignStoreFsOps,
  paths: CampaignTxPaths,
  now: number,
  reserve?: string,
): string {
  let ts = Math.trunc(now);
  while (String(ts) === reserve || ops.existsSync(paths.archivedMainPath(String(ts)))) {
    ts += 1;
  }
  return String(ts);
}

function cleanupStrayStageFiles(ops: CampaignStoreFsOps, paths: CampaignTxPaths): void {
  if (!ops.existsSync(paths.txDir)) return;
  try {
    const prefix = `${paths.safeKey}.`;
    const journalName = `${paths.safeKey}.json`;
    const corruptPrefix = `${journalName}.corrupt.`;
    for (const entry of ops.readdirSync(paths.txDir)) {
      if (entry.startsWith(prefix) && entry !== journalName && !entry.startsWith(corruptPrefix)) {
        cleanupFiles(ops, [join(paths.txDir, entry)]);
      }
    }
  } catch {
    /* best-effort cleanup */
  }
}

function quarantineCorruptJournal(ops: CampaignStoreFsOps, paths: CampaignTxPaths): void {
  try {
    if (ops.existsSync(paths.journalPath)) {
      let idx = Date.now();
      let dest = `${paths.journalPath}.corrupt.${idx}`;
      while (ops.existsSync(dest)) {
        idx += 1;
        dest = `${paths.journalPath}.corrupt.${idx}`;
      }
      safeRename(ops, paths.journalPath, dest);
    }
  } catch {
    /* 若无法隔离改名，退化删除以避免 key 永久死锁 */
    cleanupFiles(ops, [paths.journalPath]);
  }
  cleanupStrayStageFiles(ops, paths);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isNonEmptyStr(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

function isOptNonEmptyStr(v: unknown): v is string | undefined {
  return v === undefined || isNonEmptyStr(v);
}

function isBool(v: unknown): v is boolean {
  return typeof v === 'boolean';
}

function isCampaignTxRecord(raw: unknown): raw is CampaignTxRecord {
  if (!isPlainObject(raw)) return false;
  if (
    raw.version !== 1
    || !isNonEmptyStr(raw.txId)
    || !isNonEmptyStr(raw.key)
    || (raw.phase !== 'preparing' && raw.phase !== 'committing' && raw.phase !== 'rolling_back')
    || typeof raw.startedAt !== 'number'
  ) {
    return false;
  }

  switch (raw.kind) {
    case 'archive':
      return isNonEmptyStr(raw.archiveId) && isBool(raw.hasHistory) && isBool(raw.hasCheckpoints);
    case 'replace_new':
      return (
        isNonEmptyStr(raw.stageNextMain)
        && isBool(raw.archiveCurrent)
        && isOptNonEmptyStr(raw.archiveId)
        && (!raw.archiveCurrent || isNonEmptyStr(raw.archiveId))
        && isBool(raw.hasLiveMain)
        && isBool(raw.hasLiveHistory)
        && isBool(raw.hasLiveCheckpoints)
        && isOptNonEmptyStr(raw.backupLiveMain)
        && isOptNonEmptyStr(raw.backupLiveHistory)
        && isOptNonEmptyStr(raw.backupLiveCheckpoints)
      );
    case 'resume_baseline':
      return (
        isNonEmptyStr(raw.stageNextMain)
        && isOptNonEmptyStr(raw.stageNextCheckpoints)
        && isNonEmptyStr(raw.backupLiveMain)
        && isOptNonEmptyStr(raw.backupLiveCheckpoints)
        && isBool(raw.hadLiveCheckpoints)
      );
    case 'switch_archive':
      return (
        isNonEmptyStr(raw.targetArchiveId)
        && isNonEmptyStr(raw.targetMainSha256)
        && isBool(raw.hasTargetHistory)
        && isBool(raw.hasTargetCheckpoints)
        && isNonEmptyStr(raw.stageTargetMain)
        && isOptNonEmptyStr(raw.stageTargetHistory)
        && isOptNonEmptyStr(raw.stageTargetCheckpoints)
        && isNonEmptyStr(raw.backupTargetMain)
        && isOptNonEmptyStr(raw.backupTargetHistory)
        && isOptNonEmptyStr(raw.backupTargetCheckpoints)
        && isBool(raw.hasLive)
        && isOptNonEmptyStr(raw.prevArchiveId)
        && (!raw.hasLive || isNonEmptyStr(raw.prevArchiveId))
        && isBool(raw.hasLiveHistory)
        && isBool(raw.hasLiveCheckpoints)
        && isOptNonEmptyStr(raw.stagePrevMain)
        && isOptNonEmptyStr(raw.stagePrevHistory)
        && isOptNonEmptyStr(raw.stagePrevCheckpoints)
        && isOptNonEmptyStr(raw.backupLiveMain)
        && isOptNonEmptyStr(raw.backupOrphanHistory)
        && isOptNonEmptyStr(raw.backupOrphanCheckpoints)
      );
    default:
      return false;
  }
}

function txArtifactFiles(tx: CampaignTxRecord): Array<string | undefined> {
  switch (tx.kind) {
    case 'archive':
      return [];
    case 'replace_new':
      return [tx.stageNextMain, tx.backupLiveMain, tx.backupLiveHistory, tx.backupLiveCheckpoints];
    case 'resume_baseline':
      return [tx.stageNextMain, tx.stageNextCheckpoints, tx.backupLiveMain, tx.backupLiveCheckpoints];
    case 'switch_archive':
      return [
        tx.stageTargetMain,
        tx.stageTargetHistory,
        tx.stageTargetCheckpoints,
        tx.backupTargetMain,
        tx.backupTargetHistory,
        tx.backupTargetCheckpoints,
        tx.stagePrevMain,
        tx.stagePrevHistory,
        tx.stagePrevCheckpoints,
        tx.backupLiveMain,
        tx.backupOrphanHistory,
        tx.backupOrphanCheckpoints,
      ];
  }
}

type SwitchTx = Extract<CampaignTxRecord, { kind: 'switch_archive' }>;

/** 主档、历史、检查点始终按此顺序提交。主档有独立原文备份；附属文件可以直接从上一个归档恢复。 */
function switchFiles(paths: CampaignTxPaths, tx: SwitchTx) {
  const previous = tx.prevArchiveId;
  return [
    {
      live: paths.mainPath, target: paths.archivedMainPath(tx.targetArchiveId),
      staged: tx.stageTargetMain, backup: tx.backupTargetMain, hasTarget: true,
      prev: previous && paths.archivedMainPath(previous), stagePrev: tx.stagePrevMain,
      hadLive: tx.hasLive, original: tx.backupLiveMain,
    },
    {
      live: paths.historyPath, target: paths.archivedHistoryPath(tx.targetArchiveId),
      staged: tx.stageTargetHistory, backup: tx.backupTargetHistory, hasTarget: tx.hasTargetHistory,
      prev: previous && paths.archivedHistoryPath(previous), stagePrev: tx.stagePrevHistory,
      hadLive: tx.hasLive && tx.hasLiveHistory, original: tx.backupOrphanHistory,
    },
    {
      live: paths.checkpointsPath, target: paths.archivedCheckpointsPath(tx.targetArchiveId),
      staged: tx.stageTargetCheckpoints, backup: tx.backupTargetCheckpoints, hasTarget: tx.hasTargetCheckpoints,
      prev: previous && paths.archivedCheckpointsPath(previous), stagePrev: tx.stagePrevCheckpoints,
      hadLive: tx.hasLive && tx.hasLiveCheckpoints, original: tx.backupOrphanCheckpoints,
    },
  ];
}

function archiveFiles(paths: CampaignTxPaths, id: string, history: boolean, checkpoints: boolean) {
  const files = [{ live: paths.mainPath, archived: paths.archivedMainPath(id) }];
  if (history) files.push({ live: paths.historyPath, archived: paths.archivedHistoryPath(id) });
  if (checkpoints) files.push({ live: paths.checkpointsPath, archived: paths.archivedCheckpointsPath(id) });
  return files;
}

function restore(ops: CampaignStoreFsOps, from: string | undefined, live: string, removeIfMissing = false): void {
  if (from && ops.existsSync(from)) safeRename(ops, from, live);
  else if (removeIfMissing && ops.existsSync(live)) ops.unlinkSync(live);
}

/** 首次失败只撤销已成功的改动。崩溃重放没有内存记录，逐项按原有备份恢复。 */
function rollback(
  ops: CampaignStoreFsOps,
  paths: CampaignTxPaths,
  tx: CampaignTxRecord,
  touched?: Set<string>,
): void {
  switch (tx.kind) {
    case 'archive':
      for (const { live, archived } of archiveFiles(paths, tx.archiveId, tx.hasHistory, tx.hasCheckpoints)) {
        if (!ops.existsSync(live)) restore(ops, archived, live);
      }
      break;
    case 'replace_new':
      if (tx.archiveCurrent && tx.archiveId) {
        for (const { live, archived } of archiveFiles(paths, tx.archiveId, tx.hasLiveHistory, tx.hasLiveCheckpoints)) {
          restore(ops, archived, live);
        }
      } else {
        restore(ops, tx.backupLiveMain, paths.mainPath, !tx.hasLiveMain);
        restore(ops, tx.backupLiveHistory, paths.historyPath);
        restore(ops, tx.backupLiveCheckpoints, paths.checkpointsPath);
      }
      break;
    case 'resume_baseline':
      restore(ops, tx.backupLiveMain, paths.mainPath);
      if (tx.stageNextCheckpoints) {
        restore(ops, tx.backupLiveCheckpoints, paths.checkpointsPath, !tx.hadLiveCheckpoints);
      }
      break;
    case 'switch_archive': {
      const files = switchFiles(paths, tx);
      // 删掉过的目标归档先还原，再还原活动文件。
      for (const { target, backup, hasTarget } of files) {
        if (hasTarget && (!touched || touched.has(target)) && !ops.existsSync(target)) restore(ops, backup, target);
      }
      for (const { live, prev, stagePrev, hadLive, original } of files) {
        if (touched && !touched.has(live)) continue;
        if (!tx.hasLive || live === paths.mainPath) {
          restore(ops, original, live, !tx.hasLive);
        } else if (hadLive) {
          restore(ops, prev && ops.existsSync(prev) ? prev : stagePrev, live);
        } else if (ops.existsSync(live)) {
          ops.unlinkSync(live);
        }
      }
      if (tx.hasLive) cleanupFiles(ops, files.map(file => file.prev));
    }
  }
}

/**
 * 首次提交和崩溃重放共用落盘次序。重放时跳过已完成的移动，首次提交缺暂存文件则必须报错。
 * 仅当恢复切档时发现目标不完整才返回 false，调用方必须先回滚再清理日志。
 */
function commit(
  ops: CampaignStoreFsOps,
  paths: CampaignTxPaths,
  tx: CampaignTxRecord,
  touched?: Set<string>,
): boolean {
  const replay = touched === undefined;
  const moveStaged = (src: string, dest: string) => {
    if (replay && !ops.existsSync(src)) return;
    safeRename(ops, src, dest);
    touched?.add(dest);
  };
  const remove = (path: string) => {
    if (!ops.existsSync(path)) return;
    ops.unlinkSync(path);
    touched?.add(path);
  };
  const archive = (id: string, history: boolean, checkpoints: boolean) => {
    for (const { live, archived } of archiveFiles(paths, id, history, checkpoints)) {
      if (replay && ops.existsSync(archived)) continue;
      if (tx.kind === 'archive' && live === paths.mainPath) {
        if (!replay) safeRename(ops, live, archived);
      } else if (ops.existsSync(live)) {
        safeRename(ops, live, archived);
      }
    }
  };

  switch (tx.kind) {
    case 'archive':
      archive(tx.archiveId, tx.hasHistory, tx.hasCheckpoints);
      break;
    case 'replace_new':
      if (replay && !ops.existsSync(tx.stageNextMain)) break;
      if (tx.archiveCurrent && tx.archiveId) {
        archive(tx.archiveId, tx.hasLiveHistory, tx.hasLiveCheckpoints);
      } else {
        if (tx.hasLiveHistory) remove(paths.historyPath);
        if (tx.hasLiveCheckpoints) remove(paths.checkpointsPath);
      }
      safeRename(ops, tx.stageNextMain, paths.mainPath);
      break;
    case 'resume_baseline':
      moveStaged(tx.stageNextMain, paths.mainPath);
      if (tx.stageNextCheckpoints) moveStaged(tx.stageNextCheckpoints, paths.checkpointsPath);
      break;
    case 'switch_archive': {
      const files = switchFiles(paths, tx);
      const matchesTarget = () => ops.existsSync(paths.mainPath)
        && sha256Text(ops.readFileSync(paths.mainPath, 'utf8')) === tx.targetMainSha256;
      // 回滚可能已经还原主档而日志仍是 committing，不得把原主档误当成目标并删掉归档。
      if (replay && !ops.existsSync(tx.stageTargetMain) && !matchesTarget()) return false;
      if (tx.hasLive) {
        for (const { stagePrev, prev } of files) {
          if (stagePrev && prev) moveStaged(stagePrev, prev);
        }
      }
      for (const { live, staged } of files) {
        if (staged) moveStaged(staged, live);
        else remove(live);
      }
      if (replay && (!matchesTarget() || files.some(file => file.hasTarget && !ops.existsSync(file.live)))) return false;
      for (const { target, hasTarget } of files) if (hasTarget) remove(target);
    }
  }
  return true;
}

function cleanupTx(ops: CampaignStoreFsOps, paths: CampaignTxPaths, tx: CampaignTxRecord): void {
  cleanupFiles(ops, [...txArtifactFiles(tx), paths.journalPath]);
}

/** 准备失败只清暂存，提交失败先记录回滚；若回滚自身失败，必须保留现场给重启恢复。 */
function executeTx(ops: CampaignStoreFsOps, paths: CampaignTxPaths, tx: CampaignTxRecord, prepare?: () => void): void {
  try {
    writeJournal(ops, paths, tx);
    prepare?.();
    tx.phase = 'committing';
    writeJournal(ops, paths, tx);
  } catch (err) {
    cleanupTx(ops, paths, tx);
    throw err;
  }
  const touched = new Set<string>();
  try {
    commit(ops, paths, tx, touched);
  } catch (err) {
    markRollingBack(ops, paths, tx);
    rollback(ops, paths, tx, touched);
    cleanupTx(ops, paths, tx);
    throw err;
  }
  cleanupTx(ops, paths, tx);
}

/** 重放 v1 日志，无日志时只清理同一团的残留暂存文件。 */
export function recoverCampaignTx(
  ops: CampaignStoreFsOps,
  paths: CampaignTxPaths,
  expectedKey?: string,
): CampaignTxRecoveryResult {
  if (!ops.existsSync(paths.journalPath)) {
    cleanupStrayStageFiles(ops, paths);
    return { recovered: false };
  }
  let tx: unknown;
  try {
    tx = JSON.parse(ops.readFileSync(paths.journalPath, 'utf8'));
  } catch {
    quarantineCorruptJournal(ops, paths);
    return { recovered: false };
  }
  if (!isCampaignTxRecord(tx) || (expectedKey !== undefined && tx.key !== expectedKey)) {
    quarantineCorruptJournal(ops, paths);
    return { recovered: false };
  }
  let action: 'rolled_back' | 'completed' = 'rolled_back';
  if (tx.phase === 'rolling_back') {
    rollback(ops, paths, tx);
  } else if (tx.phase === 'committing') {
    // 归档的主档尚未移动时，原文件均完好，仅清理日志。
    const untouched = tx.kind === 'archive' && ops.existsSync(paths.mainPath) && !ops.existsSync(paths.archivedMainPath(tx.archiveId));
    if (!untouched) {
      if (commit(ops, paths, tx)) action = 'completed';
      else {
        markRollingBack(ops, paths, tx);
        rollback(ops, paths, tx);
      }
    }
  }
  cleanupTx(ops, paths, tx);
  return { recovered: true, action };
}

function copyToStage(ops: CampaignStoreFsOps, src: string, stage?: string, backup?: string): void {
  if (!stage) return;
  const text = ops.readFileSync(src, 'utf8');
  ops.writeTextAtomic(stage, text);
  if (backup) ops.writeTextAtomic(backup, text);
}

function journal<K extends CampaignTxRecord['kind']>(kind: K, key: string, startedAt: number) {
  return { version: 1, txId: randomUUID(), key, kind, phase: 'preparing', startedAt } as const;
}

export function executeArchiveTx(
  ops: CampaignStoreFsOps,
  paths: CampaignTxPaths,
  key: string,
  now: number,
): { path: string; archiveId: string } | undefined {
  recoverCampaignTx(ops, paths, key);
  if (!ops.existsSync(paths.mainPath)) return undefined;

  const archiveId = allocateArchiveId(ops, paths, now);
  executeTx(ops, paths, {
    ...journal('archive', key, now),
    archiveId,
    hasHistory: ops.existsSync(paths.historyPath),
    hasCheckpoints: ops.existsSync(paths.checkpointsPath),
  });
  return { path: paths.archivedMainPath(archiveId), archiveId };
}

export function executeReplaceNewTx(
  ops: CampaignStoreFsOps,
  paths: CampaignTxPaths,
  key: string,
  nextCampaign: unknown,
  options: { archiveCurrent?: boolean; now: number },
): { archivedPath?: string; archiveId?: string } {
  recoverCampaignTx(ops, paths, key);
  const meta = journal('replace_new', key, options.now);
  const hasLiveMain = ops.existsSync(paths.mainPath);
  const hasLiveHistory = ops.existsSync(paths.historyPath);
  const hasLiveCheckpoints = ops.existsSync(paths.checkpointsPath);
  const archiveCurrent = hasLiveMain && (options.archiveCurrent ?? true);
  const archiveId = archiveCurrent ? allocateArchiveId(ops, paths, options.now) : undefined;
  const backup = (present: boolean, role: string) => !archiveCurrent && present
    ? stageFile(paths, meta.txId, role)
    : undefined;
  const tx: CampaignTxRecord = {
    ...meta,
    stageNextMain: stageFile(paths, meta.txId, 'next-main'),
    archiveCurrent,
    archiveId,
    hasLiveMain,
    hasLiveHistory,
    hasLiveCheckpoints,
    backupLiveMain: backup(hasLiveMain, 'backup-main'),
    backupLiveHistory: backup(hasLiveHistory, 'backup-hist'),
    backupLiveCheckpoints: backup(hasLiveCheckpoints, 'backup-cps'),
  };
  executeTx(ops, paths, tx, () => {
    ops.writeJsonAtomic(tx.stageNextMain, nextCampaign, { indent: 2, trailingNewline: true });
    copyToStage(ops, paths.mainPath, tx.backupLiveMain);
    copyToStage(ops, paths.historyPath, tx.backupLiveHistory);
    copyToStage(ops, paths.checkpointsPath, tx.backupLiveCheckpoints);
  });
  return archiveId ? { archivedPath: paths.archivedMainPath(archiveId), archiveId } : {};
}

export function executeResumeBaselineTx(
  ops: CampaignStoreFsOps,
  paths: CampaignTxPaths,
  key: string,
  params: {
    now: number;
    rawLiveMain: string;
    nextCampaign: unknown;
    nextCheckpoints?: unknown;
  },
): void {
  const meta = journal('resume_baseline', key, params.now);
  const hadLiveCheckpoints = ops.existsSync(paths.checkpointsPath);
  const updateCheckpoints = params.nextCheckpoints !== undefined;
  const tx: CampaignTxRecord = {
    ...meta,
    stageNextMain: stageFile(paths, meta.txId, 'next-main'),
    stageNextCheckpoints: updateCheckpoints ? stageFile(paths, meta.txId, 'next-cps') : undefined,
    backupLiveMain: stageFile(paths, meta.txId, 'backup-main'),
    backupLiveCheckpoints: updateCheckpoints && hadLiveCheckpoints ? stageFile(paths, meta.txId, 'backup-cps') : undefined,
    hadLiveCheckpoints,
  };
  executeTx(ops, paths, tx, () => {
    ops.writeJsonAtomic(tx.stageNextMain, params.nextCampaign, { indent: 2, trailingNewline: true });
    if (tx.stageNextCheckpoints) ops.writeJsonAtomic(tx.stageNextCheckpoints, params.nextCheckpoints);
    ops.writeTextAtomic(tx.backupLiveMain, params.rawLiveMain);
    copyToStage(ops, paths.checkpointsPath, tx.backupLiveCheckpoints);
  });
}

export function executeSwitchArchiveTx(
  ops: CampaignStoreFsOps,
  paths: CampaignTxPaths,
  key: string,
  params: {
    now: number;
    targetArchiveId: string;
    restoredCampaign: unknown;
    hasLive: boolean;
    archivedLiveCampaign?: unknown;
  },
): { prevArchiveId?: string } {
  const meta = journal('switch_archive', key, params.now);
  const stage = (role: string) => stageFile(paths, meta.txId, role);
  const { targetArchiveId, hasLive } = params;
  const targetHist = paths.archivedHistoryPath(targetArchiveId);
  const targetCps = paths.archivedCheckpointsPath(targetArchiveId);
  const hasTargetHistory = ops.existsSync(targetHist);
  const hasTargetCheckpoints = ops.existsSync(targetCps);
  const hasLiveHistory = ops.existsSync(paths.historyPath);
  const hasLiveCheckpoints = ops.existsSync(paths.checkpointsPath);
  const prevArchiveId = hasLive ? allocateArchiveId(ops, paths, params.now, targetArchiveId) : undefined;
  const serializedRestored = `${JSON.stringify(params.restoredCampaign, null, 2)}\n`;
  const tx: SwitchTx = {
    ...meta,
    targetArchiveId,
    targetMainSha256: sha256Text(serializedRestored),
    hasTargetHistory,
    hasTargetCheckpoints,
    stageTargetMain: stage('target-main'),
    stageTargetHistory: hasTargetHistory ? stage('target-hist') : undefined,
    stageTargetCheckpoints: hasTargetCheckpoints ? stage('target-cps') : undefined,
    backupTargetMain: stage('backup-target-main'),
    backupTargetHistory: hasTargetHistory ? stage('backup-target-hist') : undefined,
    backupTargetCheckpoints: hasTargetCheckpoints ? stage('backup-target-cps') : undefined,
    hasLive,
    prevArchiveId,
    hasLiveHistory,
    hasLiveCheckpoints,
    stagePrevMain: hasLive ? stage('prev-main') : undefined,
    stagePrevHistory: hasLive && hasLiveHistory ? stage('prev-hist') : undefined,
    stagePrevCheckpoints: hasLive && hasLiveCheckpoints ? stage('prev-cps') : undefined,
    backupLiveMain: hasLive ? stage('backup-live-main') : undefined,
    backupOrphanHistory: !hasLive && hasLiveHistory ? stage('backup-orphan-hist') : undefined,
    backupOrphanCheckpoints: !hasLive && hasLiveCheckpoints ? stage('backup-orphan-cps') : undefined,
  };

  executeTx(ops, paths, tx, () => {
    ops.writeTextAtomic(tx.stageTargetMain, serializedRestored);
    copyToStage(ops, paths.archivedMainPath(targetArchiveId), tx.backupTargetMain);
    copyToStage(ops, targetHist, tx.stageTargetHistory, tx.backupTargetHistory);
    copyToStage(ops, targetCps, tx.stageTargetCheckpoints, tx.backupTargetCheckpoints);
    if (tx.stagePrevMain && tx.backupLiveMain) {
      const raw = ops.readFileSync(paths.mainPath, 'utf8');
      ops.writeTextAtomic(tx.backupLiveMain, raw);
      // 损坏的旧主档仍以原文归档，不因无法解析而丢失。
      if (params.archivedLiveCampaign === undefined) ops.writeTextAtomic(tx.stagePrevMain, raw);
      else ops.writeJsonAtomic(tx.stagePrevMain, params.archivedLiveCampaign, { indent: 2, trailingNewline: true });
    }
    copyToStage(ops, paths.historyPath, tx.stagePrevHistory ?? tx.backupOrphanHistory);
    copyToStage(ops, paths.checkpointsPath, tx.stagePrevCheckpoints ?? tx.backupOrphanCheckpoints);
  });
  return prevArchiveId ? { prevArchiveId } : {};
}
