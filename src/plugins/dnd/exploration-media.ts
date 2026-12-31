import { type Adventure, roomGraph } from '../../dnd/adventure.ts';
import { renderRoomMap } from '../../dnd/book-map.ts';
import type { Campaign } from '../../dnd/campaign.ts';
import { renderHandout } from '../../dnd/handouts.ts';
import { focusLabel, sceneView } from '../../dnd/scene.ts';
import { sharedCampaign } from '../../dnd/split-view.ts';
import { inOpening } from '../../dnd/story.ts';
import { imageOutput, selectPublished } from './tools/handout.ts';

/** Shared by the player command and the DM map tool. No fallback to DM art or an unpublished variant. */
export async function explorationMedia(c: Campaign, adv: Adventure, dir: string, kind: 'room' | 'puzzle' | 'handout', query = '', grid?: boolean, viewer?: string) {
  if (inOpening(c) || c.initiative) return '仅限非战斗探索阶段。';
  const view = kind === 'handout' ? sharedCampaign(c) : sceneView(c, adv, viewer, kind === 'room' ? query : '');
  if (typeof view === 'string') return view;
  const out = imageOutput(dir);
  if (kind === 'room') {
    const path = await renderRoomMap(view, adv, out, grid);
    if (!path) return '当前房间暂无可用的玩家局部图，可用 /dnd map 查看探索图。';
    const room = roomGraph(adv).rooms.find(r => r.id === view.currentRoom);
    const label = focusLabel(view, adv);
    return { path, caption: '📍 ' + (room?.name ?? '房间') + (label ? ' · ' + label : '（区域示意）') + (grid ? ' · 网格只供指认，不代表战斗距离' : '') };
  }
  const entry = selectPublished(view, adv, query, kind === 'puzzle');
  if (!entry) return '没有对应的已出示讲义。用 /dnd handouts 查看已有条目。';
  const path = await renderHandout(adv, entry.h, entry.flags, out, grid);
  return { path, caption: '📜 ' + entry.h.title + ' · 最近一次出示的版本' };
}
