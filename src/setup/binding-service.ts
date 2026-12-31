/**
 * QQ Bot 绑定服务 — 扫码状态机（宿主内唯一事实源）
 *
 * - 协议轮询只在宿主执行（appSecret 解密后绝不出宿主进程）
 * - 端内绑定页（bind-routes）只读投影本服务状态
 * - 生命周期可取消（HMR / 插件卸载时 abort 轮询，不留孤儿任务）
 * - refresh() 仅废弃当前二维码任务并重建（用户点击「刷新二维码」）
 */
import { randomUUID } from 'node:crypto';
import { startQrConnect } from '@tencent-connect/qqbot-connector';
import type { QrConnectCallbacks, QrConnectCredentials, QrConnectOptions } from '@tencent-connect/qqbot-connector';
import type { Logger } from '../types.ts';
import type { QrPresenter } from './presenters.ts';
import { renderQrSvgDataUrl } from './qr-svg.ts';
import { scannerOpenid, type CredentialSaveResult, type SetupCredentials } from './persist.ts';
import type { BindStateWire } from '../shared/bind-protocol.ts';

export type { BindStateWire } from '../shared/bind-protocol.ts';
type OwnerPrompt = Omit<Extract<BindStateWire, { phase: 'confirm-owner' }>, 'phase'>;
type OwnerDecision = 'confirm' | 'skip' | 'cancel';

/** connector 连接函数签名（可注入便于测试） */
export type ConnectFn = (callbacks: QrConnectCallbacks, options?: QrConnectOptions) => () => void;

/** 绑定状态机相位 */
export type BindPhase =
  | { kind: 'idle' }
  | { kind: 'waiting'; url: string; qrSvg?: string; issuedAt: number }
  | ({ kind: 'confirm-owner' } & OwnerPrompt)
  | { kind: 'saving' }
  | { kind: 'save-failed'; reason: string; requestId: string }
  | { kind: 'saved' }
  | { kind: 'temporary' }
  | { kind: 'failed'; reason: string };

/** 构造参数 */
export interface BindingServiceOptions {
  /** 调用来源标识，拼入二维码 URL */
  source: string;
  logger: Logger;
  /** connector 注入点（默认真实实现） */
  connect?: ConnectFn;
  /** 二维码渲染注入点（默认真实实现） */
  renderQr?: typeof renderQrSvgDataUrl;
  hasOwner?: boolean;
  privateDisabled?: boolean;
  /** 只有找不到 profile 的开发环境才允许临时绑定。 */
  save?: (credentials: SetupCredentials) => CredentialSaveResult;
  hasPanel?: () => boolean;
  /** 仅纯终端宿主走终端确认，Web 通过绑定页确认。 */
  terminalPrompt?: (prompt: OwnerPrompt, signal: AbortSignal) => Promise<OwnerDecision> | undefined;
}

/**
 * 单个绑定会话的状态机。
 *
 * start() 幂等；refresh() 通过 abort 当前 connectOnce 使 run 循环
 * 重建绑定任务（新二维码）；dispose() 终止一切轮询。
 */
export class BindingService {
  private phase: BindPhase = { kind: 'idle' };
  private readonly listeners = new Set<() => void>();
  private readonly presenters: QrPresenter[] = [];
  private refreshCtl: AbortController | null = null;
  private startPromise: Promise<SetupCredentials | null> | null = null;
  private disposed = false;
  private answer?: (decision: OwnerDecision) => void;
  private retry?: () => void;

  constructor(private readonly options: BindingServiceOptions) {}

  /** 当前相位（路由轮询读取） */
  get currentPhase(): BindPhase {
    return this.phase;
  }

  /** 状态订阅（预留给 SSE 推送等增强） */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** 挂载呈现策略（须在 start() 前调用） */
  attach(presenter: QrPresenter): void {
    this.presenters.push(presenter);
  }

  /** 序列化为线上协议 */
  wireState(): BindStateWire {
    switch (this.phase.kind) {
      case 'idle':
        return { phase: 'starting' };
      case 'waiting':
        return { phase: 'waiting', url: this.phase.url, qrSvg: this.phase.qrSvg, issuedAt: this.phase.issuedAt };
      case 'confirm-owner': {
        const { requestId, scannerHint, restricted } = this.phase;
        return { phase: 'confirm-owner', requestId, scannerHint, restricted };
      }
      case 'saving':
      case 'saved':
      case 'temporary':
        return { phase: this.phase.kind };
      case 'save-failed':
        return { phase: 'save-failed', requestId: this.phase.requestId, reason: this.phase.reason };
      case 'failed':
        return { phase: 'failed', reason: this.phase.reason };
    }
  }

