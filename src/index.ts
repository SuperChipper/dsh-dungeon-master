/**
 * dsh-im-qqbot — QQ Bot IM channel plugin for deepseek-harness
 *
 * Cordis 插件入口。将 QQ 消息平台作为 dsh 的前端协议驱动。
 * 网关组装（中间件编排 + 事件 + 出站 + 生命周期）见 src/gateway/；
 * 凭据绑定编排（扫码状态机 + 端内绑定页路由）见 src/setup/。
 */
import type { Context } from '@deepseek-ai/cordis';
import { ConfigSchema, type ImQQBotConfig } from './config.ts';
import { bootstrapGateway, createConnectionStatus } from './gateway/index.ts';
import type { DshAgentRegistry } from './session/index.ts';
import { resolveProfileDir, resolveEnv } from './shared/index.ts';
import { readHostContextProp } from './host-adapter/index.ts';
import { confirmedOwnerPatch, ensureCredentials, persistCredentialsToProfile, registerBoundCredentialRoutes } from './setup/index.ts';
import type { Logger } from './types.ts';
import { installFileLog } from './shared/file-log.ts';

// ── Cordis 插件元数据 ──
export const name = 'im-qqbot';
export const inject = ['agents'];
export const Config = ConfigSchema;

export type { ImQQBotConfig } from './config.ts';
export type { ChatScope } from './types.ts';
export type { DshAgent } from './session/index.ts';
export type { PeerScheduleBinding } from './session/schedule-migration.ts';
export type { PersonaSwitchState } from './features/persona-store.ts';
export type { ModelRoute } from './model/types.ts';
export type { SilentCaptureChannel, SilentCaptureResult } from './transport/outbound.ts';
export {
  createQQBotExtensionBridge,
  QQBotService,
  type QQBotExplicitTarget,
  type QQBotExtensionBridge,
  type QQBotGroupTurnHook,
  type QQBotLocalNotesOptions,
  type QQBotLocalNotesRecallOptions,
  type QQBotNotesRecallResult,
  type QQBotPersonaSnapshot,
  type QQBotRuntimeSessionRecord,
  type QQBotSendResult,
  type QQBotSendTarget,
  type QQBotServiceDeps,
  type QQBotServicePaths,
  type QQBotSessionInfo,
  type QQBotSessionRuntime,
  type QQBotSilentToolBypassAllow,
  type QQBotToolGateAllow,
  type QQBotTtsProvider,
  type QQBotTtsRequest,
  type QQBotTtsResult,
} from './gateway/public-service.ts';

// ── 插件主体 ──
export async function apply(ctx: Context, config: ImQQBotConfig): Promise<void> {
  const agents = readHostContextProp<DshAgentRegistry>(ctx, 'agents')!;
  const logger: Logger = readHostContextProp<Logger>(ctx, 'logger') ?? console;
  installFileLog(logger, config.debug === true);
  // Cordis Loader 根（profile 的 cordis.yml 所在目录）：链接安装下比
  // 插件源码路径更可靠，扫码/配置写入据此落到正确 profile。
  const profileDir = resolveProfileDir(ctx.baseUrl);

  let appId = resolveEnv(config.appId, 'QQBOT_APPID');
  let appSecret = resolveEnv(config.appSecret, 'QQBOT_SECRET');

  // ── 凭据缺失时唤起扫码绑定 ──
  if (!appId || !appSecret) {
    logger.info('凭据未配置，启动扫码绑定...');

    // 关键：不 await 扫码结果。boot 会等 Loader 树稳定（loader.await()），
    // 无限期等待用户扫码会阻塞 Host ready——Desktop 界面无法进入、
    // Web 的 URL 延迟输出。绑定编排（路由/呈现/生命周期）在
    // ensureCredentials 的同步阶段即完成，凭据就绪后由异步链接管。
    void ensureCredentials(ctx, { logger, config: { ...config }, profileDir })
      .then((credentials): void => {
        if (!credentials) {
          // null 包括：扫码取消、手动提交（已另行持久化）、流程失败
          logger.info('扫码绑定流程结束（未获取凭据或已手动配置）');
          return;
        }

        // 持久化到 profile：成功则等待热更新重载，失败则用凭据直接启动。
        // 注意：不写入 process.env——resolveEnv 的 env 回退属于用户显式
        // export 的配置语义，运行时写入会与解绑清理不对齐（解绑后 HMR
        // 重载的新 fiber 仍从 env 读到旧凭据，状态停留 bound）
        const persisted = persistCredentialsToProfile(credentials, profileDir ?? undefined, logger, { ...config });
        if (persisted) {
          // 写入 cordis.patch.yml 会触发 dsh 热更新，自动重新加载本插件。
          logger.info('配置已保存，等待热更新重新加载...');
          return;
        }
        if (profileDir && credentials.confirmedOwnerOpenid) {
          logger.error('主人和私聊权限保存失败，未启动 QQ。请检查 profile 后重新绑定。');
          return;
        }
        logger.warn('凭据未能持久化，本次进程将使用临时绑定（重启后需重新绑定）');
        // 本 fiber 已激活（ctx 有效），直接以凭据启动网关
        void bootstrapGateway(ctx, agents, {
          ...config,
          ...confirmedOwnerPatch(credentials.confirmedOwnerOpenid, { ...config }),
          appId: credentials.appId,
          appSecret: credentials.appSecret,
        }, logger).catch((err: unknown) => {
          logger.error(`网关启动失败: ${err instanceof Error ? err.message : String(err)}`);
        });
      })
      .catch((err: unknown) => {
        // 全兜：unhandled rejection 会被宿主 fail-loud 判致命
        logger.error(`扫码绑定流程异常: ${err instanceof Error ? err.message : String(err)}`);
      });

    // apply 立即完成，插件 fiber 进入 ACTIVE，Host ready 不再被阻塞
    return;
  }

  // 已绑定：注册常驻路由（状态回显 + 手动编辑/更换凭据 + 配置编辑）。
  // 连接详情直读 SDK 的 connectionState（见 gateway/connection-status.ts），设置页据此显示状态点。
  const connection = createConnectionStatus();
  registerBoundCredentialRoutes(ctx, logger, appId, { ...config }, profileDir, connection);

  const resolvedConfig: ImQQBotConfig = { ...config, appId, appSecret };

  await bootstrapGateway(ctx, agents, resolvedConfig, logger, connection);
}
