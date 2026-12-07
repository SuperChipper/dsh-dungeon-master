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

export type CampaignTxRecord =
  | {
      version: 1;
      txId: string;
      key: string;
      kind: 'archive';
      phase: CampaignTxPhase;
      startedAt: number;
      archiveId: string;
      hasHistory: boolean;
      hasCheckpoints: boolean;
    }
  | {
      version: 1;
      txId: string;
      key: string;
      kind: 'replace_new';
      phase: CampaignTxPhase;
      startedAt: number;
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
      version: 1;
      txId: string;
      key: string;
      kind: 'resume_baseline';
      phase: CampaignTxPhase;
      startedAt: number;
      stageNextMain: string;
      stageNextCheckpoints?: string;
      backupLiveMain: string;
      backupLiveCheckpoints?: string;
      hadLiveCheckpoints: boolean;
    }
  | {
      version: 1;
      txId: string;
      key: string;
      kind: 'switch_archive';
      phase: CampaignTxPhase;
      startedAt: number;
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
    };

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

function rollbackArchiveTx(
  ops: CampaignStoreFsOps,
  paths: CampaignTxPaths,
  tx: Extract<CampaignTxRecord, { kind: 'archive' }>,
): void {
  const archMain = paths.archivedMainPath(tx.archiveId);
  const archHist = paths.archivedHistoryPath(tx.archiveId);
  const archCps = paths.archivedCheckpointsPath(tx.archiveId);
  if (ops.existsSync(archMain) && !ops.existsSync(paths.mainPath)) {
    safeRename(ops, archMain, paths.mainPath);
  }
  if (tx.hasHistory && ops.existsSync(archHist) && !ops.existsSync(paths.historyPath)) {
    safeRename(ops, archHist, paths.historyPath);
  }
  if (tx.hasCheckpoints && ops.existsSync(archCps) && !ops.existsSync(paths.checkpointsPath)) {
    safeRename(ops, archCps, paths.checkpointsPath);
  }
  cleanupFiles(ops, [paths.journalPath]);
}

function rollbackReplaceNewTx(
  ops: CampaignStoreFsOps,
  paths: CampaignTxPaths,
  tx: Extract<CampaignTxRecord, { kind: 'replace_new' }>,
): void {
  if (tx.archiveCurrent && tx.archiveId !== undefined) {
    const archMain = paths.archivedMainPath(tx.archiveId);
    const archHist = paths.archivedHistoryPath(tx.archiveId);
    const archCps = paths.archivedCheckpointsPath(tx.archiveId);
    if (ops.existsSync(archMain)) safeRename(ops, archMain, paths.mainPath);
    if (tx.hasLiveHistory && ops.existsSync(archHist)) safeRename(ops, archHist, paths.historyPath);
    if (tx.hasLiveCheckpoints && ops.existsSync(archCps)) safeRename(ops, archCps, paths.checkpointsPath);
  } else {
    if (tx.backupLiveMain !== undefined && ops.existsSync(tx.backupLiveMain)) {
      safeRename(ops, tx.backupLiveMain, paths.mainPath);
    } else if (!tx.hasLiveMain && ops.existsSync(paths.mainPath)) {
      ops.unlinkSync(paths.mainPath);
    }
    if (tx.backupLiveHistory !== undefined && ops.existsSync(tx.backupLiveHistory)) {
      safeRename(ops, tx.backupLiveHistory, paths.historyPath);
    }
    if (tx.backupLiveCheckpoints !== undefined && ops.existsSync(tx.backupLiveCheckpoints)) {
      safeRename(ops, tx.backupLiveCheckpoints, paths.checkpointsPath);
    }
  }
  cleanupFiles(ops, [...txArtifactFiles(tx), paths.journalPath]);
}

function rollbackResumeBaselineTx(
  ops: CampaignStoreFsOps,
  paths: CampaignTxPaths,
  tx: Extract<CampaignTxRecord, { kind: 'resume_baseline' }>,
): void {
  if (ops.existsSync(tx.backupLiveMain)) {
    safeRename(ops, tx.backupLiveMain, paths.mainPath);
  }
  if (tx.stageNextCheckpoints !== undefined) {
    if (tx.backupLiveCheckpoints !== undefined && ops.existsSync(tx.backupLiveCheckpoints)) {
      safeRename(ops, tx.backupLiveCheckpoints, paths.checkpointsPath);
    } else if (!tx.hadLiveCheckpoints && ops.existsSync(paths.checkpointsPath)) {
      ops.unlinkSync(paths.checkpointsPath);
    }
  }
  cleanupFiles(ops, [...txArtifactFiles(tx), paths.journalPath]);
}

