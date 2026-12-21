/** 剧情：dnd_story、dnd_lookup、dnd_chronicle、dnd_hook。 */
import { type ClockMilestone, FACTION_STATUSES, type FactionStatus, findNpc } from '../adventure.ts';
import {
type CharacterInput,pushLog,requireCharacter
} from '../campaign.ts';
import {
CHRONICLE_KINDS,
type ChronicleKind,
addEntry,
closeEntry,
formatEntry
} from '../chronicle.ts';
import {
CLOCK_CADENCES,
CLOCK_MODES,
type ClockCadence,
type ClockMode,
activeClocks,
addClock,
formatClock,
removeClock,
setClockValue,
tickClock,
} from '../clocks.ts';
import { findFaction, formatFaction, updateFaction } from '../factions.ts';
import { HOOK_TIERS,type HookResponse,addHook,closeHook,hookHint,hookLine,planHook,updateHook,useHook } from '../hooks.ts';
import { lookupModuleSource } from '../source-lookup.ts';
import { characterBrief, sheet } from './character-card.ts';
import { fetchSrd, srdMonsterInput } from './srd-data.ts';
import { applyClockFlags, lookup, npcSceneText, readChronicle, storyAction } from './story-lookup.ts';
import { int, str, strList, type ToolKit } from './shared.ts';
import { afterSceneEvent, handoutHint, type HandoutEvent } from './handout.ts';

