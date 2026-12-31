import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Adventure } from '../../../dnd/adventure.ts';
import { type Campaign, partyPositions } from '../../../dnd/campaign.ts';
import { type Handout, renderHandout } from '../../../dnd/handouts.ts';
import { inOpening } from '../../../dnd/story.ts';
import { sceneRooms } from '../../../dnd/scene.ts';
import { sharedCampaign } from '../../../dnd/split-view.ts';
import { queueBoard } from './scene-events.ts';
import { type ToolKit, type Exec, str } from './shared.ts';
import * as param from './parameters.ts';

export interface HandoutEvent { room?: string; trigger?: string; npc?: string; shared?: boolean }

function matches(h: Handout, event: HandoutEvent): boolean {
  return (h.room !== undefined && h.room === event.room) || (h.trigger !== undefined && h.trigger === event.trigger)
    || (h.npc !== undefined && h.npc === event.npc);
}

export function handoutHint(adv: Adventure, event: HandoutEvent): string {
  const ids = adv.handouts?.filter(h => matches(h, event)).map(h => h.id + '（' + h.title + '）');
  return ids?.length ? '【DM】关联玩家讲义：' + ids.join('、') + '。仅在玩家已看到对应内容时用 dnd_handout 出示。' : '';
}

function variant(h: Handout, c: Campaign): string | undefined {
  return h.variants?.find(v => c.flags.includes(v.flag))?.flag;
}

function eligible(h: Handout, c: Campaign): boolean {
  if (h.room) return !inOpening(c) && sharedCampaign(c).revealed.includes(h.room);
  if (h.trigger) return c.firedTriggers.includes(h.trigger);
  if (h.npc) return c.npcs[h.npc]?.met === true || c.characters.some(ch => ch.npcId === h.npc && ch.kind === 'npc');
  return true;
}

/** 图片仅在成功投递后成为玩家可复看的讲义。重复查看不能随 DM 后台 flag 偷看新图。 */
export function published(c: Campaign, adv: Adventure) {
  return (c.shownHandouts ?? []).flatMap(entry => {
    const h = adv.handouts?.find(x => x.id === entry.id);
    if (!h || (entry.variant && !h.variants?.some(v => v.flag === entry.variant))) return [];
    return [{ h, flags: entry.variant ? [entry.variant] : [] }];
  });
}

export function selectPublished(c: Campaign, adv: Adventure, query: string, puzzle = false) {
  const list = published(c, adv);
  if (puzzle) {
    const rooms = sceneRooms(c, adv);
    return list.slice().reverse().find(({ h }) => rooms.some(room => room.id === h.room));
  }
  if (/^[1-9]\d*$/.test(query)) return list[Number(query) - 1];
  return list.find(({ h }) => h.id === query || h.title === query);
}

export function imageOutput(dir: string): string { return join(dir, randomUUID() + '.png'); }

// 并发的相同自动出示只占一个发送名额。手动重发不受上次成功记录限制。
const sending = new Set<string>();
async function deliver(kit: ToolKit, exec: Exec, id: string, automatic: boolean, grid?: boolean): Promise<string> {
  const record = kit.recordOf(exec);
  const key = record.sessionKey;
  const { campaign: c, adventure: adv } = kit.service.require(key);
  const h = adv.handouts?.find(item => item.id === id);
  if (!h || !eligible(h, c)) throw new Error('未登记或尚未解锁的讲义');
  const flag = variant(h, c);
  const token = JSON.stringify([key, c.createdAt, id]);
  if (automatic && c.shownHandouts?.some(e => e.id === id && e.variant === flag)) return '讲义已出示：' + h.title;
  if (sending.has(token)) return '该讲义正在发送，请勿重复发。';
  exec.handoutAttempted = true;
  sending.add(token);
  try {
    const path = await renderHandout(adv, h, c.flags, imageOutput(kit.service.mapDir), grid);
    const live = kit.service.require(key).campaign;
    if (live.createdAt !== c.createdAt || live.adventureId !== c.adventureId || !eligible(h, live) || variant(h, live) !== flag
      || (automatic && (live.currentRoom !== c.currentRoom || live.initiative || partyPositions(live).size > 1))) {
      throw new Error('团档或讲义状态已经变化，取消发送');
    }
    await kit.deps.sendImage(record, path, '📜 ' + h.title);
    kit.service.store.update(key, state => {
      if (state.createdAt !== c.createdAt || state.adventureId !== c.adventureId || !eligible(h, state)) return;
      const shown = state.shownHandouts ??= [];
      const index = shown.findIndex(e => e.id === id);
      const entry = { id, variant: flag };
      if (index < 0) shown.push(entry);
      else shown[index] = entry;
    }, '讲义已送达', { recordHistory: false });
    return '已出示玩家讲义：' + h.title + '。不用复述图中全部信息。';
  } finally {
    sending.delete(token);
  }
}

/** 只能在同步事务成功之后调用；媒体失败不撤销移动、机关或掷骰。 */
export async function afterSceneEvent(kit: ToolKit, exec: Exec, result: string, event: HandoutEvent): Promise<string> {
  const record = kit.recordOf(exec);
  const { adventure, campaign } = kit.service.require(record.sessionKey);
  if (campaign.initiative || inOpening(campaign)) return result;
  if (event.shared && event.room) {
    queueBoard(campaign, adventure, exec, event.room, true);
    return result;
  }
  if (partyPositions(campaign).size > 1) {
    const prompt = handoutHint(adventure, event);
    return prompt ? result + '\n' + prompt + ' 分队时不自动发群。' : result;
  }
  const lines = [result];
  for (const h of adventure.handouts ?? []) {
    if (!matches(h, event)) continue;
    if (!h.auto || !eligible(h, campaign)) {
      lines.push('【DM】关联讲义 ' + h.id + '（' + h.title + '），确认可见后 dnd_handout 出示。');
      continue;
    }
    try {
      lines.push(await deliver(kit, exec, h.id, true));
    } catch (error) {
      lines.push('【DM】行动已结算，勿重跑；讲义 ' + h.id + ' 未确认送达，核对后可用 dnd_handout 单独补发：' + String(error));
    }
  }
  return lines.join('\n');
}

export function registerHandout(kit: ToolKit): void {
  kit.register('dnd_handout', 'List eligible player handouts or show one registered id to this party. No paths. Do not send again after auto delivery.', {
    action: param.choice(['list', 'show']), id: param.text(), grid: param.flag(),
  }, ['action'], (args, exec) => {
    const { campaign: c, adventure } = kit.service.require(kit.recordOf(exec).sessionKey);
    if (args.action === 'list') return adventure.handouts?.filter(h => eligible(h, c)).map(h =>
      h.id + '：' + h.title + (c.shownHandouts?.some(e => e.id === h.id) ? '（已出示）' : '')).join('\n') || '暂无可用讲义。';
    const id = str(args.id);
    if (!id || args.action !== 'show') throw new Error('用 show + id 出示已登记的讲义');
    return deliver(kit, exec, id, false, typeof args.grid === 'boolean' ? args.grid : undefined);
  });
}
