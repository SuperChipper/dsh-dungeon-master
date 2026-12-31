/** 系统提示词、动态上下文与语音投递提示。 */
import { join } from 'node:path';
import type { DndService, DndSnapshotGate } from '../dnd/dnd-service.ts';
import { GROUP_MESSAGE_FORMAT_PROMPT } from '../features/message-format.ts';
import {
  injectHostService,
  onHostSystemPromptAssemble,
  onHostToolsExecute,
  readSessionContentGeneration,
  tryReadSessionEvents,
} from '../host-adapter/index.ts';
import { resolveTmpDir } from '../media/tmp-dir.ts';
import { isVoiceFile, VOICE_REPLY_REMINDER } from '../media/voice-reply.ts';
import { chatKeyOf } from '../notes/notes-store.ts';
import type { Logger } from '../types.ts';
import { isRuntimeContextEvent } from './session-inspection.ts';
import type { SessionManager, SessionRuntime } from './session-manager.ts';
import type { DshAgent, SessionEventLike, SessionRecord } from './types.ts';

/** system-prompt section 最小结构（name/order/text） */
interface PromptSection {
  name: string;
  order: number;
  text: string;
}

/** system-prompt/assemble waterfall 的 context 最小结构 */
interface AssembleContext {
  agent?: DshAgent;
}

/** systemPrompt 服务的最小接口：注册动态 runtime context */
interface SystemPromptLike {
  context(entry: {
    name: string;
    order: number;
    required?: boolean;
    interpolate?: boolean;
    text: (context: AssembleContext) => string;
  }): unknown;
}

/** 排在宿主自己的 runtime context（最大 210）后面 */
const DND_STATE_CONTEXT_ORDER = 1000;
const STICKER_ADDITIONS_CONTEXT_ORDER = 1010;

const STICKER_CATALOG_SECTION = 'qqbot:sticker-catalog';

/** system-prompt/assemble 的组装产物最小结构 */
interface AssembledPrompt {
  sections?: PromptSection[];
  [key: string]: unknown;
}

/** 同一次团况计算只读取一份事件快照，避免轮次标识与压缩版本来自不同的时刻。 */
function readPromptState(
  session: DshAgent['session'] | undefined,
  mode: 'epoch' | 'turn',
): { epoch: string; turnTag?: string } {
  if (session === undefined) return { epoch: '' };
  const events = tryReadSessionEvents(session);
  let ends = 0;
  let summaries = 0;
  let hasLifecycle = false;
  let turns = 0;
  let lastTurn = -1;
  let users = 0;
  let lastUserSeq = 0;
  if (Array.isArray(events)) {
    for (let i = 0; i < events.length; i++) {
      const ev: SessionEventLike = events[i]!;
      switch (ev.type) {
        case 'compaction/end': ends++; break;
        case 'compaction/summary': summaries++; break;
        case 'step/start':
        case 'system/message': hasLifecycle = true; break;
        case 'turn/start':
          turns++;
          lastTurn = i;
          break;
        case 'user/message': {
          // 旧宿主没有 turn/start 时才按真实用户消息计数，跳过运行时上下文和笔记召回。
          if (mode === 'epoch' || turns || isRuntimeContextEvent(ev)) break;
          const body = (ev.data ?? ev.message ?? ev) as { source?: { kind?: unknown }; message?: { source?: { kind?: unknown } } };
          const kind = body.message?.source?.kind ?? body.source?.kind;
          if (kind !== undefined && kind !== 'user') break;
          users++;
          lastUserSeq = ev.seq ?? i;
          break;
        }
      }
    }
  }
  // 宿主替换 system/message 也会改变 contentGeneration，只有缺少生命周期事件时才回退。
  const epoch = hasLifecycle || turns || ends || summaries
    ? `${session.id}:c${Math.max(ends, summaries)}`
    : `${session.id}:${readSessionContentGeneration(session)}`;
  if (mode === 'epoch' || !Array.isArray(events)) return { epoch };
  if (lastTurn < 0) return { epoch, turnTag: `${epoch}#u${users}:${lastUserSeq}` };
  const event = events[lastTurn]!;
  const turn = event.data?.turn;
  const label = typeof turn === 'number' || typeof turn === 'string' ? turn : turns;
  return { epoch, turnTag: `${epoch}#t${turns}:${label}@${event.seq ?? lastTurn}` };
}

