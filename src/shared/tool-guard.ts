/**
 * QQ 会话的工具拦截 — 在 dsh 的 tools.guard() 上加一道按会话区分的权限。
 *
 * dsh 的沙箱只限制写，不限制读（Windows ACL 只管写；fs 工具读不受限），
 * 群里任何人都能让 bot 用 pwsh/read/grep 去翻 ~/.dsh/.env、别的群的存档。所以：
 *
 *   - 主人私聊、fullAccessUsers 私聊、fullAccessGroups 群，以及主人在聊天里确认加入的会话
 *     （features/tool-access.ts）：保留完整终端和普通文件权限（见 sensitivePathsApply）。
 *     主人私聊的直接文件参数仍检查凭据，发文件和表情工具还检查敏感目录。
 *   - 其它 QQ 会话：
 *       · 终端类工具（pwsh/bash/terminal_*）直接拒绝 —— 命令里能拼任意路径，没法按参数判断；
 *       · 会派生子 agent 的工具拒绝 —— 子 agent 不在会话表里，会绕过本拦截；
 *       · 文件工具（read/grep/glob/write/edit/qqbot_send_file …）只允许 readRoots 内的路径，
 *         grep/glob 必须显式给 path（默认会落到整个工作目录）；
 *   - 本机会话（Web/Desktop，不在 QQ 会话表里）不受影响。
 */
import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import type { ImQQBotConfig } from '../config.ts';
import type { ChatScope } from '../types.ts';
import { isBiliVideoInput } from '../bili/url.ts';

/** 终端类工具：命令字符串里可以读任何东西，受限会话一律不给 */
export const SHELL_TOOLS: ReadonlySet<string> = new Set([
  'pwsh', 'bash',
  'terminal_open', 'terminal_send', 'terminal_read', 'terminal_list', 'terminal_signal', 'terminal_close',
]);

/** 派生子 agent / 后台流程的工具：子 agent 查不到所属 QQ 会话，会绕过拦截 */
export const AGENT_TOOLS: ReadonlySet<string> = new Set([
  'subagent', 'subagent_fork', 'workflow', 'spawn_teammate', 'ralph', 'create_worktree',
]);

/** 带路径参数的文件工具 → 参数里哪些字段是路径 */
const PATH_TOOLS: Record<string, readonly string[]> = {
  read: ['file_path', 'path'],
  read_image: ['file_path', 'path'],
  read_media: ['file_path', 'path'],
  write: ['file_path', 'path'],
  edit: ['file_path', 'path'],
  str_replace_editor: ['path'],
  glob: ['path', 'root', 'paths'],
  grep: ['path', 'root', 'paths'],
  qqbot_send_file: ['file_path'],
  qqbot_transcribe: ['file'],
  qqbot_reverse_image: ['image'],
  qqbot_describe_video: ['video'],
  qqbot_image_gen: ['images', 'mask', 'out_dir'],
};

/** 不给 path 就会默认搜整个工作目录的工具 */
const NEEDS_EXPLICIT_PATH = new Set(['glob', 'grep']);

/** 搜索类工具里写成路径通配的过滤参数：不许带 .. 或绝对路径跳出 path（grep 的 pattern 是正则，不算） */
const FILTER_KEYS: Record<string, readonly string[]> = {
  glob: ['pattern'],
  grep: ['glob', 'include'],
};

export interface ToolGuardSession {
  scope: ChatScope;
  peerId: string;
}

/** 运行时授予的白名单（聊天里由主人确认加入的） */
export interface ToolAccessGrants {
  readonly groups: readonly string[];
  readonly users: readonly string[];
}

/** 会改文件的工具 */
const WRITE_TOOLS = new Set(['write', 'edit', 'str_replace_editor']);

/** 纯只读文件工具：允许读取按会话动态放开的只读目录（如当前团模组目录） */
const READ_ONLY_TOOLS = new Set(['read', 'read_image', 'read_media', 'grep', 'glob']);