  /** 临时绑定没有 HMR，Web 晚到时仍需把凭据交给最初启动网关的调用方。 */
  start(waitForTemporary = false): Promise<SetupCredentials | null> {
    return this.startPromise ??= this.run(waitForTemporary);
  }

  /** 用户请求刷新：废弃当前二维码任务，run 循环会重建 */
  refresh(requestId?: string): boolean {
    if (this.disposed || this.refreshCtl?.signal.aborted) return false;
    if (!this.refreshCtl) {
      // CLI 流程已失败退出，随后 webServer 才挂载。同步切出 failed，合并同一轮的重复请求。
      if (this.phase.kind !== 'failed' || requestId !== undefined) return false;
      this.setPhase({ kind: 'idle' });
      this.startPromise = Promise.resolve().then(() => this.run(false));
      return true;
    }
    if (this.phase.kind === 'confirm-owner') {
      if (this.phase.requestId !== requestId || !this.answer) return false;
    } else if (this.phase.kind === 'save-failed') {
      if (this.phase.requestId !== requestId || !this.retry) return false;
    } else if (requestId !== undefined || !['waiting', 'idle', 'failed'].includes(this.phase.kind)) return false;
    console.log('正在刷新二维码…\n');
    this.refreshCtl.abort();
    this.setPhase({ kind: 'idle' });
    return true;
  }

  retrySave(requestId: string): boolean {
    if (this.disposed || this.phase.kind !== 'save-failed' ||
      this.phase.requestId !== requestId || !this.retry) return false;
    this.retry();
    return true;
  }

