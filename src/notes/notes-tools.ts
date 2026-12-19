/**
 * qqbot_notes_search / qqbot_notes_save / qqbot_notes_manage — 共享笔记库的检索、记录与治理工具。
 *
 * 笔记库支持适用范围（通用 / 项目 / 人设 / 场景 / 会话私有）、显式触发词、注入预算与新旧替代关系：
 * - scope="chat"（`chats/<会话>/`）的笔记只属于当前群/私聊，别的会话检索不到；
 * - 带 projects / personas / scenes 的笔记只在匹配的上下文里召回，避免项目条件或角色设定串台。
 */
import { dirname } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import type { DshAgent, SessionManager } from '../session/index.ts';
import type { Logger } from '../types.ts';
import {
  chatKeyOf,
  chatNotesDir,
  formatConflictsSummary,
  type NoteQueryContext,
  type NoteScene,
  type NotesStore,
  type SaveNoteResult,
} from './notes-store.ts';
import { deriveProjectsFromCwd } from './note-metadata.ts';
import { assessExperience, saveExperience, type ExperienceInput } from './project-experience.ts';
import { findDmSecret } from '../features/campaign-secrets.ts';
import { NOTE_STATS_VIEWS, type NoteStatsView } from '../features/note-stats.ts';
import { SEARCH_PURPOSES, type SearchPurpose } from '../features/note-usage.ts';

export const NOTES_TOOL_NAME = 'qqbot_notes';
export const NOTES_MANAGE_TOOL_NAME = 'qqbot_notes_manage';

/** 检索结果里每段正文的最大字数 */
const SEARCH_SNIPPET_CHARS = 800;

const NOTES_DESCRIPTION =
  'Search scoped notes or save guidance. Owner DM: experience records a project trial or verified lesson directly from this ordinary turn, never from /learn drafts. Search first; use a question title. Keep private notes scoped; never save DM secrets.';

const MANAGE_DESCRIPTION =
  'Owner-only (owner c2c/local) notes maintenance: stats (injection/relevance ledger), mute/unmute (auto-injection), revise (exact `expected_content` -> `content`), supersede, archive (moves to .archive/).';

interface ManageArgs {
  action: 'stats' | 'mute' | 'unmute' | 'archive' | 'supersede' | 'revise';
  expected_content?: string;
  content?: string;
  view?: NoteStatsView;
  limit?: number;
  file?: string;
  heading?: string;
  occurrence?: number;
  superseded_by?: string;
}

export interface NotesToolsOptions {
  /** bot 主人的 openid；空 = 管理工具只有本机会话能用 */
  ownerOpenid?: string;
}

/** 看起来像跑团存档/约定的内容：没指定 scope 时默认只记到本会话，免得串到别的群 */
const CAMPAIGN_NOTE_PATTERN = /跑团|开团|结团|带团|模组|\/dnd|\bDM\b|\bKP\b|先攻|检定|角色卡|法术位|环位|\bHP\b/;

export function looksLikeCampaignNote(title: string, content: string): boolean {
  return CAMPAIGN_NOTE_PATTERN.test(`${title}\n${content}`);
}

function checkCampaignContent(manager: SessionManager, sessionKey: string | undefined, text: string): void {
  const campaign = sessionKey === undefined ? undefined : manager.dndService?.active(sessionKey)?.campaign;
  if (!campaign) return;
  const monsters = campaign.characters.filter(ch => ch.kind === 'monster').map(ch => ch.name);
  const pcs = campaign.characters.filter(ch => ch.kind === 'pc').flatMap(ch => ch.name.split(/\s+/));
  const secret = findDmSecret(text, monsters, pcs);
  if (secret !== undefined) {
    throw new Error(`qqbot_notes: 跑团进行中，笔记${secret}。DM 机密（DC、怪物数值、DM 笔记）不写进笔记，去掉后再记；跑团进度用 dnd_progress 写进团档。`);
  }
}

interface ToolsRegistryLike {
  register(definition: unknown): unknown;
}

