import type { ImQQBotConfig } from '../config.ts';
import { isPrivilegedSender, privilegedOpenids } from '../shared/permissions.ts';

interface BiliChat {
  scope: string;
  peerId: string;
}

/** 更换本机 B 站登录账号仅限主人/管理员私聊（本机 Web 会话放行）。 */
export function biliPermission(
  record: BiliChat | undefined,
  _kind: 'login',
  config: ImQQBotConfig,
): { allowed: boolean; reason?: string } {
  if (record === undefined) return { allowed: true };
  if (record.scope !== 'c2c') {
    return { allowed: false, reason: '扫码登录只能在主人或管理员私聊里做；群聊仍可用 qqbot_describe_video 看视频，但不能更换登录账号' };
  }
  if (privilegedOpenids(config).length === 0) {
    return { allowed: false, reason: '请先在插件配置里设置 ownerOpenid 或 adminOpenids，再登录 B 站' };
  }
  if (!isPrivilegedSender(record.peerId, config)) {
    return { allowed: false, reason: '只有 bot 主人或管理员可以登录 B 站' };
  }
  return { allowed: true };
}