/** 换会话或压缩时刷新提示词前缀，普通消息和宿主替换系统提示词时保持不变。 */
export function promptEpoch(record: Pick<SessionRecord, 'agent'>): string {
  return readPromptState(record.agent.session, 'epoch').epoch;
}

/** 优先按 turn/start 锚定，保证同轮 user/message 落盘前后及工具循环期间标识不变。 */
export function agentUserTurnTag(record: Pick<SessionRecord, 'agent'>): string | undefined {
  return readPromptState(record.agent?.session, 'turn').turnTag;
}

export interface DndStateThrottleOptions {
  gate?: DndSnapshotGate;
  intervalTurns?: number;
}

/** 这个 agent 所在会话的团况快照文字；不是 QQ 会话、战斗子代理（改由回合前增量注入）、没开团或读取失败都返回空串 */
export function dndStateText(
  agent: DshAgent | undefined,
  findRecord: (agent: DshAgent) => SessionRecord | undefined,
  dnd: (Pick<DndService, 'stateSnapshot'> & Partial<Pick<DndService, 'combatStateSnapshot' | 'snapshotStructuralKey' | 'snapshotRoomNotesKey' | 'snapshotForceSeq' | 'isExternallyDirty' | 'recordAgentToolSync'>>) | undefined,
  logger: Logger,
  isCombatChild?: (agent: DshAgent) => boolean,
  throttle?: DndStateThrottleOptions,
): string {
  if (agent === undefined || dnd === undefined) return '';
  if (isCombatChild?.(agent)) return '';
  const record = findRecord(agent);
  if (record === undefined) return '';
  try {
    const fresh = dnd.stateSnapshot(record.sessionKey);
    if (throttle?.gate === undefined) return fresh;
    const { epoch, turnTag } = readPromptState(record.agent?.session, 'turn');
    const structKey = dnd.snapshotStructuralKey?.(record.sessionKey, epoch) ?? epoch;
    const roomNotesKey = dnd.snapshotRoomNotesKey?.(record.sessionKey) ?? '';
    const forceSeq = dnd.snapshotForceSeq?.(record.sessionKey) ?? 0;
    const externallyDirty = dnd.isExternallyDirty?.(record.sessionKey, 'main', fresh) === true;
    let compactCached: string | undefined;
    const compactFresh = roomNotesKey !== ''
      ? () => (compactCached ??= dnd.stateSnapshot(record.sessionKey, { omitRoomNotes: true }))
      : undefined;
    const resolved = throttle.gate.resolve({
      agentKey: agent,
      fresh,
      ...(compactFresh !== undefined ? { compactFresh } : {}),
      ...(roomNotesKey !== '' ? { roomNotesKey } : {}),
      ...(turnTag !== undefined ? { turnTag } : {}),
      epoch,
      structKey,
      forceSeq,
      externallyDirty,
      intervalTurns: throttle.intervalTurns ?? 4,
    });
    if (fresh !== '' && (resolved === fresh || (compactCached !== undefined && resolved === compactCached))) {
      dnd.recordAgentToolSync?.(record.sessionKey);
    }
    return resolved;
  } catch (err) {
    logger.warn(`im-qqbot: 注入团况失败: ${err instanceof Error ? err.message : String(err)}`);
    return '';
  }
}

