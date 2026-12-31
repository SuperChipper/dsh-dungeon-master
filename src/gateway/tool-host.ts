import type { ImQQBotConfig } from '../config.ts';
import type { DshAgent, SessionManager } from '../session/index.ts';
import { isSensitivePath } from '../shared/file-access.ts';
import { canonical, sensitivePathsApply, type ToolGuardSession } from '../shared/tool-guard.ts';
import { resolveTmpDir } from '../media/tmp-dir.ts';
import { MEDIA_ROOT } from '../media/media-cleaner.ts';

/** 仅供随包工具使用，不把原始凭据、会话对象或投递路径广播给其他插件。 */
export interface ToolHost {
  readonly cwd: string;
  readonly tmpDir: string;
  readonly mediaDir: string;
  readonly hasOwner: boolean;
  peer(agent: unknown): ToolGuardSession | undefined;
  isFullAccess(peer: ToolGuardSession): boolean;
  isSensitive(peer: ToolGuardSession, path: string): boolean;
  onFileDelivered(listener: (path: string) => void): () => void;
  syncTools(): void;
}

export type MountTools = (host: ToolHost) => Promise<void>;

export function createToolHost(config: ImQQBotConfig, manager: Pick<SessionManager, 'findByAgent' | 'toolAccess' | 'sessionToolScope'>) {
  const listeners = new Set<(path: string) => void>();
  const isFullAccess = (peer: ToolGuardSession) => manager.toolAccess?.isFullAccess(peer) === true;
  const host: ToolHost = {
    cwd: config.cwd || process.cwd(),
    tmpDir: resolveTmpDir(config),
    mediaDir: MEDIA_ROOT,
    hasOwner: !!config.ownerOpenid?.trim(),
    peer(agent) {
      const record = agent === undefined ? undefined : manager.findByAgent(agent as DshAgent);
      return record && { scope: record.scope, peerId: record.peerId };
    },
    isFullAccess,
    isSensitive: (peer, path) => sensitivePathsApply(config, isFullAccess(peer))
      && (isSensitivePath(path, config) || isSensitivePath(canonical(path), config)),
    onFileDelivered(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    syncTools: () => manager.sessionToolScope?.resyncAll(),
  };
  return { host, fileDelivered(path: string) { for (const listener of listeners) listener(path); } };
}
