/**
 * 推理强度切换卡片：/effort 发一张带按钮的消息，主人和管理员点一下即可热切换当前会话的 reasoningEffort。
 *
 * 按钮对所有人可点（QQ 按钮权限不区分 openid 名单），真正校验在回调里用 `isPrivilegedSender` 判定；
 * 若当前机器人的 QQ 按钮权限受限导致带 keyboard 发送失败，自动降级为纯 Markdown `<qqbot-cmd-input>` 卡片。
 */
import type { InlineKeyboard, InteractionEvent } from '@tencent-connect/qqbot-nodejs';
import type { ImQQBotConfig } from '../config.ts';
import type { ReasoningEffortChangeOutcome, ReasoningEffortSnapshot } from '../session/types.ts';
import { isPrivilegedSender } from '../shared/permissions.ts';
import type { ChatScope, Logger, ReplyTarget } from '../types.ts';
import { BUTTONS_PER_ROW, buttonLabel, decodeButtonData, encodeButtonData } from './button-utils.ts';

/** acknowledgeInteraction 返回码（与 persona-switch / dnd-turn-buttons 保持一致） */
const ACK = { ok: 0, failed: 1, duplicate: 3, denied: 4 } as const;

export interface EffortSwitchManager {
  inspectReasoningEffort(scope: ChatScope, peerId: string): Promise<ReasoningEffortSnapshot>;
  setReasoningEffort(scope: ChatScope, peerId: string, effort: string | undefined): Promise<ReasoningEffortChangeOutcome>;
}

export interface EffortCardSender {
  sendMarkdown(target: ReplyTarget, content: string, opts?: { keyboard?: InlineKeyboard }): Promise<unknown>;
}

type ButtonDef = InlineKeyboard['content']['rows'][number]['buttons'][number];

function makeButton(id: string, label: string, style: number, data: string): ButtonDef {
  return {
    id,
    render_data: { label, visited_label: label, style },
    action: { type: 1, permission: { type: 2 }, data, unsupport_tips: '请升级 QQ 后再点' } as ButtonDef['action'],
  };
}

/** 根据当前模型支持的推理档位构建内联键盘（最多 5 行，含「恢复默认」按钮） */
export function buildEffortKeyboard(snapshot: ReasoningEffortSnapshot): InlineKeyboard | undefined {
  if (snapshot.efforts.length === 0) return undefined;

  const buttons: ButtonDef[] = snapshot.efforts.map((item) => {
    const selected = snapshot.explicitEffort !== undefined && snapshot.explicitEffort === item.id;
    const base = buttonLabel(item.name || item.id);
    const label = selected ? `${base.slice(0, 8)} ✓` : base;
    return makeButton(
      `effort-${item.id}`,
      label,
      selected ? 1 : 0,
      encodeButtonData({ t: 'effort', a: 'set', e: item.id }),
    );
  });

  const isDefault = snapshot.explicitEffort === undefined;
  buttons.push(
    makeButton(
      'effort-reset',
      isDefault ? '默认 ✓' : '恢复默认',
      isDefault ? 1 : 0,
      encodeButtonData({ t: 'effort', a: 'reset' }),
    ),
  );

  // QQ 内联键盘最多 5 行 × 2 列 = 10 个按钮
  const capped = buttons.slice(0, 10);
  const rows: InlineKeyboard['content']['rows'] = [];
  for (let i = 0; i < capped.length; i += BUTTONS_PER_ROW) {
    rows.push({ buttons: capped.slice(i, i + BUTTONS_PER_ROW) });
  }
  return { content: { rows } };
}

/** 仅当显示名与 id 实质不同（不止大小写差异）时才附带括号标注，避免 `low (Low)` 冗余 */
function formatEffortLabel(item: { readonly id: string; readonly name: string }): string {
  const name = item.name.trim();
  if (name === '' || name.toLowerCase() === item.id.toLowerCase()) return `\`${item.id}\``;
  return `\`${item.id}\` (${name})`;
}

