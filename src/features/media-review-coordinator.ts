import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { DshAgent } from '../session/types.ts';
import type { OutboundHandlers } from '../transport/outbound.ts';
import type { OperationEvidence } from '../notes/operation-recall.ts';
import { QQBOT_MESSAGE_SOURCE } from '../shared/message-source.ts';
import { writeJsonAtomic } from '../shared/atomic-fs.ts';
import { qqbotMediaReviewDir } from '../shared/paths.ts';
import { combineVideo, firstGap, missingMedia, progressOf, videoHint } from './video-coverage.ts';

interface Evidence { operations: string[]; results: OperationEvidence[] }
export class MediaReviewCoordinator {
  private readonly failedAudits = new Map<string, unknown>();
  retainedAudit(sessionId: string): unknown { return this.failedAudits.get(sessionId); }
  constructor(private readonly outbound: OutboundHandlers,
    private readonly warn: (message: string) => void,
    private readonly auditRoot = qqbotMediaReviewDir()) {}

  arm(agent: DshAgent, operations: readonly string[]): void {
    if (!operations.some(op => op.startsWith('media.'))) return;
    const id = agent.session.id;
    const existing = this.outbound.getMediaReviewState(id);
    if (existing) {
      const prior = existing.evidence as Evidence;
      if (operations.includes('media.video.full') && !prior.operations.includes('media.video.full')) {
        this.outbound.updateMediaReviewEvidence(id, { ...prior, operations: [...new Set([...prior.operations, ...operations])] });
      }
      return;
    }
    try {
      this.outbound.armMediaReview(id, { evidence: { operations: [...operations], results: [] } satisfies Evidence,
        fallbackText: '这轮媒体回复未完成核验，暂未发送原稿；需要重新确认解析结果。' });
    } catch {
      this.warn('im-qqbot: media input arrived after output began; pre-send buffering unavailable for this turn');
    }
  }

  observe(agent: DshAgent, result: OperationEvidence): string | undefined {
    const id = agent.session.id;
    const state = this.outbound.getMediaReviewState(id);
    if (!state) return;
    const evidence = state.evidence as Evidence;
    // Keep only merged intervals per source, never URLs, local paths, or tool text.
    const previous = evidence.results.find(item => item.video && item.video.key === result.video?.key);
    const video = result.video && combineVideo(previous?.video, result.video);
    const entry = { ...result, query: '' };
    if (video) {
      entry.video = video;
      entry.incomplete = !!firstGap(video, video.usable);
    }
    // Revisiting the same source should not change which gap is first in a multi-part request.
    const retained = evidence.results.filter(item => item.video || item.operations[0] !== result.operations[0]);
    const results = previous ? retained.map(item => item === previous ? entry : item) : [...retained.slice(-15), entry];
    this.outbound.updateMediaReviewEvidence(id, { operations: evidence.operations, results } satisfies Evidence);
    return video && videoHint(video, evidence.operations.includes('media.video.full'), evidence.operations.includes('media.video.excerpt'));
  }

