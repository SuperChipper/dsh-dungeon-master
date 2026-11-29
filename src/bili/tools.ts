/**
 * Bilibili 扫码登录工具（`qqbot_bili_auth`）：
 *   - 仅限主人/管理员私聊使用（L0 对所有群聊与非特权私聊自动隐藏）；
 *   - 为 `qqbot_describe_video` 维护本机 B 站登录态，减少游客态风控限流并提升可用画质与字幕读取。
 *
 * 不再注册独立的 `qqbot_bili`（搜索/评论/元信息/下载已统一收口或移除）。
 */
import { createRequire } from 'node:module';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import { PLUGIN_ROOT } from '../shared/index.ts';
import { BiliClient } from './client.ts';

const require = createRequire(import.meta.url);
const QRCode = require('qrcode') as {
  toFile(path: string, text: string, options?: Record<string, unknown>): Promise<void>;
};

export const BILI_AUTH_TOOL_NAME = 'qqbot_bili_auth';

interface ToolsRegistryLike {
  register(definition: unknown): unknown;
}

interface ToolLogger {
  info(message: string): void;
  warn(message: string): void;
}

export interface BiliAuthToolDeps {
  client?: BiliClient;
  logger: ToolLogger;
  /** 把登录二维码发到当前 QQ 会话；返回 false/抛错时退化为返回本地路径 */
  sendQr?: (agent: unknown, qrPath: string, caption: string) => Promise<boolean>;
  /** 扫码登录权限门；未提供时不做额外限制（本地 Web 场景） */
  permission?: (agent: unknown) => { allowed: boolean; reason?: string };
}

interface ToolRegistration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: {
    schema: Record<string, unknown>;
    render: (args: unknown, value: unknown) => ContentBlock[];
  };
  execute(args: unknown, exec: { signal: AbortSignal; agent?: unknown }): Promise<string>;
}

interface BiliAuthArgs {
  action?: 'login' | 'check';
  qrcodeKey?: string;
}

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args: unknown, value: unknown): ContentBlock[] => [{ type: 'text', text: String(value) }],
};

export function registerBiliAuthTool(tools: ToolsRegistryLike, deps: BiliAuthToolDeps): void {
  const client = deps.client ?? new BiliClient();

  const ensurePermission = (agent: unknown): void => {
    if (deps.permission === undefined) return;
    const result = deps.permission(agent);
    if (!result.allowed) throw new Error(result.reason ?? '没有权限执行 B 站扫码登录');
  };

  const qrSessions = new Map<string, { path: string; createdAt: number }>();

  const biliAuthTool: ToolRegistration = {
    name: BILI_AUTH_TOOL_NAME,
    description:
      'Owner/admin private-chat only: log into Bilibili via one-time QR code so qqbot_describe_video '
      + 'can inspect Bilibili videos with logged-in rate limits, higher quality, and subtitles. '
      + 'action="login" generates the QR code and sends it to the current chat; '
      + 'action="check" polls login status using the `qrcodeKey` returned by login. '
      + 'Use only when the user explicitly asks to log in or refresh an expired/rate-limited Bilibili session; '
      + 'never post the QR code or cookies publicly.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['login', 'check'], description: '"login" to start QR login; "check" to poll scan result.' },
        qrcodeKey: { type: 'string', description: 'Required when action="check": the qrcodeKey returned by login.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      exec.signal.throwIfAborted();
      const input = (args ?? {}) as BiliAuthArgs;
      if (input.action === 'login') {
        ensurePermission(exec.agent);
        const start = await client.loginStart(exec.signal);
        const dir = join(PLUGIN_ROOT, 'media');
        mkdirSync(dir, { recursive: true });
        const qrPath = join(dir, `bili-login-${start.qrcodeKey.slice(0, 8)}.png`);
        await QRCode.toFile(qrPath, start.url, { width: 360, margin: 1, errorCorrectionLevel: 'M' });
        qrSessions.set(start.qrcodeKey, { path: qrPath, createdAt: Date.now() });

        let sent = false;
        if (deps.sendQr !== undefined && exec.agent !== undefined) {
          try {
            sent = await deps.sendQr(exec.agent, qrPath, '用手机 B 站扫码登录（确认时选「记住我 / 长期」），扫完说一声');
          } catch (err) {
            deps.logger.warn(`im-qqbot: 发送 B 站登录二维码失败: ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        return [
          sent ? '登录二维码已发到当前会话。' : `登录二维码已生成：${qrPath}（可调用 qqbot_send_file 发送）。`,
          '用手机 B 站扫码，确认时选「记住我 / 长期」。',
          `扫完把这句话发我，或调用 qqbot_bili_auth(action="check", qrcodeKey="${start.qrcodeKey}")。`,
          `二维码约 ${start.expiresInSeconds} 秒内有效。`,
        ].join('\n');
      }

      if (input.action === 'check') {
        const qrcodeKey = input.qrcodeKey;
        if (typeof qrcodeKey !== 'string' || qrcodeKey.length === 0) {
          throw new Error('qqbot_bili_auth: action="check" 时 qrcodeKey 不能为空');
        }
        ensurePermission(exec.agent);
        const status = await client.loginPoll(qrcodeKey, exec.signal);
        if (status.state === 'success' || status.state === 'expired') {
          const session = qrSessions.get(qrcodeKey);
          if (session !== undefined) {
            try { rmSync(session.path, { force: true }); } catch { /* 忽略清理失败 */ }
            qrSessions.delete(qrcodeKey);
          }
          if (status.state === 'success') {
            deps.logger.info('im-qqbot: B 站扫码登录成功，凭证已保存到本机');
          }
        }
        return status.message;
      }

      throw new Error(`qqbot_bili_auth: 不支持的 action="${String(input.action)}"`);
    },
  };

  tools.register(biliAuthTool);
  deps.logger.info('im-qqbot: B 站扫码登录工具已注册（qqbot_bili_auth）');
}
