/** 轮中新增消息策略。旧配置继续按最近一次提交起算短时窗口。 */
export const TURN_MESSAGE_MODES = ['queue', 'steer', 'window'] as const;
export type TurnMessageMode = typeof TURN_MESSAGE_MODES[number];
export const DEFAULT_TURN_MESSAGE_MODE: TurnMessageMode = 'window';
export const DEFAULT_STEER_WINDOW_MS = 10_000;

export function shouldSteerTurn(
  mode: TurnMessageMode = DEFAULT_TURN_MESSAGE_MODE,
  windowMs: number,
  elapsedMs: number,
): boolean {
  return mode === 'steer' || (mode === 'window' && windowMs > 0 && elapsedMs <= windowMs);
}