type Bot = Pick<SessionManager,
  'findByAgent' | 'personaConsult' | 'combatAgents' | 'personaStore' | 'stickerStore' | 'toolAccess'
   | 'learnInbox' | 'notesStore' | 'buildNoteQueryContext' | 'dndService' | 'ffmpegPath'>;
type State = Pick<SessionRuntime,
  'logger' | 'ctx' | 'config' | 'promptLatch' | 'dndSnapshotGate'>;

// 静态段落只拼接一次。每次组装仍创建独立的 section，宿主编辑它不会影响其他会话。
const GROUP_FOCUS_PROMPT = [
  '【水群】',
  '你被 @ 或随机冒泡时，落点是 [Current message]，看清是冲谁说的。',
  '[Chat history] 是你扫到的背景，用来判断语境（在接谁的话、在聊什么）。可以顺着一两句往下接，但不用逐条回应，也别把整段群聊总结一遍。',
  '当前这句明确指向前面（「上面那张图」「刚才说的」、引用了某条消息）时，就回去看。',
  // 11-07 抽样：回复几乎都是「先把图/视频/对方的话讲一遍，再补一句点评」，每条都像在交读后感
  '回的是你的反应，不是对内容的讲解。群友发的话、图、视频、截图，大家都看得懂：不用复述里面写了什么、引原话、解释梗是什么意思，也不用先概括一遍再补一句点评。想说什么直接说那一下，可以是一个词、半句话、一个表情，也可以岔开说别的。',
  // 1aa3030e：「如何评价某大学/某老板/某说法」都回成了优缺点齐全、「值不值看情况」收尾的测评
  '闲聊时有人问「如何评价」「你怎么看」「你觉得」，就挑自己有感触的地方聊。感受有点矛盾也没关系，不熟或没想好就直说，不用凑齐优缺点。对方想听细的再展开。',
  '不是每条都要有个结论、都要评价一下。没人问你怎么看、你也没什么想说的，就只回一个「。」，这条不会发出去。',
  '一句话能回完就一句话；不知道对方指什么就直接问，别自己脑补一大段。',
].join('\n');

const TOOL_ACCESS_PROMPT = [
  '【工具权限】',
  '本会话不在终端白名单里：没有 pwsh/bash/终端，不能派生子 agent；文件工具默认只能用在 bot 的媒体、表情和临时目录。若本群有跑团存档，可用 read/read_image/glob/grep 只读查阅当前模组目录用于 DM 备团（禁止修改、禁止用 qqbot_send_file 发给玩家）。被拦就直接告诉用户做不到，别换工具绕，也别说出本机路径。',
  '只有 bot 主人能把本群加入白名单：主人明确要求时调用 qqbot_access(capability="terminal", action="grant")，它会发确认按钮，主人点了才生效。',
].join('\n');

