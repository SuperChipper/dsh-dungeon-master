/**
 * QQ Bot 凭据持久化 — 写入 dsh profile 的 cordis.patch.yml
 *
 * 用 js-yaml 解析现有文件后更新/追加 im-qqbot 条目，再 dump 写回，
 * 保证输出始终是合法 YAML。文件不存在或为空时安全重建；
 * 解析失败或结构异常时拒绝写入、保留原文件（避免覆盖用户其他配置）。
 */
import { resolve } from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import yaml from 'js-yaml';
import { writeTextAtomic } from '../shared/atomic-fs.ts';
import { removeLegacyReplyNames } from './config-projection.ts';

/** 凭据结果 */
export interface SetupCredentials {
  appId: string;
  appSecret: string;
  /** 仅由扫码服务在操作者确认后填入，不接受手填凭据请求中的同名字段。 */
  confirmedOwnerOpenid?: string;
}

/** QQ SDK 将 "*" 解释为允许所有人，绝不能把它当作扫码者身份。 */
export function scannerOpenid(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const id = value.trim();
  return id && id.length <= 256 && !/[\s*\p{Cc}]/u.test(id) ? id : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);
}

/** Cordis 的新 config 覆盖整个下层配置。只继承已有身份和访问限制，不拷贝密钥或空的默认名单。 */
function inheritedAccessConfig(effective: Record<string, unknown>): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  const { ownerOpenid, adminOpenids, access } = effective;
  if (ownerOpenid !== undefined && typeof ownerOpenid !== 'string') throw new Error('invalid owner');
  if (ownerOpenid?.trim()) config.ownerOpenid = ownerOpenid;
  if (adminOpenids !== undefined) {
    if (!Array.isArray(adminOpenids) || !adminOpenids.every((id) => typeof id === 'string')) throw new Error('invalid admins');
    if (adminOpenids.length) config.adminOpenids = adminOpenids;
  }
  if (access === undefined) return config;
  if (!isRecord(access)) throw new Error('invalid access');
  const policy: Record<string, unknown> = {};
  for (const scope of ['c2c', 'group']) {
    const mode = access[`${scope}Mode`];
    const allow = access[`${scope}Allow`];
    if (mode !== undefined && mode !== 'open') {
      if (mode !== 'disabled' && mode !== 'allowlist') throw new Error('invalid access mode');
      policy[`${scope}Mode`] = mode;
    }
    if (allow !== undefined) {
      if (!Array.isArray(allow) || !allow.every((id) => typeof id === 'string')) throw new Error('invalid access list');
      if (allow.length) policy[`${scope}Allow`] = allow;
    }
  }
  if (Object.keys(policy).length) config.access = policy;
  return config;
}

/**
 * 确认时再看一次磁盘上的主人和名单，重绑不改变既有主人或权限。
 * 只有内存启动需要返回完整的生效 access，写 profile 时不固化其他默认值。
 */
export function confirmedOwnerPatch(
  confirmedOwnerOpenid: string | undefined,
  effectiveConfig: Record<string, unknown>,
  storedConfig?: Record<string, unknown>,
): Record<string, unknown> {
  const ownerOpenid = scannerOpenid(confirmedOwnerOpenid);
  if (!ownerOpenid) return {};
  for (const owner of [effectiveConfig.ownerOpenid, storedConfig?.ownerOpenid]) {
    if (owner !== undefined && (typeof owner !== 'string' || owner.trim())) return {};
  }

  const effective = effectiveConfig.access === undefined ? {} : effectiveConfig.access;
  const stored = storedConfig?.access === undefined ? {} : storedConfig.access;
  if (!isRecord(effective) || !isRecord(stored)) throw new Error('invalid access');
  const allow = stored.c2cAllow === undefined ? effective.c2cAllow ?? [] : stored.c2cAllow;
  if (!Array.isArray(allow) || !allow.every((id) => typeof id === 'string')) throw new Error('invalid c2cAllow');
  const mode = stored.c2cMode === undefined ? effective.c2cMode : stored.c2cMode;
  if (mode !== undefined && mode !== 'open' && mode !== 'allowlist' && mode !== 'disabled') {
    throw new Error('invalid c2cMode');
  }
  return {
    ownerOpenid,
    access: {
      ...(storedConfig === undefined ? effective : stored),
      c2cMode: mode === 'disabled' || effective.c2cMode === 'disabled' ? 'disabled' : 'allowlist',
      c2cAllow: [...new Set([...allow, ownerOpenid])],
    },
  };
}