function rollbackSwitchArchiveTx(
  ops: CampaignStoreFsOps,
  paths: CampaignTxPaths,
  tx: Extract<CampaignTxRecord, { kind: 'switch_archive' }>,
  guards?: {
    liveMainTouched: boolean;
    liveHistTouched: boolean;
    liveCpsTouched: boolean;
    targetMainUnlinked: boolean;
    targetHistUnlinked: boolean;
    targetCpsUnlinked: boolean;
  },
): void {
  const targetMainPath = paths.archivedMainPath(tx.targetArchiveId);
  const targetHistPath = paths.archivedHistoryPath(tx.targetArchiveId);
  const targetCpsPath = paths.archivedCheckpointsPath(tx.targetArchiveId);
  const prevMainPath = tx.prevArchiveId !== undefined ? paths.archivedMainPath(tx.prevArchiveId) : undefined;
  const prevHistPath = tx.prevArchiveId !== undefined ? paths.archivedHistoryPath(tx.prevArchiveId) : undefined;
  const prevCpsPath = tx.prevArchiveId !== undefined ? paths.archivedCheckpointsPath(tx.prevArchiveId) : undefined;

  // 若清理目标归档过程中曾删除部分文件，先从备份无损恢复目标归档
  if ((guards === undefined || guards.targetMainUnlinked) && !ops.existsSync(targetMainPath) && ops.existsSync(tx.backupTargetMain)) {
    safeRename(ops, tx.backupTargetMain, targetMainPath);
  }
  if ((guards === undefined || guards.targetHistUnlinked) && tx.hasTargetHistory && !ops.existsSync(targetHistPath) && tx.backupTargetHistory !== undefined && ops.existsSync(tx.backupTargetHistory)) {
    safeRename(ops, tx.backupTargetHistory, targetHistPath);
  }
  if ((guards === undefined || guards.targetCpsUnlinked) && tx.hasTargetCheckpoints && !ops.existsSync(targetCpsPath) && tx.backupTargetCheckpoints !== undefined && ops.existsSync(tx.backupTargetCheckpoints)) {
    safeRename(ops, tx.backupTargetCheckpoints, targetCpsPath);
  }

  if (tx.hasLive) {
    if ((guards === undefined || guards.liveMainTouched) && tx.backupLiveMain !== undefined && ops.existsSync(tx.backupLiveMain)) {
      safeRename(ops, tx.backupLiveMain, paths.mainPath);
    }
    if (guards === undefined || guards.liveHistTouched) {
      if (tx.hasLiveHistory) {
        if (prevHistPath !== undefined && ops.existsSync(prevHistPath)) {
          safeRename(ops, prevHistPath, paths.historyPath);
        } else if (tx.stagePrevHistory !== undefined && ops.existsSync(tx.stagePrevHistory)) {
          safeRename(ops, tx.stagePrevHistory, paths.historyPath);
        }
      } else if (ops.existsSync(paths.historyPath)) {
        ops.unlinkSync(paths.historyPath);
      }
    }
    if (guards === undefined || guards.liveCpsTouched) {
      if (tx.hasLiveCheckpoints) {
        if (prevCpsPath !== undefined && ops.existsSync(prevCpsPath)) {
          safeRename(ops, prevCpsPath, paths.checkpointsPath);
        } else if (tx.stagePrevCheckpoints !== undefined && ops.existsSync(tx.stagePrevCheckpoints)) {
          safeRename(ops, tx.stagePrevCheckpoints, paths.checkpointsPath);
        }
      } else if (ops.existsSync(paths.checkpointsPath)) {
        ops.unlinkSync(paths.checkpointsPath);
      }
    }
    cleanupFiles(ops, [prevMainPath, prevHistPath, prevCpsPath]);
  } else {
    if ((guards === undefined || guards.liveMainTouched) && ops.existsSync(paths.mainPath)) {
      ops.unlinkSync(paths.mainPath);
    }
    if (guards === undefined || guards.liveHistTouched) {
      if (tx.backupOrphanHistory !== undefined && ops.existsSync(tx.backupOrphanHistory)) {
        safeRename(ops, tx.backupOrphanHistory, paths.historyPath);
      } else if (ops.existsSync(paths.historyPath)) {
        ops.unlinkSync(paths.historyPath);
      }
    }
    if (guards === undefined || guards.liveCpsTouched) {
      if (tx.backupOrphanCheckpoints !== undefined && ops.existsSync(tx.backupOrphanCheckpoints)) {
        safeRename(ops, tx.backupOrphanCheckpoints, paths.checkpointsPath);
      } else if (ops.existsSync(paths.checkpointsPath)) {
        ops.unlinkSync(paths.checkpointsPath);
      }
    }
  }
  cleanupFiles(ops, [...txArtifactFiles(tx), paths.journalPath]);
}