  async stopping(agent: DshAgent, signal: AbortSignal): Promise<void> {
    const decision = await this.outbound.reviewMediaReply(agent.session.id, async state => {
      const evidence = state.evidence as Evidence;
      const full = evidence.operations.includes('media.video.full');
      const videos = evidence.results.flatMap(item => item.video ? [item.video] : []);
      const missing = videos.find(item => firstGap(item));
      const degraded = videos.find(item => missingMedia(item));
      const clientOnly = videos.some(item => item.available.length && firstGap(item, item.usable));
      const failed = evidence.results.some(item => item.videoFailed);
      const draft = state.drafts.at(-1) ?? '';
      const explicitLimit = /(?:没|未|没有|尚未|不能|无法|并未)[^。！？\n]{0,18}(?:看完|听完|完整|覆盖|确认|解析)|仅(?:看|读|分析|处理)|只(?:看|读|分析|处理)|部分(?:片段|画面|内容)/u.test(draft);
      const claimsComplete = !explicitLimit && /(?:已经|已|都|全部|完整地?)?(?:看完|听完|完整观看|完整读完|完整听过)/u.test(draft);
      const unsupportedVideoClaim = evidence.operations.includes('media.video.inspect') && (!videos.length || !!degraded || failed) && claimsComplete;
      if (full && (missing || degraded || failed || !videos.length)) {
        const target = missing ?? degraded;
        const progress = progressOf(videos);
        const gap = target && (firstGap(target) ?? missingMedia(target));
        const hint = target ? videoHint(target, true) : '尚无视频区间记录。请用原视频从 start_seconds=0 开始读取。';
        const stalled = state.videoProgress !== undefined && progress <= state.videoProgress;
        if (failed || stalled) {
          if (explicitLimit && !claimsComplete) return { action: 'approve' };
          return { action: 'replace', text: (failed ? '视频读取失败' : '视频读取未能继续')
            + (gap ? '，尚未确认 ' + gap[0] + '–' + gap[1] + ' 秒的完整内容。' : '，尚未确认整段视频的内容。') };
        }
        return { action: 'correct', videoProgress: progress,
          instruction: '[全片观看未完成] 用户要求看完；回复简短不改变范围。' + hint
            + (videos.length > 1 && target ? ' 对应原片时长 ' + target.duration + ' 秒，勿合并不同视频。' : '')
            + (gap && !missing ? ' 如可补读，请针对该区间补读；若只能抽帧或缺少音轨，说明限制。' : '')
            + ' 按需附件须实际读取画面和原声。逐段读到片尾并补齐缺口，再按用户要求回答；确有失败或无进展就如实说明，勿反复重试。' };
      }
      // Native reads are private to the model adapter. A prepared file alone never clears the first full-watch check.
      if (clientOnly && (full || claimsComplete) && !missing && !degraded) {
        const progress = progressOf(videos);
        if (state.videoProgress === undefined || state.videoProgress < progress) {
          return { action: 'correct', videoProgress: progress,
            instruction: '[按需附件核对] 原片区间已备齐，但这不是已观看的证据。'
              + (full ? '请核对实际读取过的时间段，用随附读取器补看遗漏的画面和原声（有声时），无需重复拉取已读内容。'
                : '是否继续看由你判断，只按实际读取范围回应。')
              + ' 已核对完整就按原要求作答，不必汇报进度；读取受限则说明具体缺口，不可凭附件可用就声称看完。' };
        }
      }
      // A valid excerpt suffices for a casual reaction. Only a false completeness claim needs correcting.
      const incomplete = evidence.results.filter(result => !result.video && result.incomplete);
      if (explicitLimit || (!incomplete.length && !unsupportedVideoClaim)) return { action: 'approve' };
      if (state.correctionRequested) {
        if (claimsComplete) return { action: 'replace', text: '本次媒体解析尚有未确认部分，不能据此称已完整看过或听过。' };
        return { action: 'approve' }; // bounded consistency check, not semantic certification
      }
      return { action: 'correct', instruction: '[媒体回复发送前核对]\n原稿尚未发送。根据本轮工具实际结果检查并重新输出最终答复：\n'
        + incomplete.flatMap(result => result.facts).join('；')
        + (degraded ? videoHint(degraded, false, evidence.operations.includes('media.video.excerpt')) : '')
        + '\n不要把未解析的画面、未听到的音轨或未覆盖片段当作已读事实；历史笔记仅供参考。随手分享时根据内容自行判断是否续看，按实际所见回答。' };
    }, 1500, signal);
    if (decision?.action === 'correct' && !signal.aborted) {
      if (!agent.steer) {
        this.warn('im-qqbot: media correction unavailable; keeping buffered fallback');
        return;
      }
      agent.steer(createUserMessage({ content: [{ type: 'text', text: decision.instruction }], source: QQBOT_MESSAGE_SOURCE }));
    }
  }

  ended(sessionId: string): void {
    const state = this.outbound.getMediaReviewState(sessionId);
    if (!state) return;
    try {
      const name = createHash('sha256').update(sessionId).digest('hex');
      const path = join(this.auditRoot, `${name}.json`);
      writeJsonAtomic(path, {
        ...state,
        at: new Date().toISOString(),
        note: 'Buffered drafts are not evidence of QQ delivery; only transport delivery events confirm it.',
      }, { mode: 0o600 });
      writeJsonAtomic(join(this.auditRoot, `${name}-${Date.now()}-${randomUUID()}.json`), {
        ...state,
        at: new Date().toISOString(),
        deliveryConfirmed: false,
      }, { mode: 0o600 });
      this.outbound.clearMediaReview(sessionId);
      this.failedAudits.delete(sessionId);
    } catch {
      this.failedAudits.set(sessionId, state);
      while (this.failedAudits.size > 32) this.failedAudits.delete(this.failedAudits.keys().next().value!);
      this.warn('im-qqbot: media review audit failed; original draft retained in bounded diagnostic memory');
      try { this.outbound.clearMediaReview(sessionId); } catch { /* active auto-steer boundary: retain active gate */ }
    }
  }
}
