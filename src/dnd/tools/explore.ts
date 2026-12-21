/** 探索：dnd_move（房间移动）、dnd_map（发地图）。 */
import { join } from 'node:path';
import { roomGraph } from '../adventure.ts';
import {
  assertNoPending, fightRooms, inInitiative, isAbsent, isControlledBy, isDmDelegated, isOut, isStationedNpc, moveParty, partyAverageLevel, partyPositions, requireCharacter, roomOf,
} from '../campaign.ts';
import { findRoom,resolveRoom } from '../dungeon.ts';
import { assertCombatExit } from '../battlefield.ts';
import { mapCaption, renderPartyMap, resolveBattleRoom } from '../map-view.ts';
import {
npcAlive,npcCharacter,npcRoom,
npcsIn,
pendingTriggers,roomActiveFlags,shopLine
} from '../story.ts';
import { hookHint } from '../hooks.ts';
import { explorationMedia } from '../exploration-media.ts';
import { sceneHint } from '../scene.ts';
import { afterSceneEvent } from './handout.ts';
import { combatJoinHint } from './combat-setup.ts';
import { npcSceneText, partySizeHint, spawnLine } from './story-lookup.ts';
import { rollIds, str, strList, type ToolKit } from './shared.ts';

export function registerExploreTools(kit: ToolKit): void {
  const { deps, service, manager, recordOf, mutate, sendersOf, register } = kit;

  register(
    'dnd_move',
    'Move to an adjacent room, fast-travel across revealed/cleared rooms, or travel to another known site (in-room movement uses `dnd_position`). '
    + 'Omit `who` for whole active party; pass `who` for split-offs (combatants move on own turn; in combat, `dnd_position move` to door/outside first). '
    + 'Returns player view + DM-only notes (never read DM notes aloud; on revisits narrate current state, not first-entry script). '
    + '`discover_hidden=true` only after finding a secret exit; pass `check_done` (#R ids) if exit check was already rolled via `dnd_check`.',
    {
      room: { type: 'string', description: 'Target room or site id/name.' },
      who: { type: 'array', items: { type: 'string' }, description: 'Movers; omit for whole party.' },
      discover_hidden: { type: 'boolean' },
      check_done: {
        type: 'array',
        items: { type: 'integer' },
        description: 'Already-resolved exit roll ids (#R149 -> 149); omit failed movers from `who`.',
      },
      dm_override: {
        type: 'boolean',
        description: 'Move silent PC via delegation or forced movement; explain in reply.',
      },
    },
    ['room'],
    (args, exec) => {
      let entered: string | undefined;
      const text = mutate(exec, (c, adventure) => {
        assertNoPending(c, '换房间');
        const who = strList(args.who);
        const destination = resolveRoom(roomGraph(adventure), String(args.room ?? ''));
        if (destination !== undefined) {
          const movers = who === undefined
            ? c.characters.filter((ch) => ch.kind !== 'monster' && !isOut(ch) && !isAbsent(ch) && !isStationedNpc(ch))
            : who.map((name) => requireCharacter(c, name));
          if (
            c.initiative !== undefined
            && manager.combatAgents?.isChild?.(recordOf(exec).agent) === true
            && movers.length > 0
            && !movers.some((ch) => inInitiative(c, ch.name))
            && !fightRooms(c).has(destination.id)
          ) {
            throw new Error(
              `当前处于战斗代理接管期：${movers.map((ch) => ch.name).join('、')} 不在先攻表里，非战斗区域的跨房间探索或交涉请留待本场战斗结束交回主 DM 后推进`
              + '（若其赶往当前交战房间增援参战，请直接移动到当前交战房）。',
            );
          }
          for (const ch of movers) assertCombatExit(c, ch, destination.id);
        }
        if (who !== undefined && args.dm_override !== true) {
          const senders = sendersOf(exec);
          const resolvedWho = who.map((n) => c.characters.find((ch) => ch.name === n));
          const firstMover = resolvedWho.find((ch) => ch !== undefined);
          const originRoom = firstMover !== undefined ? roomOf(c, firstMover) : c.currentRoom;
          const originPcs = c.characters.filter((ch) => ch.kind === 'pc' && !isOut(ch) && !isAbsent(ch) && roomOf(c, ch) === originRoom);
          const whoSet = new Set(resolvedWho.filter((ch) => ch !== undefined).map((ch) => ch!.name));
          // 若战斗外 who 包含了出发房间内全部在队 PC（仅排除同房间随行 NPC，并未拆开任何 PC），按整队同行处理，不强求 dm_override
          const movingWholePcGroup = c.initiative === undefined && originPcs.length >= 2 && originPcs.every((pc) => whoSet.has(pc.name));
          if (!movingWholePcGroup) {
            const silent = resolvedWho
              .filter((ch) => ch !== undefined && ch.kind === 'pc' && ch.playerId !== undefined && !isDmDelegated(ch) && !senders.some((s) => isControlledBy(ch, s)))
              .map((ch) => `${ch!.name} 是〈${ch!.delegated?.mode === 'player' ? (ch!.delegated.player ?? ch!.delegated.playerId) : (ch!.player ?? ch!.playerId)}〉的角色`);
            if (silent.length > 0) {
              throw new Error(
                `${silent.join('；')}，他本人这轮还没发话。拆开队伍要带走别人的卡，传 dm_override=true，`
                + '并在回复里写清是委托还是被推/被拖；全队一起走就不要给 who。',
              );
            }
          }
        }
        const checkDone = rollIds(args.check_done);
        const beforeMoveState = JSON.stringify(c);
        const beforeMoveRoom = c.currentRoom;
        const result = moveParty(c, adventure, String(args.room ?? ''), args.discover_hidden === true, who, service.roller, checkDone);
        if (result.travelledFrom !== undefined) {
          service.store.saveCheckpoint(recordOf(exec).sessionKey, `离开「${result.travelledFrom.name}」前`, {
            auto: true,
            state: beforeMoveState,
            room: beforeMoveRoom,
          });
        }
        const lines: string[] = [];
        if (result.checkDone !== undefined) lines.push(`出口检定按 ${result.checkDone.map((id) => `#R${id}`).join(' ')} 的结果算，没有再掷。`);
        if (result.checks.length > 0) {
          lines.push(`出口检定：${result.checks.map((r) => `${r.name} ${r.detail}`).join('；')}`);
          if (result.failText !== undefined) lines.push(`【DM】没过的人留在原地，后果：${result.failText}（伤害用 dnd_apply）`);
          lines.push('【DM】这道检定桌上已经用 dnd_check 投过的话：dnd_undo 撤掉这一步，再带 check_done=[那几骰的编号] 重来，别逐个改 room。');
        }
        if (result.movers.length === 0) {
          lines.push('没有人过去。');
        } else {
          const someStayed = result.checks.some((r) => !r.passed);
          lines.push(`${strList(args.who)?.length || someStayed ? result.movers.join('、') : '队伍'}进入「${result.room.name}」${result.firstVisit ? '（首次）' : ''}`);
          if (result.viaRooms !== undefined && result.viaRooms.length > 0) {
            lines.push(`（已沿清空且无障碍的房间快速穿行：经由 ${result.viaRooms.join(' → ')}）`);
          }
          if (result.leftBehindNpcs !== undefined && result.leftBehindNpcs.length > 0) {
            lines.push(`【DM】以下 NPC 留在各自原房间未随行：${result.leftBehindNpcs.join('、')}（如长期留守或已退队，可用 dnd_character update companion_status="stationed" 或 "retired" 固定标记）。`);
          }
          if (result.travelledFrom !== undefined) {
            lines.push(`【DM】这是离开「${result.travelledFrom.name}」、在地面上赶路到「${result.site.name}」，不是暗道或捷径；按下面的抵达描述叙述。`);
          }
          if (result.firstSiteVisit && result.site.arrival) lines.push(`【抵达「${result.site.name}」，可以念】${result.site.arrival}`);
          if (result.firstSiteVisit && result.site.features) lines.push(`【DM】「${result.site.name}」通用规则：${result.site.features}`);
          if (result.site.status === 'outline') {
            const avgLv = partyAverageLevel(c);
            const activePcCount = c.characters.filter((ch) => ch.kind === 'pc' && !isAbsent(ch)).length;
            const recText = result.site.recommendedLevels !== undefined
              ? `${result.site.recommendedLevels.min}-${result.site.recommendedLevels.max} 级`
              : '未标明';
            const refParts = [
              result.site.sourceRef?.book ? `原书：${result.site.sourceRef.book}` : '',
              result.site.sourceRef?.chapter ? `章节：${result.site.sourceRef.chapter}` : '',
              result.site.sourceRef?.notes ? `备注：${result.site.sourceRef.notes}` : '',
            ].filter(Boolean);
            lines.push(
              `【DM · 未精拆大纲副本（outline）】「${result.site.name}」(${result.site.id}) 当前为大纲占位场景：当前全队均级 ${avgLv}（在场 PC ${activePcCount} 人）vs 推荐等级 ${recText}`
              + `${refParts.length > 0 ? `；${refParts.join('｜')}` : ''}。`
              + `请先用 dnd_lookup(kind="source") 查原书/改编层文档做叙事过渡，停团后在 dnd_prepare(action="save", unpack_targets=["${result.site.id}"]) 登记按需精拆。`,
            );
          }
          lines.push(`【玩家视角，可以描述】${result.view.playerView}`, `【DM 机密，勿念】${result.view.dmNotes}`);
          const activeFlags = roomActiveFlags(c, adventure, result.room.id);
          if (activeFlags.length > 0) {
            lines.push(`【本房已生效状态（务必优先于首次进房剧本）】${activeFlags.join('；')}`);
          }
          // 剧本写着他在这儿，可他已经在别处死了（黑蜘蛛在洞外被打死，神庙的剧本还让他开打）
          const goneHere = adventure.npcs.filter((n) => npcRoom(c, n) === result.room.id && !npcAlive(c, n.id) && npcCharacter(c, n.id) === undefined);
          if (goneHere.length > 0) {
            lines.push(`【DM】本桌已死：${goneHere.map((n) => `${n.name}(${n.id})`).join('、')}。上面剧本里他在场的部分作废，房间按他不在写；他身上的东西已经搜过就不再出现。和账本里的裁定对不上时先问桌上，裁定他活着就 dnd_story npc <id> alive=true。`);
          }
          // 房间文本是首次进门的剧本，不跟踪打完的仗；就在这里提醒，这是重放开场伏击的那一步
          if (!result.firstVisit) lines.push('【DM】这里来过：上面是首次进门的剧本，不跟踪清空的怪、已触发的事件、搜过的东西。现况按团况和敌人名单说，别重放打过的仗。');
          if (result.room.shop !== undefined) lines.push(`【店铺】${shopLine(result.room.shop)}`);
        }
        if (result.spawned.length > 0) {
          lines.push(`【DM 机密】本房间敌人：${result.spawned.map(spawnLine).join('；')}`);
          const scale = partySizeHint(c, adventure);
          if (scale !== undefined) lines.push(scale);
        }
        if (result.movers.length > 0) {
          const npcs = npcsIn(c, adventure, result.room.id);
          if (npcs.length > 0) lines.push(`【DM】这里的 NPC（dnd_lookup npc 看详情）：${npcs.map((n) => `${n.name}(${n.id})：${n.look}`).join('；')}`);
          const pending = pendingTriggers(c, adventure, result.room.id);
          if (pending.length > 0) lines.push(`【DM】这里可能发生（吻合时 dnd_story trigger）：${pending.map((t) => `${t.id}：${t.when}`).join('；')}`);
          // 只在首次进门时提：走回头路每次都提，DM 会学会无视它
          if (result.firstVisit) {
            const scene = [result.site.name, result.room.name, result.view.playerView, result.view.dmNotes, ...npcs.map(npcSceneText), ...pending.map((t) => t.when)];
            const hint = hookHint(c, scene.join('\n'), result.movers);
            if (hint !== undefined) lines.push(hint);
          }
        }
        lines.push(`可见出口：${result.exits.map((e) => `${e.label} → ${e.known ? e.name : '未探索'}(${e.to})${e.locked === true ? '[暂时过不去]' : ''}`).join('；') || '无'}`);
        const positions = partyPositions(c);
        if (result.movers.length && !c.initiative) {
          const hint = sceneHint(c, adventure, false);
          if (hint) lines.push('【DM】' + hint);
          if (adventure.handouts?.some(h => h.room === result.room.id)) entered = result.room.id;
        }
        if (positions.size > 1) {
          lines.push(`队伍现在分开了：${[...positions].map(([room, members]) => `${findRoom(roomGraph(adventure), room)?.name ?? room}：${members.map((ch) => ch.name).join('、')}`).join('｜')}。没来的人看不到这里，别替他们行动。`);
        }
        if (result.story.length > 0) lines.push(`【剧情】${result.story.join('；')}`);
        const joinHint = combatJoinHint(c, result.room.id, result.movers, result.spawned.map((m) => m.name));
        if (joinHint !== undefined) lines.push(joinHint);
        return lines.join('\n');
      });
      return entered ? afterSceneEvent(kit, exec, text, { room: entered }) : text;
    },
  );

  register(
    'dnd_map',
    'Send a map to the group as an image. During a fight (initiative running, positions set) it sends the battle map of '
    + 'the fight\'s room: the room\'s terrain (on the module book\'s art when the room has it) with everyone\'s position, '
    + 'grid coordinates matching dnd_position, hidden monsters left out. If set or terrain confirms that the opening image '
    + 'was sent, do not send it again. Use this tool when players ask for a map. Outside a fight it sends the exploration map: the '
    + 'book\'s player map with unvisited rooms blacked out, or a schematic when the site has none.',
    {
      caption: { type: 'string', description: 'Optional short text sent with the map.' },
      view: { type: 'string', enum: ['auto', 'battle', 'explore', 'room', 'puzzle'], description: 'auto: battle or exploration. room: current high-res player crop. puzzle: last published local handout.' },
      grid: { type: 'boolean', description: 'Optional reference grid for room/puzzle.' },
      room: { type: 'string', description: 'Battle room, or a shared explored room for view=room.' },
      schematic: { type: 'boolean', description: 'Exploration map only: force the box-and-line schematic even when a book map exists.' },
    },
    [],
    async (args, exec) => {
      const record = recordOf(exec);
      const { campaign, adventure } = service.require(record.sessionKey);
      if (args.view === 'room' || args.view === 'puzzle') {
        const media = await explorationMedia(campaign, adventure, service.mapDir, args.view, str(args.room) ?? '', typeof args.grid === 'boolean' ? args.grid : undefined);
        if (typeof media === 'string') return media;
        const caption = str(args.caption) ?? media.caption;
        await deps.sendImage(record, media.path, caption);
        return '已发送玩家视图：' + caption;
      }
      const out = join(service.mapDir, `${record.sessionKey.replace(/[^a-zA-Z0-9_-]+/g, '_')}-${Date.now()}.png`);
      if (args.view === 'explore' && manager.combatAgents?.isChild?.(record.agent)) {
        throw new Error('战斗代理只发送当前房间的战斗图');
      }
      const view = args.view === 'explore' ? 'explore'
        : args.view === 'battle' || campaign.initiative !== undefined ? 'battle' : 'auto';
      const roomArg = str(args.room);
      let targetRoom: string | undefined;
      if (roomArg !== undefined && view === 'battle') {
        targetRoom = resolveRoom(roomGraph(adventure), roomArg)?.id ?? resolveBattleRoom(campaign, adventure, roomArg);
        if (targetRoom === undefined) throw new Error(`dnd_map: 找不到房间「${roomArg}」`);
      }
      const globalEffects = service.globalEffects();
      const map = await renderPartyMap(campaign, adventure, out, view, {
        schematic: args.schematic === true,
        globalEffects,
        ...(targetRoom !== undefined ? { room: targetRoom } : {}),
      })
        .catch((err: unknown) => { throw new Error(`dnd_map: ${err instanceof Error ? err.message : String(err)}`); });
      if (map === undefined) throw new Error('dnd_map: sharp 渲染器不可用。战斗中可用 dnd_position show text_grid=true 获取备用文字图');
      // 地点、轮次、轮到谁画在图的标题条上；图例、能去哪附在图下面（DM 自己的话放最前）
      const caption = [str(args.caption), mapCaption(campaign, adventure, map.kind, globalEffects, map.room)].filter((s) => s !== undefined && s.length > 0).join('\n');
      await deps.sendImage(record, map.path, caption);
      return map.kind === 'battle'
        ? '战斗图已发，图下附了图例（坐标和 dnd_position 一致）。图上和图例里有的别再复述。'
        : '地图已发，图下附了能去的地方。图上和说明里有的别再复述。';
    },
  );
}
