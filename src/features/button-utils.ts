/**
 * 按钮渲染与 button_data 编码的共享工具（QuestionChannel / ApprovalChannel 共用）。
 *
 * 统一 button_data 编码：所有回调按钮的 data 都带顶层 `t` 判别字段，
 * 供 `dispatchInteraction` 分发器统一路由到对应 channel，避免多通道
 * 各自 try 导致误判。
 */
import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';

/** QQ 按钮 label 有长度限制，超长截断（正文保留完整文本；多列布局下阈值更短） */
export const BUTTON_LABEL_MAX = 10;

/** 单选按钮每行个数（多列布局，减少选项多时的刷屏） */
export const BUTTONS_PER_ROW = 2;

/** 截断按钮 label，超长补省略号 */
export function buttonLabel(text: string | undefined): string {
  const s = String(text ?? '').trim();
  return s.length > BUTTON_LABEL_MAX ? s.slice(0, BUTTON_LABEL_MAX - 1) + '…' : s;
}

// ── button_data 统一编码 ──

/** 问答按钮：q=问题 id，i=选项下标 */
export interface QuestionButtonData {
  t: 'question';
  q: string;
  i: number;
}

/** 审批按钮：d=决策，n=这张卡片的 nonce（点击时要和等待中的审批对上） */
export interface ApprovalButtonData {
  t: 'approval';
  d: 'allow' | 'deny';
  n: string;
}

/**
 * 跑团按钮：a=动作（end 结束回合 / status 查看状态 / spells 我的法术 / in 签到 / go 开场 / roster 发名单 /
 * react 用反应 / pass 不用反应），n=角色名，r=轮次，react/pass 时是待结算序号（防止点到过期的旧按钮），i=名单下标，o=角色/技能身份摘要（名单重排后拒绝旧按钮）
 */
export interface DndButtonData {
  t: 'dnd';
  a: 'end' | 'status' | 'spells' | 'in' | 'go' | 'roster' | 'react' | 'pass';
  n?: string;
  r?: number;
  i?: number;
  o?: string;
}

/** 各权限使用独立的 t 和待审批队列；p=申请 id，d=主人决策。 */
export interface AccessButtonData {
  t: 'access' | 'image-gen-access';
  p: string;
  d: 'allow' | 'deny';
}

/** 人设卡片按钮：a=动作（use 切换 / page 翻页），p=人设 id，n=页码 */
export interface PersonaButtonData {
  t: 'persona';
  a: 'use' | 'page';
  p?: string;
  n?: number;
}

/** 推理强度按钮：a=动作（set 切换档位 / reset 恢复模型默认），e=档位 id */
export interface EffortButtonData {
  t: 'effort';
  a: 'set' | 'reset';
  e?: string;
}

export type ButtonData =
  | QuestionButtonData
  | ApprovalButtonData
  | DndButtonData
  | AccessButtonData
  | PersonaButtonData
  | EffortButtonData;

/** 编码 button_data（JSON 字符串） */
export function encodeButtonData(data: ButtonData): string {
  return JSON.stringify(data);
}

/** 解码 button_data；非法 JSON 或缺少合法 `t` 时返回 undefined */
export function decodeButtonData(raw: string): ButtonData | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<ButtonData>;
    if (
      parsed !== null
      && typeof parsed === 'object'
      && (
        parsed.t === 'question'
        || parsed.t === 'approval'
        || parsed.t === 'dnd'
        || parsed.t === 'access'
        || parsed.t === 'image-gen-access'
        || parsed.t === 'persona'
        || parsed.t === 'effort'
      )
    ) {
      return parsed as ButtonData;
    }
  } catch {
    // fall through
  }
  return undefined;
}

export type KeyboardRows = InlineKeyboard['content']['rows'];
type Button = KeyboardRows[number]['buttons'][number];

/** 有互斥组的卡片只能点一次，其余按钮允许反复操作。 */
export function callbackButton(
  id: string, label: string, style: number, data: ButtonData,
  choice?: { group: string; visited: string },
): Button {
  return {
    id,
    render_data: { label, visited_label: choice?.visited ?? label, style },
    action: {
      type: 1,
      permission: { type: 2 },
      data: encodeButtonData(data),
      ...(choice ? { click_limit: 1 } : { unsupport_tips: '请升级 QQ 后再点' }),
    },
    ...(choice && { group_id: choice.group }),
  };
}

export function buttonRows(buttons: Button[]): KeyboardRows {
  const rows: KeyboardRows = [];
  for (let i = 0; i < buttons.length; i += BUTTONS_PER_ROW) {
    rows.push({ buttons: buttons.slice(i, i + BUTTONS_PER_ROW) });
  }
  return rows;
}

export function accessKeyboard(t: AccessButtonData['t'], p: string): InlineKeyboard {
  const buttons = (['allow', 'deny'] as const).map(d =>
    callbackButton(`${t}-${d}`, d === 'allow' ? '同意' : '拒绝', d === 'allow' ? 1 : 0, { t, p, d }));
  return { content: { rows: [{ buttons }] } };
}