/** 渲染推理强度状态与快捷指令正文（有按钮时仅保留精简头部，避免和按钮重复罗列档位） */
export function formatEffortCard(
  snapshot: ReasoningEffortSnapshot,
  canManage: boolean,
  withButtons: boolean,
): string {
  const modelLabel = snapshot.route ? `${snapshot.route.provider}/${snapshot.route.model}` : '未确定';
  const currentLabel = snapshot.explicitEffort !== undefined
    ? snapshot.explicitEffort
    : snapshot.defaultEffort !== undefined
      ? `${snapshot.defaultEffort}（默认）`
      : '默认';

  const lines: string[] = [
    `**推理强度：** ${currentLabel}`,
    `**当前模型：** ${modelLabel}`,
  ];

  if (withButtons) {
    return lines.join('\n');
  }

  if (snapshot.efforts.length > 0) {
    lines.push('');
    for (const item of snapshot.efforts) {
      const mark = snapshot.effectiveEffort === item.id ? ' ✓' : '';
      const desc = item.description ? ` · ${item.description}` : '';
      if (!canManage) {
        lines.push(`- ${formatEffortLabel(item)}${mark}${desc}`);
      } else {
        const display = item.name && item.name.toLowerCase() !== item.id.toLowerCase()
          ? `/effort ${item.id} (${item.name})`
          : `/effort ${item.id}`;
        lines.push(`<qqbot-cmd-input text="/effort ${item.id}" show="${display}${mark}"/>${desc}`);
      }
    }
    if (canManage) {
      lines.push('<qqbot-cmd-input text="/effort reset" show="/effort reset（恢复默认）"/>');
    }
  } else if (snapshot.metadataKnown) {
    lines.push('', '当前模型不支持调节推理强度。');
  } else if (canManage) {
    lines.push('', '未获取到档位目录，可手动发送 `/effort <档位>` 或 `/effort reset`。');
  }

  return lines.join('\n');
}

/** 格式化切换推理强度的回复文本（命令与按钮共用） */
export function formatEffortChangeOutcome(outcome: ReasoningEffortChangeOutcome): string {
  if (!outcome.ok) {
    if (outcome.available && outcome.available.length > 0) {
      return `❌ ${outcome.message}\n可选：${outcome.available.map((id) => `\`${id}\``).join(' · ')}`;
    }
    return `❌ ${outcome.message}`;
  }

  const timing = outcome.busy ? '（本轮结束后生效）' : '';
  if (outcome.effort === undefined) {
    const def = outcome.defaultEffort ? `（${outcome.defaultEffort}）` : '';
    return `✅ 已恢复默认推理强度${def}${timing}`;
  }
  return `✅ 推理强度已切换为 \`${outcome.effort}\`${timing}`;
}

export class EffortSwitch {
  public constructor(
    private readonly manager: EffortSwitchManager,
    private readonly sender: EffortCardSender,
    private readonly config: ImQQBotConfig,
    private readonly logger: Logger,
  ) {}

  /** 发送推理强度卡片：管理员附带按钮，按钮发送失败时自动降级纯 Markdown 指令卡片 */
  public async sendCard(target: ReplyTarget, senderId: string | undefined): Promise<void> {
    const snapshot = await this.manager.inspectReasoningEffort(target.scope, target.targetId);
    const canManage = isPrivilegedSender(senderId, this.config);
    const keyboard = canManage ? buildEffortKeyboard(snapshot) : undefined;

    if (keyboard !== undefined) {
      try {
        await this.sender.sendMarkdown(target, formatEffortCard(snapshot, true, true), { keyboard });
        return;
      } catch (err) {
        this.logger.warn(
          `im-qqbot: 推理强度按钮发送失败，降级为指令卡片: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    await this.sender.sendMarkdown(target, formatEffortCard(snapshot, canManage, false));
  }

  /** 处理按钮点击回调 */
  public handleInteraction(event: InteractionEvent): number {
    const raw = event.data?.resolved?.button_data;
    const data = raw === undefined ? undefined : decodeButtonData(raw);
    if (data?.t !== 'effort') return ACK.duplicate;

    const peerId = event.group_openid ?? event.user_openid;
    if (peerId === undefined) return ACK.failed;
    const scope: ChatScope = event.group_openid !== undefined ? 'group' : 'c2c';
    const clicker = scope === 'group' ? (event.group_member_openid ?? event.user_openid) : event.user_openid;
    if (!isPrivilegedSender(clicker, this.config)) return ACK.denied;

    const target: ReplyTarget = { scope, targetId: peerId, eventId: event.id };
    const nextEffort = data.a === 'reset' ? undefined : data.e;
    if (data.a === 'set' && (!nextEffort || nextEffort.trim() === '')) return ACK.failed;

    void this.manager.setReasoningEffort(scope, peerId, nextEffort)
      .then((outcome) => this.sender.sendMarkdown(target, formatEffortChangeOutcome(outcome)))
      .catch((err) => {
        this.logger.warn(`im-qqbot: 推理强度切换回调发送失败: ${err instanceof Error ? err.message : String(err)}`);
      });
    return ACK.ok;
  }
}
