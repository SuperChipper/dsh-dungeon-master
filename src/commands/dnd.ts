/**
 * 跑团命令：/dnd — 开团、结团、看团况、列模组
 *
 * 开团后这个会话每回合注入 DM 守则和团况，模型用 dnd_* 工具裁定；结团后恢复普通聊天。
 * 子命令只用英文（start/search/spells…），不和中文混写；回复内容照常是中文。
 */
import type { CommandDeps, CategorizedCommand } from './types.ts';
import type { ReplyTarget } from '../types.ts';
import { getScopePeer } from '../shared/index.ts';
import { isPrivilegedSender } from '../shared/permissions.ts';
import {
  delegationTag,
  findCharacter,
  isControlledBy,
  isDmDelegated,
  playerStatus,
  resolveDelegationInput,
  rulesetLabel,
  rulesetOf,
  setCharacterDelegation,
  setRuleset,
} from '../dnd/campaign.ts';
import { parseRuleset, type DndRuleset } from '../dnd/rules.ts';
import { roomGraph } from '../dnd/adventure.ts';
import { findRoom } from '../dnd/dungeon.ts';
import { buildTextMap } from '../dnd/text-map.ts';
import { publicScene } from '../dnd/scene.ts';
import { privateRooms, sharedCampaign } from '../dnd/split-view.ts';
import { published } from '../dnd/tools/handout.ts';
import { explorationMedia } from '../dnd/exploration-media.ts';
import { type RenderedMap, mapCaption, renderPartyMap, resolveBattleRoom } from '../dnd/map-view.ts';
import { join } from 'node:path';

const USAGE = [
  '用法：',
  '/dnd start [模组id] [5e|5r] — 开团（同一模组的旧团会接着跑并沿用原版本），群里会带签到按钮，人齐自动开场',
  '/dnd new [模组id] [blank] [5e|5r] — 存档旧团开新团（默认带上 PC 卡，加 blank 从零建卡，可选指定 5e/5r）',
  '/dnd switch [编号|归档id|模组] — 查看或切换本会话已归档的团档（进度、回退栈与检查点独立保存；需先 /dnd end 停团）',
  '/dnd ruleset [5e|5r] — 查看或切换当前团档规则版本（5e 2014 / 5R 2024；活跃战斗中不可切换）',
  '/dnd status — 看团况（战斗中发战斗图，带血量、先攻和你到各人的距离）',
  '/dnd combat — 查看最近一场战斗代理的模型与用量（缓存单列）',
  '/dnd map [battle|explore] [房间] — 发地图：战斗中是站位图（分房间交战可指定房间名/编号），平时是探索过的地方',
  '/dnd map room [房间编号或名称] [grid]｜puzzle [grid] — 已共享房间高清图（默认本人位置）｜复看当地已出示的讲义',
  '/dnd scene [party] — 本人所在房间的公开探索面板；party 查看主队和分队公开位置',
  '/dnd handouts｜handout <序号或标题> — 列出或重发已向全队出示的讲义',
  '/dnd checkpoint [名称|list] — 保存或查看命名检查点（开团与停团均可用，便于整段快速回退）',
  '/dnd undo [list|步数N|cp-编号|检查点名] — 查看可回退记录，或一步回退到检查点/最近 N 步',
  '/dnd checkin — 再发一次签到按钮',
  '/dnd delegate [角色名] [dm|队友角色名|玩家昵称|none] — 查看或设置临时托管（打上统一托管标记，不填角色名默认改自己的 PC）',
  '/dnd end [摘要] — 原子保存停团交接并唤醒 DM 私有备团（战斗状态保留）；也可直接说「今天先到这」',
  '/dnd dungeons — 列出可用模组',
  '/dnd search <词条> — 查 wiki（法术、技能、职业、专长、怪物…），如 /dnd search 火球术',
  '/dnd spells [职业] — 职业法术列表，如 /dnd spells 牧师',
  '/dnd help — 怎么玩',
].join('\n');