export interface ToolGuardDeps {
  config: ImQQBotConfig;
  /** 会话是否有完整工具权限（配置 + 运行时白名单） */
  isFullAccess(session: ToolGuardSession): boolean;
  findSession(agent: unknown): ToolGuardSession | undefined;
  /** 受限会话可读写的根目录（media、表情库、临时目录 + toolAccess.readRoots） */
  roots: readonly string[];
  /** 受限会话按会话动态放开的只读目录（如当前团的模组目录，供 DM 备团查阅，禁止写入与外发） */
  readOnlyRootsFor?(session: ToolGuardSession): readonly string[];
  /** 相对路径按它解析（agent 工作目录） */
  cwd: string;
  /**
   * 所有 QQ 会话（含白名单）都不能用文件工具写的目录：跑团存档只能经 dnd_* 工具改，
   * 模型手改 JSON 会绕过规则校验和 undo 快照。终端命令照旧拦不住，白名单会话本来就信任。
   */
  noWriteRoots?: readonly string[];
}

interface GuardedExecution {
  readonly name: string;
  readonly arguments: unknown;
  readonly agent?: unknown;
}

/** 这个 QQ 会话是否有完整工具权限（终端 + 任意路径） */
export function hasFullToolAccess(session: ToolGuardSession, config: ImQQBotConfig, grants?: ToolAccessGrants): boolean {
  const access = config.toolAccess;
  if (access === undefined || !access.enabled) return true;
  if (session.scope === 'group') {
    return access.fullAccessGroups.includes(session.peerId) || (grants?.groups.includes(session.peerId) ?? false);
  }
  const owner = config.ownerOpenid?.trim();
  return (owner !== undefined && owner !== '' && session.peerId === owner)
    || access.fullAccessUsers.includes(session.peerId)
    || (grants?.users.includes(session.peerId) ?? false);
}

/**
 * 普通文件工具的敏感路径策略。主人私聊的凭据与媒体路径另行检查。
 * toolAccess 关掉时所有会话都算「完整权限」，那时名单是唯一一道防线，必须照拦。
 */
export function sensitivePathsApply(config: ImQQBotConfig, fullAccess: boolean): boolean {
  return !(config.toolAccess?.enabled === true && fullAccess);
}

/** 解析符号链接：路径不存在时取最近的已存在祖先再拼回去 */
export function canonical(path: string): string {
  let current = resolve(path);
  const tail: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return resolve(path);
    tail.unshift(relative(parent, current));
    current = parent;
  }
  try {
    return resolve(realpathSync.native(current), ...tail);
  } catch {
    return resolve(path);
  }
}

/** path 是否在 root 里（含 root 本身）。只比字面路径，两边要先各自解析好 */
export function isWithin(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * 按真实位置判断 path 是否在 root 里：目录里一个指到外面的链接不算在内，
 * root 本身是链接（media 挂到别的盘）也照样认。
 */
export function isWithinReal(path: string, root: string): boolean {
  return isWithin(canonical(path), canonical(root));
}

function pathArgs(args: unknown, keys: readonly string[]): string[] {
  if (args === null || typeof args !== 'object') return [];
  const record = args as Record<string, unknown>;
  const paths: string[] = [];
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') paths.push(value);
    if (Array.isArray(value)) paths.push(...value.filter((v): v is string => typeof v === 'string' && v.trim() !== ''));
  }
  return paths;
}

function escapesFilter(name: string, args: unknown): boolean {
  if (args === null || typeof args !== 'object') return false;
  const record = args as Record<string, unknown>;
  return (FILTER_KEYS[name] ?? []).some((key) => {
    const value = record[key];
    return typeof value === 'string' && (/(^|[\\/])\.\.([\\/]|$)/.test(value) || isAbsolute(value) || /^[a-z]:/i.test(value));
  });
}

const DENY_SHELL = '本会话没有终端权限（只有白名单群和主人私聊能用命令行）。不要换别的工具绕过，直接告诉用户这里做不到。';
const DENY_AGENT = '本会话不能派生子 agent 或后台流程（只有白名单群和主人私聊可以）。直接用现有工具完成，或告诉用户做不到。';
const DENY_PATH = '这个路径不在允许范围内（默认仅允许 bot 的媒体、表情和临时目录；有跑团存档时允许只读查阅当前模组目录）。不要再尝试别的路径，也别把路径告诉用户。';
const DENY_NO_PATH = '本会话搜索文件时必须用 path 指定允许的目录（bot 的媒体、表情、临时目录，或当前团的模组目录），不能搜整个工作目录。';
const DENY_READ_ONLY = '当前目录仅允许只读查阅（例如当前团模组目录），不能修改或发送给玩家，该操作不在允许范围内。';
const DENY_SENSITIVE = '这个路径在敏感路径名单里，禁止访问。不要再尝试，也别把路径告诉用户。';
const DENY_NO_WRITE = '跑团存档只能通过 dnd_* 工具修改，不能直接改文件。工具做不到的，在回复里说明，让主人处理。';

