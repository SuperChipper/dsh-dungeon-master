/** Drafts are owner-private and never enter NotesStore. */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { disableSummary, reviewArchive, summaryDrafts, summaryStatus, type SummaryDraft, type SummaryOptions } from './learn-summary.ts';
import { ReadEvidence, corroborated, parseExperience, experienceSeed, sameProject, type ExperienceInput,
  type Experience, type ExperienceDecision } from '../notes/project-experience.ts';
import { collectDaily, dailyDrafts, diarySuggestion, digest, normalized, publishOnce, queueDaily, validSuggestion, QQ_MESSAGE_REF,
  type DailyDraft, type DailySeed, type LearnEvidence, type Suggestion } from './learn-daily.ts';
export interface LearnScope { scope: string; peerId: string; sessionId: string }
interface LearnDraft {
  id: string;
  kind: 'preference' | 'verified-check';
  summary: string;
  evidence: LearnEvidence;
  createdAt: string;
}
type DraftInput = Omit<LearnDraft, 'id' | 'createdAt'>;
interface StagedInput { sessionId: string; messageId: string; agentMessageId: string; preference: boolean }
interface LearnTurn {
  number: number;
  review: boolean;
  bindingError?: string;
  user?: StagedInput;
  preferences: StagedInput[];
  revision: number;
  lastEdit?: string;
  failed: Map<string, { callId: string; revision: number; total: number }>;
  verified?: DraftInput;
  verification?: { cwd: string; proof: string };
  daily: Map<string, DailySeed>;
  checks: string[];
  humanText?: string;
  reads: ReadEvidence;
  failure?: string;
  // A distinct qqbot_notes request, not a draft. Only the caller's notes writer can commit it.
  experience?: { commit: () => ExperienceDecision; item: Experience; evidence: LearnEvidence; matchedCheck: boolean };
}
interface LearnEvent { type: string; data: Record<string, unknown> }
interface LearnExec { name: string; callId: string; arguments: unknown }
interface LearnResult { isError: boolean; value?: unknown }