/** cordis.patch.yml 中的 patch 条目 */
interface PatchEntry {
  id?: string;
  config?: Record<string, unknown>;
  [key: string]: unknown;
}

export type CredentialSaveResult = { persisted: true } | { persisted: false; error: string };

// 只返回可公开的诊断。YAML 异常可能带凭据片段，系统异常可能包含用户目录。
function credentialWriteError(err: unknown): string {
  switch (isRecord(err) ? err.code : undefined) {
    case 'EACCES': case 'EPERM': case 'EROFS':
      return '无法保存 cordis.patch.yml。请检查文件和所在目录的读写权限。';
    case 'EBUSY':
      return 'cordis.patch.yml 正被占用。请关闭占用文件的程序后再试。';
    case 'ENOSPC':
      return '磁盘空间不足。请清理空间后再保存 cordis.patch.yml。';
    case 'ENOTDIR': case 'ENOENT': case 'EISDIR': case 'EEXIST':
      return '无法访问 cordis.patch.yml。请检查当前 profile 目录和配置文件路径。';
    case undefined:
      return '无法合并 cordis.patch.yml。请检查 YAML 格式和 im-qqbot 配置是否重复或无效。';
    default:
      return '无法写入 cordis.patch.yml。请检查当前 profile 目录是否可写。';
  }
}

/** 保留原调用方使用的布尔返回值。 */
export function persistCredentialsToProfile(...args: Parameters<typeof saveCredentialsToProfile>): boolean {
  return saveCredentialsToProfile(...args).persisted;
}

/**
 * 将凭据写入 dsh profile 的 cordis.patch.yml
 *
 * 用 js-yaml 解析现有文件后更新/追加 im-qqbot 条目，再 dump 写回，
 * 保证输出始终是合法 YAML。文件不存在或为空时安全重建；
 * 解析失败或结构异常时拒绝写入、保留原文件（避免覆盖用户其他配置）。
 */
export function saveCredentialsToProfile(
  credentials: SetupCredentials,
  profileDir?: string,
  logger?: { info(msg: string, ...args: unknown[]): void; warn(msg: string, ...args: unknown[]): void },
  effectiveConfig: Record<string, unknown> = {},
): CredentialSaveResult {
  const log = logger ?? console;
  const dir = profileDir;
  if (!dir) {
    // 开发模式：插件从源码加载、不在 node_modules 下，无法定位 profile 目录
    const error = '未定位到 profile 目录。请检查启动方式，或配置 QQBOT_APPID 和 QQBOT_SECRET。';
    log.warn(error);
    return { persisted: false, error };
  }

  const patchPath = resolve(dir, 'cordis.patch.yml');

  try {
    // 1. 解析现有条目（文件不存在/为空才重建；解析失败会抛错，保留原文件）
    let entries: PatchEntry[] = [];
    if (existsSync(patchPath)) {
      entries = parsePatchEntries(readFileSync(patchPath, 'utf8'));
    }

    // 2. 查找已有 im-qqbot 条目
    const existing = entries.find((e) => e.id === 'im-qqbot');

    const saved = existing?.config ?? inheritedAccessConfig(effectiveConfig);
    const config = {
      ...saved,
      appId: credentials.appId,
      appSecret: credentials.appSecret,
      ...confirmedOwnerPatch(credentials.confirmedOwnerOpenid, effectiveConfig, saved),
    };
    if (existing) existing.config = config;
    else entries.push({ id: 'im-qqbot', config });

    // 3. dump 写回（保证合法 YAML）
    //    先确保 profile 目录存在（文件不存在时也能正常创建，而非误入 ENOENT）
    const output = `# QQ 机器人凭据（扫码绑定自动生成）\n${yaml.dump(entries)}`;
    writeTextAtomic(patchPath, output, { mode: 0o600, exclusive: true });
    log.info(`✔ 凭据已写入: ${patchPath}`);
    log.info(`  下次启动将自动使用保存的凭据`);
    return { persisted: true };
  } catch (err) {
    const error = credentialWriteError(err);
    log.warn(error);
    return { persisted: false, error };
  }
}