export function registerStoryTools(kit: ToolKit): void {
  const { service, recordOf, mutate, whoOf, register } = kit;

  register(
    'dnd_story',
    'Update adventure story state by id (from 【团况】/`dnd_lookup`): begin (first scene), trigger, fact (`dnd_check` first then `passed=true`), lead, flag, quest (`rewarded` pays `to`), npc (attitude/room/met/alive, `join`/`fight` spawns sheet), chapter.',
    {
      action: { type: 'string', enum: ['begin', 'trigger', 'resolve', 'fact', 'lead', 'flag', 'quest', 'npc', 'chapter'] },
      defeated: { type: 'boolean', description: 'resolve only: explicitly adjudicated narrative kill of all device spawns in original room outside initiative. Never for retreat, removal or surrender.' },
      id: { type: 'string', description: 'Target id.' },
      on: { type: 'boolean', description: 'flag: true set (default), false clear.' },
      passed: { type: 'boolean', description: 'fact: required check passed.' },
      status: { type: 'string', enum: ['offered', 'active', 'completed', 'rewarded', 'failed'] },
      to: { type: 'string', description: 'quest(rewarded): recipient.' },
      attitude: { type: 'string', enum: ['friendly', 'indifferent', 'hostile'] },
      room: { type: 'string', description: 'npc: room id.' },
      met: { type: 'boolean' },
      alive: { type: 'boolean', description: 'npc: off-screen alive/dead.' },
      join: { type: 'boolean', description: 'npc: join party (creates ally sheet).' },
      fight: { type: 'boolean', description: 'npc: fight party (creates monster sheet).' },
      hp: {
        type: 'integer',
        description: 'npc(join/fight): starting HP (default full).',
      },
    },
    ['action'],
    async (args, exec) => {
      const action = String(args.action);
      const id = String(args.id ?? '').trim();
      // NPC 上场要 SRD 数据时先取回来（网络请求不能放进同步的 mutate 里）
      let srdBase: Omit<CharacterInput, 'name'> | undefined;
      if (action === 'npc' && (args.join === true || args.fight === true)) {
        const { adventure } = service.require(recordOf(exec).sessionKey);
        const stat = findNpc(adventure, id)?.stat;
        if (stat !== undefined && !('hp' in stat)) srdBase = srdMonsterInput(await fetchSrd('monsters', stat.srd));
      }
      const event: HandoutEvent = {};
      const result = mutate(exec, (c, adventure) => {
        const lines = storyAction(c, adventure, action, id, args, srdBase);
        if (adventure.handouts?.length) {
          if (action === 'begin') event.room = c.currentRoom;
          if (action === 'trigger') event.trigger = id;
          if (action === 'npc' && (args.met === true || args.join === true || args.fight === true)) event.npc = id;
        }
        for (const line of lines) pushLog(c, line);
        // NPC 第一次照面、入队、翻脸：DM 正要给他台词，这时候提来历最用得上
        const npc = action === 'npc' && (args.met === true || args.join === true || args.fight === true) ? findNpc(adventure, id) : undefined;
        const hint = npc === undefined ? undefined : hookHint(c, npcSceneText(npc));
        if (hint !== undefined) lines.push(hint);
        return lines.join('\n');
      });
      return event.room || event.trigger || event.npc ? afterSceneEvent(kit, exec, result, event) : result;
    },
  );

  register(
    'dnd_lookup',
    'Read adventure data (DM-only, never read aloud wholesale): npc/quest/site/room/leads/faction/adaptation/character (party sheets, also while paused)/source (bounded 3000-char read-only module source lookup; check room/npc cards first). Omit `id` to list.',
    {
      kind: { type: 'string', enum: ['npc', 'quest', 'site', 'room', 'leads', 'character', 'source', 'faction', 'adaptation'] },
      id: { type: 'string', description: 'Id/name (or source file keyword); omit to list.' },
      query: { type: 'string', description: 'source: keywords/section title (capped at 3000 chars).' },
      offset: { type: 'integer', minimum: 1, description: 'source(with id): 1-based start line.' },
      brief: { type: 'boolean', description: 'npc/room/faction/adaptation: compact summary.' },
    },
    ['kind'],
    (args, exec) => {
      const key = recordOf(exec, { allowConsultRead: true }).sessionKey;
      const found = service.active(key) ?? service.saved(key);
      if (found === undefined) throw new Error('这个群没有团档（或模组文件丢失）');
      const { campaign, adventure } = found;
      if (args.kind === 'source') {
        const id = str(args.id);
        const query = str(args.query);
        const offset = int(args.offset);
        return lookupModuleSource(
          {
            ...(adventure.dir !== undefined ? { dir: adventure.dir } : {}),
            ...(adventure.sourceDirs !== undefined ? { sourceDirs: adventure.sourceDirs } : {}),
            ...(adventure.adaptation !== undefined ? { adaptation: adventure.adaptation } : {}),
          },
          {
            ...(id !== undefined ? { id } : {}),
            ...(query !== undefined ? { query } : {}),
            ...(offset !== undefined ? { offset } : {}),
          },
        );
      }
      if (args.kind === 'character') {
        // 只给队伍这边的卡：怪物数值停团也不该顺手查出来
        const party = campaign.characters.filter((ch) => ch.kind !== 'monster');
        const id = str(args.id);
        if (id === undefined) return party.length === 0 ? '还没有角色卡。' : party.map((ch) => characterBrief(campaign, ch)).join('\n');
        const target = requireCharacter(campaign, id);
        if (target.kind === 'monster') throw new Error(`${target.name} 是怪物：开团时用 dnd_character show 查，停团不查怪物数值`);
        return args.brief === true ? characterBrief(campaign, target) : sheet(target, whoOf(exec), campaign);
      }
      const result = lookup(campaign, adventure, String(args.kind), str(args.id), args.brief === true);
      const id = str(args.id);
      const hint = args.kind === 'npc' && id ? handoutHint(adventure, { npc: findNpc(adventure, id)?.id }) : '';
      return hint ? result + '\n' + hint : result;
    },
  );

  register(
    'dnd_chronicle',
    'Long-term DM-only plot ledger. add: record improvised events/captives/promises/threads/backstory/rulings (paused: ruling/backstory only). search: keyword lookup before answering/denying past facts. list/close: view or settle open entries.',
    {
      action: { type: 'string', enum: ['add', 'search', 'list', 'close'] },
      text: { type: 'string', description: 'add: 1-sentence fact with names.' },
      kind: { type: 'string', enum: [...CHRONICLE_KINDS], description: 'add: default event (paused: ruling/backstory only).' },
      query: { type: 'string', description: 'search: space-separated keywords (any match).' },
      id: { type: 'integer', description: 'close: entry id.' },
      outcome: { type: 'string', description: 'close: resolution.' },
    },
    ['action'],
    (args, exec) => {
      const action = String(args.action);
      if (action === 'search' || action === 'list') {
        // 停团时也能查：收团后有人问「黑蜘蛛死了没」，查不了账本，DM 凭印象连着改了五次口
        const key = recordOf(exec, { allowConsultRead: true }).sessionKey;
        const found = service.active(key) ?? service.saved(key);
        if (found === undefined) throw new Error('这个群没有团档');
        return readChronicle(found.campaign, action, str(args.query));
      }
      if (action === 'add') {
        const key = recordOf(exec).sessionKey;
        const rawKind = str(args.kind);
        const kind = (rawKind ?? 'event') as ChronicleKind;
        if (rawKind !== undefined && !CHRONICLE_KINDS.includes(kind)) {
          throw new Error(`dnd_chronicle add 不认识的 kind: ${rawKind}（可用：${CHRONICLE_KINDS.join('/')}）`);
        }
        const isPaused = service.active(key) === undefined && service.saved(key) !== undefined;
        const allowPaused = kind === 'ruling' || kind === 'backstory';
        if (isPaused && !allowPaused) {
          throw new Error('停团期 dnd_chronicle add 只允许补记本桌裁定（kind="ruling"）和角色背景（kind="backstory"）；剧情事件请开团（/dnd start）后再记');
        }
        return mutate(exec, (c) => {
          if (!c.active && kind !== 'ruling' && kind !== 'backstory') {
            throw new Error('停团期 dnd_chronicle add 只允许补记本桌裁定（kind="ruling"）和角色背景（kind="backstory"）；剧情事件请开团（/dnd start）后再记');
          }
          const entry = addEntry(c, { text: String(args.text ?? ''), kind });
          return `已记：${formatEntry(entry)}`;
        }, { allowPaused });
      }
      return mutate(exec, (c) => {
        if (action === 'close') {
          const id = int(args.id);
          if (id === undefined) throw new Error('dnd_chronicle close 要给 id');
          return `已了结：${formatEntry(closeEntry(c, id, str(args.outcome)))}`;
        }
        throw new Error(`dnd_chronicle 不认识的 action: ${action}`);
      });
    },
  );

  register(
    'dnd_hook',
    'Player-provided PC backstory hooks (never invent). add: matter + trigger words (2+ chars); matches surface 【DM · 背景钩子】. Tiers: 1 detail, 2 NPC line, 3 message, 4 dilemma (plan first), 5 person appears (plan + ask player + `player_ok=true`). use/plan/update/list/close.',
    {
      action: { type: 'string', enum: ['add', 'update', 'list', 'plan', 'use', 'close'] },
      character: { type: 'string', description: 'PC name (omit for list).' },
      id: { type: 'integer', description: 'Hook id.' },
      text: { type: 'string', description: 'add/update: hook text; plan: how/when.' },
      keys: { type: 'array', items: { type: 'string' }, description: 'add/update: trigger words.' },
      tier: { type: 'integer', description: 'plan/use: 1-5.' },
      response: { type: 'string', enum: ['bit', 'ignored'], description: 'use: player reaction.' },
      player_ok: { type: 'boolean', description: 'use(tier 5): player agreed.' },
    },
    ['action'],
    (args, exec) => {
      const action = String(args.action);
      if (action === 'list') {
        const key = recordOf(exec).sessionKey;
        const found = service.active(key) ?? service.saved(key);
        if (found === undefined) throw new Error('这个群没有团档');
        const pcs = found.campaign.characters.filter((ch) => ch.kind === 'pc');
        const lines = pcs.flatMap((ch) => (ch.hooks ?? []).map((h) => ({ ch, h })))
          .sort((a, b) => Number(a.h.closed === true) - Number(b.h.closed === true) || (a.h.usedAt ?? 0) - (b.h.usedAt ?? 0))
          .map(({ ch, h }) => `- ${hookLine(ch, h)}`);
        const none = pcs.filter((ch) => (ch.hooks ?? []).every((h) => h.closed === true)).map((ch) => ch.name);
        return [
          lines.length > 0 ? `背景钩子（最久没碰的在前）：\n${lines.join('\n')}` : '还没有背景钩子。',
          none.length > 0 ? `还没留过（或都了结了）：${none.join('、')}。有机会问问玩家角色有什么放不下的事。` : '',
          `档位：${HOOK_TIERS.slice(1).map((t, i) => `${i + 1} ${t}`).join('；')}`,
        ].filter(Boolean).join('\n');
      }
      return mutate(exec, (c) => {
        const ch = requireCharacter(c, String(args.character ?? ''));
        const id = int(args.id);
        const needId = (): number => {
          if (id === undefined) throw new Error(`dnd_hook ${action} 要给 id`);
          return id;
        };
        if (action === 'add') {
          const hook = addHook(ch, String(args.text ?? ''), strList(args.keys) ?? []);
          addEntry(c, { kind: 'backstory', text: `${ch.name} 的背景钩子 #${hook.id}：${hook.text}` });
          return `已挂上：${hookLine(ch, hook)}`;
        }
        if (action === 'update') {
          const keys = strList(args.keys);
          return `已改：${hookLine(ch, updateHook(ch, needId(), { ...(str(args.text) !== undefined ? { text: str(args.text)! } : {}), ...(keys !== undefined ? { keys } : {}) }))}`;
        }
        if (action === 'plan') {
          const tier = int(args.tier) ?? 0;
          const hook = planHook(ch, needId(), tier, String(args.text ?? ''));
          return `已记下打算：${hookLine(ch, hook)}${tier === 5 ? `\n演之前先问 ${ch.player ?? ch.name} 同不同意，点头了再 use player_ok=true。` : ''}`;
        }
        if (action === 'use') {
          const tier = int(args.tier) ?? 0;
          const response = str(args.response) as HookResponse | undefined;
          const hook = useHook(ch, needId(), tier, { ...(response !== undefined ? { response } : {}), playerOk: args.player_ok === true });
          addEntry(c, { kind: 'backstory', repeatable: true, text: `${ch.name} 的钩子 #${hook.id}（${hook.text.slice(0, 30)}）演到第 ${tier} 档：${HOOK_TIERS[tier]}${response === 'bit' ? '，玩家接了' : (response === 'ignored' ? '，玩家没接' : '')}` });
          const next = response === 'ignored' ? '玩家没接，过一阵再碰，别连着推。' : '';
          return `已记：${hookLine(ch, hook)}${next ? `\n${next}` : ''}`;
        }
        if (action === 'close') {
          const hook = closeHook(ch, needId());
          addEntry(c, { kind: 'backstory', text: `${ch.name} 的钩子 #${hook.id} 了结：${hook.text}` });
          return `已了结：${hookLine(ch, hook)}`;
        }
        throw new Error(`dnd_hook 不认识的 action: ${action}`);
      });
    },
  );

  register(
    'dnd_clock',
    'DM-only world/faction strategic clocks (countdown/progress, milestones, auto-settled by `dnd_rest`; works active or paused). add/tick/set/list/remove.',
    {
      action: { type: 'string', enum: ['add', 'tick', 'set', 'list', 'remove'] },
      id: { type: 'integer', description: 'tick/set/remove: clock id.' },
      key: { type: 'string', description: 'add/tick/set/remove: unique clock key.' },
      name: { type: 'string', description: 'Clock name (required for add; query for tick/set/remove).' },
      effect: { type: 'string', description: 'add: DM-only event on trigger.' },
      mode: { type: 'string', enum: [...CLOCK_MODES], description: 'add: countdown (default) or progress.' },
      ticks: { type: 'integer', minimum: 1, description: 'add: total ticks (default 1).' },
      initial: { type: 'integer', minimum: 0, description: 'add: initial value (0..ticks).' },
      cadence: { type: 'string', enum: [...CLOCK_CADENCES], description: 'add: default long_rest (countdown) or manual (progress).' },
      repeat: { type: 'boolean', description: 'add: auto-reset after firing.' },
      milestones: {
        type: 'array',
        description: 'add: optional stage milestones [{at, text, setFlags?}].',
        items: {
          type: 'object',
          properties: {
            at: { type: 'integer', minimum: 1 },
            text: { type: 'string' },
            setFlags: { type: 'array', items: { type: 'string' } },
          },
          required: ['at', 'text'],
          additionalProperties: false,
        },
      },
      notes: { type: 'string', description: 'add: optional DM notes.' },
      steps: { type: 'integer', description: 'tick: non-zero steps (positive advances, negative rewinds/delays; default 1).' },
      value: { type: 'integer', minimum: 0, description: 'set: target value (current in progress mode, remaining in countdown mode).' },
      include_closed: { type: 'boolean', description: 'list: include closed clocks.' },
    },
    ['action'],
    (args, exec) => {
      const action = String(args.action ?? '');
      if (action === 'list') {
        const key = recordOf(exec).sessionKey;
        const found = service.active(key) ?? service.saved(key);
        if (found === undefined) throw new Error('这个群没有团档');
        const list = args.include_closed === true ? (found.campaign.clocks ?? []) : activeClocks(found.campaign);
        if (list.length === 0) return '当前没有世界/派系时钟。';
        const lines = list.map((ck) => {
          const base = `- ${formatClock(ck)}`;
          if (ck.milestones === undefined || ck.milestones.length === 0) return base;
          const reached = new Set(ck.reachedMilestones ?? []);
          const msText = ck.milestones
            .map((m) => `@${m.at}/${ck.total}${reached.has(m.at) ? '[已触发]' : ''}:${m.text}${m.setFlags?.length ? `(flag:${m.setFlags.join(',')})` : ''}`)
            .join('；');
          return `${base}\n  里程碑：${msText}`;
        });
        return `【DM · 世界/派系时钟】\n${lines.join('\n')}`;
      }
      return mutate(exec, (c, adventure) => {
        if (action === 'add') {
          const rawMode = str(args.mode);
          if (rawMode !== undefined && !CLOCK_MODES.includes(rawMode as ClockMode)) {
            throw new Error(`dnd_clock add 不认识的 mode: ${rawMode}（可用：${CLOCK_MODES.join('/')}）`);
          }
          const rawCadence = str(args.cadence);
          if (rawCadence !== undefined && !CLOCK_CADENCES.includes(rawCadence as ClockCadence)) {
            throw new Error(`dnd_clock add 不认识的 cadence: ${rawCadence}（可用：${CLOCK_CADENCES.join('/')}）`);
          }
          let milestones: ClockMilestone[] | undefined;
          if (args.milestones !== undefined) {
            if (!Array.isArray(args.milestones)) throw new Error('dnd_clock add 的 milestones 必须是数组');
            milestones = args.milestones.map((raw, idx) => {
              if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
                throw new Error(`dnd_clock milestones[${idx}] 必须是对象`);
              }
              const obj = raw as Record<string, unknown>;
              const at = int(obj.at);
              if (at === undefined) throw new Error(`dnd_clock milestones[${idx}] 缺少整数 at`);
              const setFlags = strList(obj.setFlags ?? obj.set_flags);
              return {
                at,
                text: String(obj.text ?? ''),
                ...(setFlags !== undefined && setFlags.length > 0 ? { setFlags } : {}),
              };
            });
          }
          const clock = addClock(c, {
            ...(str(args.key) !== undefined ? { key: str(args.key)! } : {}),
            name: String(args.name ?? ''),
            effect: String(args.effect ?? ''),
            ...(rawMode !== undefined ? { mode: rawMode as ClockMode } : {}),
            ...(int(args.ticks) !== undefined ? { ticks: int(args.ticks)! } : {}),
            ...(int(args.initial) !== undefined ? { initial: int(args.initial)! } : {}),
            ...(rawCadence !== undefined ? { cadence: rawCadence as ClockCadence } : {}),
            repeat: args.repeat === true,
            ...(milestones !== undefined ? { milestones } : {}),
            ...(str(args.notes) !== undefined ? { notes: str(args.notes)! } : {}),
          });
          return `已登记世界时钟：${formatClock(clock)}`;
        }
        const ref = int(args.id) ?? str(args.key) ?? str(args.name);
        if (ref === undefined) throw new Error(`dnd_clock ${action} 需要提供 id、key 或 name`);
        if (action === 'tick') {
          if (args.steps !== undefined && int(args.steps) === undefined) {
            throw new Error('dnd_clock tick 的 steps 必须是整数');
          }
          const steps = int(args.steps) ?? 1;
          if (steps === 0) throw new Error('dnd_clock tick 的 steps 不能为 0');
          const res = tickClock(c, ref, steps);
          const flagLines = applyClockFlags(c, adventure, res.setFlags);
          return [...res.lines, ...flagLines].join('\n');
        }
        if (action === 'set') {
          const value = int(args.value);
          if (value === undefined) throw new Error('dnd_clock set 需要提供整数 value');
          const res = setClockValue(c, ref, value);
          const flagLines = applyClockFlags(c, adventure, res.setFlags);
          return [...res.lines, ...flagLines].join('\n');
        }
        if (action === 'remove') {
          const removed = removeClock(c, ref);
          return `已移除世界时钟：#${removed.id}「${removed.name}」`;
        }
        throw new Error(`dnd_clock 不认识的 action: ${action}`);
      }, { allowPaused: true });
    },
  );

  register(
    'dnd_faction',
    'DM-only campaign faction table (standing, discrete status, notes; never expose raw table to players). list/show (active, paused, or consult read-only); update/adjust/note (active or paused, undo-safe).',
    {
      action: { type: 'string', enum: ['list', 'show', 'update', 'adjust', 'note'] },
      id: { type: 'string', description: 'Faction id, name, or alias.' },
      name: { type: 'string', description: 'Faction display name (query or improvised faction name).' },
      category: { type: 'string', description: 'Optional category/tag filter (list) or summary tag.' },
      status: { type: 'string', enum: [...FACTION_STATUSES], description: 'Discrete faction status.' },
      standing: { type: 'integer', description: 'Set standing value directly (mutually exclusive with delta).' },
      delta: { type: 'integer', description: 'Adjust standing relatively (+/-).' },
      notes: { type: 'string', description: 'DM notes for this faction.' },
      append: { type: 'boolean', description: 'true appends to existing notes; false replaces.' },
      reason: { type: 'string', description: 'Optional change reason for faction & campaign log.' },
      create: { type: 'boolean', description: 'update: allow creating a new improvised faction.' },
      summary: { type: 'string', description: 'Optional short DM summary.' },
      goal: { type: 'string', description: 'Optional faction goal.' },
    },
    ['action'],
    (args, exec) => {
      const action = String(args.action ?? '');
      if (action === 'list' || action === 'show') {
        const key = recordOf(exec, { allowConsultRead: true }).sessionKey;
        const found = service.active(key) ?? service.saved(key);
        if (found === undefined) throw new Error('这个群没有团档（或模组文件丢失）');
        const { campaign, adventure } = found;
        if (action === 'list') {
          const category = str(args.category)?.toLowerCase();
          const all = Object.values(campaign.factions ?? {});
          const filtered = category === undefined
            ? all
            : all.filter((f) => [f.id, f.name, f.summary ?? '', f.notes ?? '', ...(f.aliases ?? [])]
              .some((s) => s.toLowerCase().includes(category)));
          if (filtered.length === 0) {
            return category !== undefined ? `当前没有匹配分类「${str(args.category)}」的势力。` : '当前战役没有势力记录。';
          }
          return ['【DM · 势力表】', ...filtered.map((f) => `- ${formatFaction(f, false)}`)].join('\n');
        }
        const query = str(args.id) ?? str(args.name);
        if (query === undefined) throw new Error('dnd_faction show 需要提供 id 或 name');
        const faction = findFaction(campaign, adventure, query);
        if (faction === undefined) throw new Error(`找不到势力「${query}」`);
        return formatFaction(faction, true);
      }

      if (!['update', 'adjust', 'note'].includes(action)) {
        throw new Error(`dnd_faction 不认识的 action: ${action}`);
      }

      return mutate(exec, (c, adventure) => {
        const rawStatus = str(args.status);
        if (rawStatus !== undefined && !FACTION_STATUSES.includes(rawStatus as FactionStatus)) {
          throw new Error(`dnd_faction 无效态势 status: ${rawStatus}（可用：${FACTION_STATUSES.join('/')}）`);
        }
        const standing = int(args.standing);
        const delta = int(args.delta);
        if (args.standing !== undefined && standing === undefined) {
          throw new Error('dnd_faction standing 必须是整数');
        }
        if (args.delta !== undefined && delta === undefined) {
          throw new Error('dnd_faction delta 必须是整数');
        }
        if (action === 'adjust' && delta === undefined && standing === undefined) {
          throw new Error('dnd_faction adjust 需要提供整数 delta（或 standing）');
        }
        if (action === 'note' && args.notes === undefined) {
          throw new Error('dnd_faction note 需要提供 notes');
        }
        const res = updateFaction(c, adventure, {
          ...(str(args.id) !== undefined ? { id: str(args.id)! } : {}),
          ...(str(args.name) !== undefined ? { name: str(args.name)! } : {}),
          ...(str(args.summary) !== undefined
            ? { summary: str(args.summary)! }
            : (str(args.category) !== undefined ? { summary: str(args.category)! } : {})),
          ...(str(args.goal) !== undefined ? { goal: str(args.goal)! } : {}),
          ...(standing !== undefined ? { standing } : {}),
          ...(delta !== undefined ? { delta } : {}),
          ...(rawStatus !== undefined ? { status: rawStatus as FactionStatus } : {}),
          ...(typeof args.notes === 'string' ? { notes: args.notes } : {}),
          ...(args.append === true ? { appendNotes: true } : {}),
          ...(str(args.reason) !== undefined ? { reason: str(args.reason)! } : {}),
          ...(args.create === true ? { create: true } : {}),
        });
        return `${res.lines.join('\n')}\n${formatFaction(res.faction, true)}`;
      }, { allowPaused: true });
    },
  );
}
