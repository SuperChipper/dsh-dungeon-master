/**
 * 掷骰 — 解析 `2d6+3`、`1d20kh1`、`4d6kh3` 之类的表达式并真实掷出。
 *
 * 所有骰点都由这里产生，模型只负责叙事：提示词禁止模型自己编数字。
 * Roller 可注入，测试用固定序列。
 */
import { randomInt } from 'node:crypto';

/** 掷一颗 sides 面骰，返回 1..sides */
export type Roller = (sides: number) => number;

export const cryptoRoller: Roller = (sides) => randomInt(1, sides + 1);

const MAX_DICE = 100;
const MAX_SIDES = 1000;
const MAX_TERMS = 10;

export interface DiceTermResult {
  /** 原始写法，如 `2d6`、`+3` */
  term: string;
  sign: 1 | -1;
  /** 每颗骰子的点数；常数项为空 */
  rolls: number[];
  /** kh/kl 保留下来的点数；没有 keep 时等于 rolls */
  kept: number[];
  value: number;
}

export interface DiceResult {
  expression: string;
  total: number;
  terms: DiceTermResult[];
  /** 人读的明细，如 `2d6[3,5] + 3 = 11` */
  detail: string;
}

/** d20 优劣势：adv 取高、dis 取低 */
export type Advantage = 'none' | 'advantage' | 'disadvantage';

const TERM_RE = /^(\d*)d(\d+)(?:(kh|kl)(\d+))?$/;

/**
 * 解析并掷出表达式。支持：NdM、NdMkhX/klX、整数常数，用 + / - 连接。
 * `d20` 等价 `1d20`。非法表达式抛错（错误信息给模型看）。
 */
export function rollExpression(expression: string, roller: Roller = cryptoRoller): DiceResult {
  const normalized = expression.toLowerCase().replace(/\s+/g, '').replace(/[dD]%/g, 'd100');
  if (normalized.length === 0) throw new Error('骰子表达式为空');
  const parts = normalized.match(/[+-]?[^+-]+/g);
  if (parts === null || parts.join('') !== normalized) throw new Error(`无法解析骰子表达式: ${expression}`);
  if (parts.length > MAX_TERMS) throw new Error(`骰子表达式项数过多（上限 ${MAX_TERMS}）`);

  const terms: DiceTermResult[] = [];
  for (const raw of parts) {
    const sign: 1 | -1 = raw.startsWith('-') ? -1 : 1;
    const body = raw.replace(/^[+-]/, '');
    if (/^\d+$/.test(body)) {
      const value = Number(body);
      terms.push({ term: raw, sign, rolls: [], kept: [], value: sign * value });
      continue;
    }
    const match = TERM_RE.exec(body);
    if (match === null) throw new Error(`无法解析骰子项: ${raw}`);
    const count = match[1] === '' ? 1 : Number(match[1]);
    const sides = Number(match[2]);
    if (count < 1 || count > MAX_DICE) throw new Error(`骰子数量需在 1-${MAX_DICE} 之间: ${raw}`);
    if (sides < 2 || sides > MAX_SIDES) throw new Error(`骰子面数需在 2-${MAX_SIDES} 之间: ${raw}`);

    const rolls = Array.from({ length: count }, () => roller(sides));
    let kept = rolls;
    if (match[3] !== undefined) {
      const keep = Number(match[4]);
      if (keep < 1 || keep > count) throw new Error(`保留数需在 1-${count} 之间: ${raw}`);
      const sorted = [...rolls].sort((a, b) => (match[3] === 'kh' ? b - a : a - b));
      kept = sorted.slice(0, keep);
    }
    const value = sign * kept.reduce((sum, n) => sum + n, 0);
    terms.push({ term: raw, sign, rolls, kept, value });
  }

  const total = terms.reduce((sum, t) => sum + t.value, 0);
  return { expression, total, terms, detail: `${formatTerms(terms)} = ${total}` };
}

/** 「-1d6」「+10」「5」：工具掷骰，正负号决定加还是减 */
export function signedRoll(expression: string, roller: Roller): { total: number; detail: string } {
  const m = /^\s*([+-]?)\s*(.+)$/.exec(expression);
  if (m === null) throw new Error(`看不懂修正值「${expression}」，写成 -1d6 或 +10`);
  const result = rollExpression(m[2]!, roller);
  return { total: m[1] === '-' ? -result.total : result.total, detail: `${m[1] === '-' ? '-' : '+'}${result.detail}` };
}

/** 状态提供的带符号修正骰，按来源顺序逐项掷出并保留明细。 */
export function rollStateDice(expressions: readonly string[] | undefined, roller: Roller) {
  let total = 0;
  const details: string[] = [];
  for (const expression of expressions ?? []) {
    const roll = signedRoll(expression, roller);
    total += roll.total;
    details.push(roll.detail);
  }
  return { total, details };
}

function formatTerms(terms: readonly DiceTermResult[]): string {
  return terms.map((t, i) => {
    const op = t.sign < 0 ? '- ' : (i === 0 ? '' : '+ ');
    const body = t.term.replace(/^[+-]/, '');
    if (t.rolls.length === 0) return `${op}${body}`;
    const shown = t.rolls.length === t.kept.length ? t.rolls.join(',') : `${t.rolls.join(',')}→${t.kept.join(',')}`;
    return `${op}${body}[${shown}]`;
  }).join(' ');
}

export interface D20Result {
  /** 实际采用的 d20 点数 */
  natural: number;
  /** 优劣势时两颗都列出 */
  rolls: number[];
  modifier: number;
  total: number;
  detail: string;
}

export interface RollD20Options {
  /** 精灵精准：用敏捷/智力/感知/魅力攻击且具优势时，掷三颗 d20 取最高 */
  elvenAccuracy?: boolean;
}

/** 掷 d20 + 修正，处理优劣势 */
export function rollD20(
  modifier: number,
  advantage: Advantage = 'none',
  roller: Roller = cryptoRoller,
  options?: RollD20Options,
): D20Result {
  const triple = advantage === 'advantage' && options?.elvenAccuracy === true;
  const rolls = advantage === 'none' ? [roller(20)] : (triple ? [roller(20), roller(20), roller(20)] : [roller(20), roller(20)]);
  const natural = advantage === 'advantage'
    ? Math.max(...rolls)
    : (advantage === 'disadvantage' ? Math.min(...rolls) : rolls[0]!);
  const total = natural + modifier;
  const tag = triple ? '精灵精准' : (advantage === 'advantage' ? '优势' : (advantage === 'disadvantage' ? '劣势' : ''));
  const dice = rolls.length > 1 ? `d20${tag}[${rolls.join(',')}→${natural}]` : `d20[${natural}]`;
  const mod = modifier === 0 ? '' : ` ${modifier > 0 ? '+' : '-'} ${Math.abs(modifier)}`;
  return { natural, rolls, modifier, total, detail: `${dice}${mod} = ${total}` };
}
