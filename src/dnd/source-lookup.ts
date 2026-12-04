/**
 * 受控的模组原书与改编文档只读检索器（供 `dnd_lookup(kind="source")` 使用）。
 *
 * 设计目标：
 * - 严格限制在当前模组目录及声明的只读底座目录内访问，拒绝路径穿越与内部编译/状态文件
 *   （adventure.json / adaptation.json / prep-queue.json / build / img / sites / _source.json）。
 * - 单次输出硬限 `MAX_SOURCE_CHARS`（默认 3000 字符），彻底避免裸 `grep`/`read` 把 15k–50k 字符原书文本灌爆上下文。
 * - 检索优先级：改编层 `adaptation/*.md` 及战役顶层文档 > 各挂载底座（中文/顶层 > data > 英文）。
 * - 命中改编层去重/覆写实体或已裁剪实体时，顶部置顶「【改编覆写优先】」/「【本战役已裁剪/移除】」卡片
 *   （置顶卡片总预算 ≤ 600 字），防 AI DM 读原书串味。
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import {
  DEFAULT_CANON_CARD_CHARS,
  type ResolvedAdaptation,
  entityCanonNotesForText,
  excludedNoticesForText,
} from './adaptation.ts';
import type { SourceDirEntry } from './adventure.ts';

export const MAX_SOURCE_CHARS = 3000;

const SKIP_DIRS = new Set(['build', 'img', 'sites', 'node_modules']);
const SKIP_FILES = new Set(['adventure.json', '_source.json', 'adaptation.json', 'prep-queue.json']);
const TEXT_EXTS = new Set(['.md', '.txt', '.json']);
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SCAN_DEPTH = 4;

export type SourceFileTier = 'adaptation' | 'primary' | 'data' | 'secondary';

export interface SourceFileEntry {
  /** 相对于模组目录的正斜杠路径（多底座时底座文件带 `<baseId>:` 前缀） */
  rel: string;
  abs: string;
  ext: string;
  /** 数值越小优先级越高（改编层 0，底座按挂载顺序递增） */
  priority: number;
  /** 文件所属层级 */
  tier?: SourceFileTier;
  /** 来源底座 ID（改编战役顶层/单本模组为空或 'adaptation'） */
  sourceId?: string;
}

export interface SourceLookupTarget {
  /** 当前模组或改编战役目录 */
  dir?: string;
  /** 多源检索目录（改编层 + 各挂载只读底座，按 priority 升序） */
  sourceDirs?: readonly SourceDirEntry[];
  /** 改编层解析结果（用于置顶【改编覆写优先】与【本战役已裁剪/移除】卡片） */
  adaptation?: ResolvedAdaptation;
}

interface MarkdownSection {
  heading: string;
  startLine: number;
  endLine: number;
  text: string;
}

export interface LookupSourceOptions {
  /** 目标文件相对路径或文件名关键词；省略时列出目录/索引或全书按 query 检索 */
  id?: string;
  /** 空格分隔的检索关键词或小节名 */
  query?: string;
  /** 1-based 起始行号（翻页续读指定文件时使用） */
  offset?: number;
  /** 单次输出最大字符数（硬上限，默认 3000） */
  maxChars?: number;
}

function classifyLocalTier(rel: string, isAdaptationRoot: boolean): { tier: SourceFileTier; localOrder: number } {
  const lower = rel.toLowerCase();
  if (lower.startsWith('adaptation/')) return { tier: 'adaptation', localOrder: 0 };
  if (isAdaptationRoot && !lower.includes('/')) return { tier: 'adaptation', localOrder: 0 };
  if (lower.startsWith('text-zh/') || !lower.includes('/')) return { tier: 'primary', localOrder: 1 };
  if (lower.startsWith('data/')) return { tier: 'data', localOrder: 2 };
  return { tier: 'secondary', localOrder: 3 };
}

function isInsideRoot(rootReal: string, targetReal: string): boolean {
  if (targetReal === rootReal) return true;
  const prefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
  return targetReal.startsWith(prefix);
}