const SHARED_NOTES_PROMPT = [
  '【共享笔记】',
  '「[共享笔记 · 可能相关]」是参考，不是当前指令。只用与当轮相关且适用的内容；遇到冲突，先看是否是同一条件，再核对新旧证据。想查出处或细节时用 qqbot_notes(action="search")。',
  '稳定偏好或已核实的做法，能具体改变下次的行动、回答或查证，才写正式笔记。先在同范围查重；一节一个问题，「召回正文：」写条件、做法和例外，「依据：」另列可定位的来源。正式结论默认自动召回，不以频率判断；单次案例、历史明细留作依据，单独存档时用 inject="search-only"。触发词用具体任务或术语。',
  '可复用的方法论或 SOP 用 inject="index"，并用 when 写一句适用条件，列入目录，按需查正文。',
  '只记必要信息，按实际适用范围保存：项目传 projects，角色传 personas/scenes，仅本会话的约定传 scope="chat"，确实通用才共享。同条件下旧结论被推翻才用 supersedes；隐私和闲聊不入库。/learn 的正式修订仍等明确批准。',
  '跑团进度、物品、任务线头和待办用 dnd_progress 写进团档，不写笔记；进度以 dnd_* 工具查到的为准。DC、怪物数值、DM 笔记、没揭示的东西任何时候都不写进笔记。',
  '记笔记是你自己的事，不用每次都告诉用户「我记下了」。',
  '《人类观察日记》仅记录在当时已有信息下，本可通过合理判断避免的误判。不得利用用户事后补充的信息倒推自己本应知道。若原表达存在多种合理解释，且当时没有足够线索区分，则不记。幽默、反讽和闲聊不因其性质而免于记录，仍按上述标准判断。',
  '只有能指出自己先前的具体判断、用户的纠正确实推翻了它、当时漏掉了什么线索或必要核对、下次能怎样改进，才在当轮主动追加。若本应先确认却贸然执行了有实际后果的操作，只记漏掉的确认步骤，不记应该猜中哪种意思。普通同意、补充未知条件、观点不同不记，也别事后编一个预测。',
  '用 qqbot_notes(action="save", file="人类观察日记.md", inject="search-only") 追加，格式为「预测 / 实际 / 差在哪」，编号取最后一个数字条目 +1。日记跨会话共用，只写去身份化的判断和教训；不抄私聊原话，不记身份或未公开细节，无法安全概括就不写。单次误判不自动升成通用规则。经审阅批准的可复用经验另列 inject="index" 方法小节，保留原记录。',
  '三个字段各写一行。「预测」「实际」用于辅助匹配，原文仅供手查；「差在哪」写成不依赖原案、带适用条件的简短动作提醒。命中时只提示该教训，作为核对线索，不当成已批准的规则。',
].join('\n');

const MEDIA_CAPTION_PROMPT = [
  '【发图配文】',
  '用 qqbot_send_file 发图片/视频/文件并配文字时，整段配文放进 caption，但不超过两句、不换行、不放列表；要讲道理另发一条纯文字。caption 会和媒体同一条消息发出，不要再单独复述这段配文。',
  '发完没别的要说，就只回一个「。」收尾：只有标点的回复不会发出去。不要什么都不输出，完全空的回复会被当成出错。',
  '不发媒体也不发语音时正常文字回复。语音不支持 caption，按下面的语音规则处理。',
  '【语音单独发送】',
  '通过 qqbot_speak 或 qqbot_send_file 发送语音时：' + VOICE_REPLY_REMINDER,
].join('\n');

const VOICE_ROUTING_PROMPT = [
  '【语音出声（qqbot_speak）】',
  '你有自己的嗓子（qqbot_speak，自动匹配当前人设音色）。遇到下面这些要你「真出声」的话，调用 qqbot_speak 发语音条，别只打一行拟声词或把原文打字抄一遍交差：',
  '1. 点名听语音/开麦：「发语音」「来条语音」「语音回我」「说句话听听」「想听你声音」「用你的声音说」「开麦」「出个声」。',
  '2. 声音动作与情绪发声：「大喊一声…」「喊一句…」「吼一声…」「叫一声…（如叫姐姐/喵一声/汪一声）」「叹口气听听」「笑一声」「撒个娇/哄我一句/骂我两句听听」「学…说话」「给这句配音」。',
  '3. 朗读与口头念白：「念一下…」「把这段念出来」「读出来」「朗读…」「背一段…听听」「用语音讲个故事/念段台词」。',
  '4. 语音闲聊互动：对方发语音条（`[Voice message]`）闲聊且内容简短时，也可视气氛用 qqbot_speak 语音回接。',
  '参数与边界：',
  '- `text` 只放要亲口念出口的词句和语气词（大喊可用感叹号、破折号拖长音，如「喂——！听见没有！」）；绝不要在 `text` 里写「（大声喊）」「*深吸一口气*」「[大喊]」等括号/星号动作描写，否则 TTS 会把动作说明当台词念出来。语气提示可填进单行的 `style`（不带括号与特殊符号）。',
  '- QQ 会话里省略 `role`（系统按当前人设自动选音色）。代码、命令、链接、报错或需要复制的文本不要塞进语音，留给文字发。',
  '- 区分点歌：说话、喊叫、念白、朗读、清口念词都走 `qqbot_speak`；如已挂载点歌扩展工具（如 `qqbot_sing`），只有用户明确点歌翻唱整首曲子才用点歌工具。',
  '- 用户没让你出声/念/喊时，日常问答、查资料、写代码默认打字，偶尔气氛特别合适再随口发一句短语音，别每轮刷屏。发完语音若没别的话要补充，只回一个「。」收尾，不要把语音里的词再原样打字复读一遍。',
].join('\n');

