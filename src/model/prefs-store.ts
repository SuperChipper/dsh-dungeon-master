/**
 * 模型按聊天和人设保存；会话绑定和 preset 仍按聊天保存。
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
  /** 尚未访问的旧偏好，等知道当前人设时再逐个迁移。 */
  overrides?: Record<string, ModelRoute>;
  personaOverrides: Record<string, Record<string, ModelRoute>>;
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

function readPrefs(path: string, debugLog?: DebugFn): Partial<PrefsFile> {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) ?? {} : {};
  } catch (err) {
    debugLog?.(`loadPrefs failed: ${err instanceof Error ? err.message : String(err)}`);
    return {};
  }
}

function bindings(values?: Record<string, string>) {
  if (!values || typeof values !== 'object') return [];
  return Object.entries(values).filter(([, value]) => typeof value === 'string' && value);
}

function readRoutes(values?: Record<string, ModelRoute>) {
  const routes = new Map<string, ModelRoute>();
  for (const [key, route] of Object.entries(values ?? {})) {
    if (route?.provider && route.model) routes.set(key, normalizeModelRoute(route));
  }
  return routes;
}

/** 只读加载磁盘上的 `model-prefs.json` 会话绑定快照；缺失或损坏时返回空快照 */
export function readStoredPrefsSnapshot(prefsPath: string = qqbotModelPrefsPath()): StoredPrefsSnapshot {
  const data = readPrefs(prefsPath);
  const sessionIds = Object.fromEntries(bindings(data.sessionIds));
  const keys = new Set(Object.keys(sessionIds));
  for (const table of [data.overrides, data.personaOverrides, data.presets]) {
    if (!table || typeof table !== 'object') continue;
    for (const key of Object.keys(table)) if (key) keys.add(key);
  }
  return { sessionIds, knownKeys: [...keys] };
}

export class PrefsStore {
  private readonly overrides: Map<string, ModelRoute>;
  private readonly personaOverrides = new Map<string, Map<string, ModelRoute>>();
  private readonly sessionIds: Map<string, string>;
  private readonly presets: Map<string, string>;
  private failover: ModelRoute | undefined;

  constructor(
    private readonly debugLog?: DebugFn,
    private readonly currentPersona: (key: string) => string = () => 'default',
    private readonly prefsPath = qqbotModelPrefsPath(),
  ) {
    const data = readPrefs(prefsPath, debugLog);
    this.sessionIds = new Map(bindings(data.sessionIds));
    this.presets = new Map(bindings(data.presets));
    this.overrides = readRoutes(data.overrides);
    for (const [key, values] of Object.entries(data.personaOverrides ?? {})) {
      const routes = readRoutes(values);
      if (routes.size) this.personaOverrides.set(key, routes);
    }
    if (data.failover?.provider && data.failover.model) this.failover = normalizeModelRoute(data.failover);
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

  /** 即便首次访问是咨询其他人设，旧偏好也只属于当前人设。写操作与迁移合并落盘。 */
  private personaSlot(key: string, personaId?: string) {
    const routes = this.personaOverrides.get(key) ?? new Map<string, ModelRoute>();
    const legacy = this.overrides.get(key);
    if (legacy) {
      const active = this.currentPersona(key);
      if (!routes.has(active)) routes.set(active, legacy);
      this.personaOverrides.set(key, routes);
      this.overrides.delete(key);
      personaId ??= active;
    }
    return { routes, id: personaId ?? this.currentPersona(key), migrated: !!legacy };
  }

  getOverride(sessionKey: string, personaId?: string): ModelRoute | undefined {
    if (!this.personaOverrides.has(sessionKey) && !this.overrides.has(sessionKey)) return;
    const { routes, id, migrated } = this.personaSlot(sessionKey, personaId);
    if (migrated) this.write();
    return routes.get(id);
  }

  setOverride(sessionKey: string, route: ModelRoute, personaId?: string): void {
    const { routes, id } = this.personaSlot(sessionKey, personaId);
    routes.set(id, normalizeModelRoute(route));
    this.personaOverrides.set(sessionKey, routes);
    this.write();
  }

  clearOverride(sessionKey: string, personaId?: string): boolean {
    const { routes, id, migrated } = this.personaSlot(sessionKey, personaId);
    const deleted = routes.delete(id);
    if (!routes.size) this.personaOverrides.delete(sessionKey);
    if (deleted || migrated) this.write();
    return deleted;
  }

  hasOverride(sessionKey: string, personaId?: string): boolean {
    // 旧偏好必归当前人设。批量检查故障转移资格时无需提前迁移尚未访问的聊天。
    if (personaId === undefined && this.overrides.has(sessionKey)) return true;
    return this.getOverride(sessionKey, personaId) !== undefined;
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
    for (const map of [this.sessionIds, this.overrides, this.personaOverrides, this.presets]) {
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

  private write(): void {
    try {
      const data: PrefsFile = {
        ...(this.overrides.size && { overrides: Object.fromEntries(this.overrides) }),
        personaOverrides: Object.fromEntries(
          Array.from(this.personaOverrides, ([key, routes]) => [key, Object.fromEntries(routes)]),
        ),
        ...(this.failover === undefined ? {} : { failover: this.failover }),
        sessionIds: Object.fromEntries(this.sessionIds),
        presets: Object.fromEntries(this.presets),
      };
      writeJsonAtomic(this.prefsPath, data, { indent: 2 });
    } catch (err) {
      this.debugLog?.(`writePrefs failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