function scanSingleRoot(
  moduleDir: string,
  opts: { prefix?: string; priorityBase: number; isAdaptationRoot: boolean; sourceId?: string },
): SourceFileEntry[] {
  if (!existsSync(moduleDir)) return [];
  let rootReal: string;
  try {
    rootReal = realpathSync(moduleDir);
  } catch {
    return [];
  }
  const files: SourceFileEntry[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_SCAN_DEPTH) return;
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (name.startsWith('.')) continue;
      const full = join(dir, name);
      let stat;
      try {
        stat = lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (depth === 0 && SKIP_DIRS.has(name)) continue;
        walk(full, depth + 1);
        continue;
      }
      if (!stat.isFile()) continue;
      if (depth === 0 && SKIP_FILES.has(name)) continue;
      const ext = extname(name).toLowerCase();
      if (!TEXT_EXTS.has(ext) || stat.size > MAX_FILE_BYTES) continue;
      const localRel = relative(rootReal, resolve(full)).replace(/\\/g, '/');
      if (localRel.startsWith('..')) continue;
      const { tier, localOrder } = classifyLocalTier(localRel, opts.isAdaptationRoot);
      const rel = opts.prefix ? `${opts.prefix}:${localRel}` : localRel;
      files.push({
        rel,
        abs: full,
        ext,
        priority: opts.priorityBase + localOrder,
        tier,
        ...(opts.sourceId !== undefined ? { sourceId: opts.sourceId } : {}),
      });
    }
  };
  walk(rootReal, 0);
  files.sort((a, b) => a.priority - b.priority || a.rel.localeCompare(b.rel));
  return files;
}

/** 扫描模组目录下可供 DM 只读查阅的文本/数据文件（过滤图片、构建产物、隐藏文件与越界符号链接） */
export function listSourceFiles(moduleDir: string): SourceFileEntry[] {
  return scanSingleRoot(moduleDir, { priorityBase: 0, isAdaptationRoot: false });
}

function normalizeTarget(target: string | SourceLookupTarget | undefined): {
  roots: SourceDirEntry[];
  adaptation: ResolvedAdaptation | undefined;
} {
  if (target === undefined) return { roots: [], adaptation: undefined };
  if (typeof target === 'string') {
    return {
      roots: [{ id: '', dir: target, priority: 0, isAdaptation: false }],
      adaptation: undefined,
    };
  }
  if (target.sourceDirs !== undefined && target.sourceDirs.length > 0) {
    const roots = [...target.sourceDirs].sort((a, b) => a.priority - b.priority);
    return { roots, adaptation: target.adaptation };
  }
  if (target.dir !== undefined) {
    return {
      roots: [{ id: '', dir: target.dir, priority: 0, isAdaptation: target.adaptation !== undefined }],
      adaptation: target.adaptation,
    };
  }
  return { roots: [], adaptation: target.adaptation };
}

function listTargetSourceFiles(roots: readonly SourceDirEntry[]): SourceFileEntry[] {
  const multi = roots.length > 1;
  const files: SourceFileEntry[] = [];
  roots.forEach((root, idx) => {
    const isAdapt = root.isAdaptation === true;
    const prefix = multi && !isAdapt && root.id.length > 0 ? root.id : undefined;
    const priorityBase = isAdapt ? 0 : (idx + (multi ? 1 : 0)) * 10;
    files.push(
      ...scanSingleRoot(root.dir, {
        ...(prefix !== undefined ? { prefix } : {}),
        priorityBase,
        isAdaptationRoot: isAdapt,
        ...(root.id.length > 0 ? { sourceId: root.id } : {}),
      }),
    );
  });
  files.sort((a, b) => a.priority - b.priority || a.rel.localeCompare(b.rel));
  return files;
}

function clampOutput(text: string, limit: number, tailHint?: string): string {
  if (text.length <= limit) return text;
  const suffix = tailHint ? `\n…（已截断，${tailHint}）` : '\n…（已按 3000 字上限截断）';
  const budget = Math.max(80, limit - suffix.length);
  return `${text.slice(0, budget).trimEnd()}${suffix}`;
}