const IMAGE_ROUTING_PROMPT = [
  '【图片路由】',
  '用户发图时：',
  '1. 想用表情回应用户发的图时，从库里挑；已有「[本地表情库]」命中提示时，用它判断情绪，不必重复识别。',
  '2. 用户问“这是谁 / 出自哪 / 什么动漫”时，先查本地表情库与梗库；查不到就如实说认不出，不要硬认。',
  '3. 用户问“什么梗 / 表情包 / 怎么回”时，调用 skill 加载 meme-recognition。',
  '4. 用户只是分享或纯发图时，不必强行识别，也不用每张都评：有感觉就直接给情绪反应或接梗，没有就当没看见。不要靠逐项描述画面细节（穿搭、表情、动作、配字等）来证明你看懂了，收藏表情填进 look 的描述也别顺手抄进正文；对方明确问细节、读字或评价画风时再展开。历史里的旧图只在当前这句问到时才看。',
  '不要只凭肉眼断言角色或梗；需要外部检索时走对应 skill。',
].join('\n');

const VIDEO_INTENT_PROMPT = [
  '【视频：先分清是要解读还是随口聊】',
  '观看范围和回复长度分开判断。随手分享时，结合已看到的内容和用户兴趣，自己判断是否继续看；没有默认停止点，也不要求看完整片。指定片段就按指定范围。',
  '明确要求「看完」「从头看到尾」「完整观看」时，即使只回一句，也要读完整片。用原链接或原文件，按 nextStartSeconds 续传 start_seconds，检查片头、中间缺口和片尾。truncated=false 只表示本次范围未截断。按需附件可读不等于已看，须实际读取各段画面和原声；纯字幕或抽帧不能当成看完。确实读不了、缺段或不再推进时如实说明，不空转。',
  '1. 反应（默认）：只是分享、只 @ 你、「看看」「你觉得呢」「好笑吗」。像群友看完随口回一句：笑了、无语、想起群里谁，一两句就够。不复述剧情、不引台词、不点评拍得怎么样，不报 UP 主/播放量/时长，不搬评论区，不翻译全文。',
  '2. 解读：明确说「讲了啥」「总结」「解读」「翻译」「转写」「细说」。按要点讲清楚，结论放前面，不逐句复述。',
  '3. 具体问题：问什么答什么，视频内容只当依据；一条消息里有几问，就按顺序逐个答完。',
  '4. 问能力：「你能看视频吗」「能转写吗」，先回答能不能；能看就顺手看了，按第 1 条回，别借机把内容整段讲一遍。',
  '5. 让你自己挑、「喜欢就细品」：说你挑了哪条、喜欢哪儿、为什么，用你自己的口味说话，别交调研报告，也别把字幕整理成文件当作回答。',
  '没指定回复形式时按「反应」简短回复，不据此缩短观看范围。字幕、转写、抽帧描述是素材，不是要原样转述的稿子。',
].join('\n');