interface NotesArgs extends ExperienceInput {
  action: 'search' | 'save' | 'experience';
  query?: string;
  purpose?: SearchPurpose;
  limit?: number;
  persona?: string;
  all_scopes?: boolean;
  file?: string;
  scope?: 'shared' | 'chat';
  projects?: string[];
  personas?: string[];
  scenes?: NoteScene[];
  operations?: string[];
  triggers?: string[];
  budget_chars?: number;
  supersedes?: string[];
}

interface SearchOutputHit {
  file: string;
  heading: string;
  text: string;
  fullSection?: boolean;
  score: number;
  exact?: string[];
  similarity?: number;
  scope?: string;
  why?: string;
  date?: string;
  source?: string;
  status?: 'active' | 'superseded';
  conflicts?: string[];
}

function cleanStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean);
  return list.length > 0 ? list : undefined;
}

function renderHits(query: string, hits: readonly SearchOutputHit[]): string {
  if (hits.length === 0) return `笔记库里没有和「${query}」相关的内容。`;
  return hits.map((hit, i) => {
    const text = !hit.fullSection && hit.text.length > SEARCH_SNIPPET_CHARS ? `${hit.text.slice(0, SEARCH_SNIPPET_CHARS)}…` : hit.text;
    const prov: string[] = [];
    if (hit.status === 'superseded') prov.push('⚠️已过期');
    if (hit.date) prov.push(hit.date);
    if (hit.source) prov.push(hit.source);
    const metaParts: string[] = [];
    if (prov.length > 0) metaParts.push(prov.join('·'));
    if (hit.scope) metaParts.push(`适用:${hit.scope}`);
    if (hit.why) metaParts.push(`触发:${hit.why}`);

    const lines = [`#${i + 1} ${hit.file} › ${hit.heading}`];
    if (metaParts.length > 0) lines.push(`[${metaParts.join(' | ')}]`);
    if (hit.conflicts !== undefined && hit.conflicts.length > 0) {
      lines.push(`⚠️ 冲突提醒：${hit.conflicts.join('；')}`);
    }
    lines.push(text);
    return lines.join('\n');
  }).join('\n\n');
}

