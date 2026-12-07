/** 战斗：dnd_initiative（先攻）、dnd_position（站位与场地图）。 */
import { roomGraph } from '../adventure.ts';
import {
type PendingSpell,
addRoundAlert,assertCanAct,assertDeclaredByOwner,assertNoPending,
assertCanEndTurn,clearReadiedAction,effectiveControllerId,endInitiative,findCharacter,gotoTurn,fightRooms,
inInitiative,is5r,isOut,joinInitiative,leaveInitiative,isDelegated,isDmDelegated,nextTurn,pauseInitiative,pushLog,removeRoundAlert,
resolveFightRoom,resumeInitiative,rulesetOf,setReadiedAction,skipSurprised,spawnEncounter,spawnMonsters,requireCharacter,
requireInitiative,startInitiative,spendReaction,useResource
} from '../campaign.ts';
import { combatSurroundingContext, fireTrigger } from '../story.ts';
import { combatParticipantCard } from '../combat-context.ts';
import { assertTurnActionAllowed, ensureTurnState, hasCondition, recordTurnSpellCast } from '../conditions.ts';
import { settleOngoingSaves } from '../save-effect.ts';
import { findRoom,resolveRoom } from '../dungeon.ts';
import { effectiveSpanOf } from '../size.ts';
import {
type AreaRequest,
type MoveRequest,
areaReport,battleGridLines,
battleLines,
cellOf,
clearBattleMap,
dismountOnGrid,
distancesFrom,
hiddenFromPlayers,
mapOf,
mountOnGrid,
removeBattleZone,
removePosition,
setBattleMap,
setPositions,unplaced,upsertBattleZone
} from '../battlefield.ts';
import { beginMovement } from '../movement.ts';
import { eligibleSpellReactors, holdNotice, hostileSpellcasterHints } from '../pending-attack.ts';
import { terrainLine } from '../terrain.ts';
import { type BattleZoneInput, formatZoneSummary, inferSpellSaveDc, type ZoneTrigger } from '../zones.ts';
import {
SECRET_NOTE,
parseFormationInput,
parsePlacements,
str,
int,
strList,
initiativeBonusArg,fightRoom,
battlemapHint,
positionNote,
orderLine,combatTurnPrompt,combatLedgerSuffix,type Exec,type ToolKit
} from './shared.ts';