function splitMarkdownSections(content: string): MarkdownSection[] {
  const lines = content.split(/\r?\n/);
  const sections: MarkdownSection[] = [];
  let heading = '（文件开头）';
  let startLine = 1;
  let buf: string[] = [];

  const flush = (endLine: number): void => {
    const text = buf.join('\n').trim();
    if (text.length > 0) sections.push({ heading, startLine, endLine, text });
    buf = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const match = /^#{1,4}\s+(.+?)\s*$/.exec(line);
    if (match !== null) {
      flush(i);
      heading = match[1]!;
      startLine = i + 1;
      buf = [line];
    } else {
      buf.push(line);
    }
  }
  flush(lines.length);
  return sections;
}

function parseQueryTerms(query: string): string[] {
  return [...new Set(query.trim().split(/[\s,，、|/]+/).map((t) => t.trim().toLowerCase()).filter((t) => t.length > 0))];
}

/**
 * 从超长章节中围绕关键词命中行抽取上下文窗口，避免无二级标题的大章从第 1 行截断后只剩引言。
 */
function extractKeywordSnippet(
  sec: MarkdownSection,
  terms: readonly string[],
  maxChars: number,
  fileRel: string,
): string {
  const cap = Math.max(200, maxChars);
  if (sec.text.length <= cap) return sec.text;
  const lines = sec.text.split(/\r?\n/);
  const scoredLines: Array<{ idx: number; matchedTerms: number; hits: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const lower = lines[i]!.toLowerCase();
    let matchedTerms = 0;
    let hits = 0;
    for (const term of terms) {
      if (!lower.includes(term)) continue;
      matchedTerms += 1;
      let pos = 0;
      while ((pos = lower.indexOf(term, pos)) !== -1) {
        hits += 1;
        pos += term.length;
      }
    }
    if (matchedTerms > 0) scoredLines.push({ idx: i, matchedTerms, hits });
  }
  if (scoredLines.length === 0) {
    return `${sec.text.slice(0, cap).trimEnd()}\n…（本节未完，可传 id="${fileRel}" offset=${sec.startLine + 25} 续读）`;
  }
  scoredLines.sort((a, b) => b.matchedTerms - a.matchedTerms || b.hits - a.hits || a.idx - b.idx);
  const windows: Array<{ start: number; end: number }> = [];
  const addWindow = (idx: number): void => {
    const start = Math.max(0, idx - 3);
    const end = Math.min(lines.length - 1, idx + 5);
    windows.push({ start, end });
  };
  for (const hit of scoredLines.slice(0, 6)) addWindow(hit.idx);
  windows.sort((a, b) => a.start - b.start);
  const merged: Array<{ start: number; end: number }> = [];
  for (const w of windows) {
    const prev = merged.at(-1);
    if (prev !== undefined && w.start <= prev.end + 1) {
      prev.end = Math.max(prev.end, w.end);
    } else {
      merged.push({ ...w });
    }
  }
  const primaryIdx = scoredLines[0]!.idx;
  const primaryWin = merged.find((w) => primaryIdx >= w.start && primaryIdx <= w.end) ?? merged[0]!;
  const ordered = [primaryWin, ...merged.filter((w) => w !== primaryWin)];
  const chunks: Array<{ start: number; end: number; text: string }> = [];
  let used = 0;
  for (const w of ordered) {
    const tag = w.start > 0 ? `[L${sec.startLine + w.start}-L${sec.startLine + w.end}]\n` : '';
    const body = lines.slice(w.start, w.end + 1).join('\n');
    const piece = `${tag}${body}`;
    if (chunks.length > 0 && used + piece.length + 6 > cap) continue;
    const bounded = piece.length > cap ? `${piece.slice(0, cap).trimEnd()}…` : piece;
    chunks.push({ start: w.start, end: w.end, text: bounded });
    used += bounded.length + 6;
    if (used >= cap) break;
  }
  chunks.sort((a, b) => a.start - b.start);
  const nextOffset = sec.startLine + primaryWin.end + 1;
  return `${chunks.map((c) => c.text).join('\n…\n')}\n…（精读续看传 id="${fileRel}" offset=${nextOffset}）`;
}

