import { type Adventure, mapRects, roomGraph } from '../adventure.ts';
import { pickSiteMap, pointInRoom } from '../book-map.ts';
import { type Campaign, assertNoPending, pushLog } from '../campaign.ts';
import { roomOf } from '../combat-state.ts';
import { findRoom } from '../dungeon.ts';
import { publicScene, sceneHint, sceneRooms } from '../scene.ts';
import { atRoom, partyPositions, privateRooms } from '../split-view.ts';
import { evalCondition, inOpening, setFlag } from '../story.ts';
import { afterSceneEvent, type HandoutEvent } from './handout.ts';
import { str, type ToolKit } from './shared.ts';
import { storyAction } from './story-lookup.ts';

function field(value: unknown, name: string, max = 40): string {
  const text = str(value);
  if (!text || text.length > max || /[\r\n]/.test(text)) throw new Error(name + ' 需要 ' + max + ' 字以内的单行公开文字');
  return text;
}

/** 只按角色本名查位置，不把昵称、玩家 ID 或同名前缀当成在场凭证。 */
function actorView(c: Campaign, args: Record<string, unknown>): Campaign {
  const actor = str(args.actor);
  if (!actor && args.action !== 'record') return c;
  const matches = c.characters.filter(ch => ch.name.toLowerCase() === actor?.toLowerCase());
  // 未建卡的魔宠仍可按原有 remoteFrom 约束，从主队所在处操作已探索机关。
  if (!matches.length && args.action === 'operate') return c;
  const ch = matches[0];
  if (!ch || matches.length !== 1 || ![...partyPositions(c).values()].some(group => group.includes(ch))) {
    throw new Error('actor 需要唯一、在队的真实角色全名');
  }
  const room = roomOf(c, ch)!;
  if (args.action !== 'operate' && args.room !== undefined && str(args.room) !== room) throw new Error('room 必须与 actor 所在房间一致');
  if (!c.revealed.includes(room)) throw new Error('角色所在房间尚未探索');
  return atRoom(c, room);
}

/** One synchronous campaign mutation. A trigger and its observable result must undo together. */
export function updateScene(c: Campaign, adv: Adventure, args: Record<string, unknown>, event: HandoutEvent): string {
  if (c.initiative || inOpening(c)) throw new Error('仅在开场后的非战斗探索阶段使用');
  assertNoPending(c, '操作场景');
  if (args.action === 'share') {
    const id = str(args.room);
    if (!id || !c.revealed.includes(id) || !findRoom(roomGraph(adv), id)) throw new Error('share 需指定已探索的房间 id');
    (c.exploration ??= {}).privateRooms = privateRooms(c).filter(room => room !== id);
    event.room = id;
    event.shared = true;
    return '已确认向全队共享。\n' + publicScene(atRoom(c, id), adv);
  }
  const origin = actorView(c, args);
  const target = str(args.room) ?? origin.currentRoom;
  const room = sceneRooms(origin, adv).find(r => r.id === target);
  if (!room || (target !== origin.currentRoom && args.action !== 'operate')) throw new Error('只能记录角色所在房间；远程操作需明确配置并已探索目标房间');
  const state = c.exploration ??= {};
  const key = room.id;
  if (args.action === 'focus' || args.action === 'mark') {
    const point = room.points?.find(p => p.id === str(args.point));
    const raw = pickSiteMap(origin, adv)?.rooms[key];
    if (!point || !raw || !pointInRoom(point, mapRects(raw))) throw new Error('请选择当前房间玩家图范围内的已登记地标');
    if (args.action === 'focus') {
      if (args.clear === true) delete state.focus;
      else state.focus = { room: key, point: point.id };
    } else {
      const marks = { ...state.markers?.[key], [point.id]: args.clear === true ? '' : field(args.text, 'text', 18) };
      if (args.clear === true) delete marks[point.id];
      state.markers = { ...state.markers, [key]: marks };
    }
  } else if (args.action === 'note') {
    const label = field(args.label, 'label', 20);
    const list = (state.notes?.[key] ?? []).filter(n => n.label !== label);
    if (args.clear !== true) list.push({ label, text: field(args.text, 'text', 80) });
    state.notes = { ...state.notes, [key]: list.slice(-8) };
  } else if (args.action === 'operate' || args.action === 'record') {
    const actor = field(args.actor, 'actor');
    const dm: string[] = [];
    let action: string;
    let feedback: string;
    if (args.action === 'operate') {
      const control = room.mechanism?.actions.find(a => a.id === str(args.control));
      if (!control) throw new Error('未登记的机关动作；用 show 查当前可操作项');
      const outcome = control.outcomes.find(o => !o.requires || evalCondition(c, adv, o.requires));
      if (!outcome) throw new Error('当前不满足该操作条件，未作改动');
      action = control.label;
      feedback = outcome.feedback;
      if (outcome.trigger) {
        dm.push(...storyAction(c, adv, 'trigger', outcome.trigger, {}));
        event.trigger = outcome.trigger;
      }
      for (const id of outcome.clear ?? []) setFlag(c, adv, id, false);
      for (const id of outcome.set ?? []) setFlag(c, adv, id, true);
      event.room = key;
    } else {
      action = field(args.label ?? '尝试', 'label');
      feedback = field(args.text, 'text', 80);
    }
    const trials = state.trials ??= [];
    trials.push({ room: key, actor, action, feedback });
    if (trials.length > 60) trials.shift();
    for (const line of dm) pushLog(c, line);
    pushLog(c, actor + ' · ' + action + ' → ' + feedback);
    const result = privateRooms(c).includes(key) ? '【DM】已记录，分队尚未共享：' + feedback : publicScene(atRoom(c, origin.currentRoom), adv);
    return [result, ...dm.map(line => '【DM】' + line)].join('\n');
  } else throw new Error('未知场景动作');
  return publicScene(atRoom(c, origin.currentRoom), adv);
}

export function registerScene(kit: ToolKit): void {
  kit.register('dnd_scene', 'Exploration: show scene + DM ids; focus landmark; mark pin; note replace label/text; operate one declared control (no duplicate trigger); record experiment without rule effects. share only after confirming the room is public to everyone; may send a map.', {
    action: { type: 'string', enum: ['show', 'focus', 'mark', 'note', 'operate', 'record', 'share'] },
    point: { type: 'string', description: 'Registered current-room point id.' },
    clear: { type: 'boolean', description: 'Remove focus/mark/note.' },
    label: { type: 'string', description: 'Required note topic; optional record action (default 尝试).' },
    text: { type: 'string', description: 'Only explicitly shared visible information.' },
    room: { type: 'string', description: 'Explored room id. Required for share. Must match actor except configured remote operation (PC or familiar).' },
    control: { type: 'string' }, actor: { type: 'string', description: 'Exact active character name selects their room. Required for record/operate; operate also accepts a familiar name.' },
  }, ['action'], (args, exec) => {
    if (args.action === 'show') {
      const { campaign: c, adventure } = kit.service.require(kit.recordOf(exec).sessionKey);
      const view = actorView(c, args);
      const hint = inOpening(view) ? '' : sceneHint(view, adventure);
      return publicScene(view, adventure) + (hint ? '\n【DM】' + hint : '');
    }
    const event: HandoutEvent = {};
    const result = kit.mutate(exec, (c, adv) => updateScene(c, adv, args, event));
    return event.room ? afterSceneEvent(kit, exec, result, event) : result;
  });
}