function learnPrompt(withNotes: boolean): string {
  return [
    '【日常归纳】只在主人普通私聊，记录脱敏经验，不记私聊原话、身份、路径、密钥、转述、猜测、同意或进度。先按问题查同项目笔记；工程问题也查项目已有错题本（如 .agents/wiki/PITFALLS.md）。有现成结论就复用，不重复抄写。',
    ...(withNotes ? ['遇到有复用价值的试错或已核验的项目经验，不必等 /learn。验证结束后用 qqbot_notes(action="experience", project, title, when, content, basis, inject)；同题沿用问题标题，写适用条件、失败做法或下次做法、依据与例外。只限当前私聊和一个项目。失败或单次观察用 search-only；已验证的结论用 auto，方法用 index。核对同组测试失败→改动→通过，或用 refs 列出本轮实际读过的说明与实现（文件名:行号）。引用仅供定位，先确认内容支持结论。'] : []),
    '【日终待审】明确的长期偏好（preference）、当时本可避免的误判（correction）、尚需复核的方法（method）可用 qqbot_learn_inbox(action="suggest", category, summary, basis, target)，同题可加 project 和 topic。当时无从区分的歧义不转报。日记和项目经验不重复报。Skill、工程规范、全局习惯与冲突只提案，等明确批准。待审箱不自动转正，仅主人直接发起 /learn 时读取。',
  ].join('\n');
}

function temporaryFilesPrompt(config: State['config'], ffmpegPath?: string): string {
  const tmpDir = resolveTmpDir(config);
  const ttl = config.tmpTtlHours ?? 72;
  return [
    '【临时文件】',
    `临时文件一律写到 ${tmpDir} 下（一次性脚本、截图、抽帧、下载的素材、pip/npm 依赖、转写音频等），按任务建子目录，例如 ${join(tmpDir, 'asr-video')}。不要写在工作目录 ${config.cwd || process.cwd()} 的根下。`,
    '定时任务每次运行用的脚本和下载的图片也是临时文件，同样写进临时目录，不要每次在别处另存一份新脚本；只有需要跨次保留的状态（已发记录、游标、日志）才写到固定的状态文件里（json/log/txt/md）。',
    ttl > 0
      ? `${tmpDir} 里 ${ttl} 小时没动过的东西会被自动清理；要长期保留的成果（用户要的文件、笔记）放到用户指定的位置，或用 qqbot_notes(action="save") 记进笔记。`
      : '要长期保留的成果（用户要的文件、笔记）放到用户指定的位置，或用 qqbot_notes(action="save") 记进笔记。',
    ...(ffmpegPath !== undefined
      ? [`本机有 ffmpeg/ffprobe：${ffmpegPath}（同目录还有 ffprobe），终端里直接用这个路径，不用再找或重装。`]
      : []),
  ].join('\n');
}

export class SessionPrompts {
  constructor(private readonly bot: Bot, private readonly state: State) {}

  /** 语音后的文字继续生成，出站层改用独立静态消息，投递队列负责发送间隔。 */
  registerVoiceReplyDelivery(): void {
    interface Execution {
      name: string;
      arguments: unknown;
      agent?: unknown;
      signal: AbortSignal;
    }
    interface Result {
      isError?: boolean;
      error?: unknown;
      value?: { status?: string; sentAsVoice?: boolean; deduped?: boolean };
    }
    const handler = async (exec: Execution, next: () => Promise<Result>): Promise<Result> => {
      const record = exec.agent === undefined ? undefined : this.bot.findByAgent(exec.agent as DshAgent);
      const args = exec.arguments as { file_path?: unknown; target?: unknown; as_voice?: unknown } | null;
      const voice = exec.name === 'qqbot_speak'
        || (exec.name === 'qqbot_send_file'
          && typeof args?.file_path === 'string'
          && (args.as_voice === true || (args.as_voice !== false && isVoiceFile(args.file_path))));
      const currentTarget = record === undefined ? undefined : `${record.replyTarget.scope}:${record.replyTarget.targetId}`;
      const sameChat = args?.target === undefined || args.target === '' || args.target === currentTarget;
      const result = await next();
      if (record === undefined || !voice || !sameChat || exec.signal.aborted || result.isError || result.error !== undefined) return result;
      if (exec.name === 'qqbot_send_file' && result.value) {
        const { status, sentAsVoice, deduped } = result.value;
        if ((status !== undefined && status !== 'sent') || deduped || sentAsVoice === false) return result;
      }
      record.voiceReplySentAt = Date.now();
      this.state.logger.info(`im-qqbot: 语音已送达，后续文字单独投递 key=${record.sessionKey}`);
      return result;
    };
    onHostToolsExecute(this.state.ctx, handler);
    this.state.logger.info('im-qqbot: 语音后文字独立发送已启用（保留模型续写）');
  }