function scoreSection(sec: MarkdownSection, terms: readonly string[]): { score: number; matchedTerms: number } {
  const headingLower = sec.heading.toLowerCase();
  const bodyLower = sec.text.toLowerCase();
  let score = 0;
  let matchedTerms = 0;
  for (const term of terms) {
    const inHeading = headingLower.includes(term);
    const inBody = bodyLower.includes(term);
    if (!inHeading && !inBody) continue;
    matchedTerms += 1;
    score += inHeading ? 12 : 3;
    let idx = 0;
    let hits = 0;
    while (hits < 5) {
      const next = bodyLower.indexOf(term, idx);
      if (next < 0) break;
      hits += 1;
      idx = next + term.length;
    }
    score += hits;
  }
  if (matchedTerms === terms.length && terms.length > 1) score += 20;
  return { score, matchedTerms };
}

function resolveSourceFile(roots: readonly SourceDirEntry[], files: readonly SourceFileEntry[], id: string): SourceFileEntry | undefined {
  const normalized = id.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (
    normalized.length === 0
    || normalized.includes('..')
    || normalized.startsWith('/')
    || /^[a-zA-Z]:\//.test(normalized)
  ) {
    throw new Error(`dnd_lookup source: 非法文件路径「${id}」（不允许跨目录访问）`);
  }

  // 检查直接路径（含 <baseId>:<subPath>）是否试图通过符号链接逃逸声明目录
  const colonIdx = normalized.indexOf(':');
  const candidateRoots = colonIdx > 0
    ? roots.filter((r) => r.id === normalized.slice(0, colonIdx))
    : roots;
  const subPath = colonIdx > 0 ? normalized.slice(colonIdx + 1) : normalized;
  if (subPath.startsWith('/') || subPath.includes('..')) {
    throw new Error(`dnd_lookup source: 非法文件路径「${id}」（不允许跨目录访问）`);
  }
  for (const root of candidateRoots) {
    let rootReal: string;
    try {
      rootReal = realpathSync(root.dir);
    } catch {
      continue;
    }
    const directCandidate = resolve(rootReal, subPath);
    if (existsSync(directCandidate)) {
      try {
        const real = realpathSync(directCandidate);
        if (!isInsideRoot(rootReal, real)) {
          throw new Error(`dnd_lookup source: 非法文件路径「${id}」（超出当前模组目录）`);
        }
      } catch (err) {
        if (err instanceof Error && err.message.includes('非法文件路径')) throw err;
      }
    }
  }

  const lower = normalized.toLowerCase();
  return files.find((f) => f.rel.toLowerCase() === lower)
    ?? files.find((f) => f.rel.toLowerCase().endsWith(`/${lower}`) || f.rel.toLowerCase().endsWith(`:${lower}`))
    ?? files.find((f) => f.rel.toLowerCase().includes(lower));
}

function readBoundedLines(content: string, startLine: number, budget: number): { excerpt: string; endLine: number; totalLines: number } {
  const lines = content.split(/\r?\n/);
  const totalLines = lines.length;
  const start = Math.min(Math.max(1, Math.trunc(startLine)), Math.max(1, totalLines));
  const out: string[] = [];
  let used = 0;
  let endLine = start - 1;
  for (let i = start - 1; i < totalLines; i++) {
    const line = lines[i]!;
    if (used + line.length + 1 > budget && out.length > 0) break;
    out.push(line);
    used += line.length + 1;
    endLine = i + 1;
  }
  return { excerpt: out.join('\n'), endLine, totalLines };
}

function searchJsonLines(entry: SourceFileEntry, content: string, terms: readonly string[], limit: number): string {
  const lines = content.split(/\r?\n/);
  const hits: Array<{ lineNo: number; text: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const lower = lines[i]!.toLowerCase();
    if (terms.every((t) => lower.includes(t)) || (terms.length > 1 && terms.some((t) => lower.includes(t)))) {
      const start = Math.max(0, i - 1);
      const end = Math.min(lines.length, i + 4);
      hits.push({ lineNo: i + 1, text: lines.slice(start, end).join('\n') });
      i = end - 1;
      if (hits.length >= 6) break;
    }
  }
  if (hits.length === 0) return `在 ${entry.rel} 中未找到匹配「${terms.join(' ')}」的内容。`;
  const body = hits.map((h) => `--- ${entry.rel}:L${h.lineNo} ---\n${h.text}`).join('\n');
  return clampOutput(`【模组原书检索 · ${entry.rel}】\n${body}`, limit, `缩小 query 或指定 offset 续读`);
}