export function registerNotesTools(
  ctx: Context,
  store: NotesStore,
  manager: SessionManager,
  logger: Logger,
  options: NotesToolsOptions = {},
): void {
  const tools = ctx.get('tools') as ToolsRegistryLike | undefined;
  if (!tools?.register) {
    logger.warn('im-qqbot: tools 服务不可用，笔记工具未注册');
    return;
  }

  tools.register({
    name: NOTES_TOOL_NAME,
    description: NOTES_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['search', 'save', 'experience'] },
        query: { type: 'string', description: 'search: required keywords.' },
        purpose: { type: 'string', enum: [...SEARCH_PURPOSES], description: 'search: label why. maintenance for dedup/review before writing notes; user if asked to look it up; catalog if following the methods index; task for self-initiated lookup; unknown otherwise.' },
        limit: { type: 'integer', description: 'search: 1-8 (default 4).' },
        project: { type: 'string', description: 'search: project filter. experience: required single project slug.' },
        basis: { type: 'string', description: 'experience: short anonymized observation, test result or contrary evidence.' },
        refs: { type: 'array', maxItems: 4, items: { type: 'string' }, description: 'experience: file:line references read this turn, basename only. Cite documentation and implementation for source checks.' },
        persona: { type: 'string', description: 'search: persona filter.' },
        all_scopes: { type: 'boolean', description: 'search (owner/local): bypass project/persona/scene/model filters for non-index notes.' },
        title: { type: 'string', description: 'save/experience: short question. Reuse it for the same issue.' },
        content: { type: 'string', description: 'save: optional 检索线索：... line, then 召回正文：... and 依据：... on separate lines. experience: one anonymized line on what failed or what to do next and its limits.' },
        file: { type: 'string', description: 'save: existing filename to append.' },
        scope: {
          type: 'string',
          enum: ['shared', 'chat'],
          description: 'save: shared (cross-chat) or chat (this chat only).',
        },
        projects: {
          type: 'array',
          items: { type: 'string' },
          description: 'save: project scope filter.',
        },
        personas: {
          type: 'array',
          items: { type: 'string' },
          description: 'save: persona scope filter.',
        },
        scenes: {
          type: 'array',
          items: { type: 'string', enum: ['group', 'c2c', 'dnd', 'local'] },
          description: 'save: scene filter.',
        },
        operations: { type: 'array', items: { type: 'string' }, description: 'save: operation tags.' },
        triggers: {
          type: 'array',
          items: { type: 'string' },
          description: 'save: explicit trigger words.',
        },
        inject: {
          type: 'string',
          enum: ['auto', 'index', 'search-only'],
          description: 'auto: verified fact (save default); index: verified method; search-only: evidence only (experience default).',
        },
        when: { type: 'string', description: 'Applicability condition; required for experience.' },
        budget_chars: {
          type: 'integer',
          description: 'save: auto-inject char budget (60-2000).',
        },
        supersedes: {
          type: 'array',
          items: { type: 'string' },
          description: 'save: replaced note file(s) or "file.md › heading".',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args: unknown, value: unknown): ContentBlock[] => {
        const v = value as Record<string, unknown>;
        if (v.action === 'search') {
          return [{ type: 'text', text: renderHits(String(v.query ?? ''), (v.hits as SearchOutputHit[]) ?? []) }];
        }
        return [{ type: 'text', text: String(v.message ?? '') }];
      },
    },
    async execute(args: unknown, exec: { agent?: unknown }): Promise<Record<string, unknown>> {
      const input = (args ?? {}) as Partial<NotesArgs>;
      if (input.action === 'search') {
        const { query, limit, project, persona, all_scopes } = input;
        if (typeof query !== 'string' || query.trim().length === 0) {
          throw new Error('qqbot_notes: action="search" 时 `query` 不能为空');
        }
        const n = typeof limit === 'number' && Number.isFinite(limit) ? Math.min(8, Math.max(1, Math.floor(limit))) : 4;
        const agent = exec.agent as DshAgent | undefined;
        const record = agent !== undefined ? manager.findByAgent(agent) : undefined;
        const owner = options.ownerOpenid?.trim() ?? '';
        const ownerOrLocal = record === undefined || (owner !== '' && record.scope === 'c2c' && record.peerId === owner);

        let queryCtx: Omit<NoteQueryContext, 'chatKey'>;
        let chatKey: string | undefined;
        if (record !== undefined && typeof manager.buildNoteQueryContext === 'function') {
          const built = manager.buildNoteQueryContext(record.scope, record.peerId, { record, agent });
          chatKey = built.chatKey;
          const { chatKey: _c, ...rest } = built;
          queryCtx = rest;
        } else if (record !== undefined) {
          chatKey = chatKeyOf(record.scope, record.peerId);
          const projects = deriveProjectsFromCwd(agent?.session?.header?.cwd, dirname(store.root));
          queryCtx = {
            scenes: [record.scope],
            ...(projects.length > 0 ? { projects } : {}),
            allowQueryProjectMatch: ownerOrLocal,
          };
        } else {
          chatKey = owner !== '' ? chatKeyOf('c2c', owner) : undefined;
          const projects = deriveProjectsFromCwd(agent?.session?.header?.cwd, dirname(store.root));
          queryCtx = {
            scenes: owner !== '' ? ['local', 'c2c'] : ['local'],
            ...(projects.length > 0 ? { projects } : {}),
            allowQueryProjectMatch: true,
          };
        }

        if (ownerOrLocal && typeof project === 'string' && project.trim() !== '') {
          queryCtx = { ...queryCtx, projects: [project.trim()], allowQueryProjectMatch: false };
        }
        if (ownerOrLocal && typeof persona === 'string' && persona.trim() !== '') {
          queryCtx = { ...queryCtx, personas: [persona.trim()] };
        }
        if (all_scopes === true && ownerOrLocal) {
          queryCtx = { ...queryCtx, unscoped: true };
        }

        if (record === undefined && owner === '') queryCtx = { ...queryCtx, sharedOnly: true };
        const rawHits = await store.searchHybrid(query, n, chatKey, queryCtx);
        const hits: SearchOutputHit[] = rawHits.map((hit) => {
          const conflictStrings = hit.conflicts?.map((c) => formatConflictsSummary([c])).filter(Boolean);
          return {
            file: hit.file,
            heading: hit.heading,
            text: hit.text,
            ...(hit.section && { fullSection: true }),
            score: Math.round(hit.score * 100) / 100,
            ...(hit.exact === undefined ? {} : { exact: hit.exact.matched }),
            ...(hit.similarity === undefined ? {} : { similarity: Math.round(hit.similarity * 100) / 100 }),
            ...(hit.scopeLabel === undefined ? {} : { scope: hit.scopeLabel }),
            ...(hit.why === undefined ? {} : { why: hit.why }),
            ...(hit.meta?.date === undefined ? {} : { date: hit.meta.date }),
            ...(hit.meta?.source === undefined ? {} : { source: hit.meta.source }),
            ...(hit.meta?.status === undefined ? {} : { status: hit.meta.status }),
            ...(conflictStrings === undefined || conflictStrings.length === 0 ? {} : { conflicts: conflictStrings }),
          };
        });
        if (record?.scope === 'c2c' && owner && record.peerId === owner && !manager.dndService?.active(record.sessionKey)) {
          manager.noteMetrics?.recordOwnerUsage(owner, { type: 'search', purpose: input.purpose, hits: rawHits });
        }
        return { action: 'search', query, hits };
      }

      if (input.action === 'experience') {
        const agent = exec.agent as DshAgent | undefined;
        const record = agent && manager.findByAgent(agent);
        const inbox = manager.learnInbox;
        if (!agent?.session?.id || !record || record.sessionId !== agent.session.id || !inbox?.allows(record)
            || manager.dndService?.active(record.sessionKey)) throw new Error('项目归纳仅限主人当前非跑团私聊。');
        if (Object.keys(input).some(key => !['action', 'project', 'title', 'when', 'basis', 'content', 'inject', 'refs'].includes(key))) {
          throw new Error('项目经验固定为当前私聊、单个项目，仅新增，不接受自选文件、共享或替代设置。');
        }
        const decision = inbox.stageExperience(record, input, dirname(store.root), (item, proof, commit) => {
          const outcome = assessExperience(store, record.peerId, item);
          if (commit && outcome === 'save') saveExperience(store, record.peerId, item, proof);
          return outcome;
        });
        const message = decision === 'duplicate' ? '已有相同结论，不重复写入。'
          : decision === 'review' ? '需人工核对证据、范围或冲突。仅暂存待审，不写正式笔记。'
            : '项目经验已暂存，正常结束且证据仍有效时写入当前私聊，方式：' + (input.inject ?? 'search-only') + '。';
        return { action: 'experience', decision, message };
      }

      if (input.action !== 'save') {
        throw new Error(`qqbot_notes: 不支持的 action="${String(input.action)}"`);
      }

      const { title, content, file, scope, projects, personas, scenes, operations, triggers, inject, when, budget_chars, supersedes } = input;
      if (typeof title !== 'string' || typeof content !== 'string') {
        throw new Error('qqbot_notes: action="save" 时 `title` 和 `content` 必须是字符串');
      }
      let budgetChars: number | undefined;
      if (budget_chars !== undefined) {
        if (typeof budget_chars !== 'number' || !Number.isFinite(budget_chars) || budget_chars < 60 || budget_chars > 2000) {
          throw new Error('qqbot_notes: `budget_chars` 必须是 60-2000 的整数（仅检索请传 inject="search-only"）');
        }
        budgetChars = Math.floor(budget_chars);
      }

      const record = exec.agent !== undefined ? manager.findByAgent(exec.agent as DshAgent) : undefined;
      const source = record === undefined ? '本机会话' : (record.scope === 'group' ? '群聊' : '私聊');
      const condition = typeof when === 'string' ? when.replace(/\s+/g, ' ').trim() : '';
      // 本会话开着团时，笔记会在之后的消息里被自动检索出来，DM 机密一旦写进去就可能被念给玩家
      checkCampaignContent(manager, record?.sessionKey, `${title}\n${condition}\n${content}`);
      // 本机会话没有「本会话」可言，一律记到共享区
      const chatOnly = record !== undefined
        && (scope === 'chat' || (scope === undefined && looksLikeCampaignNote(title, `${condition}\n${content}`)));

      const cleanProjects = cleanStringArray(projects);
      const cleanPersonas = cleanStringArray(personas);
      const cleanScenes = Array.isArray(scenes)
        ? scenes.filter((s): s is NoteScene => s === 'group' || s === 'c2c' || s === 'dnd' || s === 'local')
        : undefined;
      const cleanTriggers = cleanStringArray(triggers);
      const cleanSupersedes = cleanStringArray(supersedes);

      const saved: SaveNoteResult = store.save({
        title,
        content,
        source,
        ...(chatOnly ? { chatKey: chatKeyOf(record.scope, record.peerId) } : {}),
        ...(typeof file === 'string' && file.trim().length > 0 ? { file } : {}),
        ...(cleanProjects === undefined ? {} : { projects: cleanProjects }),
        ...(cleanPersonas === undefined ? {} : { personas: cleanPersonas }),
        ...(cleanScenes === undefined || cleanScenes.length === 0 ? {} : { scenes: cleanScenes }),
        ...(cleanStringArray(operations) === undefined ? {} : { operations: cleanStringArray(operations) }),
        ...(cleanTriggers === undefined ? {} : { triggers: cleanTriggers }),
        ...(inject === 'auto' || inject === 'index' || inject === 'search-only' ? { inject } : {}),
        ...(condition ? { when: condition } : {}),
        ...(budgetChars === undefined ? {} : { budgetChars }),
        ...(cleanSupersedes === undefined ? {} : { supersedes: cleanSupersedes }),
      });
      return { action: 'save', ...saved } as unknown as Record<string, unknown>;
    },
  });

  tools.register({
    name: NOTES_MANAGE_TOOL_NAME,
    description: MANAGE_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['stats', 'mute', 'unmute', 'archive', 'supersede', 'revise'] },
        expected_content: { type: 'string', description: 'revise: exact original body (excluding heading/meta).' },
        content: { type: 'string', description: 'revise: replacement body (`召回正文：` + `依据：`).' },
        view: { type: 'string', enum: [...NOTE_STATS_VIEWS], description: 'stats: low(default)/top/muted; search or types: 30-day owner DM usage by search purpose or note type.' },
        limit: { type: 'integer', description: 'stats: 1-30 (default 10).' },
        file: { type: 'string', description: 'Relative note path (from stats/search).' },
        heading: { type: 'string', description: 'Heading path ("一级 › 二级"); omit for whole file on archive/supersede.' },
        occurrence: { type: 'integer', description: 'archive/supersede: 1-based index for duplicate headings.' },
        superseded_by: { type: 'string', description: 'supersede: replacing file or "file.md › heading".' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { message: { type: 'string' } },
        required: ['message'],
        additionalProperties: false,
      },
      render: (_args: unknown, value: unknown): ContentBlock[] => [{ type: 'text', text: (value as { message: string }).message }],
    },
    async execute(args: unknown, exec: { agent?: unknown }): Promise<{ message: string }> {
      const { action, view, limit, file, heading, occurrence, superseded_by, expected_content, content } = args as ManageArgs;
      const record = exec.agent !== undefined ? manager.findByAgent(exec.agent as DshAgent) : undefined;
      // 清单里有每个群的私有笔记标题，静音和归档又会影响所有会话：只给主人私聊和本机会话
      const owner = options.ownerOpenid?.trim() ?? '';
      const ownerChat = record === undefined || (owner !== '' && record.scope === 'c2c' && record.peerId === owner);
      if (!ownerChat) throw new Error('qqbot_notes_manage: 只能在主人私聊里用');
      if (action === 'stats') {
        const picked: NoteStatsView = view !== undefined && NOTE_STATS_VIEWS.includes(view) ? view : 'low';
        const n = typeof limit === 'number' && Number.isFinite(limit) ? Math.min(30, Math.max(1, Math.floor(limit))) : 10;
        const message = manager.noteStats(picked, n);
        if (message === undefined) throw new Error('qqbot_notes_manage: 笔记账本不可用');
        return { message };
      }
      if (typeof file !== 'string' || file.trim() === '') throw new Error(`qqbot_notes_manage: ${action} 需要 file`);
      const path = file.trim().split('\\').join('/').replace(/^\.\//, '');
      const section = typeof heading === 'string' ? heading.trim() : '';

      if (action === 'revise') {
        if (typeof expected_content !== 'string' || typeof content !== 'string' || !section) {
          throw new Error('修订需要 heading、expected_content 和 content');
        }
        if (path.split('/').some(part => !part || part.startsWith('.'))) throw new Error('请使用搜索显示的笔记相对路径');
        const allowedChatDir = record !== undefined
          ? chatNotesDir(chatKeyOf(record.scope, record.peerId))
          : (owner !== '' ? chatNotesDir(chatKeyOf('c2c', owner)) : undefined);
        if (path.startsWith('chats/') && (allowedChatDir === undefined || path.split('/')[1] !== allowedChatDir)) {
          throw new Error('只能修订共享笔记或当前会话私有笔记');
        }
        checkCampaignContent(manager, record?.sessionKey, `${section}\n${content}`);
        return { message: store.revise(path, section, expected_content, content) };
      }

      if (action === 'supersede') {
        if (typeof superseded_by !== 'string' || superseded_by.trim() === '') {
          throw new Error('qqbot_notes_manage: supersede 需要 superseded_by（新结论所在的文件或小节）');
        }
        const result = store.supersede({
          file: path,
          ...(section !== '' ? { heading: section } : {}),
          ...(typeof occurrence === 'number' && Number.isFinite(occurrence) ? { occurrence: Math.floor(occurrence) } : {}),
          supersededBy: superseded_by.trim(),
        });
        return { message: result.message };
      }

      if (action === 'archive') {
        const result = store.archive({
          file: path,
          ...(section !== '' ? { heading: section } : {}),
          ...(typeof occurrence === 'number' && Number.isFinite(occurrence) ? { occurrence: Math.floor(occurrence) } : {}),
        });
        return { message: `${result.message}要恢复就把它从归档目录搬回原处。` };
      }
      if (action === 'mute' || action === 'unmute') {
        const metrics = manager.noteMetrics;
        if (metrics === undefined) throw new Error('qqbot_notes_manage: 笔记账本不可用');
        if (section === '') throw new Error(`qqbot_notes_manage: ${action} 需要 heading（完整标题路径，stats 里「›」后面那一串）`);
        if (action === 'unmute') {
          if (metrics.mutedAt(path, section) === undefined) return { message: `${path} › ${section} 本来就没有静音。` };
          metrics.unmute(path, section);
          return { message: `已恢复自动注入：${path} › ${section}（之前的相关性分数已清零，重新累计）。` };
        }
        // 标题路径写错的话静音会落到一个不存在的键上，什么也不会发生还以为生效了
        if (!store.hasSection(path, section)) throw new Error(`qqbot_notes_manage: 笔记库里没有 ${path} › ${section}，先用 stats 或 qqbot_notes(action="search") 确认路径`);
        metrics.mute(path, section);
        return { message: `已静音：${path} › ${section}。之后不再自动注入，qqbot_notes(action="search") 仍然查得到；要恢复用 unmute。` };
      }
      throw new Error(`qqbot_notes_manage: 不认识的 action「${String(action)}」`);
    },
  });

  logger.info(`im-qqbot: 笔记工具已注册 root=${store.root}`);
}