export function registerCombatTools(kit: ToolKit): void {
  const { deps, service, recordOf, mutate, rollId, sendersOf, memberId, register } = kit;

  register(
    'dnd_initiative',
    'Combat initiative. start: roll room/participants (`surprised` skips R1 & blocks reactions; fixed total uses sheet `init_bonus`, temp dice go in `bonus={name:"1d8"}`, never double-add). '
    + 'next: end current turn (PC turn needs `declared_by`). join/leave: add latecomers or remove fleeing/off-battle combatants without ending combat. '
    + 'reinforce: pull guards from `from_room` (auto-spawns unvisited encounter) or fire `trigger` into fight room and join. '
    + 'alert: manage DM-only round reminders. pause/resume: suspend combat for parley without losing state. '
    + 'ready: record/clear Ready Action (expires next turn start). goto/end/status: move pointer, exit combat, show order.',
    {
      action: { type: 'string', enum: ['start', 'join', 'leave', 'reinforce', 'alert', 'pause', 'resume', 'ready', 'next', 'goto', 'end', 'status'] },
      participants: { type: 'array', items: { type: 'string' }, description: 'start/reinforce optional; join required; leave optional (or use `name`).' },
      room: { type: 'string', description: 'start/reinforce: fight room id (default party/fight room).' },
      from_room: { type: 'string', description: 'reinforce/alert: source room id/name.' },
      trigger: { type: 'string', description: 'reinforce: module trigger id; ready: trigger condition.' },
      ready_action: { type: 'string', description: 'ready: readied action.' },
      clear_ready: { type: 'boolean', description: 'ready: clear readied action for `name`.' },
      reason: { type: 'string', description: 'pause: short parley/standoff reason.' },
      alerts: {
        type: 'array',
        description: 'start: preset DM-only round alerts.',
        items: {
          type: 'object',
          properties: {
            at_round: { type: 'integer', minimum: 1 },
            text: { type: 'string' },
            from_room: { type: 'string' },
          },
          required: ['at_round', 'text'],
          additionalProperties: false,
        },
      },
      at_round: { type: 'integer', minimum: 1, description: 'alert: trigger round.' },
      text: { type: 'string', description: 'alert: DM reminder text.' },
      remove_alert_id: { type: 'integer', minimum: 1, description: 'alert: delete by id.' },
      bonus: {
        type: 'object',
        additionalProperties: { type: 'string' },
        description: 'start/join: extra initiative dice/mods `{name: expr}`, e.g. {"奇塔露":"1d8"}.',
      },
      surprised: { type: 'array', items: { type: 'string' }, description: 'start: surprised participants (R1 skipped).' },
      rehearsal: {
        type: 'boolean',
        description: 'start: dream/sparring rehearsal; snapshots HP/resources/map/state and auto-restores on end.',
      },
      rehearsal_hp: {
        type: 'object',
        additionalProperties: { type: 'integer' },
        description: 'start/join (rehearsal): temp starting HP `{name: hp}`.',
      },
      temporary_monsters: {
        type: 'array',
        items: { type: 'string' },
        description: 'start/join (rehearsal): temp monster names removed on end.',
      },
      keep_changes: {
        type: 'boolean',
        description: 'end (rehearsal): keep changes instead of restoring snapshot (default false).',
      },
      name: { type: 'string', description: 'goto/ready/leave: creature name.' },
      round: { type: 'integer', description: 'goto: round number.' },
      declared_by: { type: 'string', description: 'next (PC turn): player #U id (e.g. "U3").' },
      dm_override: { type: 'boolean', description: 'next: skip absent player turn; explain in reply.' },
    },
    ['action'],
    (args, exec) => mutate(exec, (c, adventure) => {
      const action = String(args.action);
      // 指针落到 PC 时，本轮回复发完后给他发「结束回合」按钮
      const turnChanged = (): void => {
        if (deps.onTurnChange !== undefined) deps.onTurnChange(recordOf(exec));
      };
      if (action === 'start') {
        assertNoPending(c, '开战');
        if (c.initiative !== undefined) throw new Error('已经在战斗中了，用 next 推进或 end 结束');
        const roomArg = str(args.room);
        const room = roomArg === undefined ? undefined : resolveRoom(roomGraph(adventure), roomArg)?.id;
        if (roomArg !== undefined && room === undefined) throw new Error(`没有这个房间: ${roomArg}`);
        const surprised = strList(args.surprised) ?? [];
        const rehearsalHp: Record<string, number> = {};
        if (args.rehearsal_hp !== null && typeof args.rehearsal_hp === 'object' && !Array.isArray(args.rehearsal_hp)) {
          for (const [k, v] of Object.entries(args.rehearsal_hp as Record<string, unknown>)) {
            const hp = int(v);
            if (k.trim() && hp !== undefined && hp > 0) rehearsalHp[k.trim()] = hp;
          }
        }
        const tempMonsters = strList(args.temporary_monsters);
        const startAlerts: Array<{ atRound: number; text: string; fromRoom?: string }> = [];
        if (Array.isArray(args.alerts)) {
          for (const raw of args.alerts) {
            if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
            const o = raw as Record<string, unknown>;
            const atRound = int(o.at_round ?? o.atRound);
            const text = str(o.text);
            const fromRoomRaw = str(o.from_room ?? o.fromRoom);
            const fromRoom = fromRoomRaw === undefined ? undefined : (resolveRoom(roomGraph(adventure), fromRoomRaw)?.id ?? fromRoomRaw);
            if (atRound !== undefined && atRound >= 1 && text !== undefined) {
              startAlerts.push({ atRound, text, ...(fromRoom !== undefined ? { fromRoom } : {}) });
            }
          }
        }
        const rolls = startInitiative(c, service.roller, strList(args.participants), room, initiativeBonusArg(args.bonus), surprised, {
          rehearsal: args.rehearsal === true,
          ...(Object.keys(rehearsalHp).length > 0 ? { rehearsalHp } : {}),
          ...(tempMonsters !== undefined ? { temporaryMonsters: tempMonsters } : {}),
          ...(startAlerts.length > 0 ? { alerts: startAlerts } : {}),
        });
        const { skipped } = skipSurprised(c);
        const state = requireInitiative(c);
        const effects = skipped.flatMap((actor) => [
          ...settleOngoingSaves(c, actor, 'target_turn_start', service.roller, service.globalEffects(), 1),
          ...settleOngoingSaves(c, actor, 'target_turn_end', service.roller, service.globalEffects(), 1),
        ]);
        effects.push(...settleOngoingSaves(c, state.order[state.turn]?.name, 'target_turn_start', service.roller, service.globalEffects()));
        const effectsNote = effects.length === 0 ? '' : `\n【开战状态结算】\n${effects.join('\n')}`;
        const rehearsalNote = state.rehearsal ? '\n【演练模式】已保存演练前快照；演练期间的地形、伤害与消耗在 dnd_initiative end 时自动恢复，不污染真实地图与账本。' : '';
        const surpriseNote = surprised.length === 0
          ? ''
          : is5r(c)
            ? `\n【突袭（5R）】受惊者已在先攻检定中自动承受劣势（不再跳过第 1 轮，也不阻塞反应）：${surprised.join('、')}。`
            : `\n【突袭】受惊的人第 1 轮整回合由工具跳过，跳过之前也不能反应：${surprised.join('、')}。不用叫他们点结束回合。`
              + (skipped.length > 0 ? `已跳过：${skipped.join('、')}。` : '');
        const battleRoomId = room ?? resolveFightRoom(c);
        const away = positionNote(c, adventure, rolls.map((r) => r.name), new Set([battleRoomId]));
        const field = battlemapHint(c, adventure, battleRoomId);
        const surrounding = state.rehearsal === true ? '' : combatSurroundingContext(c, adventure, battleRoomId);
        const surroundingNote = surrounding ? `\n${surrounding}` : '';
        const alertsNote = state.roundAlerts?.length
          ? `\n【DM · 已登记轮次提醒】${state.roundAlerts.map((a) => `#${a.id}[第${a.atRound}轮] ${a.text}`).join('；')}`
          : '';
        const delegated = deps.onCombatStart?.(recordOf(exec), field) === true;
        if (!delegated) turnChanged();
        const unused = Object.keys(initiativeBonusArg(args.bonus)).filter((n) => !rolls.some((r) => r.name === n));
        const warn = unused.length > 0 ? `\n【DM】bonus 里这几个名字不在参战者里，没算进去：${unused.join('、')}` : '';
        return `先攻：\n${rolls.map((r, i) => `${i + 1}. ${r.name} ${r.detail}`).join('\n')}\n${delegated ? '【战斗委派】回复只叙述开场并停下。回复结束后战斗代理自动接手场地图、摆位和当前回合；不要再用主 DM 结算攻击或 next。' : field}${rehearsalNote}${surpriseNote}${effectsNote}${surroundingNote}${alertsNote}\n第 ${state.round} 轮，${delegated ? `当前 ${state.order[state.turn]!.name}` : combatTurnPrompt(c, state.order[state.turn]!.name, { recentSenders: sendersOf(exec), globalEffects: service.globalEffects() })}${away}${warn}`;
      }
      if (action === 'join') {
        assertNoPending(c, '加入战斗');
        const rooms = fightRooms(c);
        const bonusMap = initiativeBonusArg(args.bonus);
        const rehearsalHp: Record<string, number> = {};
        if (args.rehearsal_hp !== null && typeof args.rehearsal_hp === 'object' && !Array.isArray(args.rehearsal_hp)) {
          for (const [k, v] of Object.entries(args.rehearsal_hp as Record<string, unknown>)) {
            const hp = int(v);
            if (k.trim() && hp !== undefined && hp > 0) rehearsalHp[k.trim()] = hp;
          }
        }
        const tempMonsters = strList(args.temporary_monsters);
        const rolls = joinInitiative(c, strList(args.participants) ?? [], service.roller, bonusMap, {
          ...(Object.keys(rehearsalHp).length > 0 ? { rehearsalHp } : {}),
          ...(tempMonsters !== undefined ? { temporaryMonsters: tempMonsters } : {}),
        });
        const state = requireInitiative(c);
        const current = state.order[state.turn]?.name;
        const away = positionNote(c, adventure, rolls.map((r) => r.name), rooms);
        const unused = Object.keys(bonusMap).filter((n) => !rolls.some((r) => r.name === n));
        const warn = unused.length > 0 ? `\n【DM】bonus 里这几个名字不在本次加入名单里，没算进去：${unused.join('、')}` : '';
        const joinedSet = new Set(rolls.map((r) => r.name));
        const thisRoundNames = state.order.slice(state.turn + 1).filter((e) => joinedSet.has(e.name)).map((e) => e.name);
        const nextRoundNames = state.order.slice(0, state.turn).filter((e) => joinedSet.has(e.name)).map((e) => e.name);
        const turnTiming = current === undefined
          ? '调用 dnd_initiative next 轮到下一位。'
          : [
            `仍是 ${current} 的回合。`,
            ...(thisRoundNames.length > 0 ? [`排在 ${current} 后面的 ${thisRoundNames.join('、')} 本轮稍后就能行动；`] : []),
            ...(nextRoundNames.length > 0 ? [`排在 ${current} 前面的 ${nextRoundNames.join('、')} 本轮已错过顺位，下一轮才轮到主动回合（但从现在起已可正常触发反应与借机）。`] : []),
          ].join('');
        const joinedAllies = rolls
          .map((r) => findCharacter(c, r.name))
          .filter((ch): ch is NonNullable<typeof ch> => ch !== undefined && ch.kind !== 'monster');
        const hydratedCards = joinedAllies.length > 0
          ? `\n【新入战我方能力卡（开战快照曾精简，以此完整卡为准）】\n${JSON.stringify(joinedAllies.map((ch) => combatParticipantCard(c, ch)))}`
          : '';
        return `加入战斗：${rolls.map((r) => `${r.name} ${r.detail}`).join('；')}\n第 ${state.round} 轮：${orderLine(c)}\n`
          + turnTiming
          + away
          + (unplaced(c).length > 0 ? `\n【站位】还没摆位：${unplaced(c).join('、')}，用 dnd_position set。` : '')
          + warn
          + hydratedCards;
      }
      if (action === 'leave') {
        assertNoPending(c, '移出先攻');
        const state = requireInitiative(c);
        const rawNames = [
          ...(strList(args.participants) ?? []),
          ...(str(args.name) !== undefined ? [str(args.name)!] : []),
        ];
        if (rawNames.length === 0) throw new Error('dnd_initiative leave 需要传 name 或 participants');
        const targets = [...new Set(rawNames.map((n) => requireCharacter(c, n).name))];
        const notIn = targets.filter((n) => !inInitiative(c, n));
        if (notIn.length > 0) throw new Error(`${notIn.join('、')} 当前不在先攻表里`);
        if (state.order.length - targets.length <= 0) {
          throw new Error('先攻表里不能没人；若战斗已结束请用 dnd_initiative action="end"');
        }
        const prevActor = state.order[state.turn]?.name;
        for (const n of targets) {
          leaveInitiative(c, n);
          if (state.surprised !== undefined) {
            state.surprised = state.surprised.filter((x) => x !== n);
            if (state.surprised.length === 0) delete state.surprised;
          }
          if (state.readied !== undefined) {
            state.readied = state.readied.filter((r) => r.actor !== n);
            if (state.readied.length === 0) delete state.readied;
          }
          if (state.moved !== undefined) delete state.moved[n];
          if (state.dashed !== undefined) {
            state.dashed = state.dashed.filter((x) => x !== n);
            if (state.dashed.length === 0) delete state.dashed;
          }
          if (state.disengaged !== undefined) {
            state.disengaged = state.disengaged.filter((x) => x !== n);
            if (state.disengaged.length === 0) delete state.disengaged;
          }
        }
        const header = `已移出先攻（不计击败，已清理站位）：${targets.join('、')}\n`;
        if (prevActor !== undefined && targets.includes(prevActor)) {
          const { round, current, newRound, skipped, expired, hazardNotes, roundAlerts } = nextTurn(c, service.roller, service.globalEffects());
          turnChanged();
          const skippedNote = skipped.length > 0 ? `受惊跳过：${skipped.join('、')}。\n` : '';
          const expiredNote = expired.length > 0 ? `【状态/区域到期】${expired.join('；')}\n` : '';
          const alertBlock = roundAlerts.length > 0 ? `【DM · 第 ${round} 轮战场提醒（勿直接剧透，按剧情推进）】\n${roundAlerts.map((a) => `- ${a}`).join('\n')}\n` : '';
          const hazardBlock = hazardNotes.length > 0 ? `【回合切换自动结算（回复里照实播报掷骰过程）】\n${hazardNotes.map((h) => `- ${h}`).join('\n')}\n` : '';
          return `${header}${skippedNote}${expiredNote}${alertBlock}${hazardBlock}${newRound ? `进入第 ${round} 轮：${orderLine(c)}\n` : `第 ${state.round} 轮：${orderLine(c)}\n`}${combatTurnPrompt(c, current.name, { recentSenders: sendersOf(exec), globalEffects: service.globalEffects() })}`;
        }
        const current = state.order[state.turn]?.name;
        return `${header}第 ${state.round} 轮：${orderLine(c)}\n${current === undefined ? '调用 dnd_initiative next 轮到下一位。' : `仍是 ${current} 的回合。`}`;
      }
      if (action === 'reinforce') {
        assertNoPending(c, '拉入增援');
        requireInitiative(c);
        const graph = roomGraph(adventure);
        const dstArg = str(args.room);
        const dstRoom = dstArg === undefined ? fightRoom(c) : resolveRoom(graph, dstArg)?.id;
        if (dstRoom === undefined) throw new Error(`没有这个房间: ${dstArg}`);
        const dstName = findRoom(graph, dstRoom)?.name ?? dstRoom;
        const trigId = str(args.trigger);
        const fromArg = str(args.from_room);
        if (trigId === undefined && fromArg === undefined) {
          throw new Error('dnd_initiative reinforce 需要传 from_room（来源房间 id/名）或 trigger（模组事件 id）');
        }
        const bonusMap = initiativeBonusArg(args.bonus);
        const prefixLines: string[] = [];
        let joiningNames: string[] = [];

        if (trigId !== undefined) {
          const trigRes = fireTrigger(c, adventure, trigId);
          for (const line of trigRes.lines) {
            pushLog(c, line);
            prefixLines.push(line);
          }
          if (trigRes.spawn.length > 0) {
            const made = spawnMonsters(c, dstRoom, trigRes.spawn);
            joiningNames = made.map((m) => m.name);
          }
        }
        if (fromArg !== undefined) {
          const srcRoom = resolveRoom(graph, fromArg);
          if (srcRoom === undefined) throw new Error(`没有这个房间: ${fromArg}`);
          if (!c.spawned.includes(srcRoom.id) && (srcRoom.encounter?.length ?? 0) > 0) {
            spawnEncounter(c, srcRoom);
          }
          const available = c.characters.filter(
            (ch) => ch.kind === 'monster' && ch.room === srcRoom.id && !isOut(ch) && !inInitiative(c, ch.name),
          );
          const wanted = strList(args.participants);
          const selected = wanted === undefined || wanted.length === 0
            ? available
            : available.filter((ch) => wanted.some((w) => ch.name === w || ch.name.startsWith(w)));
          if (selected.length === 0) {
            const availNames = available.map((m) => m.name).join('、') || '（无）';
            throw new Error(`「${srcRoom.name}」(${srcRoom.id}) 没有可调入的存活怪物（当前可用：${availNames}）`);
          }
          for (const ch of selected) ch.room = dstRoom;
          joiningNames = [...new Set([...joiningNames, ...selected.map((m) => m.name)])];
          const moveNote = `跨房间增援（${srcRoom.name} → ${dstName}）：${selected.map((m) => m.name).join('、')}`;
          pushLog(c, moveNote);
          prefixLines.push(moveNote);
        }

        if (joiningNames.length === 0) {
          return prefixLines.join('\n') || '事件已触发，没有新增参战单位。';
        }
        const rolls = joinInitiative(c, joiningNames, service.roller, bonusMap);
        const state = requireInitiative(c);
        const current = state.order[state.turn]?.name;
        const joinedSet = new Set(rolls.map((r) => r.name));
        const thisRoundNames = state.order.slice(state.turn + 1).filter((e) => joinedSet.has(e.name)).map((e) => e.name);
        const nextRoundNames = state.order.slice(0, state.turn).filter((e) => joinedSet.has(e.name)).map((e) => e.name);
        const turnTiming = current === undefined
          ? '调用 dnd_initiative next 轮到下一位。'
          : [
            `仍是 ${current} 的回合。`,
            ...(thisRoundNames.length > 0 ? [`排在 ${current} 后面的 ${thisRoundNames.join('、')} 本轮稍后就能行动；`] : []),
            ...(nextRoundNames.length > 0 ? [`排在 ${current} 前面的 ${nextRoundNames.join('、')} 本轮已错过顺位，下一轮才轮到主动回合（从现在起可触发反应与借机）。`] : []),
          ].join('');
        return [
          ...prefixLines,
          `增援加入先攻：${rolls.map((r) => `${r.name} ${r.detail}`).join('；')}`,
          `第 ${state.round} 轮：${orderLine(c)}`,
          turnTiming,
          ...(unplaced(c).length > 0 ? [`【站位】还没摆位：${unplaced(c).join('、')}，请用 dnd_position set（可传 near="对应门名"）。`] : []),
        ].join('\n');
      }
      if (action === 'alert') {
        const state = requireInitiative(c);
        const removeId = int(args.remove_alert_id);
        if (removeId !== undefined) {
          const ok = removeRoundAlert(c, removeId);
          if (!ok) throw new Error(`找不到轮次提醒 #${removeId}`);
          return `已移除轮次提醒 #${removeId}。`;
        }
        const atRound = int(args.at_round);
        const text = str(args.text);
        if (atRound !== undefined || text !== undefined) {
          if (atRound === undefined || text === undefined) throw new Error('dnd_initiative alert 新增提醒需要同时提供 at_round 和 text');
          const fromRaw = str(args.from_room);
          const fromRoom = fromRaw === undefined ? undefined : (resolveRoom(roomGraph(adventure), fromRaw)?.id ?? fromRaw);
          const created = addRoundAlert(c, { atRound, text, ...(fromRoom !== undefined ? { fromRoom } : {}) });
          return `已登记轮次提醒 #${created.id}（第 ${created.atRound} 轮开始时提醒 DM）：${created.text}${created.fromRoom !== undefined ? `（来源房间：${created.fromRoom}）` : ''}`;
        }
        const list = state.roundAlerts ?? [];
        if (list.length === 0) return '当前战斗没有轮次提醒。';
        return `【DM · 本场轮次提醒】\n${list.map((a) => `- #${a.id} [第${a.atRound}轮${a.fired === true ? '·已触发' : ''}] ${a.text}${a.fromRoom !== undefined ? `（来源：${a.fromRoom}）` : ''}`).join('\n')}`;
      }
      if (action === 'pause') {
        const paused = pauseInitiative(c, str(args.reason));
        return `战斗已暂歇（${paused.reason}）：先攻顺位、站位、持续区域与状态全部保留，回合按钮已暂停。\n`
          + '期间任何角色可直接做游说/威吓/洞悉/察觉等检定（不再受当前回合锁限制）；发动攻击、战术移动或推进回合前请先 dnd_initiative action="resume"，若谈判直接收场请用 action="end"。';
      }
      if (action === 'resume') {
        const current = resumeInitiative(c);
        const state = requireInitiative(c);
        turnChanged();
        return `战斗恢复：第 ${state.round} 轮，${combatTurnPrompt(c, current.name, { recentSenders: sendersOf(exec), force: true, globalEffects: service.globalEffects() })}`;
      }
      if (action === 'ready') {
        requireInitiative(c);
        const actorName = str(args.name);
        if (actorName === undefined) throw new Error('dnd_initiative ready 需要传 name（角色名）');
        if (args.clear_ready === true) {
          const ok = clearReadiedAction(c, actorName);
          return ok ? `已清除 ${actorName} 的预备动作。` : `${actorName} 当前没有登记预备动作。`;
        }
        const entry = setReadiedAction(c, actorName, String(args.trigger ?? ''), String(args.ready_action ?? ''));
        return `已登记预备动作：${entry.actor}（当「${entry.trigger}」→ ${entry.action}；触发时消耗反应，否则持续到其下回合开始自动过期）。`;
      }
      if (action === 'next') {
        assertCanEndTurn(c, { declaredBy: memberId(exec, args.declared_by, 'declared_by'), recentSenders: sendersOf(exec), dmOverride: args.dm_override === true });
        const { round, current, newRound, skipped, expired, hazardNotes, roundAlerts } = nextTurn(c, service.roller, service.globalEffects());
        turnChanged();
        const skippedNote = skipped.length > 0 ? `受惊跳过：${skipped.join('、')}（这一回合什么都做不了，回复里一句带过）。\n` : '';
        const expiredNote = expired.length > 0 ? `【状态/区域到期】${expired.join('；')}\n` : '';
        const alertBlock = roundAlerts.length > 0 ? `【DM · 第 ${round} 轮战场提醒（勿直接剧透，按剧情推进）】\n${roundAlerts.map((a) => `- ${a}`).join('\n')}\n` : '';
        const hazardBlock = hazardNotes.length > 0 ? `【回合切换自动结算（回复里照实播报掷骰过程）】\n${hazardNotes.map((h) => `- ${h}`).join('\n')}\n` : '';
        // 新一轮把顺序带上，DM 照着列给玩家，不用守则里再交代
        return `${skippedNote}${expiredNote}${alertBlock}${hazardBlock}${newRound ? `进入第 ${round} 轮（回复里把这一轮的顺序列一遍）：${orderLine(c)}\n` : ''}${combatTurnPrompt(c, current.name, { recentSenders: sendersOf(exec), globalEffects: service.globalEffects() })}`;
      }
      if (action === 'goto') {
        const entry = gotoTurn(c, String(args.name ?? ''), int(args.round));
        turnChanged();
        return `已调整：第 ${requireInitiative(c).round} 轮，${combatTurnPrompt(c, entry.name, { recentSenders: sendersOf(exec), force: true, globalEffects: service.globalEffects() })}`;
      }
      if (action === 'end') {
        assertNoPending(c, '结束战斗');
        const isChild = kit.manager.combatAgents?.isChild(recordOf(exec).agent) === true;
        const { rounds, defeated, restored } = endInitiative(c, { keepChanges: args.keep_changes === true });
        const parts = [`战斗结束，共 ${rounds} 轮。`];
        if (defeated.length > 0) parts.push(`击败：${defeated.join('、')}。`);
        if (c.lastCombat && c.lastCombat.survivingMonsters.length > 0) {
          parts.push(`仍存活敌方：${c.lastCombat.survivingMonsters.map((m) => m.name).join('、')}。`);
        }
        if (restored) {
          parts.push('【演练还原】已自动恢复演练前的角色状态、资源与房间场地图，并清理演练临时怪物。');
        }
        if (isChild) {
          parts.push('\n【收尾播报】请在本条回复中将刚才最后一轮的检定明细、最后一击与战斗收场过程完整播报给群内玩家（播报完战斗收尾即停，勿推进战后搜刮或新探索；你的回复发出后系统会自动交回主 DM 接续剧情）。');
        }
        return parts.join('');
      }
      const graph = roomGraph(adventure);
      return [`第 ${requireInitiative(c).round} 轮：${orderLine(c)}`, ...battleLines(c, (id) => findRoom(graph, id)?.name ?? id)].join('\n');
    }),
  );

  register(
    'dnd_position',
    'Combat battle grid (5 ft/cell, x east, y south, diagonals 5 ft); sole truth for distance/adjacency/OA. '
    + 'terrain/clear_terrain: define room map (persisted, replaces room map) or clear custom map back to module art. '
    + 'set: initial/join/forced placement ONLY (never bypass OA); use `formation` + enemy `placements` for auto front/mid/back setup, `mount` to start mounted, or `name`+`x/y`/`near`. '
    + 'mount/dismount: mount/dismount a willing creature within 5 ft (costs half speed; rider and mount legally share cells and move together—never fake riding with `z`; controlled mounts may move on the rider\'s turn). '
    + 'move/swap: creature movement or consenting ally cell-swap (`swap`). Prefer intent (`to`/`away_from`/`feet`/`keep_adjacent`); auto-detours hazards unless `enter_hazards=true` (always call `move`, never eyeball reach). Pass `teleport=true` (with optional `feet` range) for Misty Step/Dimension Door to bypass walls/enemies/OA without spending walk speed. '
    + 'Pauses before OA -> resolve `dnd_check attack reaction=true` -> `dnd_apply target=mover settle=true`; `swap` pauses for 0-reaction consent unless `ally_declared_by` given. '
    + 'area: preview AoE coverage. zone/remove_zone: persistent hazard/obscurement zones (optional `spend`, auto-expires). '
    + 'show/remove: list positions/distances (use `dnd_map` for image) or drop mark/placement (stepping outside uses `move to` outside, not `remove`).',
    {
      action: { type: 'string', enum: ['terrain', 'clear_terrain', 'set', 'move', 'swap', 'mount', 'dismount', 'area', 'zone', 'remove_zone', 'show', 'remove'] },
      shape: {
        type: 'string',
        enum: ['sphere', 'cube', 'line', 'rect'],
        description: 'area(sphere/cube/line) / zone(sphere/rect): sphere=radius around x/y or `at`; cube/rect=NW corner x/y.',
      },
      size: { type: 'integer', description: 'area: radius/side/length in ft.' },
      at: { type: 'string', description: 'area/zone: center on creature/mark instead of x/y.' },
      caster: { type: 'string', description: 'area/zone: caster name (auto-binds concentration & spell DC).' },
      room: { type: 'string', description: 'terrain/zone: room id (default fight/party room).' },
      width: { type: 'integer', description: 'terrain: width in cells (max 40).' },
      height: { type: 'integer', description: 'terrain: height in cells (max 40).' },
      grid: { type: 'string', enum: ['square', 'hex'], description: 'terrain: "square" (default) or "hex" (5-ft odd-r).' },
      ceiling: { type: 'integer', description: 'terrain: ceiling height in ft (multiple of 5); caps z.' },
      areas: {
        type: 'array',
        description: 'terrain: rectangles (later overrides earlier; uncovered=floor; replaces room map).',
        items: {
          type: 'object',
          properties: {
            kind: {
              type: 'string',
              enum: ['wall', 'object', 'difficult', 'door', 'outside'],
              description: 'wall/object block; difficult 2x cost; door walkable; outside=corridor beyond door.',
            },
            x: { type: 'integer' },
            y: { type: 'integer' },
            w: { type: 'integer', description: 'cells (default 1).' },
            h: { type: 'integer', description: 'cells (default 1).' },
            name: { type: 'string', description: 'Required for object; label for door/outside.' },
            to: { type: 'string', description: 'door/outside: target room id.' },
          },
          required: ['kind', 'x', 'y'],
          additionalProperties: false,
        },
      },
      placements: {
        type: 'array',
        description: 'set: explicit placements (x/y, `near`, `rank`, or `mark=true`); combinable with `formation`.',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            x: { type: 'integer' },
            y: { type: 'integer' },
            z: { type: 'integer', description: 'Altitude ft (multiple of 5, default 0).' },
            near: { type: 'string', description: 'Free cell near door/landmark/creature (or anchor with rank).' },
            mount: { type: 'string', description: 'Start mounted on this creature (auto-syncs cell & z; legally overlaps).' },
            rank: { type: 'string', enum: ['front', 'mid', 'back', '前排', '中排', '后排'], description: 'Auto-rank relative to foes.' },
            mark: { type: 'boolean', description: 'Landmark/uncarded captive (needs x/y).' },
          },
          required: ['name'],
          additionalProperties: false,
        },
      },
      formation: {
        type: 'object',
        description: 'set: auto rank formation (front/mid/back facing enemies); combine with enemy `placements` or `enemies`.',
        properties: {
          entry: { type: 'string', description: 'Entry door/landmark (auto-inferred if omitted).' },
          x: { type: 'integer' },
          y: { type: 'integer' },
          spacing: { type: 'string', enum: ['compact', 'normal', 'spread'], description: '5/10(default)/15 ft.' },
          front: { type: 'array', items: { type: 'string' } },
          mid: { type: 'array', items: { type: 'string' } },
          back: { type: 'array', items: { type: 'string' } },
          auto_rest: { type: 'boolean', description: 'Auto-rank omitted participating allies.' },
          enemies: {
            type: 'object',
            description: 'Optional enemy rank formation.',
            properties: {
              entry: { type: 'string' },
              x: { type: 'integer' },
              y: { type: 'integer' },
              spacing: { type: 'string', enum: ['compact', 'normal', 'spread'] },
              front: { type: 'array', items: { type: 'string' } },
              mid: { type: 'array', items: { type: 'string' } },
              back: { type: 'array', items: { type: 'string' } },
            },
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
      name: { type: 'string', description: 'move/remove/set: creature/mark; zone/remove_zone: zone name.' },
      x: { type: 'integer', description: 'Grid x.' },
      y: { type: 'integer', description: 'Grid y.' },
      near: { type: 'string', description: 'set (single): free cell near door/landmark/creature.' },
      mount: { type: 'string', description: 'mount / set (single): mount creature name (rider & mount share space and move together).' },
      z: { type: 'integer', description: 'move/dismount: altitude ft (multiple of 5; 0 to land).' },
      radius: { type: 'integer', description: 'zone(sphere): radius ft (multiple of 5).' },
      w: { type: 'integer', description: 'zone(rect): width cells.' },
      h: { type: 'integer', description: 'zone(rect): height cells.' },
      zone_height: { type: 'integer', description: 'zone: vertical height ft.' },
      obscured: { type: 'string', enum: ['light', 'heavy', 'darkness'], description: 'zone: heavy/darkness blocks sight OA.' },
      difficult: { type: 'boolean', description: 'zone: 2x movement cost.' },
      damage: { type: 'string', description: 'zone: hazard dice (e.g. "2d4").' },
      damage_type: { type: 'string', description: 'zone: damage type.' },
      save_ability: { type: 'string', description: 'zone: save ability.' },
      save_dc: { type: 'integer', description: 'zone: save DC (inferred from `caster` if omitted).' },
      on_save: { type: 'string', enum: ['half', 'none'], description: 'zone: default half.' },
      on_fail_conditions: { type: 'array', items: { type: 'string' }, description: 'zone: conditions on failed save.' },
      triggers: { type: 'array', items: { type: 'string', enum: ['enter', 'turn_start', 'turn_end'] }, description: 'zone: default ["enter","turn_start"].' },
      per_step: { type: 'boolean', description: 'zone: damage per 5 ft moved inside.' },
      rounds: { type: 'integer', description: 'zone: duration in rounds.' },
      concentration: { type: 'boolean', description: 'zone: bind to `caster` concentration.' },
      spend: { type: 'string', description: 'zone: resource key spent atomically.' },
      is_spell: { type: 'boolean', description: 'zone: false for non-spell hazards (no Counterspell).' },
      spell_level: { type: 'integer', description: 'zone: 1-9 for Counterspell.' },
      target_side: { type: 'string', enum: ['all', 'enemies', 'allies'], description: 'zone: default "all".' },
      to: { type: 'string', description: 'move: creature(adjacent)/door/outside/obstacle/landmark; swap alias.' },
      adjacent_to: { type: 'string', description: 'move: alias for `to` creature.' },
      away_from: { type: 'string', description: 'move: move away from creature (up to speed/`feet`).' },
      swap: { type: 'string', description: 'move/swap: ally name to swap cells with (0-reaction consent).' },
      feet: { type: 'integer', description: 'move: max distance ft.' },
      keep_adjacent: { type: 'string', description: 'move: stay adjacent to this creature.' },
      dash: { type: 'boolean', description: 'move: Dash (2x speed).' },
      drag: { type: 'string', description: 'move: drag adjacent creature (2x cost).' },
      disengage: { type: 'boolean', description: 'move: Disengage (no OA).' },
      teleport: { type: 'boolean', description: 'move: teleportation (Misty Step/Dimension Door/etc.); bypasses walls/enemies/OA and spends 0 walk speed (use `feet` for max range).' },
      crawl: { type: 'boolean', description: 'move (倒地): crawl at 2x cost instead of auto-standing.' },
      squeeze: { type: 'boolean', description: 'move (Large+): squeeze 1 size smaller (2x cost, adds 挤压).' },
      enter_hazards: { type: 'boolean', description: 'move: walk straight through hazards instead of detouring.' },
      ignore_state_mods: { type: 'boolean', description: 'move: bypass automatic condition move restrictions.' },
      from: { type: 'string', description: 'show: list distances from creature.' },
      text_grid: { type: 'boolean', description: 'show: include ASCII grid.' },
      declared_by: { type: 'string', description: 'move/swap (PC): player #U id (e.g. "U3").' },
      ally_declared_by: { type: 'string', description: 'swap (PC ally): ally player #U id if already agreed; omit to open consent buttons.' },
      ally_dm_override: { type: 'boolean', description: 'swap: ally explicitly delegated PC (needs `ally_declared_by`).' },
      reaction: { type: 'boolean', description: 'move: off-turn movement (does not use turn speed).' },
      use_reaction: { type: 'boolean', description: 'move: spends mover reaction (0/1).' },
      dm_override: { type: 'boolean', description: 'move: delegated PC move; explain in reply.' },
    },
    ['action'],
    async (args, exec) => {
      const action = String(args.action);
      const text = position(action, args, exec);
      if (action !== 'set' && action !== 'terrain' || deps.onBattlePlacement === undefined) return text;
      try {
        return await deps.onBattlePlacement(recordOf(exec)) ? `${text}\n开战图片已发给玩家。` : text;
      } catch (err) {
        deps.logger.warn(`im-qqbot: 开战图发送失败: ${String(err)}`);
        return text;
      }
    },
  );

  function position(action: string, args: Record<string, unknown>, exec: Exec): string {
    return mutate(exec, (c, adventure) => {
      const graph = roomGraph(adventure);
      const roomName = (id: string): string => findRoom(graph, id)?.name ?? id;
      if (action === 'terrain') {
        const roomArg = str(args.room);
        const room = roomArg === undefined ? fightRoom(c) : resolveRoom(graph, roomArg)?.id;
        if (room === undefined) throw new Error(`没有这个房间: ${roomArg}`);
        const { map, misplaced } = setBattleMap(c, room, { width: args.width, height: args.height, grid: args.grid, ceiling: args.ceiling, areas: args.areas });
        const unknown = map.areas.filter((a) => a.to !== undefined && findRoom(graph, a.to) === undefined).map((a) => a.to);
        const lines = [`已存 ${roomName(room)} 的场地图（再进这间沿用）。${terrainLine(map)}`];
        if (unknown.length > 0) lines.push(`【DM】to 里的房间 id 不认识：${unknown.join('、')}，用 dnd_lookup 查准再画一次。`);
        if (misplaced.length > 0) lines.push(`【DM】这些人现在站在墙里或障碍上：${misplaced.join('、')}，用 set 挪出来。`);
        return lines.join('\n');
      }
      if (action === 'clear_terrain') {
        const roomArg = str(args.room);
        const room = roomArg === undefined ? fightRoom(c) : resolveRoom(graph, roomArg)?.id;
        if (room === undefined) throw new Error(`没有这个房间: ${roomArg}`);
        const authored = findRoom(graph, room)?.battlemap;
        const hadMap = mapOf(c, room) !== undefined;
        const restored = clearBattleMap(c, room, authored);
        if (!hadMap && restored === undefined) return `${roomName(room)} 当前没有保存的自定义场地图。`;
        return restored !== undefined
          ? `已清除 ${roomName(room)} 的临时场地图，并恢复模组预设场地图。`
          : `已清除 ${roomName(room)} 的自定义场地图。`;
      }
      if (action === 'area') {
        const shape = str(args.shape);
        if (shape !== 'sphere' && shape !== 'cube' && shape !== 'line') throw new Error('area 要给 shape：sphere / cube / line');
        const size = int(args.size);
        if (size === undefined) throw new Error('area 要给 size（尺）');
        const request: AreaRequest = { shape, size };
        const at = str(args.at);
        const caster = str(args.caster);
        const x = int(args.x);
        const y = int(args.y);
        if (at !== undefined) request.at = at;
        if (caster !== undefined) request.caster = caster;
        if (x !== undefined) request.x = x;
        if (y !== undefined) request.y = y;
        return areaReport(c, request);
      }
      if (action === 'zone') {
        assertNoPending(c, '放置持续区域');
        if (c.initiative?.paused !== undefined) {
          throw new Error(`当前战斗处于暂停交涉状态（${c.initiative.paused.reason}），施放持续区域前请先调用 dnd_initiative action="resume" 恢复先攻。`);
        }
        const zoneName = str(args.name);
        if (zoneName === undefined) throw new Error('dnd_position zone 要给 name（如 "黑暗术"、"毒雾"、"蛛网术"）');
        const casterName = str(args.caster);
        const casterCh = casterName !== undefined ? requireCharacter(c, casterName) : undefined;
        let zx = int(args.x);
        let zy = int(args.y);
        let zRoom = str(args.room) === undefined ? undefined : resolveRoom(graph, str(args.room)!)?.id;
        const at = str(args.at);
        if (at !== undefined && (zx === undefined || zy === undefined)) {
          const who = findCharacter(c, at);
          const point = who !== undefined ? cellOf(c, who) : c.initiative?.marks?.[at];
          if (point === undefined) throw new Error(`找不到定位对象「${at}」的坐标，请传 x 和 y`);
          const isHexRoom = mapOf(c, point.room)?.grid === 'hex';
          const half = !isHexRoom && who !== undefined && effectiveSpanOf(who) > 1 ? Math.floor(effectiveSpanOf(who) / 2) : 0;
          zx = point.x + half;
          zy = point.y + half;
          zRoom ??= point.room;
        }
        if (zx === undefined || zy === undefined) {
          throw new Error('dnd_position zone 需要给 x/y 坐标，或传 at="角色/标记名"');
        }
        const spendKey = str(args.spend);
        if (spendKey !== undefined && casterCh === undefined) {
          throw new Error('dnd_position zone 传 spend 扣减法术位时必须同时指定 caster="施法者角色名"');
        }
        if (casterCh !== undefined) {
          const turn = ensureTurnState(c);
          assertTurnActionAllowed(turn, casterCh, 'action');
          if (turn?.actor === casterCh.name && hasCondition(casterCh, '迟缓术')) turn.actionUsed ??= zoneName;
        }
        const spent = spendKey !== undefined && casterCh !== undefined ? useResource(c, casterCh.name, spendKey) : undefined;
        let spellWarn: string | undefined;
        let inferredSlotLevel: number | undefined;
        if (spent !== undefined && casterCh !== undefined) {
          const slotMatch = /([1-9])\s*环/.exec(spent.key);
          if (slotMatch !== null) inferredSlotLevel = Number(slotMatch[1]);
          if (c.initiative?.order[c.initiative.turn]?.name === casterCh.name) {
            const ts = ensureTurnState(c);
            if (ts !== undefined) {
              ts.actionUsed ??= zoneName;
              if (inferredSlotLevel !== undefined) {
                spellWarn = recordTurnSpellCast(ts, casterCh.name, zoneName, inferredSlotLevel, 'action', { ruleset: rulesetOf(c), spentSlot: true });
              }
            }
          }
        }
        const spellLevel = int(args.spell_level) ?? inferredSlotLevel;
        const shapeRaw = str(args.shape);
        const shape = shapeRaw === 'rect' || shapeRaw === 'cube' ? 'rect' as const : (shapeRaw === 'sphere' ? 'sphere' as const : undefined);
        const cubeCells = shapeRaw === 'cube' && int(args.size) !== undefined ? Math.max(1, Math.round(int(args.size)! / 5)) : undefined;
        const explicitDc = int(args.save_dc);
        const inferredDc = explicitDc ?? (casterCh !== undefined ? inferSpellSaveDc(casterCh) : undefined);
        const rawTriggers = strList(args.triggers)?.filter((t): t is ZoneTrigger => t === 'enter' || t === 'turn_start' || t === 'turn_end');
        const zoneInput: BattleZoneInput = {
          name: zoneName,
          ...(zRoom !== undefined ? { room: zRoom } : {}),
          ...(shape !== undefined ? { shape } : {}),
          x: zx,
          y: zy,
          ...(int(args.radius) !== undefined ? { radius: int(args.radius)! } : (shapeRaw === 'sphere' && int(args.size) !== undefined ? { radius: int(args.size)! } : {})),
          ...(int(args.w) !== undefined ? { w: int(args.w)! } : (cubeCells !== undefined ? { w: cubeCells } : {})),
          ...(int(args.h) !== undefined ? { h: int(args.h)! } : (cubeCells !== undefined ? { h: cubeCells } : {})),
          ...(int(args.zone_height) !== undefined ? { height: int(args.zone_height)! } : {}),
          ...(casterCh !== undefined ? { source: casterCh.name } : {}),
          ...(typeof args.concentration === 'boolean' ? { concentration: args.concentration } : {}),
          ...(int(args.rounds) !== undefined ? { rounds: int(args.rounds)! } : {}),
          ...(args.obscured === 'light' || args.obscured === 'heavy' || args.obscured === 'darkness' ? { obscured: args.obscured } : {}),
          ...(typeof args.difficult === 'boolean' ? { difficult: args.difficult } : {}),
          ...(str(args.damage) !== undefined ? { damage: str(args.damage)! } : {}),
          ...(str(args.damage_type) !== undefined ? { damageType: str(args.damage_type)! } : {}),
          ...(str(args.save_ability) !== undefined ? { saveAbility: str(args.save_ability)! } : {}),
          ...(inferredDc !== undefined ? { saveDc: inferredDc } : {}),
          ...(args.on_save === 'half' || args.on_save === 'none' ? { onSave: args.on_save } : {}),
          ...(strList(args.on_fail_conditions) !== undefined ? { onFailConditions: strList(args.on_fail_conditions)! } : {}),
          ...(rawTriggers !== undefined && rawTriggers.length > 0 ? { triggers: rawTriggers } : {}),
          ...(typeof args.per_step === 'boolean' ? { perStep: args.per_step } : {}),
          ...(args.target_side === 'all' || args.target_side === 'enemies' || args.target_side === 'allies' ? { targetSide: args.target_side } : {}),
        };
        if (c.initiative !== undefined && casterCh?.kind === 'monster' && args.is_spell !== false) {
          const spellReactors = eligibleSpellReactors(c, casterCh, { spellName: zoneName });
          if (spellReactors.length > 0) {
            const id = rollId(c, exec);
            const p: PendingSpell = {
              kind: 'spell',
              seq: id,
              at: Date.now(),
              attacker: casterCh.name,
              target: casterCh.name,
              reactors: spellReactors,
              declined: [],
              claimed: [],
              used: [],
              spellName: zoneName,
              ...(spellLevel !== undefined ? { spellLevel } : {}),
              ...(spent !== undefined && inferredSlotLevel !== undefined ? { casterSpentSlot: { key: spent.key, amount: 1 } } : {}),
              effect: {
                kind: 'zone',
                zoneInput,
                ...(spellWarn !== undefined ? { spellWarn } : {}),
              },
            };
            requireInitiative(c).pending = p;
            deps.onPendingAttack?.(recordOf(exec));
            return [
              ...(spent !== undefined ? [`${casterCh.name}「${spent.key}」${spent.before}→${spent.resource.current}/${spent.resource.max}`] : []),
              `${casterCh.name} 正在施放持续区域法术「${zoneName}」（还没落地） #R${id}`,
              holdNotice(p),
              SECRET_NOTE,
            ].join('\n');
          }
        }
        const { zone, broken, affected } = upsertBattleZone(c, zoneInput);
        const out = [
          ...(spent !== undefined && casterCh !== undefined ? [`${casterCh.name}「${spent.key}」${spent.before}→${spent.resource.current}/${spent.resource.max}`] : []),
          `已放置持续区域：${formatZoneSummary(zone)}`,
        ];
        if (affected.length > 0) out.push(`当前处于区域内的单位：${affected.join('、')}`);
        if (broken.length > 0) out.push(...broken);
        if (spellWarn !== undefined) out.push(spellWarn);
        if (c.initiative !== undefined && casterCh !== undefined && casterCh.kind !== 'monster' && args.is_spell !== false) {
          out.push(...hostileSpellcasterHints(c, casterCh, { kind: 'spell', spellName: zoneName }));
        }
        return `${out.join('\n')}${combatLedgerSuffix(c)}`;
      }
      if (action === 'remove_zone') {
        assertNoPending(c, '移除持续区域');
        const zRoom = str(args.room) === undefined ? undefined : resolveRoom(graph, str(args.room)!)?.id;
        const removed = removeBattleZone(c, String(args.name ?? ''), zRoom);
        return `已移除持续区域：${removed.map((z) => `${z.name}(${z.id})`).join('、')}${combatLedgerSuffix(c)}`;
      }
      if (action === 'set') {
        assertNoPending(c, '重新摆位');
        const formation = parseFormationInput(args.formation);
        const name = str(args.name);
        const mountArg = str(args.mount);
        const hasSingle = name !== undefined || args.x !== undefined || args.y !== undefined || args.near !== undefined || args.z !== undefined || mountArg !== undefined;
        if (hasSingle && (name === undefined || args.placements !== undefined)) {
          throw new Error('单人摆位用 name + x/y、near 或 mount，与 placements 二选一');
        }
        const single = name === undefined ? undefined : {
          name, x: args.x, y: args.y, near: args.near, mount: mountArg,
          z: args.z ?? (mountArg !== undefined ? undefined : cellOf(c, requireCharacter(c, name))?.z),
        };
        const notes = setPositions(c, parsePlacements(single === undefined ? args.placements : [single], formation !== undefined), formation);
        return [...battleLines(c, roomName), ...notes].join('\n');
      }
      if (action === 'mount' || action === 'dismount') {
        const ch = requireCharacter(c, String(args.name ?? ''));
        assertNoPending(c, action === 'mount' ? '骑乘' : '下马');
        const overrideExemptFromDeclaredBy = args.reaction === true
          || args.use_reaction === true
          || isDelegated(ch);
        if (args.dm_override === true && str(args.declared_by) === undefined && !overrideExemptFromDeclaredBy) {
          throw new Error('dnd_position: dm_override 还要给 declared_by（委托的玩家编号，如 U4），并在回复里写明是谁委托的（若角色已打托管标记或为反应移动则免填 declared_by）');
        }
        assertCanAct(c, ch, {
          declaredBy: memberId(exec, args.declared_by, 'declared_by'),
          reaction: args.reaction === true,
          dmOverride: args.dm_override === true,
          recentSenders: sendersOf(exec),
          ignoreStateMods: args.ignore_state_mods === true,
          combatOnly: true,
        });
        if (args.reaction === true) requireInitiative(c).rebrief = true;
        if (args.use_reaction === true) {
          assertDeclaredByOwner(ch, { declaredBy: memberId(exec, args.declared_by, 'declared_by'), recentSenders: sendersOf(exec), dmOverride: args.dm_override === true }, action === 'mount' ? '反应上马' : '反应下马');
          spendReaction(c, ch.name);
        }
        if (action === 'mount') {
          const mountTarget = str(args.mount) ?? str(args.to) ?? str(args.adjacent_to);
          if (mountTarget === undefined) throw new Error('dnd_position action="mount" 需要传 mount="坐骑名"');
          const res = mountOnGrid(c, ch.name, mountTarget, {
            ...(int(args.x) !== undefined ? { x: int(args.x)! } : {}),
            ...(int(args.y) !== undefined ? { y: int(args.y)! } : {}),
            dash: args.dash === true,
            reaction: args.reaction === true,
            ignoreStateMods: args.ignore_state_mods === true,
          });
          return `${res}${combatLedgerSuffix(c)}`;
        }
        const res = dismountOnGrid(c, ch.name, {
          ...(int(args.x) !== undefined ? { x: int(args.x)! } : {}),
          ...(int(args.y) !== undefined ? { y: int(args.y)! } : {}),
          ...(int(args.z) !== undefined ? { z: int(args.z)! } : {}),
          dash: args.dash === true,
          reaction: args.reaction === true,
          ignoreStateMods: args.ignore_state_mods === true,
          roller: service.roller,
          globalEffects: service.globalEffects(),
        });
        return `${res}${combatLedgerSuffix(c)}`;
      }
      if (action === 'move' || action === 'swap') {
        const ch = requireCharacter(c, String(args.name ?? ''));
        assertNoPending(c, action === 'swap' ? '交换站位' : '移动');
        const currentActorName = c.initiative?.order[c.initiative.turn]?.name;
        const currentActor = currentActorName === undefined ? undefined : findCharacter(c, currentActorName);
        const isDelegatedControlledMount = action === 'move'
          && currentActor !== undefined
          && c.initiative?.mounts?.[currentActor.name] === ch.name
          && isDelegated(currentActor);
        const overrideExemptFromDeclaredBy = args.reaction === true
          || args.use_reaction === true
          || isDelegated(ch)
          || isDelegatedControlledMount;
        if (args.dm_override === true && str(args.declared_by) === undefined && !overrideExemptFromDeclaredBy) {
          throw new Error('dnd_position: dm_override 还要给 declared_by（委托的玩家编号，如 U4），并在回复里写明是谁委托的（若角色已打托管标记或为反应移动则免填 declared_by）');
        }
        assertCanAct(c, ch, {
          declaredBy: memberId(exec, args.declared_by, 'declared_by'),
          reaction: args.reaction === true,
          dmOverride: args.dm_override === true,
          recentSenders: sendersOf(exec),
          ignoreStateMods: args.ignore_state_mods === true,
          combatOnly: true,
          allowControlledMount: action === 'move',
        });
        if (args.reaction === true) requireInitiative(c).rebrief = true;
        if (args.use_reaction === true) {
          assertDeclaredByOwner(ch, { declaredBy: memberId(exec, args.declared_by, 'declared_by'), recentSenders: sendersOf(exec), dmOverride: args.dm_override === true }, '反应移动');
          spendReaction(c, ch.name);
        }
        const swapTargetRaw = str(args.swap) ?? (action === 'swap' ? (str(args.to) ?? str(args.adjacent_to)) : undefined);
        if (action === 'swap' && swapTargetRaw === undefined) {
          throw new Error('dnd_position action="swap" 需要传 swap="队友角色名"（或 to="队友角色名"）');
        }
        const request: MoveRequest = { reaction: args.reaction === true };
        const text = (key: keyof MoveRequest, value: unknown): void => {
          const v = str(value);
          if (v !== undefined) (request as Record<string, unknown>)[key] = v;
        };
        if (swapTargetRaw !== undefined) {
          const ally = requireCharacter(c, swapTargetRaw);
          request.swap = ally.name;
          if (ally.kind !== 'pc' || ally.playerId === undefined || isDmDelegated(ally) || effectiveControllerId(ally) === effectiveControllerId(ch)) {
            request.swapApproved = true;
          } else if (str(args.ally_declared_by) !== undefined) {
            assertDeclaredByOwner(
              ally,
              {
                declaredBy: memberId(exec, args.ally_declared_by, 'ally_declared_by'),
                recentSenders: sendersOf(exec),
                dmOverride: args.ally_dm_override === true,
              },
              '同意交换站位',
            );
            request.swapApproved = true;
          } else if (args.ally_dm_override === true) {
            throw new Error('dnd_position: ally_dm_override 需要同时提供 ally_declared_by（授权委托的玩家编号，如 U4），并在回复里写明是谁委托的');
          }
        } else {
          text('adjacentTo', args.adjacent_to);
          text('to', args.to);
          text('awayFrom', args.away_from);
        }
        text('keepAdjacent', args.keep_adjacent);
        text('drag', args.drag);
        const x = int(args.x);
        const y = int(args.y);
        const z = int(args.z);
        const feet = int(args.feet);
        if (x !== undefined) request.x = x;
        if (y !== undefined) request.y = y;
        if (z !== undefined) request.z = z;
        if (feet !== undefined) request.feet = feet;
        if (args.dash === true) request.dash = true;
        if (args.disengage === true) request.disengage = true;
        if (args.teleport === true) request.teleport = true;
        if (args.crawl === true) request.crawl = true;
        if (args.squeeze === true) request.squeeze = true;
        if (args.enter_hazards === true) request.enterHazards = true;
        if (args.ignore_state_mods === true) request.ignoreStateMods = true;
        const result = beginMovement(c, ch.name, request, { roller: service.roller, globalEffects: service.globalEffects() });
        if (c.initiative?.movement !== undefined) deps.onPendingAttack?.(recordOf(exec));
        return `${result}${combatLedgerSuffix(c)}`;
      }
      if (action === 'remove') {
        assertNoPending(c, '删除站位');
        return removePosition(c, String(args.name ?? ''));
      }
      if (action !== 'show') throw new Error(`dnd_position: 未知 action ${action}`);
      requireInitiative(c);
      const lines = battleLines(c, roomName);
      const from = str(args.from);
      if (from !== undefined) lines.push(distancesFrom(c, from));
      if (lines.length === 0) return '还没有人摆位，用 dnd_position set。';
      const grid = args.text_grid === true ? battleGridLines(c, roomName, (ch) => !hiddenFromPlayers(ch)) : undefined;
      if (grid !== undefined) lines.push('', '玩家视角示意图（原样发送，含代码块围栏）：', ...grid);
      return lines.join('\n');
    });
  }

  register(
    'dnd_consult_dm',
    'Combat subagent ONLY (max 1 call per turn): privately consult the main DM (read-only; reply is never sent to group chat) when a ruling depends on pre-combat verbal agreements, split-party off-battle rulings, or module adaptation choices not found in the campaign save, `dnd_chronicle`, or `dnd_lookup`. Do NOT use for standard 5e rules or data already available in `dnd_srd`/`dnd_lookup`/`dnd_chronicle`.',
    {
      question: { type: 'string', description: 'Concise, specific question for the main DM.' },
      context: { type: 'string', description: 'Optional brief combat context needed for the ruling.' },
    },
    ['question'],
    async (args, exec) => {
      const record = recordOf(exec);
      const question = str(args.question);
      if (question === undefined) throw new Error('dnd_consult_dm 需要提供非空 question');
      const context = str(args.context);
      const combatAgents = kit.manager.combatAgents;
      if (combatAgents === undefined) {
        throw new Error('dnd_consult_dm 仅限独立战斗子代理启用时使用');
      }
      return await combatAgents.consultMainDm(
        record,
        {
          question,
          ...(context !== undefined ? { context } : {}),
        },
        exec.signal !== undefined ? { signal: exec.signal } : undefined,
      );
    },
  );
}