/**
 * 幂等恢复未完成的磁盘事务日志：
 * - `preparing` 阶段：尚未进入提交点，安全清理暂存与日志，回滚到事务前原状；
 * - `rolling_back` 阶段：回滚中途失败/崩溃，按备份幂等重放回滚并清理产物；
 * - `committing` 阶段：暂存载荷已完整落盘，按事务类型安全前向补完（并在删目标归档前校验主档确属本事务目标，若实际已回滚主档则转入安全回滚），然后移除日志。
 */
export function recoverCampaignTx(
  ops: CampaignStoreFsOps,
  paths: CampaignTxPaths,
  expectedKey?: string,
): CampaignTxRecoveryResult {
  if (!ops.existsSync(paths.journalPath)) {
    cleanupStrayStageFiles(ops, paths);
    return { recovered: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(ops.readFileSync(paths.journalPath, 'utf8'));
  } catch {
    quarantineCorruptJournal(ops, paths);
    return { recovered: false };
  }
  if (!isCampaignTxRecord(parsed)) {
    quarantineCorruptJournal(ops, paths);
    return { recovered: false };
  }
  const tx = parsed;
  if (expectedKey !== undefined && tx.key !== expectedKey) {
    quarantineCorruptJournal(ops, paths);
    return { recovered: false };
  }

  if (tx.phase === 'preparing') {
    cleanupFiles(ops, [...txArtifactFiles(tx), paths.journalPath]);
    return { recovered: true, action: 'rolled_back' };
  }

  if (tx.phase === 'rolling_back') {
    switch (tx.kind) {
      case 'archive':
        rollbackArchiveTx(ops, paths, tx);
        return { recovered: true, action: 'rolled_back' };
      case 'replace_new':
        rollbackReplaceNewTx(ops, paths, tx);
        return { recovered: true, action: 'rolled_back' };
      case 'resume_baseline':
        rollbackResumeBaselineTx(ops, paths, tx);
        return { recovered: true, action: 'rolled_back' };
      case 'switch_archive':
        rollbackSwitchArchiveTx(ops, paths, tx);
        return { recovered: true, action: 'rolled_back' };
    }
  }

  switch (tx.kind) {
    case 'archive': {
      const archMain = paths.archivedMainPath(tx.archiveId);
      const archHist = paths.archivedHistoryPath(tx.archiveId);
      const archCps = paths.archivedCheckpointsPath(tx.archiveId);
      if (ops.existsSync(paths.mainPath) && !ops.existsSync(archMain)) {
        cleanupFiles(ops, [paths.journalPath]);
        return { recovered: true, action: 'rolled_back' };
      }
      if (tx.hasHistory && ops.existsSync(paths.historyPath) && !ops.existsSync(archHist)) {
        safeRename(ops, paths.historyPath, archHist);
      }
      if (tx.hasCheckpoints && ops.existsSync(paths.checkpointsPath) && !ops.existsSync(archCps)) {
        safeRename(ops, paths.checkpointsPath, archCps);
      }
      cleanupFiles(ops, [paths.journalPath]);
      return { recovered: true, action: 'completed' };
    }

    case 'replace_new': {
      if (ops.existsSync(tx.stageNextMain)) {
        if (tx.archiveCurrent && tx.archiveId !== undefined) {
          const archMain = paths.archivedMainPath(tx.archiveId);
          const archHist = paths.archivedHistoryPath(tx.archiveId);
          const archCps = paths.archivedCheckpointsPath(tx.archiveId);
          if (ops.existsSync(paths.mainPath) && !ops.existsSync(archMain)) {
            safeRename(ops, paths.mainPath, archMain);
          }
          if (tx.hasLiveHistory && ops.existsSync(paths.historyPath) && !ops.existsSync(archHist)) {
            safeRename(ops, paths.historyPath, archHist);
          }
          if (tx.hasLiveCheckpoints && ops.existsSync(paths.checkpointsPath) && !ops.existsSync(archCps)) {
            safeRename(ops, paths.checkpointsPath, archCps);
          }
        } else {
          if (tx.hasLiveHistory && ops.existsSync(paths.historyPath)) ops.unlinkSync(paths.historyPath);
          if (tx.hasLiveCheckpoints && ops.existsSync(paths.checkpointsPath)) ops.unlinkSync(paths.checkpointsPath);
        }
        safeRename(ops, tx.stageNextMain, paths.mainPath);
      }
      cleanupFiles(ops, [...txArtifactFiles(tx), paths.journalPath]);
      return { recovered: true, action: 'completed' };
    }

    case 'resume_baseline': {
      if (ops.existsSync(tx.stageNextMain)) {
        safeRename(ops, tx.stageNextMain, paths.mainPath);
      }
      if (tx.stageNextCheckpoints !== undefined && ops.existsSync(tx.stageNextCheckpoints)) {
        safeRename(ops, tx.stageNextCheckpoints, paths.checkpointsPath);
      }
      cleanupFiles(ops, [...txArtifactFiles(tx), paths.journalPath]);
      return { recovered: true, action: 'completed' };
    }

    case 'switch_archive': {
      // 防御极窄窗口：若进程在回滚已还原主档、但尚未落盘 rolling_back 日志时崩溃，
      // 此时 stageTargetMain 已不在且 live 主档内容并不匹配本 tx 目标哈希 → 转入安全回滚，绝不误删目标归档！
      if (!ops.existsSync(tx.stageTargetMain)) {
        const liveMatchesTarget = ops.existsSync(paths.mainPath)
          && sha256Text(ops.readFileSync(paths.mainPath, 'utf8')) === tx.targetMainSha256;
        if (!liveMatchesTarget) {
          markRollingBack(ops, paths, tx);
          rollbackSwitchArchiveTx(ops, paths, tx);
          return { recovered: true, action: 'rolled_back' };
        }
      }

      if (tx.hasLive && tx.prevArchiveId !== undefined) {
        if (tx.stagePrevMain !== undefined && ops.existsSync(tx.stagePrevMain)) {
          safeRename(ops, tx.stagePrevMain, paths.archivedMainPath(tx.prevArchiveId));
        }
        if (tx.stagePrevHistory !== undefined && ops.existsSync(tx.stagePrevHistory)) {
          safeRename(ops, tx.stagePrevHistory, paths.archivedHistoryPath(tx.prevArchiveId));
        }
        if (tx.stagePrevCheckpoints !== undefined && ops.existsSync(tx.stagePrevCheckpoints)) {
          safeRename(ops, tx.stagePrevCheckpoints, paths.archivedCheckpointsPath(tx.prevArchiveId));
        }
      }
      if (ops.existsSync(tx.stageTargetMain)) {
        safeRename(ops, tx.stageTargetMain, paths.mainPath);
      }
      if (tx.stageTargetHistory !== undefined) {
        if (ops.existsSync(tx.stageTargetHistory)) {
          safeRename(ops, tx.stageTargetHistory, paths.historyPath);
        }
      } else if (ops.existsSync(paths.historyPath)) {
        ops.unlinkSync(paths.historyPath);
      }
      if (tx.stageTargetCheckpoints !== undefined) {
        if (ops.existsSync(tx.stageTargetCheckpoints)) {
          safeRename(ops, tx.stageTargetCheckpoints, paths.checkpointsPath);
        }
      } else if (ops.existsSync(paths.checkpointsPath)) {
        ops.unlinkSync(paths.checkpointsPath);
      }

      // 删目标归档前再次校验目标主档内容与附属文件均确已就位
      const liveReady = ops.existsSync(paths.mainPath)
        && sha256Text(ops.readFileSync(paths.mainPath, 'utf8')) === tx.targetMainSha256
        && (!tx.hasTargetHistory || ops.existsSync(paths.historyPath))
        && (!tx.hasTargetCheckpoints || ops.existsSync(paths.checkpointsPath));
      if (!liveReady) {
        markRollingBack(ops, paths, tx);
        rollbackSwitchArchiveTx(ops, paths, tx);
        return { recovered: true, action: 'rolled_back' };
      }

      const targetMain = paths.archivedMainPath(tx.targetArchiveId);
      const targetHist = paths.archivedHistoryPath(tx.targetArchiveId);
      const targetCps = paths.archivedCheckpointsPath(tx.targetArchiveId);
      if (ops.existsSync(targetMain)) ops.unlinkSync(targetMain);
      if (tx.hasTargetHistory && ops.existsSync(targetHist)) ops.unlinkSync(targetHist);
      if (tx.hasTargetCheckpoints && ops.existsSync(targetCps)) ops.unlinkSync(targetCps);

      cleanupFiles(ops, [...txArtifactFiles(tx), paths.journalPath]);
      return { recovered: true, action: 'completed' };
    }
  }
}

export function executeArchiveTx(
  ops: CampaignStoreFsOps,
  paths: CampaignTxPaths,
  key: string,
  now: number,
): { path: string; archiveId: string } | undefined {
  recoverCampaignTx(ops, paths, key);
  if (!ops.existsSync(paths.mainPath)) return undefined;

  const txId = randomUUID();
  const archiveId = allocateArchiveId(ops, paths, now);
  const archMain = paths.archivedMainPath(archiveId);
  const archHist = paths.archivedHistoryPath(archiveId);
  const archCps = paths.archivedCheckpointsPath(archiveId);
  const hasHistory = ops.existsSync(paths.historyPath);
  const hasCheckpoints = ops.existsSync(paths.checkpointsPath);

  const tx: Extract<CampaignTxRecord, { kind: 'archive' }> = {
    version: 1,
    txId,
    key,
    kind: 'archive',
    phase: 'preparing',
    startedAt: now,
    archiveId,
    hasHistory,
    hasCheckpoints,
  };

  try {
    writeJournal(ops, paths, tx);
    tx.phase = 'committing';
    writeJournal(ops, paths, tx);
  } catch (err) {
    cleanupFiles(ops, [paths.journalPath]);
    throw err;
  }

  try {
    safeRename(ops, paths.mainPath, archMain);
    if (hasHistory && ops.existsSync(paths.historyPath)) {
      safeRename(ops, paths.historyPath, archHist);
    }
    if (hasCheckpoints && ops.existsSync(paths.checkpointsPath)) {
      safeRename(ops, paths.checkpointsPath, archCps);
    }
    cleanupFiles(ops, [paths.journalPath]);
    return { path: archMain, archiveId };
  } catch (err) {
    markRollingBack(ops, paths, tx);
    // 回滚必须全部成功才清理 journal，任何一步再失败则保留日志供恢复
    rollbackArchiveTx(ops, paths, tx);
    throw err;
  }
}

export function executeReplaceNewTx(
  ops: CampaignStoreFsOps,
  paths: CampaignTxPaths,
  key: string,
  nextCampaign: unknown,
  options: { archiveCurrent?: boolean; now: number },
): { archivedPath?: string; archiveId?: string } {
  recoverCampaignTx(ops, paths, key);

  const txId = randomUUID();
  const hasLiveMain = ops.existsSync(paths.mainPath);
  const hasLiveHistory = ops.existsSync(paths.historyPath);
  const hasLiveCheckpoints = ops.existsSync(paths.checkpointsPath);
  const archiveCurrent = hasLiveMain && (options.archiveCurrent ?? true);
  const archiveId = archiveCurrent ? allocateArchiveId(ops, paths, options.now) : undefined;
  const stageNextMain = stageFile(paths, txId, 'next-main');
  const backupLiveMain = !archiveCurrent && hasLiveMain ? stageFile(paths, txId, 'backup-main') : undefined;
  const backupLiveHistory = !archiveCurrent && hasLiveHistory ? stageFile(paths, txId, 'backup-hist') : undefined;
  const backupLiveCheckpoints = !archiveCurrent && hasLiveCheckpoints ? stageFile(paths, txId, 'backup-cps') : undefined;

  const tx: Extract<CampaignTxRecord, { kind: 'replace_new' }> = {
    version: 1,
    txId,
    key,
    kind: 'replace_new',
    phase: 'preparing',
    startedAt: options.now,
    stageNextMain,
    archiveCurrent,
    ...(archiveId !== undefined ? { archiveId } : {}),
    hasLiveMain,
    hasLiveHistory,
    hasLiveCheckpoints,
    ...(backupLiveMain !== undefined ? { backupLiveMain } : {}),
    ...(backupLiveHistory !== undefined ? { backupLiveHistory } : {}),
    ...(backupLiveCheckpoints !== undefined ? { backupLiveCheckpoints } : {}),
  };

  try {
    // 先写 preparing 日志再落暂存文件，确保崩溃后一定能靠日志清干净
    writeJournal(ops, paths, tx);
    ops.writeJsonAtomic(stageNextMain, nextCampaign, { indent: 2, trailingNewline: true });
    if (backupLiveMain !== undefined) {
      ops.writeTextAtomic(backupLiveMain, ops.readFileSync(paths.mainPath, 'utf8'));
    }
    if (backupLiveHistory !== undefined) {
      ops.writeTextAtomic(backupLiveHistory, ops.readFileSync(paths.historyPath, 'utf8'));
    }
    if (backupLiveCheckpoints !== undefined) {
      ops.writeTextAtomic(backupLiveCheckpoints, ops.readFileSync(paths.checkpointsPath, 'utf8'));
    }
    tx.phase = 'committing';
    writeJournal(ops, paths, tx);
  } catch (err) {
    cleanupFiles(ops, [...txArtifactFiles(tx), paths.journalPath]);
    throw err;
  }

  const archMain = archiveId !== undefined ? paths.archivedMainPath(archiveId) : undefined;
  const archHist = archiveId !== undefined ? paths.archivedHistoryPath(archiveId) : undefined;
  const archCps = archiveId !== undefined ? paths.archivedCheckpointsPath(archiveId) : undefined;

  try {
    if (archiveCurrent && archMain !== undefined && archHist !== undefined && archCps !== undefined) {
      if (ops.existsSync(paths.mainPath)) safeRename(ops, paths.mainPath, archMain);
      if (hasLiveHistory && ops.existsSync(paths.historyPath)) safeRename(ops, paths.historyPath, archHist);
      if (hasLiveCheckpoints && ops.existsSync(paths.checkpointsPath)) safeRename(ops, paths.checkpointsPath, archCps);
    } else {
      if (hasLiveHistory && ops.existsSync(paths.historyPath)) ops.unlinkSync(paths.historyPath);
      if (hasLiveCheckpoints && ops.existsSync(paths.checkpointsPath)) ops.unlinkSync(paths.checkpointsPath);
    }
    safeRename(ops, stageNextMain, paths.mainPath);
    cleanupFiles(ops, [backupLiveMain, backupLiveHistory, backupLiveCheckpoints, paths.journalPath]);
    return {
      ...(archMain !== undefined ? { archivedPath: archMain } : {}),
      ...(archiveId !== undefined ? { archiveId } : {}),
    };
  } catch (err) {
    markRollingBack(ops, paths, tx);
    // 回滚全部成功才清除 backup 与 journal；回滚自身失败则保留日志与备份以便恢复
    rollbackReplaceNewTx(ops, paths, tx);
    throw err;
  }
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
  const txId = randomUUID();
  const stageNextMain = stageFile(paths, txId, 'next-main');
  const stageNextCheckpoints = params.nextCheckpoints !== undefined ? stageFile(paths, txId, 'next-cps') : undefined;
  const backupLiveMain = stageFile(paths, txId, 'backup-main');
  const hadLiveCheckpoints = ops.existsSync(paths.checkpointsPath);
  const backupLiveCheckpoints = stageNextCheckpoints !== undefined && hadLiveCheckpoints
    ? stageFile(paths, txId, 'backup-cps')
    : undefined;

  const tx: Extract<CampaignTxRecord, { kind: 'resume_baseline' }> = {
    version: 1,
    txId,
    key,
    kind: 'resume_baseline',
    phase: 'preparing',
    startedAt: params.now,
    stageNextMain,
    ...(stageNextCheckpoints !== undefined ? { stageNextCheckpoints } : {}),
    backupLiveMain,
    ...(backupLiveCheckpoints !== undefined ? { backupLiveCheckpoints } : {}),
    hadLiveCheckpoints,
  };

  try {
    writeJournal(ops, paths, tx);
    ops.writeJsonAtomic(stageNextMain, params.nextCampaign, { indent: 2, trailingNewline: true });
    if (stageNextCheckpoints !== undefined) {
      ops.writeJsonAtomic(stageNextCheckpoints, params.nextCheckpoints);
    }
    ops.writeTextAtomic(backupLiveMain, params.rawLiveMain);
    if (backupLiveCheckpoints !== undefined) {
      ops.writeTextAtomic(backupLiveCheckpoints, ops.readFileSync(paths.checkpointsPath, 'utf8'));
    }
    tx.phase = 'committing';
    writeJournal(ops, paths, tx);
  } catch (err) {
    cleanupFiles(ops, [...txArtifactFiles(tx), paths.journalPath]);
    throw err;
  }

  try {
    safeRename(ops, stageNextMain, paths.mainPath);
    if (stageNextCheckpoints !== undefined) {
      safeRename(ops, stageNextCheckpoints, paths.checkpointsPath);
    }
    cleanupFiles(ops, [backupLiveMain, backupLiveCheckpoints, paths.journalPath]);
  } catch (err) {
    markRollingBack(ops, paths, tx);
    rollbackResumeBaselineTx(ops, paths, tx);
    throw err;
  }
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
  const txId = randomUUID();
  const targetMainPath = paths.archivedMainPath(params.targetArchiveId);
  const targetHistPath = paths.archivedHistoryPath(params.targetArchiveId);
  const targetCpsPath = paths.archivedCheckpointsPath(params.targetArchiveId);
  const hasTargetHistory = ops.existsSync(targetHistPath);
  const hasTargetCheckpoints = ops.existsSync(targetCpsPath);

  const hasLiveHistory = ops.existsSync(paths.historyPath);
  const hasLiveCheckpoints = ops.existsSync(paths.checkpointsPath);
  const prevArchiveId = params.hasLive
    ? allocateArchiveId(ops, paths, params.now, params.targetArchiveId)
    : undefined;

  const serializedRestored = `${JSON.stringify(params.restoredCampaign, null, 2)}\n`;
  const targetMainSha256 = sha256Text(serializedRestored);

  const stageTargetMain = stageFile(paths, txId, 'target-main');
  const stageTargetHistory = hasTargetHistory ? stageFile(paths, txId, 'target-hist') : undefined;
  const stageTargetCheckpoints = hasTargetCheckpoints ? stageFile(paths, txId, 'target-cps') : undefined;
  const backupTargetMain = stageFile(paths, txId, 'backup-target-main');
  const backupTargetHistory = hasTargetHistory ? stageFile(paths, txId, 'backup-target-hist') : undefined;
  const backupTargetCheckpoints = hasTargetCheckpoints ? stageFile(paths, txId, 'backup-target-cps') : undefined;

  const stagePrevMain = params.hasLive ? stageFile(paths, txId, 'prev-main') : undefined;
  const stagePrevHistory = params.hasLive && hasLiveHistory ? stageFile(paths, txId, 'prev-hist') : undefined;
  const stagePrevCheckpoints = params.hasLive && hasLiveCheckpoints ? stageFile(paths, txId, 'prev-cps') : undefined;
  const backupLiveMain = params.hasLive ? stageFile(paths, txId, 'backup-live-main') : undefined;
  const backupOrphanHistory = !params.hasLive && hasLiveHistory ? stageFile(paths, txId, 'backup-orphan-hist') : undefined;
  const backupOrphanCheckpoints = !params.hasLive && hasLiveCheckpoints ? stageFile(paths, txId, 'backup-orphan-cps') : undefined;

  const tx: Extract<CampaignTxRecord, { kind: 'switch_archive' }> = {
    version: 1,
    txId,
    key,
    kind: 'switch_archive',
    phase: 'preparing',
    startedAt: params.now,
    targetArchiveId: params.targetArchiveId,
    targetMainSha256,
    hasTargetHistory,
    hasTargetCheckpoints,
    stageTargetMain,
    ...(stageTargetHistory !== undefined ? { stageTargetHistory } : {}),
    ...(stageTargetCheckpoints !== undefined ? { stageTargetCheckpoints } : {}),
    backupTargetMain,
    ...(backupTargetHistory !== undefined ? { backupTargetHistory } : {}),
    ...(backupTargetCheckpoints !== undefined ? { backupTargetCheckpoints } : {}),
    hasLive: params.hasLive,
    ...(prevArchiveId !== undefined ? { prevArchiveId } : {}),
    hasLiveHistory,
    hasLiveCheckpoints,
    ...(stagePrevMain !== undefined ? { stagePrevMain } : {}),
    ...(stagePrevHistory !== undefined ? { stagePrevHistory } : {}),
    ...(stagePrevCheckpoints !== undefined ? { stagePrevCheckpoints } : {}),
    ...(backupLiveMain !== undefined ? { backupLiveMain } : {}),
    ...(backupOrphanHistory !== undefined ? { backupOrphanHistory } : {}),
    ...(backupOrphanCheckpoints !== undefined ? { backupOrphanCheckpoints } : {}),
  };

  try {
    writeJournal(ops, paths, tx);
    ops.writeTextAtomic(stageTargetMain, serializedRestored);
    ops.writeTextAtomic(backupTargetMain, ops.readFileSync(targetMainPath, 'utf8'));
    if (stageTargetHistory !== undefined && backupTargetHistory !== undefined) {
      const raw = ops.readFileSync(targetHistPath, 'utf8');
      ops.writeTextAtomic(stageTargetHistory, raw);
      ops.writeTextAtomic(backupTargetHistory, raw);
    }
    if (stageTargetCheckpoints !== undefined && backupTargetCheckpoints !== undefined) {
      const raw = ops.readFileSync(targetCpsPath, 'utf8');
      ops.writeTextAtomic(stageTargetCheckpoints, raw);
      ops.writeTextAtomic(backupTargetCheckpoints, raw);
    }
    if (params.hasLive && stagePrevMain !== undefined && backupLiveMain !== undefined) {
      const rawLive = ops.readFileSync(paths.mainPath, 'utf8');
      ops.writeTextAtomic(backupLiveMain, rawLive);
      if (params.archivedLiveCampaign !== undefined) {
        ops.writeJsonAtomic(stagePrevMain, params.archivedLiveCampaign, { indent: 2, trailingNewline: true });
      } else {
        // 原主档存在但解析失败时，原文保留进归档而非静默丢弃
        ops.writeTextAtomic(stagePrevMain, rawLive);
      }
      if (stagePrevHistory !== undefined) {
        ops.writeTextAtomic(stagePrevHistory, ops.readFileSync(paths.historyPath, 'utf8'));
      }
      if (stagePrevCheckpoints !== undefined) {
        ops.writeTextAtomic(stagePrevCheckpoints, ops.readFileSync(paths.checkpointsPath, 'utf8'));
      }
    } else {
      if (backupOrphanHistory !== undefined) {
        ops.writeTextAtomic(backupOrphanHistory, ops.readFileSync(paths.historyPath, 'utf8'));
      }
      if (backupOrphanCheckpoints !== undefined) {
        ops.writeTextAtomic(backupOrphanCheckpoints, ops.readFileSync(paths.checkpointsPath, 'utf8'));
      }
    }
    tx.phase = 'committing';
    writeJournal(ops, paths, tx);
  } catch (err) {
    cleanupFiles(ops, [...txArtifactFiles(tx), paths.journalPath]);
    throw err;
  }

  const prevMainPath = prevArchiveId !== undefined ? paths.archivedMainPath(prevArchiveId) : undefined;
  const prevHistPath = prevArchiveId !== undefined ? paths.archivedHistoryPath(prevArchiveId) : undefined;
  const prevCpsPath = prevArchiveId !== undefined ? paths.archivedCheckpointsPath(prevArchiveId) : undefined;

  const guards = {
    liveMainTouched: false,
    liveHistTouched: false,
    liveCpsTouched: false,
    targetMainUnlinked: false,
    targetHistUnlinked: false,
    targetCpsUnlinked: false,
  };

  try {
    // 1) 把上一份主档与附属历史/检查点暂存迁入正式归档位
    if (params.hasLive && stagePrevMain !== undefined && prevMainPath !== undefined && prevHistPath !== undefined && prevCpsPath !== undefined) {
      safeRename(ops, stagePrevMain, prevMainPath);
      if (stagePrevHistory !== undefined) safeRename(ops, stagePrevHistory, prevHistPath);
      if (stagePrevCheckpoints !== undefined) safeRename(ops, stagePrevCheckpoints, prevCpsPath);
    }

    // 2) 把目标归档主档与附属历史/检查点完整迁入活动主位置（裸归档则清理旧残留）
    safeRename(ops, stageTargetMain, paths.mainPath);
    guards.liveMainTouched = true;
    if (stageTargetHistory !== undefined) {
      safeRename(ops, stageTargetHistory, paths.historyPath);
      guards.liveHistTouched = true;
    } else if (ops.existsSync(paths.historyPath)) {
      ops.unlinkSync(paths.historyPath);
      guards.liveHistTouched = true;
    }
    if (stageTargetCheckpoints !== undefined) {
      safeRename(ops, stageTargetCheckpoints, paths.checkpointsPath);
      guards.liveCpsTouched = true;
    } else if (ops.existsSync(paths.checkpointsPath)) {
      ops.unlinkSync(paths.checkpointsPath);
      guards.liveCpsTouched = true;
    }

    // 3) 仅在目标主档、history、checkpoints 全数就位后，才删除目标归档文件
    if (ops.existsSync(targetMainPath)) {
      ops.unlinkSync(targetMainPath);
      guards.targetMainUnlinked = true;
    }
    if (hasTargetHistory && ops.existsSync(targetHistPath)) {
      ops.unlinkSync(targetHistPath);
      guards.targetHistUnlinked = true;
    }
    if (hasTargetCheckpoints && ops.existsSync(targetCpsPath)) {
      ops.unlinkSync(targetCpsPath);
      guards.targetCpsUnlinked = true;
    }

    // 4) 清理备份与事务日志
    cleanupFiles(ops, [
      backupTargetMain,
      backupTargetHistory,
      backupTargetCheckpoints,
      backupLiveMain,
      backupOrphanHistory,
      backupOrphanCheckpoints,
      paths.journalPath,
    ]);
    return { ...(prevArchiveId !== undefined ? { prevArchiveId } : {}) };
  } catch (err) {
    markRollingBack(ops, paths, tx);
    // 只有回滚完全成功才清除备份与日志；回滚自身再遇异常时保留全部现场产物供后续恢复
    rollbackSwitchArchiveTx(ops, paths, tx, guards);
    throw err;
  }
}