const MAX_PENDING = 24;
const SAFE_REF = /^[\p{L}\p{N}_.:@/+=-]{1,200}$/u;
const UNSUITABLE = /[\x00-\x1f<>\x60「」『』“”"]|https?:\/\/|[\\/]|\b(?:bearer|cookie|password|api[_ -]?key|token|secret)\b|密码|密钥|凭证|验证码|住址|身份证|手机号|\d{8}|[A-Za-z0-9_=-]{24}/iu;

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export interface QqLearnTextRange { start: number; end: number }

export function isOwnerUserSource(raw: unknown): boolean {
  const source = object(raw);
  return source?.kind === 'user' && (source.principal === undefined || object(source.principal)?.kind === 'owner');
}

/** Only QQ ingress can attest a range in the first text block. Rendered markers are just text. */
export function qqLearnText(data: { source?: unknown; content?: unknown }): string | undefined {
  if (!isOwnerUserSource(data.source) || !Array.isArray(data.content)) return undefined;
  const range = object(object(data.source)?.qqbotLearnText);
  const block = object(data.content[0]);
  const { start, end } = range ?? {};
  if (block?.type !== 'text' || typeof block.text !== 'string'
      || typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0
      || typeof end !== 'number' || !Number.isSafeInteger(end) || end <= start || end > block.text.length) return undefined;
  return block.text.slice(start, end);
}

/** Return a candidate for review. Only the message pointer is persisted. */
export function preferenceExcerpt(raw: string): string | undefined {
  const durable = /我(?:个人)?(?:更|比较|不太|不)?(?:喜欢|习惯|偏好|倾向|看重)|(?:请)?记住|别再|不要再|遇到.{1,35}就|凡是.{1,35}(?:都|先)|比.{1,18}更(?:重要|值得|优先)/u;
  const recurring = /(?:从今以后|今后|以后|往后|下次|每次|平时|通常|默认|一律|习惯上)/u;
  const practice = /用|按|照|做|都|只|别|不要|先|保持|优先|直接|发|给|写|看|说|提醒|记|叫|回复|回答|检查|简短|中文|英文|列表|纯文本/u;
  const correction = /(?:回复|回答|总结|汇报|解释|给我.{0,8}(?:方案|建议)).{0,12}(?:尽量|优先|简短点|简洁点|直接说|先说|先给)|我(?:希望|更想要)你.{0,18}(?:先|少|多|直接|尽量|优先)|(?:别|不要)(?:总是|老是|每次|给我发长篇)|(?:先给|先说|直接给|直接说)(?:我)?(?:结论|重点|结果).{0,6}(?:就好|就行|即可)/u;
  // Quoted examples, fenced code and forwarded material may span sentences.
  if (/转发|引用如下|举例|比如|```|(?:^|\n)\s*>/u.test(raw)) return undefined;
  const clauses = raw.replace(/[，,；;]\s*(?=以后|今后|往后|下次|我(?:更|喜欢|习惯|偏好))/gu, '\n');
  for (const match of clauses.matchAll(/[^。！？!?\r\n]+[。！？!?]?/gu)) {
    const sentence = match[0].trim();
    const cues = sentence.replace(/`[^`]*`|“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu, '…');
    if (sentence.length < 4 || sentence.length > 420 || UNSUITABLE.test(sentence.replace(/[`「」『』“”"]/gu, ' '))
        || /[`「」『』“”"?？]|(?:吗|么)[。！!]?\s*$|假设|要不要|是不是|这次|仅本次|临时|今天先|他说|她说/u.test(cues)) continue;
    if (durable.test(cues) || correction.test(cues) || (recurring.test(cues) && practice.test(cues))) return sentence;
  }
  return undefined;
}

export function isLearnRequest(text: string): boolean {
  return /^\/learn(?:\s|$)/iu.test(text.trim());
}

function checkRun(exec: LearnExec, result: LearnResult): { key: string; target: string; cwd: string; failed: number; passed: number } | undefined {
  if (exec.name !== 'pwsh' && exec.name !== 'bash') return undefined;
  const cmd = object(exec.arguments)?.command;
  // Narrow initial adapter: exact test file(s), not arbitrary shell programs or exit codes.
  if (typeof cmd !== 'string' || /[\r\n]/u.test(cmd) || cmd.length > 240) return undefined;
  const run = /^\s*(?:npx\s+(?:--no-install\s+)?vitest|pnpm\s+(?:exec\s+)?vitest|vitest)\s+run\s+((?:[\w./-]+\.test\.[cm]?[jt]sx?\s*)+)(?:--pool[= ]threads\s*)?$/u.exec(cmd);
  if (!run) return undefined;
  const target = run[1]!.trim().split(/\s+/u).join(' ');
  if (target.length > 180 || /(?:\.\.\/|(?:^| )\/)/u.test(target)) return undefined;
  const value = object(result.value);
  const out = object(value?.stdout);
  if (value?.kind !== 'foreground' || value.aborted !== false || value.timedOut !== false || value.signal !== null || value.stopped !== undefined
      || typeof value.cwd !== 'string' || object(value.sandbox)?.denied === true || typeof out?.text !== 'string' || out.truncated !== false) return undefined;
  const text = out.text.replace(/\x1b\[[\d;]*m/gu, '');
  const matches = [...text.matchAll(/^\s*Tests\s+([^\r\n]+?)\s*\((\d+)\)\s*$/gmu)];
  if (matches.length !== 1) return undefined;
  const stats = matches[0]![1]!.trim();
  if (!/^(?:\d+ failed(?: \| \d+ passed)?|\d+ passed)$/u.test(stats)) return undefined;
  const failed = Number(/(\d+) failed/u.exec(stats)?.[1] ?? 0);
  const passed = Number(/(\d+) passed/u.exec(stats)?.[1] ?? 0);
  if (passed + failed !== Number(matches[0]![2]) || passed + failed < 1 || value.exitCode !== (failed > 0 ? 1 : 0)) return undefined;
  return { key: digest([exec.name, cmd.trim().replace(/\s+/gu, ' '), value.cwd]), target, cwd: value.cwd, failed, passed };
}

export class LearnInbox {
  private readonly staged = new Map<string, StagedInput | { sessionId: string; rejected: true }>();
  private readonly turns = new Map<string, LearnTurn>();

  constructor(private readonly root: string, private readonly appId: string,
    private readonly getOwner: () => string | undefined, private readonly warn: () => void = () => {},
    private readonly useArchive: () => boolean = () => false) {}

  allows(chat: LearnScope): boolean {
    const owner = this.getOwner()?.trim();
    return chat.scope === 'c2c' && !!owner && chat.peerId === owner;
  }

  stage(chat: LearnScope, agentId: string, qqMessageId: string, directText: string): void {
    if (!this.allows(chat) || !SAFE_REF.test(agentId)) return;
    const sessionId = chat.sessionId;
    this.staged.set(agentId, typeof qqMessageId !== 'string' || !QQ_MESSAGE_REF.test(qqMessageId)
      ? { sessionId, rejected: true }
      : { sessionId, messageId: qqMessageId, agentMessageId: agentId,
        preference: !this.useArchive() && preferenceExcerpt(directText) !== undefined });
    while (this.staged.size > MAX_PENDING) this.staged.delete(this.staged.keys().next().value!);
  }

  unstage(agentId: string): void { this.staged.delete(agentId); }

  forget(sessionId: string): void {
    this.turns.delete(sessionId);
    for (const [key, staged] of this.staged) if (staged.sessionId === sessionId) this.staged.delete(key);
  }

  observe(chat: LearnScope, event: LearnEvent): void {
    if (!this.allows(chat)) return;
    if (event.type === 'turn/start' && typeof event.data.turn === 'number') {
      this.turns.set(chat.sessionId, { number: event.data.turn, review: false, preferences: [], revision: 0,
        failed: new Map(), daily: new Map(), checks: [], reads: new ReadEvidence() });
      return;
    }
    const turn = this.turns.get(chat.sessionId);
    if (!turn) return;
    if (event.type === 'user/message' && object(event.data.source)?.kind === 'user') {
      const input = qqLearnText(event.data);
      const selected = typeof event.data.id === 'string' ? this.staged.get(event.data.id) : undefined;
      // Authorization belongs to the committed human message, not a best-effort draft pointer.
      turn.review = input !== undefined && isLearnRequest(input);
      turn.bindingError = !input ? '[NO_DIRECT_TEXT] 本轮没有可核验的 QQ 直发文本。'
        : typeof event.data.id !== 'string' || !SAFE_REF.test(event.data.id) ? '[AGENT_REF] 宿主消息标识无效。'
        : !selected ? '[UNBOUND] 未找到对应的 QQ 入站消息。'
        : selected.sessionId !== chat.sessionId ? '[SESSION_MISMATCH] 入站消息与当前会话不匹配。'
        : 'rejected' in selected ? '[QQ_REF] QQ 消息标识格式无效。' : undefined;
      turn.user = !turn.bindingError && selected && !('rejected' in selected) ? selected : undefined;
      if (selected?.sessionId === chat.sessionId && typeof event.data.id === 'string') this.staged.delete(event.data.id);
      turn.humanText = turn.user ? input : undefined;
      turn.experience = undefined;
      turn.reads.clear();
      turn.failure = undefined;
      turn.checks = [];
      turn.failed.clear();
      turn.verified = undefined;
      if (turn.review) turn.daily.clear();
      if (turn.user?.preference && !turn.review) turn.preferences.push(turn.user);
    }
    if (event.type !== 'turn/end' || event.data.turn !== turn.number) return;
    this.turns.delete(chat.sessionId);
    if (object(event.data.reason)?.kind !== 'completed') return;
    if (turn.experience && turn.user && !turn.review) {
      const { commit, item, evidence, matchedCheck } = turn.experience;
      try {
        const outcome = commit();
        if (matchedCheck && item.inject !== 'search-only') {
          turn.verified = undefined;
          turn.daily.delete('method');
        }
        if (outcome === 'review' || item.inject === 'search-only') {
          queueDaily(this.dir(chat.peerId), experienceSeed(item, evidence, outcome === 'review'));
        }
      } catch { this.warn(); }
    }
    const drafts: DraftInput[] = turn.preferences.map(input => ({
      kind: 'preference', summary: '可能适用于后续的偏好或纠正，请核对原消息及范围。',
      evidence: { sessionId: chat.sessionId, messageId: input.messageId, agentMessageId: input.agentMessageId },
    }));
    if (turn.user && !turn.review && turn.verified) drafts.push(turn.verified);
    for (const draft of drafts) {
      try { this.save(chat, draft); } catch { this.warn(); }
    }
    if (!turn.user || turn.review || !SAFE_REF.test(chat.sessionId)) return;
    for (const seed of turn.daily.values()) {
      try { queueDaily(this.dir(chat.peerId), seed); } catch { this.warn(); }
    }
  }

  private ordinaryTurn(chat: LearnScope) {
    if (!this.allows(chat)) throw new Error('[OWNER_ONLY] 仅限主人私聊。');
    if (!SAFE_REF.test(chat.sessionId)) throw new Error('[SESSION_REF] 会话标识格式无效。');
    const turn = this.turns.get(chat.sessionId);
    if (!turn) throw new Error('[NO_TURN] 未收到当前回合开始事件，或回合已结束。');
    if (turn.review) throw new Error('[REVIEW] 仅普通回合可暂存，/learn 审阅期间不可用。');
    if (turn.bindingError) throw new Error(turn.bindingError);
    if (!turn.user || !turn.humanText) throw new Error('[NO_USER] 本轮尚未收到用户消息事件。');
    return { turn, user: turn.user, humanText: turn.humanText };
  }

  /** Bind an ordinary notes action to its own completed turn. No access to earlier drafts. */
  stageExperience(chat: LearnScope, input: ExperienceInput, workspace: string,
    writer: (item: Experience, proof: string, commit: boolean) => ExperienceDecision): ExperienceDecision {
    const { turn, user, humanText } = this.ordinaryTurn(chat);
    if (turn.experience) throw new Error('本轮已有一条项目经验，请勿覆盖。');
    const item = parseExperience(input, humanText);
    const { ids: refs, local } = turn.reads.verify(item.refs, item.project, workspace);
    const matchedCheck = !refs.length && !!turn.verified && sameProject(item.project, turn.verification?.cwd, workspace);
    const ids = refs.length ? refs : turn.verified?.evidence.toolCallIds ?? (turn.failure ? [turn.failure] : turn.checks);
    if (!ids.length) throw new Error('没有本轮可核对的依据，不记录猜测。');
    const { sessionId, messageId, agentMessageId } = user;
    const evidence = { sessionId, messageId, agentMessageId, toolCallIds: [...ids] };
    const proof = refs.length ? item.refs.join('、') : matchedCheck ? turn.verification!.proof : '本轮试验观察，未确立通用做法';
    const strong = matchedCheck || (local && corroborated(item.refs));
    const decide = (commit: boolean) => !local || (item.inject !== 'search-only' && !strong) ? 'review' : writer(item, proof, commit);
    const planned = decide(false);
    turn.experience = { item, evidence, matchedCheck, commit: () => planned === 'save' ? decide(true) : planned };
    return planned;
  }

  /** Write-only staging. No access to previously collected drafts, including this session's. */
  suggest(chat: LearnScope, input: Partial<Suggestion>): void {
    const { turn, user, humanText } = this.ordinaryTurn(chat);
    if (!validSuggestion(input)) throw new Error('候选须简短脱敏，包含做法、依据和建议位置。');
    const { category, summary, basis, target, project, topic } = input;
    const raw = normalized(humanText);
    const proposed = [summary, basis, target, project ?? '', topic ?? ''].map(normalized);
    if (category !== 'method' && (/^(好|好的|行|可以|嗯|收到|没问题|对|yes|ok)$/u.test(raw)
        || /转发|引用如下|举例|(?:^|\n)\s*>/u.test(humanText))) throw new Error('请只提交本轮明确的纠正或偏好。');
    if (proposed.some(s => (s.length >= 8 && raw.includes(s)) || (raw.length >= 6 && s.includes(raw)))) {
      throw new Error('请概括经验，不要摘录对话。');
    }
    if (category === 'method' && !turn.checks.length) throw new Error('尚无本轮可核对的验证结果。');
    const { sessionId, messageId, agentMessageId } = user;
    const toolCallIds = category === 'method' ? turn.verified?.evidence.toolCallIds ?? [...turn.checks] : undefined;
    turn.daily.set(category, { category, summary, basis, target, ...(project && { project }), ...(topic && { topic }),
      evidence: { sessionId, messageId, agentMessageId, toolCallIds } });
  }

  collectDaily(covered: (seed: DailySeed) => boolean): void {
    const owner = this.getOwner()?.trim();
    if (owner) collectDaily(this.dir(owner), covered);
  }

  summarize(options?: SummaryOptions): Promise<void> | void {
    const owner = this.getOwner()?.trim();
    if (!owner || !this.appId) return;
    if (!options) return disableSummary(this.dir(owner));
    return reviewArchive(this.dir(owner), this.appId, owner, options);
  }

  observeTool(chat: LearnScope, exec: LearnExec, result: LearnResult): void {
    if (!this.allows(chat) || result.isError !== false || !SAFE_REF.test(exec.callId)) return;
    const turn = this.turns.get(chat.sessionId);
    if (!turn?.user || turn.review) return;
    const value = object(result.value);
    if (exec.name === 'read' && value) turn.reads.observe(exec.callId, value);
    if (exec.name === 'qqbot_notes' && value?.action === 'save' && value.file === '人类观察日记.md') {
      const proposal = diarySuggestion(object(exec.arguments) ?? {});
      const { sessionId, messageId, agentMessageId } = turn.user;
      if (proposal) turn.daily.set('correction', { ...proposal, evidence: { sessionId, messageId, agentMessageId, toolCallIds: [exec.callId] } });
    }
    const patched = exec.name === 'apply_patch' && value?.cancelled === false && Array.isArray(value.operations)
      && value.operations.length > 0 && value.operations.every(op => object(op)?.status === 'completed');
    const edited = (exec.name === 'edit' || exec.name === 'write') && typeof value?.path === 'string'
      && typeof value.after === 'string' && value.before !== value.after;
    if (patched || edited) {
      turn.revision++;
      turn.lastEdit = exec.callId;
      turn.experience = undefined;
      turn.reads.clear();
      turn.failure = undefined;
      turn.verified = undefined; // A later edit invalidates earlier verification.
      turn.checks = [];
      turn.daily.delete('method');
      return;
    }
    // An observed artifact or command is a pointer for human review, never proof by itself.
    const shell = exec.name === 'pwsh' || exec.name === 'bash';
    if (shell && value?.kind === 'foreground' && typeof value.exitCode === 'number' && value.exitCode !== 0
        && !value.timedOut && !value.aborted && !value.signal && !object(value.sandbox)?.denied) {
      turn.failure = exec.callId;
      turn.experience = undefined;
      turn.verified = undefined;
      turn.daily.delete('method');
      turn.checks = [];
    }
    if ((shell && value?.kind === 'foreground' && value.exitCode === 0 && !value.timedOut && !value.aborted && !value.signal
          && !object(value.sandbox)?.denied && typeof object(value.stdout)?.text === 'string' && String(object(value.stdout)?.text).trim())
        || (exec.name === 'office_render' && Array.isArray(value?.images) && value.images.length)
        || (exec.name === 'read_image' && value?.image)) {
      turn.checks.push(exec.callId);
      if (turn.checks.length > 3) turn.checks.shift();
    }
    const check = checkRun(exec, result);
    if (!check) return;
    const previous = turn.failed.get(check.key);
    if (check.failed > 0) {
      turn.verified = undefined;
      turn.daily.delete('method');
      turn.checks = [];
      if (turn.failed.size < MAX_PENDING || previous) {
        turn.failed.set(check.key, { callId: exec.callId, revision: turn.revision, total: check.failed + check.passed });
      }
    } else if (previous && previous.total === check.passed && previous.revision < turn.revision && turn.lastEdit && previous.callId !== exec.callId) {
      const suites = check.target.split(' ').map(path => path.split('/').pop()!);
      turn.verification = { cwd: check.cwd, proof: suites.join('、') + ' 先失败，修改后同命令复验 ' + check.passed + ' 项全过' };
      turn.verified = {
        kind: 'verified-check',
        summary: 'Vitest：同一检查 ' + check.target + ' 曾失败，改动后复验 ' + check.passed + ' 项通过；修正做法和适用范围需回看证据。',
        evidence: { sessionId: chat.sessionId, toolCallIds: [previous.callId, turn.lastEdit, exec.callId] },
      };
      const suite = suites[0]!;
      turn.daily.set('method', { category: 'method', evidence: turn.verified.evidence,
        summary: '排查 ' + suite + ' 相关回归时，保留相同测试集对比修复前后结果，核对修复步骤是否可复用。',
        basis: '定向 Vitest 先失败，修改后同一命令复验 ' + check.passed + ' 项全过', target: '项目排障笔记' });
    }
  }

  canReview(chat: LearnScope): boolean {
    return this.allows(chat) && this.turns.get(chat.sessionId)?.review === true;
  }

  private dir(owner: string): string { return join(this.root, digest([this.appId, owner])); }

  private save(chat: LearnScope, input: DraftInput): void {
    if (!SAFE_REF.test(chat.sessionId)) return;
    const id = digest([input.kind, input.evidence.messageId ?? input.evidence]);
    publishOnce(this.dir(chat.peerId), id + '.json', { id, ...input, createdAt: new Date().toISOString() });
  }

  list(chat: LearnScope | undefined, limit = 8, hostRequest?: boolean): (LearnDraft | DailyDraft | SummaryDraft)[] {
    return this.page(chat, limit, hostRequest).drafts;
  }

  page(chat: LearnScope | undefined, limit = 8, hostRequest?: boolean, offset = 0): {
    drafts: (LearnDraft | DailyDraft | SummaryDraft)[]; total: number; nextOffset?: number; status?: string;
  } {
    const owner = this.getOwner()?.trim();
    if (!owner || (chat && !this.allows(chat)) || !(hostRequest ?? (chat && this.canReview(chat)))) {
      throw new Error('请在主人私聊或本地主人会话显式发起 /learn 后读取经验草稿。');
    }
    const dir = this.dir(owner);
    let files: string[];
    try { files = readdirSync(dir); } catch (err) {
      if (object(err)?.code === 'ENOENT') return { drafts: [], total: 0 };
      throw err;
    }
    const found: LearnDraft[] = [];
    for (const file of files) {
      if (!/^[a-f0-9]{64}\.json$/u.test(file)) continue;
      let raw: string;
      try { raw = readFileSync(join(dir, file), 'utf8'); } catch (err) { if (object(err)?.code === 'ENOENT') continue; throw err; }
      if (raw.length > 4096) continue;
      let candidate: Partial<LearnDraft>;
      try { candidate = JSON.parse(raw) as Partial<LearnDraft>; } catch { continue; }
      if (!candidate || candidate.id !== file.slice(0, -5) || typeof candidate.summary !== 'string' || typeof candidate.createdAt !== 'string' || !candidate.evidence) continue;
      found.push(candidate as LearnDraft);
    }
    const daily = dailyDrafts(dir);
    const refs = new Set(daily.flatMap(d => [d, ...(d.related ?? [])].map(({ evidence }) =>
      digest([d.category, evidence.sessionId, d.category === 'method' ? evidence.toolCallIds : evidence.messageId]))));
    const unmatched = found.filter(d => !refs.has(digest([d.kind === 'verified-check' ? 'method' : d.kind, d.evidence.sessionId,
      d.kind === 'verified-check' ? d.evidence.toolCallIds : d.evidence.messageId])));
    const sorted = [...summaryDrafts(dir), ...daily, ...unmatched].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
    const from = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
    const to = from + (Number.isSafeInteger(limit) ? Math.max(1, Math.min(12, limit)) : 8);
    const status = summaryStatus(dir);
    return { drafts: sorted.slice(from, to), total: sorted.length, ...(to < sorted.length ? { nextOffset: to } : {}),
      ...(status ? { status } : {}) };
  }
}