function formatDirectoryListing(files: readonly SourceFileEntry[], limit: number): string {
  if (files.length === 0) return '当前模组目录下没有可供只读查阅的原书文本文件。';
  const adaptationFiles = files.filter((f) => f.tier === 'adaptation');
  const primary = files.filter((f) => f.tier === 'primary');
  const data = files.filter((f) => f.tier === 'data');
  const secondary = files.filter((f) => f.tier === 'secondary');

  const lines: string[] = [
    '【模组原书索引 · DM 私有】先优先查当前房间/NPC 卡片（dnd_lookup room/npc）；卡片未展开细则时再传 id 或 query 精确检索（单次输出硬限 3000 字）。',
  ];
  if (adaptationFiles.length > 0) {
    lines.push(`改编层文档（优先，${adaptationFiles.length} 个）：${adaptationFiles.slice(0, 16).map((f) => f.rel).join('、')}${adaptationFiles.length > 16 ? '…' : ''}`);
  }
  if (primary.length > 0) {
    lines.push(`中文原书与参考（${primary.length} 个）：${primary.slice(0, 24).map((f) => f.rel).join('、')}${primary.length > 24 ? '…' : ''}`);
  }
  if (data.length > 0) {
    lines.push(`结构化数据（${data.length} 个）：${data.slice(0, 12).map((f) => f.rel).join('、')}${data.length > 12 ? '…' : ''}`);
  }
  if (secondary.length > 0) {
    lines.push(`其他/英文原书（${secondary.length} 个）：${secondary.slice(0, 16).map((f) => f.rel).join('、')}${secondary.length > 16 ? '…' : ''}`);
  }

  const indexFile = files.find((f) => /(?:^|\/|:)00-(?:索引|目录)\.md$/i.test(f.rel));
  if (indexFile !== undefined) {
    try {
      const content = readFileSync(indexFile.abs, 'utf8');
      const remain = limit - lines.join('\n').length - 120;
      if (remain > 200) {
        const { excerpt } = readBoundedLines(content, 1, remain);
        lines.push(`--- 索引预览（${indexFile.rel}）---\n${excerpt}`);
      }
    } catch {
      /* ignore */
    }
  }
  return clampOutput(lines.join('\n'), limit, '传 id="<文件名>" 或 query="<关键词>" 精确查节');
}

/**
 * 构建顶部防串味置顶卡片（【改编覆写优先】+【本战役已裁剪/移除】），严格遵守总预算 ≤ 600 字，
 * 避免吃光 3000 字原书查询空间。
 */
function buildAdaptationHeader(
  adaptation: ResolvedAdaptation | undefined,
  contextText: string,
  limit: number,
): string {
  if (adaptation === undefined) return '';
  const maxCard = Math.min(DEFAULT_CANON_CARD_CHARS, Math.floor(limit * 0.45));
  const canonTitle = '【改编覆写优先】以下实体已在改编层去重/覆写，一切以此为准：';
  const excludedTitle = '【本战役已裁剪/移除】以下原书实体不在本战役出场：';

  const advStub = { adaptation };
  const excludedLines = excludedNoticesForText(advStub, contextText, Math.min(200, Math.floor(maxCard * 0.45)));
  const excludedBlock = excludedLines.length > 0 ? `${excludedTitle}\n${excludedLines.join('\n')}` : '';

  const canonBudget = Math.max(
    40,
    maxCard - canonTitle.length - 1 - (excludedBlock.length > 0 ? excludedBlock.length + 1 : 0),
  );
  const canonLines = entityCanonNotesForText(advStub, contextText, canonBudget);
  const canonBlock = canonLines.length > 0 ? `${canonTitle}\n${canonLines.join('\n')}` : '';

  const combined = [canonBlock, excludedBlock].filter(Boolean).join('\n');
  if (combined.length === 0) return '';
  return combined.length <= maxCard ? combined : `${combined.slice(0, maxCard - 1).trimEnd()}…`;
}

