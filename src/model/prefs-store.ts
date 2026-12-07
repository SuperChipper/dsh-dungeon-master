/**
 * PrefsStore — per-peer 会话偏好持久化（模型 + preset）
 *
 * 隔离文件 I/O 操作，便于单元测试时 mock。
 * 存储路径：~/.dsh-qqbot/model-prefs.json
 */
import { readFileSync, existsSync } from 'node:fs';
import { writeJsonAtomic } from '../shared/atomic-fs.ts';
import { qqbotModelPrefsPath } from '../shared/paths.ts';
import { normalizeModelRoute, type ModelRoute } from './types.ts';

/** 日志回调（可选） */
type DebugFn = (msg: string) => void;

/** 隔离偏好文件结构 */
interface PrefsFile {
  overrides: Record<string, ModelRoute>;
  /** 全局故障转移路由：不按会话，所有会话共享一份 */
  failover?: ModelRoute;
  /** sessionKey → 最新 sessionId（fork 后更新，用于重启后恢复到 fork 后的会话） */
  sessionIds: Record<string, string>;
  /** sessionKey → preset id（per-peer preset 覆盖） */
  presets: Record<string, string>;
}

/** 磁盘偏好文件的只读会话绑定快照（供定时任务审计与宿主唤醒反查） */
export interface StoredPrefsSnapshot {
  readonly sessionIds: Record<string, string>;
  readonly knownKeys: string[];
}

/** 只读加载磁盘上的 `model-prefs.json` 会话绑定快照；缺失或损坏时返回空快照 */
export function readStoredPrefsSnapshot(prefsPath: string = qqbotModelPrefsPath()): StoredPrefsSnapshot {
  const sessionIds: Record<string, string> = {};
  const keys = new Set<string>();
  try {
    if (!existsSync(prefsPath)) return { sessionIds, knownKeys: [] };
    const data = JSON.parse(readFileSync(prefsPath, 'utf8')) as Partial<PrefsFile>;
    if (data.sessionIds && typeof data.sessionIds === 'object') {
      for (const [key, sessionId] of Object.entries(data.sessionIds)) {
        if (typeof sessionId === 'string' && sessionId) {
          sessionIds[key] = sessionId;
          keys.add(key);
        }
      }
    }
    if (data.overrides && typeof data.overrides === 'object') {
      for (const key of Object.keys(data.overrides)) {
        if (key) keys.add(key);
      }
    }
    if (data.presets && typeof data.presets === 'object') {
      for (const key of Object.keys(data.presets)) {
        if (key) keys.add(key);
      }
    }
  } catch {
    // 读取失败时安全退回空快照
  }
  return { sessionIds, knownKeys: [...keys] };
}

export class PrefsStore {
  /** per-peer 模型偏好（内存态） */
  private overrides = new Map<string, ModelRoute>();
  /** per-peer 最新 sessionId（fork 后更新，内存态） */
  private sessionIds = new Map<string, string>();
  /** 全局故障转移路由（运行期写入，落盘后重启仍生效） */
  private failover: ModelRoute | undefined;
  /** per-peer preset 偏好（内存态） */
  private presets = new Map<string, string>();
  /** 隔离偏好文件路径 */
  private readonly prefsPath: string;
  private readonly debugLog?: DebugFn;

  constructor(debugLog?: DebugFn) {
    this.prefsPath = qqbotModelPrefsPath();
    this.debugLog = debugLog;
    this.load();
  }

  // ── Failover 操作 ──

  /** 当前全局故障转移路由；没有就返回 undefined */
  getFailover(): ModelRoute | undefined {
    return this.failover;
  }

  setFailover(route: ModelRoute): void {
    this.failover = normalizeModelRoute(route);
    this.write();
  }

  clearFailover(): boolean {
    const had = this.failover !== undefined;
    this.failover = undefined;
    if (had) this.write();
    return had;
  }

  // ── Override 操作 ──

  getOverride(sessionKey: string): ModelRoute | undefined {
    return this.overrides.get(sessionKey);
  }

