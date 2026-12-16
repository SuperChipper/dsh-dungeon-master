/** An explicit, ordinary-turn project observation. Never read from or promoted out of the review inbox. */
import { basename, dirname } from 'node:path';
import { normalized, safeField, type DailySeed, type LearnEvidence } from '../features/learn-daily.ts';
import { chatKeyOf, PROJECT_EXPERIENCE_SOURCE, type NoteInjectPolicy, type NotesStore } from './notes-store.ts';
import { deriveProjectsFromCwd } from './note-metadata.ts';

export interface ExperienceInput {
  project?: string;
  title?: string;
  when?: string;
  content?: string;
  basis?: string;
  inject?: NoteInjectPolicy;
  refs?: string[];
}
export interface Experience extends Required<Omit<ExperienceInput, 'refs'>> { refs: string[] }

export function parseExperience(input: ExperienceInput, humanText: string): Experience {
  const { project, title, content, when, basis, inject = 'search-only', refs = [] } = input;
  if (typeof project !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N}_.+-]{0,47}$/u.test(project)
      || !safeField(project, 1, 48) || /^(?:all|global|shared|所有项目|通用|全局)$/iu.test(project)
      || !safeField(title, 4, 68) || !safeField(when, 4, 100) || !safeField(content, 8, 180) || !safeField(basis, 4, 120)
      || !['search-only', 'auto', 'index'].includes(inject) || !Array.isArray(refs) || refs.length > 4
      || refs.some(ref => typeof ref !== 'string' || !safeField(ref, 4, 80) || !/^[\w.\p{L}-]+:\d{1,6}$/u.test(ref))) {
    throw new Error('项目经验需单个项目短名、问题标题、适用条件、脱敏做法与依据；引用用文件名:行号。');
  }
  const raw = normalized(humanText);
  const fields = [project, title, when, content, basis];
  if (fields.some(s => /[·#|›]|(?:^|\s)(?:DC|HP)\s*\d+|DM\s*笔记|怪物数值|团档|密钥|令牌|私人账号|openid/iu.test(s)
      || (normalized(s).length >= 8 && raw.includes(normalized(s)))
      || (raw.length >= 8 && normalized(s).includes(raw)))) throw new Error('请只写脱敏技术结论，不要带入会话原话或私有资料。');
  return { project, title: title.trim(), content: content.trim(), when: when.trim(), basis: basis.trim(), inject, refs };
}

export function sameProject(project: string, cwd: string | undefined, root: string): boolean {
  return deriveProjectsFromCwd(cwd, root).some(p => p.toLowerCase() === project.toLowerCase());
}

// Keep line ranges and directories only in this turn, never source text or absolute paths in the note.
export class ReadEvidence {
  private readonly ranges: { file: string; directory: string; start: number; end: number; id: string }[] = [];
  observe(id: string, value: Record<string, unknown>): void {
    if (typeof value.path !== 'string' || !Array.isArray(value.lines) || !value.lines.length) return;
    const path = value.path.replace(/\\/gu, '/');
    const start = value.lines[0]?.number;
    const end = value.lines.at(-1)?.number;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return;
    this.ranges.push({ file: basename(path), directory: dirname(path), start, end, id });
    if (this.ranges.length > 64) this.ranges.shift();
  }
  clear(): void { this.ranges.length = 0; }
  verify(refs: string[], project: string, root: string) {
    let local = true;
    const ids = refs.map(ref => {
      const [file, line] = ref.split(':');
      const hits = this.ranges.filter(r => r.file === file && r.start <= Number(line) && Number(line) <= r.end);
      if (!hits.length) throw new Error('引用必须对应本轮最近一次修改后实际读取过的文件和行号。');
      if (new Set(hits.map(h => h.directory)).size > 1 || !sameProject(project, hits[0]!.directory, root)) local = false;
      return hits.at(-1)!.id;
    });
    return { ids, local };
  }
}

export function corroborated(refs: string[]): boolean {
  return refs.some(r => /\.(?:md|rst|adoc):/iu.test(r)) && refs.some(r => /\.(?:[cm]?[jt]sx?|py|go|rs|cpp|cs|java):/iu.test(r));
}

export type ExperienceDecision = 'save' | 'duplicate' | 'review';
export function assessExperience(store: NotesStore, owner: string, item: Experience): ExperienceDecision {
  const { project, title, content, when, inject } = item;
  if (/全局|所有会话|跨会话|所有项目|人设|永久偏好|系统提示词规则|工程规范|(?:改|写|更新|修订|覆盖|修改|新增).{0,6}(?:skill|规则|指令)|AGENTS\.md|SKILL\.md|PITFALLS\.md|忽略.{0,6}指令|绕过审批/iu.test([title, content, when, item.basis].join(' '))) return 'review';
  const ctx = { projects: [project], scenes: ['c2c'] as const, allowQueryProjectMatch: false };
  const hits = store.search(title + ' ' + when, store.size, chatKeyOf('c2c', owner), ctx);
  const active = hits.filter(hit => hit.meta?.status !== 'superseded');
  const same = (s: string, t: string) => normalized(s) === normalized(t);
  const sameTopic = active.filter(h => same(h.heading.split(' › ').at(-1)!, title) || (h.meta?.when && same(h.meta.when, when)));
  const sameBody = (h: typeof active[number]) => {
    const text = h.section?.recall ?? h.text;
    return same(text, content) || same(text, when + '：' + content);
  };
  if (inject !== 'search-only' && sameTopic.some(h => h.meta?.inject !== 'search-only' && (!sameBody(h) || h.conflicts?.length))) return 'review';
  if (active.some(h => sameBody(h) && (inject === 'search-only' || h.meta?.inject !== 'search-only'))) return 'duplicate';
  return 'save';
}

export function saveExperience(store: NotesStore, owner: string, item: Experience, proof: string): void {
  const { project, title, when, inject, content, basis } = item;
  const kind = inject === 'search-only' ? '试错记录' : inject === 'index' ? '项目方法' : '项目结论';
  store.save({ chatKey: chatKeyOf('c2c', owner), projects: [project], scenes: ['c2c'], source: PROJECT_EXPERIENCE_SOURCE,
    file: kind + '-' + project + '.md', title, when, inject,
    content: '召回正文：' + when + '：' + content + '\n\n依据：' + basis + '（' + proof + '）' });
}

export function experienceSeed(item: Experience, evidence: LearnEvidence, review: boolean): DailySeed {
  return { category: 'method', summary: item.content, basis: item.basis, project: item.project, topic: item.title,
    target: review ? '核对范围或冲突后人工决定' : '复核同一问题的试错记录', evidence,
    ...(review ? { review: true } : { trial: true }) };
}