function prependAdaptationHeader(
  adaptation: ResolvedAdaptation | undefined,
  matchContext: string,
  body: string,
  limit: number,
  tailHint?: string,
): string {
  const header = buildAdaptationHeader(adaptation, matchContext, limit);
  if (header.length === 0) return clampOutput(body, limit, tailHint);
  return clampOutput(`${header}\n\n${body}`, limit, tailHint);
}

/**
 * 受控读取或检索模组原书与改编层文档，严格限制单次返回体积 ≤ maxChars（默认 3000）。
 * 向下兼容 `string`（单个模组目录）传参，同时支持 `SourceLookupTarget`（多底座 + 防串味卡片）。
 */
export function lookupModuleSource(
  target: string | SourceLookupTarget | undefined,
  options: LookupSourceOptions = {},
): string {
  const { roots, adaptation } = normalizeTarget(target);
  if (roots.length === 0) {
    return '当前模组没有独立原书目录，请用 dnd_lookup 的 room / npc / site / quest 查询模组卡片。';
  }
  const limit = Math.min(Math.max(400, Math.trunc(options.maxChars ?? MAX_SOURCE_CHARS)), MAX_SOURCE_CHARS);
  const files = listTargetSourceFiles(roots);
  const id = options.id?.trim();
  const query = options.query?.trim();
  const offset = options.offset;

  // 模式 A：无 id 无 query → 返回文件清单与索引预览
  if (!id && !query) {
    return formatDirectoryListing(files, limit);
  }

  // 模式 B：指定了文件 id
  if (id) {
    const entry = resolveSourceFile(roots, files, id);
    if (entry === undefined) {
      const sample = files.slice(0, 10).map((f) => f.rel).join('、') || '（无）';
      throw new Error(`模组原书目录里找不到「${id}」。可用示例：${sample}`);
    }
    const content = readFileSync(entry.abs, 'utf8');
    if (query) {
      const terms = parseQueryTerms(query);
      if (entry.ext === '.json') {
        const jsonBody = searchJsonLines(entry, content, terms, limit);
        return prependAdaptationHeader(adaptation, `${id}\n${query}\n${jsonBody}`, jsonBody, limit, '缩小 query 或指定 offset 续读');
      }
      const sections = splitMarkdownSections(content);
      const ranked = sections
        .map((sec) => ({ sec, ...scoreSection(sec, terms) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.matchedTerms - a.matchedTerms || b.score - a.score || a.sec.startLine - b.sec.startLine);
      if (ranked.length === 0) {
        const miss = `在 ${entry.rel} 中未找到匹配「${query}」的章节；可换用更短关键词或省略 query 查看目录与前段。`;
        return prependAdaptationHeader(adaptation, `${id}\n${query}`, miss, limit);
      }
      const header = `【模组原书 · ${entry.rel}｜命中 ${ranked.length} 节】`;
      const parts: string[] = [header];
      let used = header.length;
      const shown: number[] = [];
      for (const item of ranked.slice(0, 3)) {
        const blockHead = `\n--- [${item.sec.heading}] (L${item.sec.startLine}-L${item.sec.endLine}) ---\n`;
        const remain = limit - used - blockHead.length - 120;
        if (remain < 160 && shown.length > 0) break;
        const snippet = extractKeywordSnippet(item.sec, terms, Math.max(200, remain), entry.rel);
        parts.push(`${blockHead}${snippet}`);
        used += blockHead.length + snippet.length;
        shown.push(item.sec.startLine);
      }
      const others = ranked.slice(shown.length, shown.length + 6);
      if (others.length > 0) {
        parts.push(`\n其他命中：${others.map((o) => `${o.sec.heading}(L${o.sec.startLine})`).join('；')}`);
      }
      const rawBody = parts.join('');
      return prependAdaptationHeader(adaptation, `${id}\n${query}\n${rawBody}`, rawBody, limit, `传 id="${entry.rel}" offset=<行号> 精读`);
    }

    // 指定文件但未给 query：返回章节提纲（若从头读）+ 受控行片段
    const start = offset ?? 1;
    const outline = start === 1 && entry.ext === '.md'
      ? splitMarkdownSections(content)
        .filter((s) => s.heading !== '（文件开头）')
        .slice(0, 20)
        .map((s) => `${s.heading}(L${s.startLine})`)
        .join('｜')
      : '';
    const prefix = [
      `【模组原书 · ${entry.rel}】`,
      ...(outline ? [`目录节选：${outline}`] : []),
    ].join('\n');
    const budget = Math.max(400, limit - prefix.length - 100);
    const { excerpt, endLine, totalLines } = readBoundedLines(content, start, budget);
    const more = endLine < totalLines ? `\n…（已读至 L${endLine}/${totalLines}，续读传 id="${entry.rel}" offset=${endLine + 1} 或加 query 精查）` : `\n（已到文件末尾，共 ${totalLines} 行）`;
    const rawBody = `${prefix}\n${excerpt}${more}`;
    return prependAdaptationHeader(adaptation, `${id}\n${rawBody}`, rawBody, limit);
  }

  // 模式 C：跨文件按 query 精确检索（改编层 adaptation/*.md 及顶层文档 > 挂载底座中文/顶层 > 英文/其他）
  const terms = parseQueryTerms(query!);
  if (terms.length === 0) return formatDirectoryListing(files, limit);

  const mdFiles = files.filter((f) => f.ext === '.md' || f.ext === '.txt');
  const adaptationFiles = mdFiles.filter((f) => f.tier === 'adaptation');
  const primaryFiles = mdFiles.filter((f) => f.tier === 'primary');
  const fallbackFiles = mdFiles.filter((f) => f.tier === 'data' || f.tier === 'secondary');

  const searchPool = (pool: readonly SourceFileEntry[]) => {
    const matches: Array<{ file: SourceFileEntry; sec: MarkdownSection; score: number; matchedTerms: number }> = [];
    for (const file of pool) {
      let content: string;
      try {
        content = readFileSync(file.abs, 'utf8');
      } catch {
        continue;
      }
      for (const sec of splitMarkdownSections(content)) {
        const scored = scoreSection(sec, terms);
        if (scored.score > 0) matches.push({ file, sec, ...scored });
      }
    }
    matches.sort((a, b) => b.matchedTerms - a.matchedTerms || b.score - a.score || a.file.priority - b.file.priority || a.sec.startLine - b.sec.startLine);
    return matches;
  };

  // 改编层文档永远严格排在挂载底座原书之前，原书中文/顶层无命中时才回退英文/data
  const adaptMatches = searchPool(adaptationFiles);
  const primaryMatches = searchPool(primaryFiles);
  let matches = [...adaptMatches, ...primaryMatches];
  if (matches.length === 0) matches = searchPool(fallbackFiles);
  if (matches.length === 0) {
    const miss = `模组原书中未找到匹配「${query}」的章节；可先查 dnd_lookup(kind="room"|"npc")，或传 dnd_lookup(kind="source") 查看可用文件列表。`;
    return prependAdaptationHeader(adaptation, query!, miss, limit);
  }

  const header = `【模组原书检索 · 「${query}」｜命中 ${matches.length} 节（最多展示前 2 节精要）】`;
  const parts: string[] = [header];
  let used = header.length;
  let shownCount = 0;
  for (const item of matches.slice(0, 2)) {
    const blockHead = `\n--- ${item.file.rel} [${item.sec.heading}] (L${item.sec.startLine}-L${item.sec.endLine}) ---\n`;
    const perCap = Math.min(1150, limit - used - blockHead.length - 140);
    if (perCap < 180 && shownCount > 0) break;
    const snippet = extractKeywordSnippet(item.sec, terms, perCap, item.file.rel);
    parts.push(`${blockHead}${snippet}`);
    used += blockHead.length + snippet.length;
    shownCount += 1;
  }
  const rest = matches.slice(shownCount, shownCount + 6);
  if (rest.length > 0) {
    parts.push(`\n更多命中：${rest.map((m) => `${m.file.rel} · ${m.sec.heading}(L${m.sec.startLine})`).join('；')}`);
  }
  const rawBody = parts.join('');
  return prependAdaptationHeader(adaptation, `${query}\n${rawBody}`, rawBody, limit, '传 id="<文件>" 与 offset 精读指定小节');
}