  setOverride(sessionKey: string, route: ModelRoute): void {
    this.overrides.set(sessionKey, normalizeModelRoute(route));
    this.write();
  }

  clearOverride(sessionKey: string): boolean {
    const deleted = this.overrides.delete(sessionKey);
    if (deleted) this.write();
    return deleted;
  }

  hasOverride(sessionKey: string): boolean {
    return this.overrides.has(sessionKey);
  }

  // ── SessionId 操作 ──

  getSessionId(sessionKey: string): string | undefined {
    return this.sessionIds.get(sessionKey);
  }

  setSessionId(sessionKey: string, sessionId: string): void {
    this.sessionIds.set(sessionKey, sessionId);
    this.write();
  }

  clearSessionId(sessionKey: string): boolean {
    const deleted = this.sessionIds.delete(sessionKey);
    if (deleted) this.write();
    return deleted;
  }

  /** 按 sessionId 反查对应的 sessionKey（用于 Web UI 外部切换同步回 model-prefs.json） */
  findSessionKeyBySessionId(sessionId: string, keyPrefix?: string): string | undefined {
    if (!sessionId) return undefined;
    for (const [key, storedId] of this.sessionIds.entries()) {
      if (storedId !== sessionId) continue;
      if (keyPrefix && !key.startsWith(keyPrefix)) continue;
      return key;
    }
    return undefined;
  }

  /** 列出当前偏好账本中所有已知的 sessionKey（含仅存有 override/preset、尚未落盘 sessionIds 的派生 ID 会话） */
  listKnownSessionKeys(keyPrefix?: string): string[] {
    const keys = new Set<string>();
    for (const map of [this.sessionIds, this.overrides, this.presets] as const) {
      for (const key of map.keys()) {
        if (!key) continue;
        if (keyPrefix && !key.startsWith(keyPrefix)) continue;
        keys.add(key);
      }
    }
    return [...keys];
  }

  // ── Preset 操作 ──

  getPreset(sessionKey: string): string | undefined {
    return this.presets.get(sessionKey);
  }

  setPreset(sessionKey: string, presetId: string): void {
    this.presets.set(sessionKey, presetId);
    this.write();
  }

  clearPreset(sessionKey: string): boolean {
    const deleted = this.presets.delete(sessionKey);
    if (deleted) this.write();
    return deleted;
  }

  // ── 私有方法 ──

  private load(): void {
    try {
      if (!existsSync(this.prefsPath)) return;
      const content = readFileSync(this.prefsPath, 'utf8');
      const data = JSON.parse(content) as PrefsFile;
      if (data.overrides && typeof data.overrides === 'object') {
        for (const [key, route] of Object.entries(data.overrides)) {
          if (route.provider && route.model) {
            this.overrides.set(key, normalizeModelRoute(route));
          }
        }
      }
      if (data.sessionIds && typeof data.sessionIds === 'object') {
        for (const [key, sessionId] of Object.entries(data.sessionIds)) {
          if (typeof sessionId === 'string' && sessionId) {
            this.sessionIds.set(key, sessionId);
          }
        }
      }
      if (data.failover && data.failover.provider && data.failover.model) {
        this.failover = normalizeModelRoute(data.failover);
      }
      if (data.presets && typeof data.presets === 'object') {
        for (const [key, presetId] of Object.entries(data.presets)) {
          if (typeof presetId === 'string' && presetId) {
            this.presets.set(key, presetId);
          }
        }
      }
    } catch (err) {
      this.debugLog?.(`loadPrefs failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private write(): void {
    try {
      const data: PrefsFile = {
        overrides: Object.fromEntries(this.overrides.entries()),
        ...(this.failover === undefined ? {} : { failover: this.failover }),
        sessionIds: Object.fromEntries(this.sessionIds.entries()),
        presets: Object.fromEntries(this.presets.entries()),
      };
      writeJsonAtomic(this.prefsPath, data, { indent: 2 });
    } catch (err) {
      this.debugLog?.(`writePrefs failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
