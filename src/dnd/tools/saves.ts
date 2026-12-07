/** 存档与进度：dnd_progress、dnd_prepare、dnd_end、dnd_undo。 */
import {
addSummary,crossesTurn,snapshotRolls,summarize
} from '../campaign.ts';
import { applyProgressPatch,isEmptyPatch,parseProgressPatch } from '../progress-patch.ts';
import {
str,
int,
strList,type ToolKit
} from './shared.ts';

export function registerSaveTools(kit: ToolKit): void {
  const { service, recordOf, mutate, register } = kit;

  register(
    'dnd_progress',
    'Save campaign progress without pausing (max 1500 chars merged; player-known facts only, no DCs/DM notes; use instead of `qqbot_notes`). '
    + 'Sections: 【位置】【队伍】【物品与欠账】【任务与线头】【待办】 (handoff also 【刚刚发生】【已定行动】【同行与留守】【未结事项】【下次接续】). '
    + 'Prefer incremental `set`/`append`/`remove`; use `summary` for full rewrite.',
    {
      summary: { type: 'string', description: 'Full rewrite; prefer set/append/remove.' },
      set: {
        type: 'object',
        additionalProperties: { type: 'string' },
        description: 'Section -> new content ("" deletes section).',
      },
      append: {
        type: 'object',
        additionalProperties: { type: 'array', items: { type: 'string' } },
        description: 'Section -> items to add.',
      },
      remove: {
        type: 'object',
        additionalProperties: { type: 'array', items: { type: 'string' } },
        description: 'Section -> substrings of lines to drop.',
      },
    },
    [],
    (args, exec) => {
      const text = str(args.summary);
      const patch = parseProgressPatch(args);
      if (text === undefined && isEmptyPatch(patch)) throw new Error('dnd_progress: 要给 summary（整份）或 set/append/remove（改动）');
      return mutate(exec, (c) => {
        // 先整份再叠改动：同一次调用里两者都给也说得通（重写 + 顺手勾掉一条）
        const base = text ?? c.summaries.at(-1)?.text;
        const result = isEmptyPatch(patch) ? { text: text!, changed: [], missed: [] } : applyProgressPatch(base, patch);
        if (result.text.trim() === '') throw new Error('dnd_progress: 合并后进度为空，没有写入');
        addSummary(c, result.text);
        const notes = [
          result.changed.length > 0 ? `改了：${result.changed.join('、')}` : '',
          result.missed.length > 0 ? `没找到要删的：${result.missed.join('；')}` : '',
        ].filter(Boolean);
        return `已写进团档，下次开团的「上次进度」用这一条。${notes.length > 0 ? `\n${notes.join('\n')}` : ''}`;
      });
    },
  );

  register(
    'dnd_prepare',
    'Private DM narrative prep / director notes for upcoming scenes (active or paused; never send to players or recap past events). '
    + 'Focus on PC spotlight & personal hooks, evolving situations/consequences from prior play, location-independent floating clues/main-plot bridges, and strong start/pacing/module adjustments (leave room DCs/statblocks/loot tables to on-demand `dnd_lookup`). '
    + '`show` (`brief=true` omits full logs, surfaces adaptation/factions/outline warnings); `save` stores private plan (max 2000 chars) + optional `unpack_targets`/`adaptation_notes` (mirrored to `prep-queue.json`); `clear` deletes it.',
    {
      action: { type: 'string', enum: ['show', 'save', 'clear'] },
      brief: { type: 'boolean', description: 'show: compact view without full logs.' },
      plan: { type: 'string', description: 'save: private forward-looking director notes (hooks, situations, floating clues, opening/pacing; max 2000 chars).' },
      unpack_targets: { type: 'array', items: { type: 'string' }, description: 'save: optional outline site ids queued for on-demand unpacking.' },
      adaptation_notes: { type: 'string', description: 'save: optional adaptation or encounter-tuning memo mirrored to prep-queue.json.' },
    },
    ['action'],
    (args, exec) => {
      const key = recordOf(exec).sessionKey;
      if (args.action === 'show') return service.preparationContext(key, { brief: args.brief === true });
      if (args.action === 'clear') {
        service.savePreparation(key, '');
        return '已清除 DM 备团计划，团况未变。';
      }
      if (args.action !== 'save' || str(args.plan) === undefined) throw new Error('dnd_prepare save 要给非空 plan');
      const unpackTargets = strList(args.unpack_targets);
      const adaptationNotes = str(args.adaptation_notes);
      const saved = service.savePreparation(key, str(args.plan)!, {
        ...(unpackTargets !== undefined ? { unpackTargets } : {}),
        ...(adaptationNotes !== undefined ? { adaptationNotes } : {}),
      });
      const base = '已保存 DM 私有备团计划；它尚未发生，下次开团会核对团况后供参考，不向玩家转发。';
      if (saved.unpackCount === 0 && !saved.hasAdaptationNotes) return base;
      const countDesc = saved.unpackCount > 0 && saved.hasAdaptationNotes
        ? `${saved.unpackCount} 处待精拆与 1 条改编备忘`
        : saved.unpackCount > 0
          ? `${saved.unpackCount} 处待精拆`
          : '1 条改编备忘';
      const mirrorNote = saved.mirroredQueue ? '（已同步镜像写入 prep-queue.json）' : '';
      const hintCount = saved.unpackCount > 0 ? saved.unpackCount : 1;
      return `${base}\n已登记 ${countDesc}${mirrorNote}。请在给群里的停团确认回复末尾附 1 句脱敏宿主轻提示（例如：「📌 宿主提醒：下场前有 ${hintCount} 处待精拆/改编备忘已落盘」），严禁点名任何未揭示地名、NPC、时钟、势力或剧透剧情。`;
    },
  );

  register(
    'dnd_end',
    'Pause session (same as `/dnd end`, preserving combat/positions/pending). Optional `summary` (max 1500 chars, player-known handoff only; oversized rejects). Also supplements handoff while paused.',
    { summary: { type: 'string', description: 'Optional complete player-known handoff (<=1500 chars).' } },
    [],
    (args, exec) => {
      const record = recordOf(exec);
      const text = str(args.summary);
      if (args.summary !== undefined && text === undefined) throw new Error('dnd_end: summary 不能为空');
      let stopped: ReturnType<typeof service.stop>;
      let wasActive: boolean;
      let isChild: boolean;
      if (typeof kit.manager.commitToolDndEnd === 'function') {
        const committed = kit.manager.commitToolDndEnd(record, {
          ...(text !== undefined ? { summary: text } : {}),
        });
        stopped = committed.stopped;
        wasActive = committed.wasActive;
        isChild = committed.isChild;
      } else {
        wasActive = service.active(record.sessionKey) !== undefined;
        isChild = kit.manager.combatAgents?.isChild(record.agent) === true;
        stopped = service.stop(record.sessionKey, text);
      }
      if (stopped === undefined) return '现在没有进行中的团。';
      if (isChild) {
        return '已暂停并保存进度、停团交接与当前战斗状态。你只需要在本条回复中简短确认已暂停（勿推进战斗或剧情，勿发 DM 私有资料）；随后系统会自动交回主 DM 整理交接与下场备团。';
      }
      if (!wasActive) {
        return '已补充停团交接，团仍处于暂停状态（战斗状态保留）。请确认已用 dnd_prepare(action="show") -> dnd_prepare(action="save") 保存下场私有备团计划，别把 DM 私有资料发到群里。';
      }
      return '已暂停并保存进度与停团交接（战斗状态保留）。现在不要直接复读停团套话：请立刻调用 dnd_prepare(action="show") 梳理未结线头、PC 个人钩子、时钟与候选去向（仅在需要理顺主线衔接或跨房间联动时用 dnd_lookup 查证，不必预抄房间数值），并用 dnd_prepare(action="save", plan=...) 保存私有导演笔记（角色聚光灯/因果情境/浮动线索池/开场与节奏）；保存后再向群里回复一句简短、不剧透的停团确认（下次 /dnd start 继续；严禁把 DM 私有资料或未来计划发到群里）。';
    },
  );

  register(
    'dnd_undo',
    'Manage named checkpoints and revert game state (active or paused; never fake rollbacks). list: show checkpoints & steps. checkpoint: save named milestone. undo: revert by `checkpoint`, `roll` (#R id, preferred in combat), or `steps`. Missed reaction on current pending roll uses `dnd_apply ask_reactions`.',
    {
      action: { type: 'string', enum: ['list', 'undo', 'checkpoint'] },
      name: { type: 'string', description: 'checkpoint: milestone name.' },
      checkpoint: { type: 'string', description: 'undo: checkpoint id/name.' },
      roll: { type: 'string', description: 'undo: roll id (e.g. "R12"); reverts to before it.' },
      steps: { type: 'integer', description: 'undo: change count to revert.' },
      confirm: { type: 'boolean', description: 'undo(roll): required if crossing turn/join/subsequent rolls.' },
    },
    ['action'],
    (args, exec) => {
      const key = recordOf(exec).sessionKey;
      const found = service.active(key) ?? service.saved(key);
      if (found === undefined) throw new Error('这个群还没有团档（或模组文件丢失）。让玩家发送 /dnd start 开团');
      if (args.action === 'checkpoint') {
        const name = str(args.name);
        if (name === undefined) throw new Error('dnd_undo checkpoint 要给非空 name，如 name="谈判前"');
        const cp = service.store.saveCheckpoint(key, name);
        return `已保存检查点 ${cp.id}「${cp.name}」（房间：${cp.room}）。需要整段回退时直接调用 dnd_undo action=undo checkpoint=${cp.id}。`;
      }
      if (args.action === 'undo') {
        const cpArg = str(args.checkpoint);
        if (cpArg !== undefined) {
          const { checkpoint, restored } = service.store.restoreCheckpoint(key, cpArg);
          service.forceNextSnapshot?.(key);
          const pausedNote = restored.active ? '' : '（团当前仍处于暂停状态）';
          return `已回退到检查点 ${checkpoint.id}「${checkpoint.name}」${pausedNote}（回退前的状态已压入撤销栈，误回退可再 undo steps=1 恢复）。\n\n现在的团况：\n${summarize(restored, found.adventure)}`;
        }
        let steps = int(args.steps) ?? 1;
        const rollArg = str(args.roll);
        if (rollArg !== undefined) {
          const n = Number(/\d+/.exec(rollArg)?.[0] ?? NaN);
          const list = service.store.snapshots(key);
          const at = Number.isFinite(n) ? list.findIndex((s) => snapshotRolls(s.label).includes(n)) : -1;
          if (at < 0) {
            throw new Error(`撤销记录里找不到 #R${Number.isFinite(n) ? n : rollArg}：没有后果的检定不留记录（不用撤，按对的结果重新判），太早的已经被挤掉了。用 action=list 看能撤到哪，或用 checkpoint 回退里程碑。`);
          }
          steps = list.length - at;
          // 存档只能整份往回退：这一骰之后的改动会一起退掉。越过回合推进、队友入战或后续检定时先让 DM 看清楚再确认
          if (list.slice(at + 1).some((s) => crossesTurn(s.label)) && args.confirm !== true) {
            const span = list.slice(at).reverse().map((s, i) => `${i + 1}. ${s.label}`).join('\n');
            return `撤回 #R${n} 要连带退掉这 ${steps} 步，中间推进过回合、有人入战/换房间或已结过后续检定：\n${span}\n确认整段都退，就再调一次 dnd_undo action=undo roll=R${n} confirm=true；只想改局部状态就别整段撤，用 dnd_apply 或 dnd_resource restore 修。`;
          }
        }
        const undone = service.store.undo(key, steps);
        service.forceNextSnapshot?.(key);
        const preSteps: string[] = [];
        if (rollArg !== undefined) {
          const remain = service.store.snapshots(key);
          for (let i = remain.length - 1; i >= 0 && preSteps.length < 3; i--) {
            const label = remain[i]!.label;
            if (crossesTurn(label) || snapshotRolls(label).length > 0) break;
            if (/^dnd_(position\s+action=move|resource\s+action=use)\b/.test(label)) preSteps.push(label);
            else break;
          }
        }
        const preHint = preSteps.length > 0
          ? `\n\n【前置步骤提醒】紧邻该骰之前的同回合前置操作尚未回退（新→旧）：\n${preSteps.map((l) => `- ${l}`).join('\n')}\n若它们属于刚才那次被撤行动的前置走位/扣资源，请顺手调 dnd_undo action=undo steps=${preSteps.length} 一并退回。`
          : '';
        const latest = service.active(key) ?? service.saved(key);
        if (latest === undefined) throw new Error('撤销后读取团档失败');
        const pausedNote = latest.campaign.active ? '' : '（团当前仍处于暂停状态）';
        return `已撤销 ${undone.length} 步${pausedNote}：\n${undone.map((l, i) => `${i + 1}. ${l}`).join('\n')}${preHint}\n\n现在的团况：\n${summarize(latest.campaign, latest.adventure)}`;
      }
      const checkpoints = service.store.checkpoints(key).slice(-10).reverse();
      const list = service.store.snapshots(key).slice(-15).reverse();
      if (checkpoints.length === 0 && list.length === 0) return '没有可以撤销的改动或检查点。';
      const sections: string[] = [];
      if (checkpoints.length > 0) {
        sections.push(
          `已保存的检查点（新→旧，undo checkpoint=cp-N 一步回退）：\n${checkpoints.map((cp) => `- ${cp.id}「${cp.name}」${cp.auto === true ? '[自动]' : '[手动]'}（房间 ${cp.room}）`).join('\n')}`,
        );
      }
      if (list.length > 0) {
        sections.push(
          `最近的细粒度改动（新→旧，undo steps=N 撤销前 N 条）：\n${list.map((s, i) => `${i + 1}. ${s.label}`).join('\n')}`,
        );
      }
      return sections.join('\n\n');
    },
  );
}