/** 把内部工具快照标签脱敏为玩家安全摘要，避免向群聊泄露 DC、暗骰或 DM 机密参数。 */
function sanitizeUndoLabel(label: string): string {
  const rollMatch = /#R\d+/.exec(label);
  const rollTag = rollMatch !== null ? ` (${rollMatch[0]})` : '';
  if (label.startsWith('恢复检查点')) return label;
  if (label.startsWith('按钮 ')) return label;
  if (label.startsWith('dnd_move')) return '房间移动';
  if (label.startsWith('dnd_check')) return `检定/掷骰${rollTag}`;
  if (label.startsWith('dnd_apply')) return `数值/状态结算${rollTag}`;
  if (label.startsWith('dnd_initiative')) return '战斗先攻变动';
  if (label.startsWith('dnd_position')) return '战场站位变动';
  if (label.startsWith('dnd_character')) return '角色卡改动';
  if (label.startsWith('dnd_resource')) return '资源变动';
  if (label.startsWith('dnd_rest')) return '队伍休息';
  if (label.startsWith('dnd_story')) return '剧情状态变动';
  if (label.startsWith('dnd_progress')) return '进度存档';
  if (label.startsWith('dnd_chronicle')) return '剧情账本变动';
  return `团档改动${rollTag}`;
}

const RULES_WIKI = 'https://dnd.huijiwiki.com/wiki/';

/**
 * 灰机 wiki 查询链接。wiki 前面有 Cloudflare 验证，机器人抓不到正文，只发链接：
 * MediaWiki 搜索词和标题完全一致时会直接跳到词条页，否则给搜索结果。
 */
export function wikiSearchUrl(query: string): string {
  return `https://dnd.huijiwiki.com/index.php?search=${encodeURIComponent(query.trim())}`;
}

const SPELL_CLASSES = ['吟游诗人', '牧师', '德鲁伊', '圣武士', '游侠', '术士', '邪术师', '法师', '奇械师'];

const HELP = [
  '🎲 跑团怎么玩',
  '',
  '【开团与签到】',
  '· /dnd start 的那条消息就是签到表：到了点「签到」，人齐了我直接开场。',
  '· 有人来不了就点「开始」，没签到的角色会暂时移出队伍，晚到点「签到」即可归队。想看谁到了点「名单」。',
  '',
  '【说行动】',
  '· 要 @我，并说清角色做什么：「卡厄斯用巨剑砍地精3」「恩佐潜行到门口听动静」。',
  '· 不 @ 的话、吐槽、问规则、「查询状态」都不算行动，不会掷骰也不消耗动作。',
  '· 只能控制自己的角色。想让别人做什么，跟他本人说；临时离开可用 /dnd delegate dm 或 /dnd delegate 队友角色名（或直接告诉 DM）统一打上托管标记，回来后 /dnd delegate none 解除。',
  '· 骰子都由我掷，点数会写出来；DC、怪物 AC 和血量不报，只说伤势。',
  '',
  '【战斗】',
  '· 按先攻顺序来，轮到你时我会发一条带按钮的消息。',
  '· 动作、附赠动作、移动都说完了，点「结束回合」。只有这个角色的玩家本人点才算。',
  '· 「查看状态」：看大家的血量、资源和行动顺序。',
  '· 没轮到你就先说，我记下来，等你的回合再结算。借机攻击、反应随时可以喊。',
  '',
  '【分头行动】',
  '· 只有说了要去的人才会过去，其他人留在原地。',
  '',
  '【资源与休息】',
  '· 法术位、圣疗、诗人激励、生命骰都有记录，用之前说一声「用掉 xx」。',
  '· 「短休」「长休」直接说，我会结算。',
  '',
  '【判错了】',
  '· 大家同意的话说「卷回到 xx 之前」，或用 /dnd checkpoint 记检查点、/dnd undo 快速回退，不会硬改数字。',
  '',
  '【查规则】',
  '· /dnd search 火球术：给出 wiki 词条链接，法术、技能、职业特性、专长、怪物都能查。',
  '· /dnd spells 牧师：职业法术列表。',
  '· 回合按钮里的「法术/能力」列出你自己卡上的法术、职业动作与充能能力，带 wiki 链接；卡上还没有就找 DM 补。',
  `· wiki 首页：${RULES_WIKI}`,
  '',
  '命令：/dnd start｜new｜switch｜ruleset｜status｜combat｜map｜scene｜handouts｜handout｜checkpoint｜undo｜checkin｜delegate｜end｜dungeons｜search｜spells｜help',
].join('\n');

function formatArchiveTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '未知时间';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function dndCommand({ manager, config, logger }: CommandDeps): CategorizedCommand {
  return {
    name: 'dnd',
    category: 'qqbot',
    description: '跑团：开团/结团/切档/规则版本/团况/托管/检查点回退/战斗用量/玩法说明（用法: /dnd start|new|switch|ruleset|status|combat|map|scene|handouts|handout|checkpoint|undo|checkin|delegate|end|dungeons|search|spells|help）',
    handler: async (cmdCtx) => {
      const service = manager.dndService;
      if (service === undefined) return '跑团功能未启用（配置 dnd.enabled）';
      const { scope, peerId } = getScopePeer(cmdCtx);
      const key = manager.sessionKey(scope, peerId);
      const [sub = '', arg, ...more] = (cmdCtx.command?.raw ?? '').trim().split(/\s+/);
      const rest = [arg, ...more].filter((s): s is string => s !== undefined && s.length > 0).join(' ');
      // 带按钮的回复直接回这条 /dnd 消息（被动回复），不借会话里上一条消息的 msgId
      const target: ReplyTarget = { scope, targetId: peerId, msgId: cmdCtx.message.messageId, receivedAt: Date.now() };
      if (sub === 'combat') return manager.combatAgents?.report(key) ?? '战斗代理不可用。';

      // 查规则不需要开团，也不需要启用跑团服务之外的东西
      if (sub === 'search') {
        if (rest.length === 0) return `用法：/dnd search <词条>，如 /dnd search 火球术\nwiki 首页：${RULES_WIKI}`;
        return `📖 ${rest}：${wikiSearchUrl(rest)}`;
      }
      if (sub === 'spells') {
        if (rest.length === 0) {
          return ['📖 职业法表（点开是 wiki 搜索，标题对上会直接跳到词条页）：', ...SPELL_CLASSES.map((cls) => `${cls}：${wikiSearchUrl(`${cls}法术列表`)}`)].join('\n');
        }
        return `📖 ${rest}法表：${wikiSearchUrl(`${rest}法术列表`)}`;
      }

      if (sub === 'dungeons') {
        return ['可用模组：', ...service.library.list().map((a) => {
          const rooms = a.sites.reduce((n, s) => n + s.rooms.length, 0);
          return `- ${a.id}：${a.name}（${a.sites.length > 1 ? `${a.sites.length} 个场景，` : ''}${rooms} 个房间）`;
        })].join('\n');
      }

      if (sub === 'start' || sub === 'new') {
        let text: string;
        try {
          // blank 不带旧角色卡；5e/5r 指定新团规则版本；其余的词当模组 id
          const words = [arg, ...more].filter((s): s is string => s !== undefined && s.length > 0);
          let blank = false;
          let requestedRuleset: DndRuleset | undefined;
          let id: string | undefined;
          for (const w of words) {
            if (w === 'blank') {
              blank = true;
              continue;
            }
            const candidateRuleset = service.library.get(w) === undefined ? parseRuleset(w) : undefined;
            if (candidateRuleset !== undefined && requestedRuleset === undefined) {
              requestedRuleset = candidateRuleset;
              continue;
            }
            if (id === undefined) id = w;
          }

          let started: {
            campaign: ReturnType<typeof service.start>['campaign'];
            adventure: ReturnType<typeof service.start>['adventure'];
            resumed: boolean;
            alreadyActive?: boolean;
            carried: string[];
          };
          if (typeof manager.startDndSession === 'function') {
            const outcome = await manager.startDndSession({
              scope,
              peerId,
              ...(id !== undefined ? { adventureId: id } : {}),
              fresh: sub === 'new',
              keepParty: !blank,
              ...(requestedRuleset !== undefined ? { ruleset: requestedRuleset } : {}),
            });
            if (outcome.status === 'busy' || outcome.status === 'error') return outcome.message;
            started = outcome;
          } else {
            await manager.waitForDndTransition?.(scope, peerId);
            started = service.start(key, id, sub === 'new', {
              keepParty: !blank,
              ...(requestedRuleset !== undefined ? { ruleset: requestedRuleset } : {}),
            });
          }

          const { adventure, resumed, campaign, carried } = started;
          const activeRuleset = rulesetOf(campaign);
          if (started.alreadyActive === true) {
            const note = requestedRuleset !== undefined && requestedRuleset !== activeRuleset
              ? `\nℹ️ 已有团档沿用 ${rulesetLabel(activeRuleset)}，未修改版本；如需切换请发送 /dnd ruleset ${requestedRuleset}。`
              : '';
            return `🎲 「${adventure.name}」[${rulesetLabel(activeRuleset)}] 当前团已在进行中（补发签到请用 /dnd checkin，重开请用 /dnd new）。${note}`;
          }
          const party = campaign.characters.filter((ch) => ch.kind === 'pc').map((ch) => ch.name);
          const lines = [
            `🎲 ${resumed ? '继续' : '开团'}：${adventure.name} [${rulesetLabel(activeRuleset)}]`,
            resumed ? `队伍：${party.join('、') || '还没有角色'}` : adventure.hook,
          ];
          if (resumed && requestedRuleset !== undefined && requestedRuleset !== activeRuleset) {
            lines.push(`ℹ️ 已有团档沿用 ${rulesetLabel(activeRuleset)}，未修改版本；如需切换请发送 /dnd ruleset ${requestedRuleset}。`);
          }
          if (carried.length > 0) lines.push(`带上了 ${carried.length} 张角色卡：${carried.join('、')}（HP、资源、物品照旧）。想从空卡开始：/dnd new ${adventure.id} blank`);
          lines.push('', scope === 'group' ? '跑团期间 @ 我说你的行动。' : '直接说你的行动；还没有角色就先告诉我名字和职业。');
          text = lines.join('\n');
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
        // 群里：开团消息本身就是签到表（每次开团清空重来）；按钮不可用时退回纯文字
        if (scope === 'group' && await manager.dndButtons?.openCheckIn(key, target, text, true) === true) return { kind: 'noop' as const };
        return scope === 'group' ? `${text}\n还没有角色的先 @ 我说名字和职业来建卡。` : text;
      }

      if (sub === 'switch') {
        const rawTarget = rest.trim();
        if (rawTarget === '' || rawTarget.toLowerCase() === 'list') {
          const current = service.store.load(key);
          const archives = service.listArchives(key);
          const lines: string[] = ['🗂️ 本会话团档列表：'];
          if (current !== undefined) {
            const advName = service.library.get(current.adventureId)?.name ?? current.adventureId;
            const pcs = current.characters.filter((ch) => ch.kind === 'pc').map((ch) => ch.name);
            const stateTag = current.active
              ? (current.initiative !== undefined ? '进行中·战斗中' : '进行中')
              : (current.initiative !== undefined ? '停团中·战斗暂停' : '停团中');
            lines.push(`当前：${advName} [${rulesetLabel(rulesetOf(current))}]（${stateTag}）｜队伍：${pcs.join('、') || '空'}`);
          } else {
            lines.push('当前：无挂载团档');
          }
          if (archives.length === 0) {
            lines.push('', '暂无可切换的已归档团档（使用 /dnd new 开新团时，旧团会自动归档到这里）。');
          } else {
            lines.push('', '可切换归档（按归档时间从新到旧）：');
            for (const item of archives) {
              const combatTag = item.inCombat ? '·战斗暂停' : '';
              lines.push(`${item.index}. ${item.adventureName} [${rulesetLabel(item.ruleset)}]${combatTag}｜队伍：${item.pcNames.join('、') || '空'}｜归档于 ${formatArchiveTime(item.archivedAt)}`);
            }
            lines.push('', '用法：/dnd switch <编号|归档id|模组名>（进行中的团需先 /dnd end 暂停）');
          }
          return lines.join('\n');
        }
        try {
          let switchedTo: ReturnType<typeof service.switchArchive>['switchedTo'];
          let adventure: ReturnType<typeof service.switchArchive>['adventure'];
          let archivedPrevious: ReturnType<typeof service.switchArchive>['archivedPrevious'];
          if (typeof manager.switchDndSession === 'function') {
            const outcome = await manager.switchDndSession({ scope, peerId, target: rawTarget });
            if (outcome.status === 'busy' || outcome.status === 'error') return outcome.message;
            switchedTo = outcome.switchedTo;
            adventure = outcome.adventure;
            archivedPrevious = outcome.archivedPrevious;
          } else {
            await manager.waitForDndTransition?.(scope, peerId);
            ({ switchedTo, adventure, archivedPrevious } = service.switchArchive(key, rawTarget));
          }
          const advName = adventure?.name ?? switchedTo.adventureId;
          const pcs = switchedTo.characters.filter((ch) => ch.kind === 'pc').map((ch) => ch.name);
          const roomName = privateRooms(switchedTo).includes(switchedTo.currentRoom) ? '分队尚未共享'
            : (adventure !== undefined ? findRoom(roomGraph(adventure), switchedTo.currentRoom)?.name : undefined) ?? switchedTo.currentRoom;
          const lines: string[] = [];
          if (archivedPrevious !== undefined) {
            lines.push(`📦 原团档已归档：${archivedPrevious.adventureName} [${rulesetLabel(archivedPrevious.ruleset)}]（进度、回退栈与检查点已独立保留）`);
          }
          lines.push(`🔄 已切换团档：${advName} [${rulesetLabel(rulesetOf(switchedTo))}]`);
          lines.push(`队伍：${pcs.join('、') || '还没有角色'}｜位置：${roomName}${switchedTo.initiative !== undefined ? '（含暂停中的战斗）' : ''}`);
          lines.push('发送 /dnd start 即可继续跑这个团档。');
          return lines.join('\n');
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      }

      if (sub === 'ruleset') {
        const found = service.active(key) ?? service.saved(key);
        const rawTarget = rest.trim();
        if (rawTarget === '') {
          if (found === undefined) {
            return `📖 当前尚未开团；新开团默认规则版本为 ${rulesetLabel(service.defaultRuleset)}（可用 /dnd start [5e|5r] 指定）。`;
          }
          const current = rulesetOf(found.campaign);
          return `📖 当前团档规则版本：${rulesetLabel(current)}（${current}）${found.campaign.active ? '' : '，停团中'}。非战斗中可用 /dnd ruleset ${current === '5r' ? '5e' : '5r'} 切换。`;
        }
        const next = parseRuleset(rawTarget);
        if (next === undefined) {
          return `不支持的规则版本「${rawTarget}」，请使用 5e 或 5r（用法：/dnd ruleset [5e|5r]）。`;
        }
        if (found === undefined) {
          return `这个群还没有团档，请先用 /dnd start ${next} 开团（默认版本：${rulesetLabel(service.defaultRuleset)}）。`;
        }
        if (found.campaign.initiative !== undefined) {
          return `⚠️ 活跃战斗中严禁切换规则版本（当前为 ${rulesetLabel(rulesetOf(found.campaign))}），请先结束战斗后再使用 /dnd ruleset ${next}。`;
        }
        try {
          const outcome = service.store.update(
            key,
            (c) => setRuleset(c, next),
            `命令 切换规则版本 ${next}`,
            { allowPaused: true },
          );
          if (!outcome.changed) {
            return `📖 当前团档已是 ${rulesetLabel(outcome.after)}，无需切换。`;
          }
          service.forceNextSnapshot(key);
          service.onStateChange?.(key);
          return `🔄 已将团档规则版本从 ${rulesetLabel(outcome.before)} 切换为 ${rulesetLabel(outcome.after)}。`;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      }

      if (sub === 'end') {
        const summary = rest.trim() || undefined;
        if (typeof manager.endDndSession === 'function') {
          const outcome = await manager.endDndSession({
            scope,
            peerId,
            senderId: cmdCtx.message.senderId,
            target,
            ...(summary !== undefined ? { summary } : {}),
          });
          if (outcome.status === 'handed_off') return { kind: 'noop' as const };
          if (outcome.status === 'busy') return outcome.message ?? '⏳ 当前正在停团收尾或切换跑团状态，请稍后再试。';
          if (outcome.status === 'inactive') return '现在没有进行中的团。';
          return outcome.message;
        }
        try {
          const stopped = service.stop(key, summary);
          return stopped === undefined ? '现在没有进行中的团。' : { kind: 'noop' as const };
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      }

      if (sub === 'scene' || sub === 'handouts' || sub === 'handout' || (sub === 'map' && (arg === 'room' || arg === 'puzzle'))) {
        const found = service.active(key);
        if (!found) return '现在没有进行中的团。';
        const { campaign, adventure } = found;
        if (sub === 'scene') return arg === 'party'
          ? publicScene(sharedCampaign(campaign), adventure)
          : publicScene(campaign, adventure, cmdCtx.message.senderId);
        if (sub === 'handouts' || (sub === 'handout' && !rest)) {
          const titles = published(campaign, adventure).map(({ h }, i) => (i + 1) + '. ' + h.title);
          return titles.length ? '已出示讲义（/dnd handout 序号）\n' + titles.join('\n') : '暂无已出示的讲义。';
        }
        if (!service.sendImage) return '当前会话没有图片发送能力。';
        try {
          const view = sub === 'handout' ? 'handout' : arg === 'room' ? 'room' : 'puzzle';
          const grid = sub === 'map' && more.at(-1) === 'grid';
          const query = sub === 'handout' ? rest : (grid ? more.slice(0, -1) : more).join(' ');
          const media = await explorationMedia(campaign, adventure, service.mapDir, view, query,
            grid || undefined, cmdCtx.message.senderId);
          if (typeof media === 'string') return media;
          await service.sendImage(target, media.path, media.caption);
          return { kind: 'noop' as const };
        } catch (err) {
          logger?.warn('im-qqbot: 探索图片失败：' + String(err));
          return '玩家图片未能确认送达。请核对后重试，或用 /dnd scene 查看公开状态。';
        }
      }

      if (sub === 'status') {
        const found = service.active(key);
        if (found === undefined) return '现在没有进行中的团。';
        // markdown 发得出去就画站位图；发不出去退回纯文字的坐标列表
        if (await manager.dndButtons?.sendStatus(key, target, cmdCtx.message.senderId) === true) return { kind: 'noop' as const };
        return `🎲 ${found.adventure.name}\n${playerStatus(found.campaign, found.adventure, cmdCtx.message.senderId)}`;
      }

      if (sub === 'map') {
        const found = service.active(key);
        if (found === undefined) return '现在没有进行中的团。';
        const inCombat = found.campaign.initiative !== undefined;
        const explicitView = arg === 'battle' || arg === 'explore' ? arg : undefined;
        const view = explicitView ?? (inCombat ? 'battle' : 'auto');
        const roomQuery = explicitView === 'battle'
          ? more.join(' ').trim()
          : (explicitView === undefined && inCombat ? rest.trim() : '');
        let targetRoom: string | undefined;
        if (roomQuery.length > 0) {
          targetRoom = resolveBattleRoom(found.campaign, found.adventure, roomQuery);
          if (targetRoom === undefined || privateRooms(found.campaign).includes(targetRoom)) return `找不到已知房间「${roomQuery}」。`;
        }
        if (service.sendImage !== undefined) {
          const out = join(service.mapDir, `${key.replace(/[^a-zA-Z0-9_-]+/g, '_')}-cmd-${Date.now()}.png`);
          const globalEffects = service.globalEffects();
          let map: RenderedMap | undefined;
          try {
            map = await renderPartyMap(found.campaign, found.adventure, out, view, {
              globalEffects,
              ...(targetRoom !== undefined ? { room: targetRoom } : {}),
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            // 战斗图要场地图或已摆位；还没画就说一句，绝不退回对不上的探索文字图
            if (view === 'battle') {
              if (msg.includes('还没有场地图')) return `${msg}，等 DM 摆好位再看。`;
              logger?.warn(`im-qqbot: /dnd map 战斗图渲染失败: ${msg}`);
              return `战斗地图渲染失败（${msg}），可先用 /dnd status 查看团况。`;
            }
            logger?.warn(`im-qqbot: /dnd map 渲染失败，退回文字地图: ${msg}`);
          }
          if (map !== undefined) {
            try {
              await service.sendImage(target, map.path, mapCaption(found.campaign, found.adventure, map.kind, globalEffects, map.room));
              return { kind: 'noop' as const };
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              logger?.warn(`im-qqbot: /dnd map 发图失败: ${msg}`);
              if (view === 'battle') return `战斗地图发送失败（${msg}），请稍后重试 /dnd map。`;
            }
          }
        }
        // 没装 sharp 或者没接上发图：战斗中给文字团况/站位，不发对不上的探索文字图；平时退回文字地图
        if (view === 'battle' && inCombat) {
          return `🎲 ${found.adventure.name}\n${playerStatus(found.campaign, found.adventure, cmdCtx.message.senderId)}`;
        }
        return buildTextMap(sharedCampaign(found.campaign), found.adventure);
      }

      if (sub === 'checkpoint') {
        const found = service.active(key) ?? service.saved(key);
        if (found === undefined) return '这个群还没有团档，先用 /dnd start 开团。';
        if (arg === 'list') {
          const cps = service.store.checkpoints(key).slice(-10).reverse();
          if (cps.length === 0) return '还没有保存过检查点。用 /dnd checkpoint <名称> 保存一个。';
          return [
            '📌 已保存的检查点（新→旧，用 /dnd undo cp-N 一步回退）：',
            ...cps.map((cp) => `- ${cp.id}「${cp.name}」${cp.auto === true ? '[自动]' : '[手动]'}`),
          ].join('\n');
        }
        try {
          const cp = service.store.saveCheckpoint(key, rest.trim() || '手动检查点');
          return `📌 已保存检查点 ${cp.id}「${cp.name}」。需要回退时发送 /dnd undo ${cp.id}。`;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      }

      if (sub === 'undo') {
        const found = service.active(key) ?? service.saved(key);
        if (found === undefined) return '这个群还没有团档，先用 /dnd start 开团。';
        if (rest.length === 0 || arg === 'list') {
          const cps = service.store.checkpoints(key).slice(-8).reverse();
          const steps = service.store.snapshots(key).slice(-8).reverse();
          if (cps.length === 0 && steps.length === 0) return '没有可回退的检查点或改动记录。';
          const parts: string[] = [];
          if (cps.length > 0) {
            parts.push([
              '📌 检查点（/dnd undo cp-N 一步回退）：',
              ...cps.map((cp) => `- ${cp.id}「${cp.name}」${cp.auto === true ? '[自动]' : '[手动]'}`),
            ].join('\n'));
          }
          if (steps.length > 0) {
            parts.push([
              '⏪ 最近改动（/dnd undo N 回退前 N 步）：',
              ...steps.map((s, i) => `${i + 1}. ${sanitizeUndoLabel(s.label)}`),
            ].join('\n'));
          }
          return parts.join('\n\n');
        }
        try {
          if (/^\d+$/.test(rest)) {
            const count = Number(rest);
            const undone = service.store.undo(key, count);
            service.forceNextSnapshot(key);
            return [
              `⏪ 已回退最近 ${undone.length} 步：`,
              ...undone.map((l, i) => `${i + 1}. ${sanitizeUndoLabel(l)}`),
            ].join('\n');
          }
          const { checkpoint } = service.store.restoreCheckpoint(key, rest);
          service.forceNextSnapshot(key);
          return `⏪ 已回退到检查点 ${checkpoint.id}「${checkpoint.name}」（回退前状态已留档，误回退可发 /dnd undo 1 恢复）。`;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      }

      if (sub === 'checkin') {
        if (service.active(key) === undefined) return '现在没有进行中的团，先 /dnd start。';
        if (scope !== 'group') return '签到只在群里用。';
        if (await manager.dndButtons?.openCheckIn(key, target, '', false) === true) return { kind: 'noop' as const };
        return '签到按钮没开（配置 dnd.turnButtons，或机器人没有消息按钮权限）。';
      }

      if (sub === 'delegate') {
        const active = service.active(key);
        if (active === undefined) return '现在没有进行中的团，开团后再设置托管（收团后托管会自动解除）。';
        const args = [arg, ...more].filter((s): s is string => s !== undefined && s.length > 0);
        if (args.length === 0 || args[0] === 'list') {
          const pcs = active.campaign.characters.filter((ch) => ch.kind === 'pc');
          if (pcs.length === 0) return '当前团档里还没有 PC 角色卡。';
          return [
            '🤝 当前角色托管状态：',
            ...pcs.map((ch) => {
              const owner = ch.player ? `〈${ch.player}〉` : '（未绑玩家）';
              const tag = delegationTag(ch);
              return `- ${ch.name}${owner}：${tag !== undefined ? `[${tag}]` : '本人控制'}`;
            }),
            '',
            '用法：/dnd delegate dm｜/dnd delegate 队友角色名｜/dnd delegate none（改他人需管理员：/dnd delegate 角色名 目标）',
          ].join('\n');
        }
        const senderId = cmdCtx.message.senderId;
        const privileged = config !== undefined && isPrivilegedSender(senderId, config);
        let charName: string;
        let targetRaw: string;
        if (args.length === 1) {
          const owned = active.campaign.characters.filter((ch) => ch.kind === 'pc' && ch.playerId === senderId);
          if (owned.length === 0) {
            return '你还没有绑定 PC，请显式指定角色名：/dnd delegate <角色名> <dm|队友角色名|none>';
          }
          if (owned.length > 1) {
            return `你名下有多个 PC（${owned.map((ch) => ch.name).join('、')}），请指定角色名：/dnd delegate <角色名> <dm|队友角色名|none>`;
          }
          charName = owned[0]!.name;
          targetRaw = args[0]!;
        } else {
          charName = args[0]!;
          targetRaw = args.slice(1).join(' ');
        }
        const targetChar = findCharacter(active.campaign, charName);
        if (targetChar === undefined) return `找不到角色「${charName}」。发送 /dnd delegate 查看当前 PC 列表。`;
        if (targetChar.kind !== 'pc') return `只有 PC 可以设置托管：「${targetChar.name}」不是 PC。`;
        if (!privileged && !isControlledBy(targetChar, senderId)) {
          return `⚠️ 只有「${targetChar.name}」的绑定玩家本人、当前受托玩家或 bot 管理员可以修改其托管状态。`;
        }
        try {
          const reply = service.store.update(key, (c) => {
            const parsed = resolveDelegationInput(c, targetRaw);
            const res = setCharacterDelegation(c, targetChar.name, parsed);
            const updated = res.character;
            const tag = delegationTag(updated);
            if (tag !== undefined) {
              return `🤝 「${updated.name}」已设为 [${tag}]${isDmDelegated(updated)
                ? '（DM 可直接代为行动、结束回合与触发反应窗口，原玩家绑定保留）'
                : '（受托玩家与原玩家均可行动、回应反应与点击回合按钮；DM 也可按需 dm_override 覆盖，原玩家绑定保留）'}。`;
            }
            return res.changed
              ? `🤝 「${updated.name}」已解除托管，恢复原玩家控制。`
              : `「${updated.name}」当前已由原玩家控制，无需解除。`;
          }, `命令 托管 ${targetChar.name}`);
          service.forceNextSnapshot(key);
          return reply;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      }

      if (sub === 'help') return HELP;

      return USAGE;
    },
  };
}