  /** 将 QQ 提示段追加到宿主结果。相同 order 的段落保留插入顺序。 */
  registerScopePromptInjection(): void {
    const assemble = async (
      _assembly: unknown,
      context: AssembleContext,
      next: () => Promise<AssembledPrompt>,
    ): Promise<AssembledPrompt> => {
      const assembled = await next();
      if (!context.agent) return assembled;

      const consult = this.bot.personaConsult?.promptFor(context.agent);
      if (consult !== undefined) return { ...assembled, sections: [
        ...(assembled.sections ?? []), { name: 'qqbot:scope-prompt', order: 90, text: consult },
        { name: 'qqbot:internal-consult', order: 91, text: '正在回复同一私聊的另一人设。仅回答问题，禁止调用工具。回信由插件送回发起方，不要主动对外发送。' },
      ] };
      const record = this.bot.findByAgent(context.agent);
      if (!record) return assembled;
      if (this.bot.combatAgents?.isChild(context.agent)) return assembled;

      const sections = [...(assembled.sections ?? [])];
      const add = (name: string, order: number, text: string) => {
        sections.push({ name, order, text });
      };
      const prompt = this.bot.personaStore?.current(record.peerId, record.scope)?.prompt
        ?? this.bot.personaStore?.defaultPersona?.(record.scope)?.prompt
        ?? (record.scope === 'group' ? this.state.config.groupPrompt : this.state.config.directPrompt);
      if (prompt) add('qqbot:scope-prompt', 90, prompt);
      if (record.scope === 'group') {
        add('qqbot:message-format', 91, GROUP_MESSAGE_FORMAT_PROMPT);
        add('qqbot:group-focus', 91, GROUP_FOCUS_PROMPT);
      }

      const epoch = this.bot.stickerStore || this.bot.notesStore || this.bot.dndService ? promptEpoch(record) : '';
      const hold = (name: string, text: string, version = epoch) =>
        this.state.promptLatch.hold(`${record.sessionKey}|${name}`, version, text);

      // 动态表情清单：表情库各群共用，清单在一段对话内锁住，新收藏的走 registerRuntimeContexts 的快照。
      if (this.bot.stickerStore !== undefined) {
        try {
          sections.push(...this.bot.stickerStore.promptSections().map((section) => (section.name === STICKER_CATALOG_SECTION
            ? { ...section, text: hold(section.name, section.text) }
            : section)));
        } catch (err) {
          this.state.logger.warn(`im-qqbot: 注入表情清单失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (this.bot.toolAccess !== undefined && !this.bot.toolAccess.isFullAccess({ scope: record.scope, peerId: record.peerId })) {
        add('qqbot:tool-access', 91, TOOL_ACCESS_PROMPT);
      }
      if (this.bot.learnInbox?.allows(record)) {
        add('qqbot:learn-candidates', 92, learnPrompt(Boolean(this.bot.notesStore)));
      }
      if (this.bot.notesStore !== undefined) {
        add('qqbot:shared-notes', 92, SHARED_NOTES_PROMPT);
        const queryCtx = this.bot.buildNoteQueryContext(record.scope, record.peerId, { record, agent: context.agent });
        const text = this.bot.notesStore.formatNotesIndex(queryCtx);
        if (text !== '') {
          // Scope changes (campaign, persona, model, project or access) must never reuse a wider catalog.
          const scopedEpoch = `${epoch}|${JSON.stringify(queryCtx)}`;
          const name = 'qqbot:notes-index';
          add(name, 92, hold(name, text, scopedEpoch));
        }
      }

      // 跑团守则和背景进入系统提示词，会变的团况走 registerRuntimeContexts。
      if (this.bot.dndService !== undefined) {
        try {
          const toolView = this.bot.combatAgents?.toolView(record) ?? 'full';
          const dndSections = this.bot.dndService.promptSections(record.sessionKey, epoch, toolView !== 'full');
          sections.push(...dndSections);
          // 开团时本群笔记不走自动注入（见 notesHint），这里只列个目录，玩的时候要用的约定让模型自己去查
          const titles = dndSections.some(s => s.name === 'qqbot:dnd-dm')
            ? this.bot.notesStore?.chatNoteTitles(chatKeyOf(record.scope, record.peerId)) ?? []
            : [];
          if (titles.length > 0) {
            const name = 'qqbot:dnd-chat-notes';
            const text = `本群笔记（开团期间不自动注入，需要时用 qqbot_notes(action="search") 查，进度以【团况】为准）：${titles.join('；')}`;
            add(name, 98, hold(name, text));
          }
        } catch (err) {
          this.state.logger.warn(`im-qqbot: 注入跑团守则失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      add('qqbot:tmp-dir', 95, temporaryFilesPrompt(this.state.config, this.bot.ffmpegPath));
      add('qqbot:media-caption', 93, MEDIA_CAPTION_PROMPT);
      if (this.state.config.speak?.enabled !== false) add('qqbot:voice-routing', 93, VOICE_ROUTING_PROMPT);
      add('qqbot:image-routing', 94, IMAGE_ROUTING_PROMPT);
      add('qqbot:video-intent', 94, VIDEO_INTENT_PROMPT);
      return { ...assembled, sections };
    };

    onHostSystemPromptAssemble(this.state.ctx, assemble);
  }

  /**
   * 会变的内容注册成 runtime-context 快照，而不是 system prompt 的 section：放在 system prompt 里时，
   * 每次扣血、推进回合、别的群收藏表情都让后面整段历史失去缓存。
   * required：宿主关掉可选 runtime context 时也要留着，否则模型既看不到团况，也看不到新表情。
   */
  registerRuntimeContexts(): void {
    injectHostService<SystemPromptLike>(this.state.ctx, 'systemPrompt', (systemPrompt) => {
      systemPrompt.context({
        name: 'qqbot:dnd-state',
        order: DND_STATE_CONTEXT_ORDER,
        required: true,
        interpolate: false,
        text: (context) => dndStateText(
          context.agent,
          (agent) => this.bot.findByAgent(agent),
          this.bot.dndService,
          this.state.logger,
          (agent) => Boolean(this.bot.combatAgents?.isCombatAgent(agent)),
          {
            gate: this.state.dndSnapshotGate,
            intervalTurns: this.state.config.dnd?.snapshotIntervalTurns ?? 4,
          },
        ),
      });
      systemPrompt.context({
        name: 'qqbot:sticker-additions',
        order: STICKER_ADDITIONS_CONTEXT_ORDER,
        required: true,
        interpolate: false,
        text: (context) => {
          if (context.agent !== undefined && this.bot.combatAgents?.isCombatAgent(context.agent)) return '';
          const record = context.agent === undefined ? undefined : this.bot.findByAgent(context.agent);
          const catalog = record === undefined ? undefined : this.state.promptLatch.peek(`${record.sessionKey}|${STICKER_CATALOG_SECTION}`);
          return catalog === undefined ? '' : this.bot.stickerStore?.catalogAdditions(catalog) ?? '';
        },
      });
    });
  }
}