/** 仅凭原会话判断，目标地址和白名单不能把调用者变成主人。 */
export function isOwnerChat(session: ToolGuardSession | undefined, config: Pick<ImQQBotConfig, 'ownerOpenid'>): boolean {
  const id = config.ownerOpenid?.trim();
  return !!id && session?.scope === 'c2c' && session.peerId === id;
}

/** 仅放宽主人私聊的媒体来源目录。发送工具还要确认收件人就是调用者。 */
export function ownerPrivateFilesAllowed(
  session: ToolGuardSession | undefined,
  config: Pick<ImQQBotConfig, 'ownerOpenid' | 'toolAccess'>,
): boolean {
  return config.toolAccess?.ownerPrivateFiles === true && isOwnerChat(session, config);
}

type FileConfig = Pick<ImQQBotConfig, 'fileAccess' | 'cwd'>;

/** 敏感目录、单个文件和相对路径在工具拦截、发送与表情库中使用同一基准。 */
export function resolveSensitiveRoots(config: FileConfig, cwd = config.cwd || process.cwd()): string[] {
  return (config.fileAccess?.sensitivePaths ?? [])
    .filter(path => path.trim() !== '')
    .map(path => resolve(cwd, path));
}

/** 不论链接进敏感目录还是从该目录链接出去，只要字面或真实路径命中就拦截。 */
export function inSensitiveRoots(path: string, roots: readonly string[]): boolean {
  return roots.some(root => isWithin(path, root) || isWithinReal(path, root));
}

/** 保护直接文件参数。传入配置时也检查媒体收发的敏感路径，不干预终端权限。 */
export function credentialFile(path: string, config?: FileConfig, cwd = config?.cwd || process.cwd()): boolean {
  const absolute = resolve(cwd, path);
  if (config && inSensitiveRoots(absolute, resolveSensitiveRoots(config, cwd))) return true;
  return [absolute, canonical(absolute)].some(location => {
    const parts = location.replaceAll('\\', '/').toLowerCase().split('/').map(s => (s.split(':')[0] ?? '').replace(/[. ]+$/, ''));
    const leaf = parts.at(-1) ?? '';
    return parts.some(s => /^(?:\.ssh|\.aws|\.gnupg|\.azure|\.kube|\.gnupg-private-keys|\.password-store|\.secrets?|\.?sops|\.age|\.?credentials?|keyrings?|vault|oauth-tokens?|private-keys|secrets)$/.test(s))
      || /\/(?:microsoft\/(?:credentials|protect)|\.docker\/config\.json|\.config\/(?:gh|sops)|\.git\/(?:config|credentials)|gcloud\/application_default_credentials\.json|\.dsh\/credentials)(?:\/|$)/.test(parts.join('/'))
      || /^(?:\.env(?:\..*)?|\.netrc|_netrc|\.npmrc|\.pypirc|\.git-credentials|id_(?:rsa|ecdsa|ed25519|dsa)(?:[_-].*)?|login data|cookies|web data|\.?(?:auth|cookies?|credentials?|client[_-]?secret|service[_-]?account|access[_-]?token|refresh[_-]?token|oauth|secrets?|tokens?|passwords?|keyfile|api[_-]?keys?)(?:[._-].*)?(?<!\.(?:[cm]?[jt]sx?|py|md))|.+\.(?:pem|pfx|p12|ppk|key|kdbx|jks|env|age))$/.test(leaf);
  });
}