/**
 * 从 dsh profile 的 cordis.patch.yml 中移除已保存的凭据（解绑）。
 *
 * 保留 im-qqbot 条目的其余 config（requireMention 等用户配置），
 * 仅删除 appId/appSecret 字段；条目或字段不存在时幂等成功。
 * 移除后写入触发 HMR 重载，插件回到未绑定态（绑定流程重新可用）。
 */
export function removeCredentialsFromProfile(
  profileDir?: string,
  logger?: { info(msg: string, ...args: unknown[]): void; warn(msg: string, ...args: unknown[]): void },
): boolean {
  const log = logger ?? console;
  if (!profileDir) {
    return false;
  }

  const patchPath = resolve(profileDir, 'cordis.patch.yml');

  try {
    if (!existsSync(patchPath)) return true; // 无 patch 文件 = 无凭据，幂等成功

    const entries = parsePatchEntries(readFileSync(patchPath, 'utf8'));
    const entry = entries.find((e) => e.id === 'im-qqbot');
    if (entry?.config !== undefined) {
      delete entry.config.appId;
      delete entry.config.appSecret;
    }

    // 无条件写回：幂等场景（凭据字段已不存在）也更新 mtime——
    // 宿主 HMR 靠文件变化触发重载，不写则 bound fiber 永不卸载，
    // 解绑后状态会一直停留在 bound
    writeTextAtomic(patchPath, yaml.dump(entries), { mode: 0o600, exclusive: true });
    log.info(`✔ 凭据已移除: ${patchPath}`);
    log.info(`  插件将重新进入绑定流程`);
    return true;
  } catch {
    log.warn('移除凭据失败。请检查 profile 的 cordis.patch.yml 格式和写入权限。');
    return false;
  }
}

/**
 * 将配置更新合并进 dsh profile 的 cordis.patch.yml（im-qqbot 条目）。
 *
 * 最小写入原则：只把「本次提交的顶层键」合并进条目 config——
 * 不固化 bundle patch 的默认值（保持其版本演进的覆盖能力），
 * 不触碰已保存的凭据字段（appId/appSecret 由绑定/更换/解绑流程管理）。
 * 嵌套对象（如 access）按顶层键整体替换，避免部分合并出混合态。
 * 写入触发 HMR 重载，新 fiber 以新配置启动。
 */
export function updateProfileConfig(
  configPatch: Record<string, unknown>,
  profileDir?: string,
  logger?: { info(msg: string, ...args: unknown[]): void; warn(msg: string, ...args: unknown[]): void },
): boolean {
  const log = logger ?? console;
  if (!profileDir) {
    log.warn('未定位到 profile 目录，配置无法持久化');
    return false;
  }

  const patchPath = resolve(profileDir, 'cordis.patch.yml');

  try {
    let entries: PatchEntry[] = [];
    if (existsSync(patchPath)) {
      entries = parsePatchEntries(readFileSync(patchPath, 'utf8'));
    }

    const entry = entries.find((e) => e.id === 'im-qqbot');
    if (entry !== undefined) {
      const existing = (entry.config ?? {}) as Record<string, unknown>;
      // 只覆盖提交键；appId/appSecret 由绑定流程管理，防御性保留，并顺手清理已下线/迁出的 browser / bili / sing 字段
      const next: Record<string, unknown> = { ...existing };
      delete next.browser;
      delete next.bili;
      delete next.sing;
      for (const [key, value] of Object.entries(configPatch)) {
        if (key === 'appId' || key === 'appSecret') continue;
        next[key] = value;
      }
      removeLegacyReplyNames(next);
      entry.config = next;
    } else {
      const { appId: _a, appSecret: _s, ...rest } = configPatch;
      removeLegacyReplyNames(rest);
      entries.push({ id: 'im-qqbot', config: rest });
    }

    writeTextAtomic(patchPath, yaml.dump(entries));
    log.info(`✔ 配置已保存: ${patchPath}`);
    log.info(`  插件将自动重载`);
    return true;
  } catch {
    log.warn('保存配置失败。请检查 profile 的 cordis.patch.yml 格式和写入权限。');
    return false;
  }
}

/** An owner-button approval edits one leaf, not a settings-panel snapshot. Preserve sibling
 * settings (including unmaterialized defaults and credential references) and mixed patch rows. */
