import { join, resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { ImQQBotConfig, VisionConfig } from '../../config.ts';
import type { ToolHost } from '../../gateway/tool-host.ts';
import { PLUGIN_ROOT } from '../../shared/utils.ts';
import type { Logger } from '../../types.ts';
import { registerFanartTool } from './fanart/fanart-tool.ts';
import { createHttpGet } from './fanart/http.ts';
import { FanartSeenStore, markSentCandidate } from './fanart/seen.ts';
import { registerImageGenTool } from './image-gen-tool.ts';
import { registerReverseImageTool } from './reverse-image-tool.ts';

export type ImageToolsConfig = Pick<ImQQBotConfig, 'fanart' | 'reverseImage' | 'imageGen'> & {
  vision: Pick<VisionConfig, 'native'>;
};

/** 独立的 Cordis 子插件。保留 imageGen 引用，授权审批修改名单后下一次调用立即生效。 */
export function createImagePlugin(host: ToolHost, config: ImageToolsConfig, logger: Logger) {
  const { fanart, imageGen, reverseImage } = config;
  if (!fanart.enabled && !imageGen.enabled && !reverseImage?.enabled) return;
  return {
    name: 'qqbot-image',
    apply(ctx: Context) {
      // 与网关的 tools.guard 同时装配。工具服务单独重启时，不在缺少守卫的实例上自行恢复。
      if (!ctx.get('tools')) {
        logger.warn('qqbot-image: tools 服务不可用，图像工具未注册');
        return;
      }
      if (fanart.enabled) {
        const candidatesDir = join(host.tmpDir, 'fanart');
        const seen = new FanartSeenStore(join(host.mediaDir, 'fanart'));
        registerFanartTool(ctx, config, {
          get: createHttpGet(fanart.proxy), seen, candidatesDir,
          poolDir: resolve(PLUGIN_ROOT, fanart.poolDir.trim() || 'scripts'),
        }, logger);
        ctx.effect(() => host.onFileDelivered(path => {
          if (markSentCandidate(seen, candidatesDir, path)) logger.info(`im-qqbot: 搜图候选已发，记为已发: ${path}`);
        }));
      }
      if (imageGen.enabled) registerImageGenTool(ctx, host, config, logger);
      if (reverseImage?.enabled) registerReverseImageTool(ctx, logger, host.cwd);
      host.syncTools();
    },
  };
}
