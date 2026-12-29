/**
 * 端内绑定面板 — 扫码 / 手动填写 / 已绑定编辑
 *
 * 宿主插件注册 /qqbot/im-qqbot/bind 路由（待绑定与已绑定 fiber 均常驻）：
 * - 未绑定：扫码、确认主人、保存配置或手动填写凭据
 * - 已绑定：bound 相位（回显脱敏 appId，secret 不回传）+ manual 更换 + 解绑
 * 保存成功后等待 HMR 重载。写入失败时可重试，无 profile 时只做临时绑定。
 *
 * 样式为注入式 CSS 类（imqb-* 命名空间，随面板挂载注入一次）：
 * hover/过渡/focus 样式无法用 inline style 表达，统一走类；
 * 颜色尽量取 DSW 主题变量（--dsw-alias-*），缺省值兜底。
 *
 * 同一组件复用于两种展示位（侧栏绑定页 / 设置页 QQ Bot 栏目）。
 * 运行时仅依赖 react（dsh 客户端平台种子表提供）；宿主通信走同源 fetch，
 * Desktop 下由壳的 IPC 桥自动附加 Host 认证转发。
 */
import { createElement, Fragment, useCallback, useEffect, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from 'react';
import {
  BIND_CONFIG_PATH,
  BIND_CONFIRM_PATH,
  BIND_MANUAL_PATH,
  BIND_REFRESH_PATH,
  BIND_RETRY_PATH,
  BIND_STATE_PATH,
  BIND_UNBIND_PATH,
  type BindActionResponse,
  type BindStateWire,
  type BotConnectionInfo,
} from '../shared/bind-protocol.ts';
import { connectionDisplay } from './connection-view.ts';

/** 轮询间隔（毫秒）：活跃轮询 / 失败退避 / 已绑定在线低频 */
const ACTIVE_POLL_MS = 2000;
const RETRY_POLL_MS = 3000;
const BOUND_POLL_MS = 10_000;
const PRIVATE_CHAT_MODE_TIMEOUT_MS = 5000;

/** 样式注入标记（幂等） */
const STYLE_ID = 'im-qqbot-bind-panel-styles';

/**
 * 注入面板样式（一次）。交互态（hover/active/focus）无法用 inline style
 * 表达，统一收敛到类；DSW 主题变量缺失时用中性值兜底。
 */
function usePanelStyles(): void {
  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (document.getElementById(STYLE_ID) !== null) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
.imqb-panel {
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 14px; padding: 24px; min-height: 320px; text-align: center; font-size: 14px;
}
.imqb-title { margin: 0; font-size: 16px; font-weight: 600; }
.imqb-hint { margin: 0; opacity: 0.75; line-height: 1.6; }
.imqb-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; }
.imqb-link { font-size: 13px; opacity: 0.85; color: var(--dsw-alias-brand, #4d6bfe); text-decoration: none; }
.imqb-link:hover { text-decoration: underline; }
.imqb-icon { font-size: 32px; line-height: 1; }
.imqb-qr { border-radius: 10px; background: #fff; padding: 10px; max-width: 100%; }
.imqb-row { display: flex; gap: 10px; justify-content: center; flex-wrap: wrap; }
.imqb-btn, .imqb-pill {
  font: inherit; cursor: pointer; color: inherit;
  transition: background-color .15s ease, border-color .15s ease, color .15s ease, opacity .15s ease;
}
.imqb-btn:disabled, .imqb-pill:disabled { opacity: 0.5; cursor: default; }
.imqb-btn {
  padding: 7px 18px; border-radius: 8px; font-size: 13px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.4));
  background: transparent;
}
.imqb-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12)); }
.imqb-btn--primary {
  border-color: transparent;
  background: var(--dsw-alias-brand, #4d6bfe); color: #fff; font-weight: 500;
}
.imqb-btn--primary:hover:not(:disabled) { background: var(--dsw-alias-brand-strong, #3b5cf0); }
.imqb-btn--danger { color: var(--dsw-alias-danger, #f26d6d); border-color: var(--dsw-alias-danger, rgba(242, 109, 109, 0.5)); }
.imqb-btn--danger:hover:not(:disabled) { background: var(--dsw-alias-danger, rgba(242, 109, 109, 0.12)); }
.imqb-ghost {
  border: none; background: transparent; opacity: 0.65; padding: 4px 8px;
  font: inherit; font-size: 13px; cursor: pointer; color: inherit;
}
.imqb-ghost:hover { opacity: 1; text-decoration: underline; }
.imqb-pill {
  padding: 5px 16px; border-radius: 999px; font-size: 13px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.4)); background: transparent;
}
.imqb-pill:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12)); }
.imqb-btn:focus-visible, .imqb-pill:focus-visible, .imqb-input:focus-visible, .imqb-ghost:focus-visible {
  outline: 2px solid var(--dsw-alias-brand, #4d6bfe); outline-offset: 1px;
}
.imqb-form { display: flex; flex-direction: column; gap: 12px; width: min(320px, 100%); box-sizing: border-box; }
.imqb-field { display: flex; flex-direction: column; gap: 5px; text-align: left; font-size: 13px; }
.imqb-input {
  padding: 8px 10px; border-radius: 8px; box-sizing: border-box; width: 100%;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.4));
  background: var(--dsw-alias-bg-input, rgba(128, 128, 128, 0.08));
  color: inherit; font: inherit; font-size: 13px; outline: none;
}
.imqb-input:focus { border-color: var(--dsw-alias-brand, #4d6bfe); }
.imqb-error { margin: 0; font-size: 12px; color: var(--dsw-alias-danger, #f26d6d); }
/* 紧凑状态视图（已绑定 / 过渡态）：设置行风格，无居中大卡留白 */
.imqb-status { display: flex; flex-direction: column; text-align: left; font-size: 14px; }
.imqb-status-row { display: flex; align-items: center; gap: 12px; padding: 12px 0; }
.imqb-status-icon { font-size: 24px; line-height: 1; flex: none; }
.imqb-qqicon {
  flex: none; display: block; border-radius: 8px;
  background: #fff; /* 深色企鹅 logo 需浅底，暗色主题下保持可见 */
}
.imqb-status-meta { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
.imqb-status-heading { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.imqb-status-title { margin: 0; font-size: 14px; font-weight: 600; line-height: 1.5; }
.imqb-status-sub { margin: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary, inherit); opacity: .85; }
.imqb-conn {
  display: inline-flex; align-items: center; gap: 5px;
  font-size: 12px; line-height: 1.5; font-weight: 500;
}
.imqb-conn-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; flex: none; }
.imqb-conn--connected { color: var(--dsw-alias-state-success-primary, #16a34a); }
.imqb-conn--connecting { color: var(--dsw-alias-state-warn-primary, var(--dsw-alias-state-warn-label, #d97706)); }
.imqb-conn--disconnected { color: var(--dsw-alias-state-error-primary, #f26d6d); }
@keyframes imqb-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}
@media (prefers-reduced-motion: no-preference) {
  .imqb-conn--connecting .imqb-conn-dot { animation: imqb-pulse 1.4s ease-in-out infinite; }
}
.imqb-conn-detail {
  color: var(--dsw-alias-label-tertiary, inherit); opacity: 0.8;
  font-weight: 400; font-variant-numeric: tabular-nums;
}
.imqb-conn-reason { opacity: 0.95; word-break: break-word; }
.imqb-conn-reason--connecting { color: var(--dsw-alias-state-warn-primary, var(--dsw-alias-state-warn-label, #d97706)); }
.imqb-conn-reason--disconnected { color: var(--dsw-alias-state-error-primary, #f26d6d); }
.imqb-status-actions { display: flex; align-items: center; gap: 8px; padding: 4px 0 12px; }
/* 扫码成功后的连接过渡：二维码模糊变暗 + 覆盖层 */
.imqb-scanned { position: relative; display: inline-block; }
.imqb-scanned-qr {
  display: block; border-radius: 10px; background: #fff; padding: 10px;
  filter: blur(6px) saturate(0.6); opacity: 0.55;
}
.imqb-scanned-veil {
  position: absolute; inset: 0; display: flex; flex-direction: column;
  align-items: center; justify-content: center; gap: 6px; text-align: center;
}
.imqb-scanned-title { margin: 0; font-size: 15px; font-weight: 600; }
.imqb-scanned-sub { margin: 0; font-size: 12px; opacity: 0.75; line-height: 1.6; }
/* 私聊开放二次确认弹层 */
.imqb-modal-backdrop {
  position: fixed; inset: 0; z-index: 1200;
  display: flex; align-items: center; justify-content: center; padding: 16px;
  background: rgba(0, 0, 0, 0.48);
}
.imqb-modal {
  box-sizing: border-box; width: min(380px, 100%);
  display: flex; flex-direction: column; gap: 12px; padding: 18px 20px;
  border-radius: 12px; text-align: left;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.3));
  background: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-layer-3, #ffffff));
  color: var(--dsw-alias-label-primary, inherit);
  box-shadow: var(--dsw-elevation-prominent, 0 12px 32px rgba(0, 0, 0, 0.24));
}
.imqb-modal-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.imqb-modal-close {
  border: none; background: transparent; padding: 2px 6px; border-radius: 6px;
  font: inherit; font-size: 16px; line-height: 1; cursor: pointer;
  color: var(--dsw-alias-label-tertiary, inherit); opacity: 0.75;
}
.imqb-modal-close:hover:not(:disabled) {
  opacity: 1; background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12));
}
.imqb-modal-close:disabled { opacity: 0.4; cursor: default; }
.imqb-modal-actions { display: flex; justify-content: flex-end; gap: 8px; padding-top: 4px; }
    `;
    document.head.appendChild(style);
    return () => { style.remove(); };
  }, []);
}

/** 读取浏览器本机离线状态（SSR/无 navigator 或字段缺失时安全兜底 false） */
export function readNavigatorOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

/** 保存和重载期间每 500ms 查询一次。在线后降频到 10s。 */
export function pollIntervalForState(body: BindStateWire): number {
  if (body.phase === 'saving' || body.phase === 'saved') return 500;
  if (body.phase === 'bound') {
    const connState = body.connection?.state;
    return connState === 'connecting' || connState === 'resuming' || connState === 'disconnected'
      ? ACTIVE_POLL_MS
      : BOUND_POLL_MS;
  }
  return ACTIVE_POLL_MS;
}

/**
 * 绑定状态轮询 hook。
 *
 * 404 语义分两种：从未拿到过路由 = 插件未启用（终态）；
 * 曾经拿到过 = HMR 重载窗口期（manual/unbind 保存后路由短暂消失），
 * 低频等待恢复而不是判定终态——否则保存成功提示会被
 * 「插件未启用」覆盖且无法自愈。
 *
 * bound 且在线时轮询降频到 10s；未连接时保持 2s 快轮询。解绑等本地动作后
 * 调用 recheck() 立即重置节拍——避免视图停留等待收敛到新相位。
 *
 * @returns 轮询快照与 recheck：state 为宿主相位（null = 加载中），
 *          gone 表示插件未启用（从未注册过路由），offline 表示本机断网，
 *          recheck 废弃当前定时器并立即重新轮询（新轮询链取代旧链，不产生双计时器）。
 */
export function useBindState(): { state: BindStateWire | null; gone: boolean; offline: boolean; recheck: () => void } {
  const [state, setState] = useState<BindStateWire | null>(null);
  const [gone, setGone] = useState(false);
  const [offline, setOffline] = useState<boolean>(readNavigatorOffline);
  const recheckRef = useRef<() => void>(() => {});

  useEffect(() => {
    let stopped = false;
    let sawRoute = false;
    let generation = 0;
    let running = false;
    let restartAfterFlight = false;
    // recheck 后的快速收敛窗口：解绑等动作改变的是服务端状态（经
    // HMR 异步生效），动作后立即轮询拿到的可能仍是旧 fiber 的相位
    // （如 bound→10s 降频），窗口期内强制快轮询直到相位真正变化
    let urgentUntil = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedule = (ms: number): void => {
      timer = setTimeout(() => { void tick(); }, ms);
    };

    const intervalFor = (body: BindStateWire): number => {
      const base = pollIntervalForState(body);
      return Date.now() < urgentUntil ? Math.min(base, ACTIVE_POLL_MS) : base;
    };

    const tick = async (): Promise<void> => {
      if (stopped || running) return;
      running = true;
      const myGeneration = generation;
      const alive = (): boolean => myGeneration === generation && !stopped;
      try {
        const res = await fetch(BIND_STATE_PATH, { cache: 'no-store' });
        if (res.status === 404) {
          if (!stopped && !sawRoute) setGone(true);
          // sawRoute：HMR 窗口期，保留当前视图等待路由恢复
          else if (alive()) schedule(Date.now() < urgentUntil ? 1000 : 3000);
          return;
        }
        if (!res.ok) {
          if (alive()) schedule(RETRY_POLL_MS);
          return;
        }
        sawRoute = true;
        const body = (await res.json()) as BindStateWire;
        if (!alive()) return;
        setState(body);
        schedule(intervalFor(body));
        return;
      } catch {
        // 宿主启动窗口期不可达：退避重试
      } finally {
        running = false;
        // 在飞期间被 recheck 取代：接力启动新轮询链（否则链会断）
        if (restartAfterFlight && !stopped) {
          restartAfterFlight = false;
          void tick();
        }
      }
      if (alive()) schedule(RETRY_POLL_MS);
    };

    // 立即重置节拍：废弃当前计时器，旧轮询链（在飞请求）作废，
    // 新链立即发起，并进入快速收敛窗口
    recheckRef.current = (): void => {
      generation += 1;
      urgentUntil = Date.now() + 15000;
      if (timer !== undefined) clearTimeout(timer);
      if (running) {
        restartAfterFlight = true;
        return;
      }
      void tick();
    };

    const hasWindowEvents = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
    const onOnline = (): void => { setOffline(false); };
    const onOffline = (): void => { setOffline(true); };
    if (hasWindowEvents) {
      window.addEventListener('online', onOnline);
      window.addEventListener('offline', onOffline);
      setOffline(readNavigatorOffline());
    }

    void tick();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      if (hasWindowEvents) {
        window.removeEventListener('online', onOnline);
        window.removeEventListener('offline', onOffline);
      }
    };
  }, []);

  const recheck = useCallback((): void => { recheckRef.current(); }, []);

  return { state, gone, offline, recheck };
}

export interface ManualResult { ok: boolean; message?: string; error?: string }

/** 手动提交凭据（填写 / 更换共用） */
export async function submitManualCredentials(appId: string, appSecret: string): Promise<ManualResult> {
  try {
    const res = await fetch(BIND_MANUAL_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appId, appSecret }),
    });
    const body = (await res.json().catch(() => ({}))) as ManualResult;
    if (res.ok && body.ok) return { ok: true, message: body.message };
    return { ok: false, error: body.error ?? `保存失败（HTTP ${res.status}）` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** 保存后生效的私聊访问模式；读取失败或形态不符时为 unknown */
export type PrivateChatMode = 'open' | 'allowlist' | 'disabled' | 'unknown';

/** 私聊模式为开放或无法确认时，保存凭据前需二次确认 */
export function needsOpenPrivateChatConfirm(mode: PrivateChatMode): boolean {
  return mode === 'open' || mode === 'unknown';
}

/**
 * 读取当前私聊访问模式（经 GET BIND_CONFIG_PATH 回显，未绑定与已绑定状态均提供该端点）。
 * 手动填写不改动访问配置，所以当前模式就是保存后生效的模式。
 * 超时（默认 5000ms）或请求异常时优雅返回 'unknown'，确保二次确认流程不被卡死。
 */
export async function fetchPrivateChatMode(timeoutMs = PRIVATE_CHAT_MODE_TIMEOUT_MS): Promise<PrivateChatMode> {
  const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
  const timer = controller !== undefined && Number.isFinite(timeoutMs) && timeoutMs >= 0
    ? setTimeout(() => { controller.abort(); }, timeoutMs)
    : undefined;
  try {
    const res = await fetch(BIND_CONFIG_PATH, {
      cache: 'no-store',
      ...(controller === undefined ? {} : { signal: controller.signal }),
    });
    if (!res.ok) return 'unknown';
    const body = (await res.json()) as { config?: { access?: { c2cMode?: unknown } } } | null;
    const mode = body?.config?.access?.c2cMode;
    return mode === 'open' || mode === 'allowlist' || mode === 'disabled' ? mode : 'unknown';
  } catch {
    return 'unknown';
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 手动凭据提交前检查私聊模式：
 * - 开放或无法读取时返回 confirm，由界面弹出二次确认；
 * - 白名单或禁用时直接提交保存。
 */
export async function requestManualCredentialsSave(
  appId: string,
  appSecret: string,
  deps: {
    fetchMode?: () => Promise<PrivateChatMode>;
    submitCredentials?: (id: string, secret: string) => Promise<ManualResult>;
  } = {},
): Promise<{ status: 'confirm' } | { status: 'saved'; result: ManualResult }> {
  const mode = await (deps.fetchMode ?? fetchPrivateChatMode)();
  if (needsOpenPrivateChatConfirm(mode)) {
    return { status: 'confirm' };
  }
  const result = await (deps.submitCredentials ?? submitManualCredentials)(appId, appSecret);
  return { status: 'saved', result };
}

/** 私聊开放时的二次确认弹层（纯 .imqb-* 样式，零外部 UI 原语依赖） */
export function OpenPrivateChatConfirmDialog({
  open,
  busy,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}): ReactNode {
  if (!open) return null;
  return createElement('div', {
    className: 'imqb-modal-backdrop',
    onClick: (event: MouseEvent<HTMLDivElement>) => {
      if (event.target === event.currentTarget && !busy) onCancel();
    },
  },
    createElement('div', {
      className: 'imqb-modal',
      role: 'dialog',
      'aria-modal': true,
      'aria-label': '私聊将对所有人开放',
    },
      createElement('div', { className: 'imqb-modal-head' },
        createElement('p', { className: 'imqb-title' }, '私聊将对所有人开放'),
        createElement('button', {
          type: 'button',
          className: 'imqb-modal-close',
          'aria-label': '关闭',
          disabled: busy,
          onClick: () => { if (!busy) onCancel(); },
        }, '×'),
      ),
      createElement('p', { className: 'imqb-hint' },
        '手动绑定会保留现有权限。私聊开放时，任何 QQ 用户都可以私聊机器人并使用 Agent。要限制访问，请先在「私聊权限」选择「白名单」并填写允许的用户。'),
      createElement('div', { className: 'imqb-modal-actions' },
        createElement('button', {
          type: 'button',
          className: 'imqb-btn',
          disabled: busy,
          onClick: () => { if (!busy) onCancel(); },
        }, '取消'),
        createElement('button', {
          type: 'button',
          className: 'imqb-btn imqb-btn--primary',
          disabled: busy,
          onClick: () => { if (!busy) onConfirm(); },
        }, busy ? '正在保存…' : '继续保存'),
      ),
    ),
  );
}

/**
 * 手动凭据表单（填写 / 更换共用）。
 *
 * appSecret 永不回显（占位符提示），提交成功后展示保存结果；
 * 宿主写入 profile patch 并经 HMR 重载，状态轮询随后收敛为 bound。
 */
export function ManualForm({ initialAppId }: { initialAppId?: string }): ReactNode {
  const [appId, setAppId] = useState(initialAppId ?? '');
  const [appSecret, setAppSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ManualResult | null>(null);
  const [confirmOpenPrivateChat, setConfirmOpenPrivateChat] = useState(false);

  const readValidatedCredentials = useCallback((): { appId: string; appSecret: string } | null => {
    const trimmedId = appId.trim();
    const trimmedSecret = appSecret.trim();
    if (trimmedId.length === 0 || trimmedSecret.length === 0) {
      setResult({ ok: false, error: 'appId 与 appSecret 均为必填' });
      return null;
    }
    return { appId: trimmedId, appSecret: trimmedSecret };
  }, [appId, appSecret]);

  const save = useCallback((): void => {
    const creds = readValidatedCredentials();
    if (creds === null) {
      setConfirmOpenPrivateChat(false);
      return;
    }
    setBusy(true);
    setResult(null);
    void submitManualCredentials(creds.appId, creds.appSecret)
      .then((outcome) => {
        setResult(outcome);
      })
      .catch((err: unknown) => {
        setResult({ ok: false, error: err instanceof Error ? err.message : String(err) });
      })
      .finally(() => {
        setConfirmOpenPrivateChat(false);
        setBusy(false);
      });
  }, [readValidatedCredentials]);

  const submit = useCallback((event: FormEvent): void => {
    event.preventDefault();
    if (busy || confirmOpenPrivateChat) return;
    const creds = readValidatedCredentials();
    if (creds === null) return;
    setBusy(true);
    setResult(null);
    // 手动填写不改动私聊白名单，私聊为开放模式时先二次提醒。
    // 读取失败按开放处理（访问模式的默认值就是开放），宁可多提醒一次。
    void requestManualCredentialsSave(creds.appId, creds.appSecret)
      .then((step) => {
        if (step.status === 'confirm') {
          setConfirmOpenPrivateChat(true);
          setBusy(false);
          return;
        }
        setResult(step.result);
        setBusy(false);
      })
      .catch((err: unknown) => {
        setResult({ ok: false, error: err instanceof Error ? err.message : String(err) });
        setBusy(false);
      });
  }, [busy, confirmOpenPrivateChat, readValidatedCredentials]);

  if (result !== null && result.ok) {
    return createElement('div', { className: 'imqb-status' },
      createElement('div', { className: 'imqb-status-row' },
        createElement('div', { className: 'imqb-status-icon' }, '✅'),
        createElement('div', { className: 'imqb-status-meta' },
          createElement('p', { className: 'imqb-status-title' }, result.message ?? '凭据已保存'),
          createElement('p', { className: 'imqb-status-sub' }, '插件将自动重载；稍后即可开始对话'),
        ),
      ),
    );
  }

  return createElement(Fragment, null,
    createElement('form', { className: 'imqb-form', onSubmit: submit },
      createElement('label', { className: 'imqb-field' },
        'AppID',
        createElement('input', {
          className: 'imqb-input', value: appId, placeholder: 'QQ 机器人 AppID',
          onChange: (event) => { setAppId(event.currentTarget.value); },
          autoComplete: 'off', spellCheck: false, disabled: busy,
        }),
      ),
      createElement('label', { className: 'imqb-field' },
        'AppSecret',
        createElement('input', {
          className: 'imqb-input', type: 'password', value: appSecret,
          placeholder: initialAppId === undefined ? 'QQ 机器人 AppSecret' : '输入新的 AppSecret（不回显）',
          onChange: (event) => { setAppSecret(event.currentTarget.value); },
          autoComplete: 'new-password', disabled: busy,
        }),
      ),
      result !== null && !result.ok
        ? createElement('p', { className: 'imqb-error' }, result.error)
        : null,
      createElement('button', { className: 'imqb-btn imqb-btn--primary', type: 'submit', disabled: busy },
        busy ? '正在保存…' : '保存'),
    ),
    createElement(OpenPrivateChatConfirmDialog, {
      open: confirmOpenPrivateChat,
      busy,
      onCancel: () => { if (!busy) setConfirmOpenPrivateChat(false); },
      onConfirm: () => {
        if (busy) return;
        save();
      },
    }),
  );
}

/** QQ 企鹅 logo（256×256 PNG data URI；深色图案配白底圆角，明暗主题下均可见） */
const QQ_BOT_ICON_PNG =
  'data:image/png;base64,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';

/** QQ 机器人图标（logo 图片，白底圆角容器内呈现） */
function QqBotIcon({ size = 28 }: { size?: number }): ReactNode {
  return createElement('img', {
    src: QQ_BOT_ICON_PNG, alt: 'QQ', width: size, height: size, className: 'imqb-qqicon',
  });
}

/** 已绑定视图：回显 appId 与网关连接状态 + 更换凭据 / 解绑入口 */
export function BoundView({ appId, connection, ownerMissing, offline, recheck }: {
  appId: string;
  connection?: BotConnectionInfo;
  ownerMissing?: boolean;
  /** 本机断网：状态点立即显示异常 */
  offline: boolean;
  recheck: () => void;
}): ReactNode {
  const conn = connectionDisplay(connection, offline);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [unbindResult, setUnbindResult] = useState<{ ok: boolean; message: string } | null>(null);

  const skipConfirm = conn?.rebind === true;
  const unbind = useCallback((): void => {
    if (busy) return;
    if (!skipConfirm && !window.confirm('确定解绑吗？\n解绑后机器人立即下线，插件将重新进入扫码绑定流程。')) return;
    setBusy(true);
    setUnbindResult(null);
    void fetch(BIND_UNBIND_PATH, { method: 'POST' })
      .then(async (res) => {
        const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string; error?: string };
        if (res.ok && body.ok === true) {
          setUnbindResult({ ok: true, message: body.message ?? '已解绑，插件将重载并重新进入绑定流程' });
          // bound 态在线时轮询已降频：立即重置节拍，让 waiting（二维码）
          // 尽快出现而不是等下一个 10s 周期
          recheck();
          return;
        }
        setUnbindResult({ ok: false, message: body.error ?? `解绑失败（HTTP ${res.status}）` });
      })
      .catch((err: unknown) => {
        setUnbindResult({ ok: false, message: err instanceof Error ? err.message : String(err) });
      })
      .finally(() => {
        setBusy(false);
      });
  }, [busy, recheck, skipConfirm]);

  if (unbindResult?.ok === true) {
    // 非终态视图：解绑成功后正常由轮询收敛到 waiting；若 HMR 未
    // 触发（状态停留 bound），用户仍有「刷新状态」出口而不是死胡同
    return createElement('div', { className: 'imqb-status' },
      createElement('div', { className: 'imqb-status-row' },
        createElement('div', { className: 'imqb-status-icon' }, '👋'),
        createElement('div', { className: 'imqb-status-meta' },
          createElement('p', { className: 'imqb-status-title' }, unbindResult.message),
        ),
        createElement('button', { type: 'button', className: 'imqb-ghost', onClick: recheck }, '刷新状态'),
      ),
    );
  }

  if (editing) {
    return createElement('div', { className: 'imqb-status' },
      createElement('div', { className: 'imqb-status-row' },
        createElement('div', { className: 'imqb-status-meta' },
          createElement('p', { className: 'imqb-status-title' }, '更换凭据'),
        ),
        createElement('button', { type: 'button', className: 'imqb-ghost', onClick: () => { setEditing(false); } }, '返回'),
      ),
      createElement(ManualForm, { initialAppId: appId }),
    );
  }
  return createElement('div', { className: 'imqb-status' },
    createElement('div', { className: 'imqb-status-row' },
      createElement(QqBotIcon, { size: 28 }),
      createElement('div', { className: 'imqb-status-meta' },
        createElement('div', { className: 'imqb-status-heading' },
          createElement('p', { className: 'imqb-status-title' }, '已绑定'),
          conn === undefined
            ? null
            // 状态词单独放在 live region 里：只在状态变化时被读屏播报；
            // 延迟随心跳变化，放在 live region 之外
            : createElement('span', { className: `imqb-conn imqb-conn--${conn.tone}`, title: conn.label },
              createElement('span', { className: 'imqb-conn-dot', 'aria-hidden': 'true' }),
              createElement('span', { className: 'imqb-conn-word', role: 'status' }, conn.word),
              conn.tone === 'connected' && conn.detail !== ''
                ? createElement('span', { className: 'imqb-conn-detail' }, conn.detail)
                : null,
            ),
        ),
        createElement('p', { className: 'imqb-status-sub imqb-mono' },
          conn === undefined ? `AppID ${appId} · 私聊与群聊已接入` : `AppID ${appId}`),
        // 异常时的补充信息（第几次重连、原因）单独成行，不挤占标题行
        conn !== undefined && conn.tone !== 'connected' && conn.detail !== ''
          ? createElement('p', { className: `imqb-status-sub imqb-conn-reason imqb-conn-reason--${conn.tone}`, title: conn.label }, conn.detail)
          : null,
      ),
    ),
    ownerMissing === true
      ? createElement('p', { className: 'imqb-hint' },
        '尚未设置主人。请在可用的私聊或群聊里向机器人发送 /bot-me，把个人 OpenID 填入「主人 openid」并保存。使用私聊白名单时也请添加自己的 OpenID。')
      : null,
    createElement('div', { className: 'imqb-status-actions' },
      createElement('button', {
        type: 'button',
        className: conn?.rebind === true ? 'imqb-btn' : 'imqb-btn imqb-btn--primary',
        disabled: busy,
        onClick: () => { setEditing(true); },
      }, '更换凭据'),
      // 凭据失效：平台已明确拒绝，直接升级为「解绑并重新扫码」，免二次确认
      conn?.rebind === true
        ? createElement('button', {
          type: 'button',
          className: 'imqb-btn imqb-btn--primary',
          disabled: busy,
          onClick: unbind,
        }, busy ? '正在解绑…' : '解绑并重新扫码')
        : createElement('button', {
          type: 'button',
          className: 'imqb-btn imqb-btn--danger',
          disabled: busy,
          onClick: unbind,
        }, busy ? '正在解绑…' : '解绑'),
    ),
    unbindResult !== null && !unbindResult.ok
      ? createElement('p', { className: 'imqb-error', role: 'alert' }, unbindResult.message)
      : null,
  );
}

/** 未绑定视图：扫码 / 手动填写切换 */
function UnboundView({ state }: { state: Extract<BindStateWire, { phase: 'waiting' }> }): ReactNode {
  const [mode, setMode] = useState<'qr' | 'manual'>('qr');
  const refresh = useCallback(() => { void fetch(BIND_REFRESH_PATH, { method: 'POST' }).catch(() => {}); }, []);

  if (mode === 'manual') {
    return createElement('div', { className: 'imqb-panel' },
      createElement('p', { className: 'imqb-title' }, '手动填写凭据'),
      createElement(ManualForm, {}),
      createElement('button', { className: 'imqb-ghost', onClick: () => { setMode('qr'); } }, '改用扫码绑定'),
    );
  }

  return createElement('div', { className: 'imqb-panel' },
    state.qrSvg === undefined
      ? null
      : createElement('img', { src: state.qrSvg, alt: 'QQ 扫码二维码', width: 220, height: 220, className: 'imqb-qr' }),
    createElement('p', { className: 'imqb-title' }, '扫码绑定 QQ 机器人'),
    createElement('p', { className: 'imqb-hint' }, '使用手机 QQ 扫码。首次绑定时，请在此页确认识别到的主人账号。'),
    createElement('a', { href: state.url, target: '_blank', rel: 'noreferrer noopener', className: 'imqb-link' }, '二维码显示异常？在浏览器中打开'),
    createElement('div', { className: 'imqb-row' },
      createElement('button', { className: 'imqb-pill', onClick: refresh }, '刷新二维码'),
      createElement('button', { className: 'imqb-pill', onClick: () => { setMode('manual'); } }, '手动填写'),
    ),
  );
}

/** 扫码凭据和完整 OpenID 留在宿主。每次操作只提交当前请求的 ID 和选择。 */
function useScanAction(requestId: string | undefined, recheck: () => void) {
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function decide(decision: 'confirm' | 'skip' | 'refresh' | 'retry'): Promise<void> {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    const refresh = decision === 'refresh';
    const path = refresh ? BIND_REFRESH_PATH : decision === 'retry' ? BIND_RETRY_PATH : BIND_CONFIRM_PATH;
    try {
      const response = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: requestId === undefined ? undefined : JSON.stringify(
          path === BIND_CONFIRM_PATH ? { requestId, decision } : { requestId },
        ),
      });
      const body = await response.json() as BindActionResponse | { phase: 'starting' };
      if (response.ok && ('ok' in body ? body.ok === true : refresh && body.phase === 'starting')) {
        // 有 ID 的请求等待轮询换卡。普通扫码失败后重试可能立即再次失败，需保留点击入口。
        if (requestId !== undefined) return;
      } else {
        setError(response.status === 409 || response.status === 410
          ? '本次扫码已失效，请核对最新的绑定状态。'
          : '操作未完成，请核对绑定状态后重试。');
      }
    } catch {
      setError(decision === 'retry'
        ? '未收到保存结果，请检查连接并核对绑定状态后重试。'
        : '未收到确认结果，请检查连接并核对绑定状态后重试。');
    } finally {
      recheck();
    }
    submitting.current = false;
    setBusy(false);
  }
  return { busy, error, decide };
}

export function BindFailureView({ state, recheck }: {
  state: Extract<BindStateWire, { phase: 'save-failed' | 'failed' }>;
  recheck: () => void;
}): ReactNode {
  const canRetry = state.phase === 'save-failed';
  const { busy, error, decide } = useScanAction(canRetry ? state.requestId : undefined, recheck);
  return createElement('div', { className: 'imqb-panel', 'aria-busy': busy },
    createElement('p', { className: 'imqb-title' }, canRetry ? '绑定配置保存失败' : '绑定失败'),
    createElement('p', { className: 'imqb-error', role: 'alert' }, state.reason),
    canRetry ? createElement('p', { className: 'imqb-hint' },
      '修正问题后可直接重试保存。扫码结果最多保留 5 分钟，过期后请重新扫码。') : null,
    createElement('div', { className: 'imqb-row' },
      canRetry ? createElement('button', {
        type: 'button', className: 'imqb-btn imqb-btn--primary', disabled: busy, onClick: () => { void decide('retry'); },
      }, '重试保存') : null,
      createElement('button', {
        type: 'button', className: canRetry ? 'imqb-btn' : 'imqb-btn imqb-btn--primary',
        disabled: busy, onClick: () => { void decide('refresh'); },
      }, '重新扫码'),
    ),
    busy ? createElement('p', { className: 'imqb-hint', role: 'status' }, '正在更新绑定状态…') : null,
    error ? createElement('p', { className: 'imqb-error', role: 'alert' }, error) : null,
  );
}

export function ConfirmOwnerView({ state, recheck }: {
  state: Extract<BindStateWire, { phase: 'confirm-owner' }>;
  recheck: () => void;
}): ReactNode {
  const { busy, error, decide } = useScanAction(state.requestId, recheck);
  return createElement('div', { className: 'imqb-panel', 'aria-busy': busy },
    createElement('p', { className: 'imqb-title' }, '将扫码账号设为机器人主人？'),
    createElement('code', { className: 'imqb-mono' }, `OpenID ${state.scannerHint}`),
    createElement('p', { className: 'imqb-hint' },
      '主人可以通过私聊在这台电脑上执行终端命令。请确认刚才扫码的是你信任的账号。'),
    createElement('p', { className: 'imqb-hint' }, state.restricted
      ? '确认后，扫码账号会加入私聊白名单，私聊仍保持关闭。'
      : '确认后，私聊会切换为白名单模式。扫码账号将加入原白名单。'),
    createElement('p', { className: 'imqb-status-sub' }, '确认会替换尚未保存的主人和私聊权限设置。'),
    createElement('div', { className: 'imqb-row' },
      createElement('button', {
        type: 'button', className: 'imqb-btn imqb-btn--primary', disabled: busy, onClick: () => { void decide('confirm'); },
      }, '确认设为主人'),
      createElement('button', {
        type: 'button', className: 'imqb-btn', disabled: busy, onClick: () => { void decide('skip'); },
      }, '仅绑定机器人'),
    ),
    createElement('p', { className: 'imqb-hint' },
      '仅绑定会保留当前权限。私聊原本对所有人开放时，任何人仍可私聊。稍后可用 /bot-me 手动设置主人。'),
    createElement('button', {
      type: 'button', className: 'imqb-ghost', disabled: busy, onClick: () => { void decide('refresh'); },
    }, '取消并重新扫码'),
    busy ? createElement('p', { className: 'imqb-hint', role: 'status' }, '正在更新绑定状态…') : null,
    error ? createElement('p', { className: 'imqb-error', role: 'alert' }, error) : null,
  );
}

/** 依据宿主相位渲染面板主体（各展示位共用） */
export function BindPanelBody({ onBound }: { onBound?: () => void }): ReactNode {
  usePanelStyles();
  const { state, gone, offline, recheck } = useBindState();
  // 扫码成功的连接过渡场景需要保留最后一帧二维码：waiting 相位持续记录，
  // bound 后清空（避免下次解绑重绑时旧码闪现）
  const [lastQr, setLastQr] = useState<string | null>(null);
  const pending = useRef(false);
  useEffect(() => {
    if (state === null) return;
    if (state.phase === 'bound' && pending.current) onBound?.();
    pending.current = state.phase !== 'bound';
    if (state.phase === 'waiting') {
      if (state.qrSvg !== undefined) setLastQr(state.qrSvg);
    } else if (state.phase !== 'saving' && state.phase !== 'saved') {
      setLastQr(null);
    }
  }, [state, onBound]);

  if (gone) {
    return createElement('div', { className: 'imqb-panel' },
      createElement('div', { className: 'imqb-icon' }, '❔'),
      createElement('p', { className: 'imqb-hint' }, '插件未启用，或当前版本不支持端内配置'),
    );
  }

  if (state === null || state.phase === 'starting') {
    return createElement('div', { className: 'imqb-panel' },
      createElement('p', { className: 'imqb-hint' }, '正在获取绑定状态…'),
    );
  }

  if (state.phase === 'confirm-owner') {
    return createElement(ConfirmOwnerView, { key: state.requestId, state, recheck });
  }

  if (state.phase === 'saving' || state.phase === 'saved') {
    const saved = state.phase === 'saved';
    const title = saved ? '绑定配置已保存' : '正在保存绑定配置…';
    const hint = saved ? '正在等待插件重载。' : '请稍候，写入完成后将重新加载插件。';
    // 扫码路径：保留二维码做模糊过渡（手动填写路径无二维码，用紧凑态）
    if (lastQr !== null) {
      return createElement('div', { className: 'imqb-panel' },
        createElement('div', { className: 'imqb-scanned' },
          createElement('img', { src: lastQr, alt: 'QQ 扫码二维码', width: 220, height: 220, className: 'imqb-scanned-qr' }),
          createElement('div', { className: 'imqb-scanned-veil' },
            createElement('p', { className: 'imqb-scanned-title' }, title),
            createElement('p', { className: 'imqb-scanned-sub' }, hint),
          ),
        ),
      );
    }
    return createElement('div', { className: 'imqb-status' },
      createElement('div', { className: 'imqb-status-row' },
        createElement('div', { className: 'imqb-status-icon' }, saved ? '✓' : '…'),
        createElement('div', { className: 'imqb-status-meta' },
          createElement('p', { className: 'imqb-status-title' }, title),
          createElement('p', { className: 'imqb-status-sub' }, hint),
        ),
      ),
    );
  }

  if (state.phase === 'temporary') {
    return createElement('div', { className: 'imqb-panel' },
      createElement('p', { className: 'imqb-title' }, '临时绑定'),
      createElement('p', { className: 'imqb-hint' }, '未找到 profile 目录，绑定配置仅在本次进程中有效。重启后需要重新绑定。'),
    );
  }

  if (state.phase === 'failed' || state.phase === 'save-failed') {
    return createElement(BindFailureView, { key: state.phase === 'failed' ? state.phase : state.requestId, state, recheck });
  }

  if (state.phase === 'bound') {
    return createElement(BoundView, {
      key: state.appId,
      appId: state.appId,
      connection: state.connection,
      ownerMissing: state.ownerMissing,
      offline,
      recheck,
    });
  }

  return createElement(UnboundView, { state });
}