/** 构造给 tools.guard() 用的拦截函数；返回字符串即拒绝 */
export function createToolGuard(deps: ToolGuardDeps): (exec: GuardedExecution) => string | undefined {
  const roots = deps.roots.map((root) => canonical(resolve(deps.cwd, root)));
  const sensitive = resolveSensitiveRoots(deps.config, deps.cwd);
  const noWrite = (deps.noWriteRoots ?? []).map((p) => canonical(resolve(deps.cwd, p)));

  return (exec) => {
    if (exec.agent === undefined) return undefined;
    const session = deps.findSession(exec.agent);
    if (session === undefined) return undefined; // 本机会话

    const pathKeys = PATH_TOOLS[exec.name];
    const rawPaths = pathKeys === undefined ? [] : pathArgs(exec.arguments, pathKeys);
    // 与实际读写入口保持一致。普通文件工具保留原文件名。
    const trim = ['qqbot_reverse_image', 'qqbot_transcribe', 'qqbot_image_gen'].includes(exec.name);
    // qqbot_describe_video 允许直接传 B 站视频链接/BV号/b23短链（非本机路径）；其余本地路径照常受目录与敏感路径约束
    const localPaths = exec.name === 'qqbot_describe_video'
      ? rawPaths.filter((p) => !isBiliVideoInput(p))
      : trim ? rawPaths.map((p) => p.trim()) : rawPaths;
    const absolute = localPaths.map((p) => resolve(deps.cwd, p));
    const paths = absolute.map(canonical);
    if (isOwnerChat(session, deps.config)) {
      const sticker = ['qqbot_sticker', 'qqbot_save_sticker', 'qqbot_match_sticker'].includes(exec.name);
      // qqbot_sing 仍由独立语音插件注册，song 可以是本地文件或 URL。
      const extra = sticker || exec.name === 'qqbot_describe_image' ? ['image', 'images', 'file_path', 'path']
        : exec.name === 'qqbot_sing' ? ['song'] : [];
      const mediaConfig = sticker || exec.name === 'qqbot_send_file' ? deps.config : undefined;
      const extraFiles = pathArgs(exec.arguments, extra).map(p => p.trim()).filter(p => !/^https?:\/\//i.test(p));
      if ([...localPaths, ...extraFiles].some(name => credentialFile(name, mediaConfig, deps.cwd))) {
        return '凭据文件或受保护的媒体路径禁止直接访问。请用已配置的服务。';
      }
    }
    const fullAccess = deps.isFullAccess(session);
    if (sensitivePathsApply(deps.config, fullAccess) && absolute.some((p) => inSensitiveRoots(p, sensitive))) return DENY_SENSITIVE;
    const writeTargets = WRITE_TOOLS.has(exec.name)
      ? paths
      : exec.name === 'qqbot_image_gen'
        ? pathArgs(exec.arguments, ['out_dir']).map((p) => canonical(resolve(deps.cwd, p.trim())))
        : [];
    if (writeTargets.some((p) => noWrite.some((root) => isWithin(p, root)))) return DENY_NO_WRITE;

    if (fullAccess) return undefined;

    if (SHELL_TOOLS.has(exec.name)) return DENY_SHELL;
    if (AGENT_TOOLS.has(exec.name)) return DENY_AGENT;
    if (pathKeys === undefined) return undefined;

    if (paths.length === 0 && NEEDS_EXPLICIT_PATH.has(exec.name)) return DENY_NO_PATH;
    if (escapesFilter(exec.name, exec.arguments)) return DENY_PATH;
    const readOnlyRoots = (deps.readOnlyRootsFor?.(session) ?? [])
      .filter((r) => r.trim() !== '')
      .map((r) => canonical(resolve(deps.cwd, r)));
    if (READ_ONLY_TOOLS.has(exec.name)) {
      const allowed = (p: string) => roots.some((root) => isWithin(p, root)) || readOnlyRoots.some((root) => isWithin(p, root));
      if (paths.some((p) => !allowed(p))) return DENY_PATH;
      return undefined;
    }
    const denied = paths.filter((p) => !roots.some((root) => isWithin(p, root)));
    if (denied.length > 0) {
      if (denied.some((p) => readOnlyRoots.some((root) => isWithin(p, root)))) return DENY_READ_ONLY;
      return DENY_PATH;
    }
    return undefined;
  };
}