  /** 失败后仅挂起这次扫码，重试不延长有效期，也不从浏览器接收凭据。 */
  private async saveScan(credentials: SetupCredentials, signal: AbortSignal): Promise<boolean> {
    const save = this.options.save;
    if (!save) return false;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(300_000)]);
    while (!deadline.aborted) {
      this.setPhase({ kind: 'saving' });
      if (deadline.aborted) return false;
      const result = save(credentials);
      if (result.persisted) {
        this.setPhase({ kind: 'saved' });
        return true;
      }
      // 没有可点击“重试保存”的面板时，交给失败出口提示原因并释放本次凭据。
      if (!this.options.hasPanel?.()) throw new Error(result.error);
      await new Promise<void>(resolve => {
        const resume = () => {
          deadline.removeEventListener('abort', resume);
          this.retry = undefined;
          resolve();
        };
        this.retry = resume;
        deadline.addEventListener('abort', resume, { once: true });
        this.setPhase({ kind: 'save-failed', requestId: randomUUID(), reason: result.error });
      });
    }
    return false;
  }

  confirmOwner(requestId: string, decision: 'confirm' | 'skip'): boolean {
    if (this.disposed || this.phase.kind !== 'confirm-owner' ||
      this.phase.requestId !== requestId || !this.answer) return false;
    this.answer(decision);
    return true;
  }

  /** 原始 openid 和凭据只留在本次扫码的调用栈中。刷新、超时或卸载都会作废旧请求。 */
  private async askOwner(id: string, signal: AbortSignal): Promise<OwnerDecision> {
    const prompt = {
      requestId: randomUUID(),
      scannerHint: id.length > 8 ? '…' + id.slice(-6) : '…',
      restricted: this.options.privateDisabled === true,
    };
    const timeout = AbortSignal.timeout(300_000);
    const abort = AbortSignal.any([signal, timeout]);
    const terminal = this.options.terminalPrompt?.(prompt, abort);
    if (terminal) return terminal;
    this.options.logger.info('请在 DSH 的「插件 → QQ 机器人」确认是否将扫码账号设为主人。');
    return new Promise<OwnerDecision>((resolve) => {
      const cancel = () => finish('cancel');
      const finish = (decision: OwnerDecision) => {
        abort.removeEventListener('abort', cancel);
        this.answer = undefined;
        resolve(decision);
      };
      this.answer = finish;
      abort.addEventListener('abort', cancel, { once: true });
      this.setPhase({ kind: 'confirm-owner', ...prompt });
    });
  }

  /** 终止绑定（插件卸载 / HMR 接管 / 替换） */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.refreshCtl?.abort();
    this.presenters.length = 0;
    this.listeners.clear();
  }

  private async run(waitForTemporary: boolean): Promise<SetupCredentials | null> {
    while (!this.disposed) {
      const ctl = new AbortController();
      this.refreshCtl = ctl;
      try {
        const credentials = await this.connectOnce(ctl.signal);
        if (!credentials || ctl.signal.aborted) continue;
        const { appId, appSecret } = credentials;
        const scanner = scannerOpenid(credentials.userOpenid);
        let confirmedOwnerOpenid: string | undefined;
        if (!this.options.hasOwner) {
          if (scanner) {
            const decision = await this.askOwner(scanner, ctl.signal);
            if (decision === 'cancel' || ctl.signal.aborted) {
              if (!this.disposed) this.setPhase({ kind: 'idle' });
              continue;
            }
            if (decision === 'confirm') confirmedOwnerOpenid = scanner;
          }
          if (!confirmedOwnerOpenid) this.options.logger.warn('尚未设置主人。请私聊机器人发送 /bot-me，在设置页填写个人 openid 并核对私聊权限。');
        }
        const scanned = { appId, appSecret, ...(confirmedOwnerOpenid ? { confirmedOwnerOpenid } : {}) };
        if (!this.options.save) {
          this.setPhase({ kind: 'temporary' });
          return scanned;
        }
        if (await this.saveScan(scanned, ctl.signal)) return null;
        if (!this.disposed) this.setPhase({ kind: 'idle' });
      } catch (err) {
        if (this.disposed) return null;
        const reason = err instanceof Error ? err.message : String(err);
        this.setPhase({ kind: 'failed', reason });
        console.error(`[im-qqbot] 扫码绑定失败: ${reason}`);
        if (ctl.signal.aborted) continue;
        if (!waitForTemporary && !this.options.hasPanel?.()) return null;
        // 等待用户主动重试；连接器失败后不会自行重建二维码。
        await new Promise<void>(resolve => ctl.signal.addEventListener('abort', () => resolve(), { once: true }));
      } finally {
        this.refreshCtl = null;
      }
    }
    return null;
  }

  private connectOnce(signal: AbortSignal): Promise<QrConnectCredentials | null> {
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => resolve(null), { once: true });
      const connect = this.options.connect ?? startQrConnect;
      connect(
        {
          onSuccess: (credentials: QrConnectCredentials[]) => {
            const cred = credentials[0];
            if (!cred) {
              // 软失败：以 failed 终结（不进入 refresh 循环，避免无限重试）
              reject(new Error('扫码未返回有效凭据'));
              return;
            }
            resolve(cred);
          },
          onFailure: (error: Error) => {
            // refresh / dispose 触发的取消按「重启」或「静默退出」处理
            if (signal.aborted) {
              resolve(null);
              return;
            }
            reject(error);
          },
          onQrDisplayed: (url: string) => { void this.handleQrDisplayed(signal, url); },
          onQrExpired: () => {
            if (this.refreshCtl?.signal === signal && !signal.aborted) {
              for (const presenter of this.presenters) presenter.onQrExpired?.();
            }
          },
        },
        {
          displayQrCodeToConsole: this.presenters.some((p) => p.printQrToConsole),
          signal,
          source: this.options.source,
        },
      );
    });
  }

  private async handleQrDisplayed(signal: AbortSignal, url: string): Promise<void> {
    if (signal.aborted || this.refreshCtl?.signal !== signal) return;
    // 终端链接指引先于 SVG 渲染：指引是二维码渲染错位时的自救通道，
    // 必须与 connector 的二维码打印同步衔接，不隔任何异步间隙
    for (const presenter of this.presenters) presenter.onQrDisplayed(url);

    let qrSvg: string | undefined;
    try {
      qrSvg = await (this.options.renderQr ?? renderQrSvgDataUrl)(url);
    } catch (err) {
      this.options.logger.warn(`im-qqbot: 二维码 SVG 渲染失败（页面将降级为链接）: ${err instanceof Error ? err.message : String(err)}`);
    }
    // 渲染期间可能已被 refresh/dispose 淘汰
    if (signal.aborted || this.refreshCtl?.signal !== signal ||
        (this.phase.kind !== 'idle' && this.phase.kind !== 'waiting')) return;
    this.setPhase({ kind: 'waiting', url, qrSvg, issuedAt: Date.now() });
  }

  private setPhase(phase: BindPhase): void {
    this.phase = phase;
    for (const listener of this.listeners) listener();
  }
}