export function updateProfileAllowedGroups(
  section: 'imageGen', groups: readonly string[], profileDir?: string,
  logger: { info(msg: string, ...args: unknown[]): void; warn(msg: string, ...args: unknown[]): void } = console,
  expectedGroups?: readonly string[],
): boolean {
  if (!profileDir || section !== 'imageGen') return false;
  const isMap = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date);
  const validIds = (value: unknown): value is string[] => Array.isArray(value) && value.every((id) => typeof id === 'string' && id.trim() !== '');
  const normalize = (ids: readonly string[]) => [...new Set(ids.map((id) => id.trim()))].sort();
  const path = resolve(profileDir, 'cordis.patch.yml');
  try {
    if (!validIds(groups)) throw new Error('invalid groups');
    const original = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const parsed: unknown = yaml.load(original);
    if (parsed != null && !Array.isArray(parsed)) throw new Error('invalid patch');
    const rows: unknown[] = [...(parsed ?? [])];
    if (rows.length && (!rows.every(isMap) || !rows.some((row) => isMap(row) && typeof row.id === 'string'))) throw new Error('not a profile');
    const indexes = rows.flatMap((row, i) => isMap(row) && row.id === 'im-qqbot' ? [i] : []);
    if (indexes.length > 1) throw new Error('ambiguous plugin entry');
    const index = indexes[0] ?? rows.length;
    const row = (rows[index] ?? { id: 'im-qqbot' }) as Record<string, unknown>;
    if (row.config !== undefined && !isMap(row.config)) throw new Error('invalid plugin config');
    const config = row.config ?? {};
    const part = config[section];
    if (part !== undefined && !isMap(part)) throw new Error('invalid section');
    const stored = part?.allowedGroups;
    if (stored !== undefined && !validIds(stored)) throw new Error('invalid stored groups');
    // If a settings save changed membership before the plugin was recomposed, ask for a new
    // approval rather than overwriting that edit with the old in-memory list.
    if (expectedGroups && stored !== undefined && JSON.stringify(normalize(stored)) !== JSON.stringify(normalize(expectedGroups))) throw new Error('stale groups');
    rows[index] = { ...row, config: { ...config, [section]: { ...part, allowedGroups: [...new Set(groups.map((id) => id.trim()))] } } };
    writeTextAtomic(path, yaml.dump(rows), { mode: 0o600, exclusive: true });
    return true;
  } catch {
    // YAML errors may quote the surrounding lines, which can contain credentials.
    logger.warn(`im-qqbot: ${section}.allowedGroups 保存失败，配置未替换；请检查 profile 结构或是否有并发修改`);
    return false;
  }
}

/**
 * 解析 cordis.patch.yml 为条目数组
 *
 * - 空内容 / 仅注释（yaml.load 返回 null/undefined）→ 空数组（允许安全重建）
 * - 空数组 `[]` / 条目列表 → 识别含 id 的对象，原样保留混合的 insert 等操作
 * - 非空但无任何可识别条目（如 bundle patch 的 `- insert: [...]`
 *   结构）→ 抛错（由调用方保留原文件——此类文件不是 profile 用户 patch，
 *   整体重写会破坏其原有内容）
 * - 非数组结构 / YAML 语法错误 → 抛错（由调用方保留原文件，避免覆盖用户其他配置）
 */
function parsePatchEntries(content: string): PatchEntry[] {
  if (!content.trim()) return [];

  const parsed = yaml.load(content);
  // 仅注释/空白 → null/undefined，等价于空文件，允许重建
  if (parsed === null || parsed === undefined) return [];
  if (!Array.isArray(parsed)) {
    throw new Error('cordis.patch.yml 顶层必须是 YAML 数组');
  }
  if (!parsed.every(isRecord) || (parsed.length > 0 && !parsed.some((e) => typeof e.id === 'string'))) {
    throw new Error('cordis.patch.yml 含条目但无带 id 的 patch 行（可能是 bundle patch，拒绝写入以保留原文件）');
  }
  const matches = parsed.filter((row) => row.id === 'im-qqbot');
  if (matches.length > 1 || (matches[0]?.config !== undefined && !isRecord(matches[0].config))) {
    throw new Error('im-qqbot 配置重复或格式异常');
  }
  return parsed;
}
