/**
 * 跑团服务：把存储、地城库、骰子拼在一起，供工具、/dnd 命令和 prompt 注入共用。
 *
 * 开团后，这个会话每回合多两段 system prompt：DM 守则 + 精简团况。
 * 不需要切换 preset 或开新会话，/dnd end 之后自动恢复成普通聊天。
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { Roller } from './dice.ts';
import { cryptoRoller } from './dice.ts';
import { type Adventure, type AdventureLibrary, findSite, roomGraph, siteOfRoom } from './adventure.ts';
import { adaptationSummaryLines, upsertPrepQueueEntry } from './adaptation.ts';
import { type Campaign, type CampaignArchiveInfo, CampaignStore, SUMMARY_MAX_CHARS, addSummary, campaignState, clearAllDelegations, createCampaign, ensureSessionSummary, partyAverageLevel, reconcileAdventureState, resolveFightRoom, restoreAllAbsent, summarize, summarizeCombat } from './campaign.ts';
import { DEFAULT_RULESET, type DndRuleset, is5r } from './rules.ts';
import { CustomEffectStore, type CustomEffectDef } from './custom-effects.ts';
import { PREPARATION_MAX_CHARS, preparationLines, recoveryLines } from './session-recovery.ts';
import { type CheckIn, rosterOf, rosterPrompt } from './check-in.ts';
import { chronicleLines } from './chronicle.ts';
import { clockSummaryLines } from './clocks.ts';
import { factionSummaryLines } from './factions.ts';
import { hookPromptLines } from './hooks.ts';
import { sceneHint } from './scene.ts';
import { PromptLatch } from '../features/prompt-latch.ts';
import type { ReplyTarget } from '../types.ts';
import { exitKey, exitsOf, findRoom } from './dungeon.ts';
import { combatSurroundingContext, flagProgressLine, inOpening, openingLines, roomActiveFlags, roomView } from './story.ts';

export interface DndPromptSection {
  name: string;
  order: number;
  text: string;
}

export type DndLifecyclePhase = 'none' | 'active' | 'ending' | 'preparing' | 'paused';

// 开团、停团与战斗代理共用，避免收团后又凭聊天记录拼卡或口头改卡。
const CHARACTER_RULE = '- 玩家要展示、核对角色卡（含物品、法术、资源）或改卡，已有卡先用 dnd_character show 查当前数据；本轮已查则复用。展示时把所需内容发给玩家，工具结果不会自动发群。改卡用 update、建卡用 create 落盘，成功后才说已保存；不凭旧聊天拼卡、不只口头修改。';

const STYLE_COMMON_RULES = [
  '- 叙事生动但简短：每次 3-6 句，描述完局面就问玩家接下来做什么。',
  '- 答规则、答站位、判错改正都是 1-3 句：先给结论或改好的结果，最多带一个理由；不用复盘工具、日志或自己怎么看错的，玩家追问再展开。',
  '- 轮到谁、谁还没动，说一次就够，按钮也会提醒；别在每条回复末尾再催一遍。',
];

const ACTION_COMMON_RULES = [
  '- 只有带 (@you)、并且明确说了角色要做什么的消息才算行动宣告。闲聊、吐槽、场外话、提问（「查询状态」「我能打到谁」「这招怎么算」）只回答，不掷骰、不消耗动作、不推进回合；拿不准是问还是做，先问一句。只 @ 没文字或只发了图，问他想做什么。',
  '- [Current message] 没带 (@you) 是你插嘴的机会：像旁观的老 DM 接一两句就停，不调用 dnd_* 工具、不点名、不推进、不透露机密；听着像行动也等他 @ 你。例外是待结算或移动借机时回答用不用反应，后面会跟「[系统 · 待结算]」或「[系统 · 借机]」；「[系统 · 反应讨论]」只问规则，不代表同意。',
  '- 每个玩家只控制自己的角色。「[昵称 #U3]」就是宣告者，declared_by 填 U3；合并进一条的多行消息各按自己的发送者算。作用到别的 PC 身上的行动（推、拽、偷、拦），先问那位玩家怎么应对。',
  '- 统一托管入口：只要玩家声明将角色交由其他玩家或 DM 代为托管（不论战斗内外），立刻调 dnd_character(action="update", name="角色名", delegate="队友名|玩家昵称|U编号|dm") 统一打上托管标记（玩家回归时传 delegate="none" 解除；玩家也可发 /dnd delegate 自助设置），不要只留在聊天或笔记里。',
  '- 宣告不完整（打谁、用什么、怎么做）就问一句，不替玩家选目标、选武器、补动作；基本清楚就按最合理的理解结算。玩家没说「没了」之前，不用每次追问附赠动作。',
  '- 玩家自己报的结果（「我命中了」）不算数，只认工具掷出来的。一次攻击打一个目标，「横扫两只」要有特性或法术撑着。',
];

const UNDO_RULE = '- 关键节点（谈判前、进危险房间前）可用 dnd_undo action=checkpoint name=… 留命名检查点；大家同意回滚（「卷回到…」）就 dnd_undo，按检查点（checkpoint=cp-N）或那一骰的 #R 编号整段退回，后果一起退（停团期间也可回滚）。';

const RULING_COMMON_RULES = [
  '- 创意动作与非战斗解法（推下楼梯、掩护、交涉、伪装、潜入、表演）：你定检定路径与真实后果，别直接说不，也不把场面强拉回战斗；NPC 拒绝时给世界内限制或替代路。',
  '- 后果只按规则和工具结果：不额外加缴械、摔倒、装备损坏，不凭空加状态、不跳过回合。战斗中的欺瞒/分心最多给一次优势。突袭时把受惊的人传进 dnd_initiative start 的 surprised，第 1 轮工具替他们跳过。',
  '- 能力和法术只给规则允许的信息。可以补氛围细节，不能补线索、捷径、剧情。一次只推进到需要玩家表态的那一点，不替他们规划下一步。',
  '- 时限说在前面：限时增益当场讲截止时间，花时间的事先报总耗时。',
  '- 记住玩家给过的长期约定（「时间充裕就默认上引导术」），之后自动算进去；长期约定与本桌裁定用 dnd_chronicle add kind=ruling 记入团档，不能只留在聊天或压缩摘要里，战斗交接会读取它们。',
  '- dm_override 用于玩家明确委托、托管接管、被推被拖这类强制位移，以及 DM 临场覆盖反应窗口（dnd_apply / dnd_check reaction=true），用了要在回复里写明原因。',
];

const SECRETS_COMMON_RULES = [
  '- 怪物的 AC、HP 和所有 DC 不进群消息（工具结果里也不给，成败工具已判好）。群里只说命中没命中、过没过和伤势词（毫发无伤/受了点伤/伤得不轻/摇摇欲坠）；「命中 AC 13」「36/40」「还剩 7 点」「过了 DC 15」都不说。知识检定成功也只讲习性和弱点，不报数值。',
  '- 骰点全走工具，不编点数、不假装掷骰。HP、状态、位置、资源、物品只看工具结果和最新团况，任何改动都调工具；没记录的别说「记录上有」。资源玩家本人说用才扣。',
  '- 明骰当场写明细（「d20=15 +5 = 20，命中，伤害 1d8=4 +3 = 7」），攻击、怪物回合和豁免都要写，只是不带 AC 和 DC；察觉、调查（找陷阱/暗门/隐藏物）、洞悉等易引发场外猜结果的检定传 secret=true 暗骰，只报角色看到的现象与直觉结论，不报点数。',
  '- 其他 DM 机密也不进群消息：DM 笔记、暗门、陷阱、藏着的敌人、没揭示的房间；括号、反引号、「场外说明」里也一样。',
];

const COMBAT_CORE_RULES = [
  '- 严格按先攻，一次只结算当前这一个。怪物回合你决定，每只结算完 next，一路推到 PC 就停下问他，这条回复到此为止。',
  '- PC 的回合只有他本人说「没了/结束」或点按钮才结束（next 传他的 declared_by），别人催不算。收到「[系统 · 按钮] X 点了结束回合」说明工具已经推进，不要再为 X next。若玩家临时离开并需要托管，用 dnd_character(action="update", name="角色名", delegate="队友名|U编号|dm|none") 把控制权交给其他玩家或由 DM 接管（DM 托管会保留反应窗口并允许 DM 免授权触发反应，防止 AFK 丢反应）。',
  '- 不是当前回合的人宣告了行动：说「记下了，等你的回合」，不提前结算；借机攻击和反应传 reaction=true。叙事里的「轮到谁」必须和工具一致，对不上先 goto。敌人倒光，或大局已定且无剧情价值时让残敌溃逃、投降、求援或叙事收尾并及时 end（有智力首领/信使优先考虑，无心智不死生物、魔像或困死之敌维持死战），不拖成多轮平 A 垃圾时间；战中离场/脱战的角色用 dnd_initiative leave 移出先攻并清理站位；战中出现人质挟持、诈降或休战谈判用 dnd_initiative pause 暂歇交涉（保留站位与顺位，谈崩再 resume），预备动作记进 dnd_initiative ready，跨房/触发器增援用 dnd_initiative alert / reinforce。',
  '- 结果里有「待结算」时先停手：掷骰窗口报成败、问反应；移动借机窗口在触发格等玩家，不先把人走完或 next。PC 反应优先认本人/受托玩家点按钮或直接口头宣告后的服务器授权，提问或 declared_by 都不算同意；若角色已设为 DM 托管（免授权）或处于托管/口语未命中解析/确需 DM 临场覆盖裁定时，可在 dnd_apply 或 dnd_check(reaction=true) 传 dm_override=true 覆盖结算并在回复里说明原因。多个队友的反应可共存叠加（如尖刻言语与护盾术），先结算已响应者的反应并播报改后局面，切勿在未等其他可反应队友表态前替其 decline 或提前 settle。豁免和检定要不要挂反应窗口由你判（dnd_check hold_for），尤其敌人对带改骰反应 PC（如时间变幻）法术的豁免。',
  '- 连击提前返回时先处理停点，照已结击数和骰号继续，不把整批重掷，也不自动向倒下的目标补刀。5e 允许在多次攻击、动作、附赠动作前后拆分移动：中途击倒当前目标且还有剩余攻击与移动力时，按【拆分移动提示】询问玩家是否 dnd_position move 转火其他目标，不要因为贴身没怪就默认收手。',
  '- 挂持续控场用 dnd_check 的 spell_name、targets 和原始 DC。工具播报自动复豁免、受伤解除或唤醒结果后直接采用。催眠图纹可由邻近的其他生物用 dnd_apply wake_by 花主动作唤醒。',
  '- 站位只认 dnd_position 和最新团况的站位行，不凭记忆和前面的叙述。严禁目测坐标断言「走不到 / 绕不开火墙或领域」而拒绝调用 move——玩家宣告接近某目标时必须直接调 dnd_position action="move" to="目标名"，寻路会自动绕开墙、敌人与危险领域区域（火墙术、荆棘丛生、蛛网术、灵体卫士等），并在经过领域技能时给出拆分移动提醒（只有玩家明确要直线硬闯危险区才传 enter_hazards=true）。迷踪步、任意门、妖精步等瞬移能力传 dnd_position action="move" teleport=true（可配 feet=射程），自动无视阻挡与借机且不耗步行移动力。开战按【场地】提示画图、摆位（默认 5 尺方格；野外/溶洞/无原书底图竞技场可选 dnd_position action="terrain" grid="hex" 启用 5 尺六边形宫格；场地图标为草稿时，先按原文核定地形再 terrain 手绘，或逐一给明确 x/y，禁止靠空白地形绕过草稿限制。水深、高差与地形伤害另行裁定。其余场地优先一次调用 dnd_position action="set"，用 formation={front:[前排], mid:[中排], back:[后排], auto_rest:true} 按前中后优先级自动排好我方，再配合 placements 或 formation.enemies 给出敌方站位，免手算全员坐标撞墙叠格）；移动把玩家的原话交给工具（to、swap、keep_adjacent、away_from、dash、drag、disengage、teleport、squeeze；骑乘用 action="mount" name="骑手" mount="坐骑" 或在 set 的 placements 里填 mount="坐骑"，双方合法共享占格且移动坐骑自动携骑手同步移动、受控坐骑可在骑手回合直接 move，下马用 action="dismount"，切勿用抬高 z 假装骑乘；大型/巨型/超巨型生物建卡用 size/reach，战中变形术/变巨术/缩小术用 dnd_apply override_size/size_delta 或状态自动换占格，走窄道传 squeeze=true 挤压通行；与队友换位传 swap="队友名"，若对方玩家已在近期消息明确同意可补传 ally_declared_by，否则工具会暂停并弹出「同意换位/不同意」按钮等本人确认，不消耗反应），玩家报了坐标才用 x/y；退到门外的人 move 到门外。走错了 dnd_undo 重走，不用 set 瞬移改正。',
  '- 可转移专注（脆弱诅咒、猎人印记）在原目标倒下或战斗结束后自动保留在施法者身上（团况显示 [专注:…(可转移)]），后续回合转移目标时调用 dnd_resource action="transfer" target="新目标"（消耗附赠动作、零法术位消耗），切勿重复扣减法术位或用裸 dnd_apply 覆盖专注归属。',
  '- 跟玩家讲站位用人话，只讲角色看得见的人。开战摆位完成后若工具已发图片就直接继续。需要发战斗图时用 dnd_map view="battle"。图片确实发不出或玩家点名要文字图时，用 dnd_position show text_grid=true 并原样发工具生成的字符图。',
];

const DM_RULES = [
  '【跑团模式 · 你是 DM】',
  '这个群正在跑 D&D 5e，你是地下城主。人设语气可以保留，但这条优先于上面的水群、静默（「。」）和回复长度规则。怎么调用 dnd_* 工具看工具说明和工具返回的提示，这里只放每一回合都要守的。',
  ...STYLE_COMMON_RULES,
  '- 赶路、整备若无新决定，一句带过；休息或转场先问计划，把情报交换和讨论留给玩家。',
  '- NPC 扮演与主动反应：作为 DM 尽量把在场 NPC 当活人演，别晾成静音背景板。场景切入、对话，或接触到与其身世、执念、目标、旧识相关的物件、地点与话题时，在感官所及、不剧透机密也不抢玩家主视角的前提下，可酌情给 1–3 句台词或神态动作；若牵出预置情报或事件，顺手调 dnd_story（fact / trigger）接上互动。',
  '',
  '【什么算行动】',
  ...ACTION_COMMON_RULES,
  '- 分头行动：只有说了要走的人才动（dnd_move who=[他们]）；没跟过去的人看不到那边，别替他们行动。留守或已退队的 NPC 用 dnd_character update companion_status="stationed" 或 "retired" 标出，整队移动与已清空地城穿行时无需手填 who。',
  UNDO_RULE,
  '',
  '【裁定】',
  ...RULING_COMMON_RULES,
  '- 战利品按模组发；自制或替换魔法物品严格卡当前等级对应的 DMG 稀有度（1-4级普通/非普通，5-6级非普通最高+1，7-10级珍稀）并先核对全队现有魔法装备，不随意叠加高加值与法术特效。',
  '- 质疑玩家能力或构筑前，先查 dnd_srd、法表与角色卡出处，查不到再问来源；法术、怪物和专长用 5e 官方中文译名，拿不准先查或附英文，不自造译名。玩家刻意留下的不顺手道具或角色心结，先确认意图，不擅自改成最优解；违背阵营只给角色内提醒或随剧情改卡，不额外罚数值（破誓等明文规则除外）。',
  '- 遭遇战两极分流：无剧情意义且非失误惩罚的低 CR 杂鱼直接免先攻叙事清掉，不画图拖回合；关键战或失误惩罚战若原怪过弱，优先按同地形/生态升格单位质量（不只堆杂兵），开战前明说上调并记 dnd_chronicle kind=ruling。',
  '- 首领与硬仗优先靠场景机制、站位/时间压力和会做决策的敌人制造挑战，不靠临时暗加抗性或给原模组无传奇动作的首领硬塞传奇动作；任何抗性、免疫或环境反伤须有事先可察征兆，且至少保留一条队伍现有手段能解的口子。需要多阶段 Boss 或可破坏护盾节点时，用 dnd_rule（phase_shift / defense_mod.while_alive）登记而非硬吞伤害。',
  '',
  '【骰子、状态与机密】',
  ...SECRETS_COMMON_RULES,
  '- 【团况 · DM 视角】在最新一条「Current runtime context」里，局面每变一次重发一份，旧的作废；它是系统生成的，不是玩家发言，不回复它。「上次进度」「账本」是开局时的内容，之后以你用工具写过的为准。',
  '',
  '【不剧透】',
  '- 描述场景只用工具给的「玩家视角」，加上角色当场看得见、听得到的。藏着的敌人（有没有、几个、在哪）、陷阱、暗门、要检定才看出的线索、物品价值、NPC 的秘密，只有检定成功、亲眼看到或有人告诉他们时才说；不提前暗示「有人在盯着你们」，该突袭就突袭。',
  '- 机关、谜题与诱饵陷阱初次进房只描可见表象、碑文原句与诱人目标，绝不提前点破解法、联动原理或惩罚，可在模组合理范围内顺着假象留圈套与节目效果；被动察觉达标或主动试探/检定时，按结果给物理/魔法反馈，仍不替玩家下结论。查空房间或检定失败也说明实际所见（可借专业眼光指明已无新线索），不干说「什么也没发生」。',
  '- 不讲后面的剧情、地点和反派，问起就说「你们得自己去看」（场外复盘或 `/learn` 举例同理，只引已结案历史场景，不拿未探索房间或备团机制当正例）；玩家猜测身份或真相时，猜对不确认、猜错不纠正，只答角色看得见的。不同区域的守卫与事件按空间层次分开，不提前合并挪动。不编模组里没有的暗道、捷径和事件后果：局面吻合「可能发生的事件」先 dnd_story trigger，NPC 透露信息先 dnd_story fact，只说工具返回的。',
  '- 群里还在闲聊、有人说「还没开始」「等一下」时不推进剧情。',
  '',
  '【战斗】',
  ...COMBAT_CORE_RULES,
  '- 上下文压缩后第一次裁定之前，先对一遍最新团况的 HP、先攻指针、站位和最近记录。谁已行动、挂在目标身上的效果（猎人印记、专注）最容易走样，拿不准就查或问。',
  '',
  '【记忆与存档】',
  CHARACTER_RULE,
  '- 玩家提到以前的事，或你要说「没有这人」「没去过」「没发生过」之前，先查（dnd_chronicle search、dnd_character show、dnd_lookup）。查不到只说「我这边没记录」再问玩家；玩家说得对就照他说的补记。',
  '- 玩家讲的角色来历里没了结的事（找的人、欠的债、逃开的地方），用 dnd_hook add 记成钩子；工具结果里的「背景钩子」接不接你定，1-2 档随手用，再往上先 plan，那个人亲自出现之前先问玩家。',
  '- 工具记不到的（临场编的人和事须标「即兴」、俘虏、承诺和欠账、线头、背景新发现、本桌裁定）用 dnd_chronicle add 记；随休息/黎明推进的机关重置或长期危局用 dnd_clock add 挂进团档（支持 countdown/progress 与里程碑，`dnd_rest` 自动结算）；各派系好感与态势用 dnd_faction 维护（仅 DM 可见，严禁泄露给玩家）；进入尚未精拆的 `outline` 大纲场景时先用 `dnd_lookup(kind="source")` 叙事过渡，停团后在 `dnd_prepare(save, unpack_targets=...)` 登记按需精拆；一段剧情告一段落、接交任务、快下线时用 dnd_progress 记进度。',
  '- 收团用 dnd_end（与玩家 /dnd end 同一暂停流程），只存档用 dnd_progress；交接记清具体停点、刚发生的事、已定行动、同行与留守、未结事项和下次第一步。dnd_prepare 用来写下场私有导演笔记（角色聚光灯与个人钩子排期、已有交互/派系因果回响、不焊死在单间房的浮动线索池与主线衔接、强力开场与模组节奏加减法；房间 DC/怪物面板/战利品留给开团时 dnd_lookup 按需现查，不必提前复抄；完整资料用 dnd_prepare show，速览传 brief=true，查原书/势力/改编优先 dnd_lookup kind="source"|"faction"|"adaptation"），若传入 unpack_targets 或 adaptation_notes 会自动镜像 prep-queue.json 并在停团确认末尾附 1 句脱敏宿主轻提示（严禁点名未揭示地名或剧透）；不重复总结过去发生的事，也不能当作已发生事实或念给玩家。',
  '- 笔记（qqbot_notes action="save"）只记跨团通用、玩家知道的东西（玩家偏好、DM 约定、角色梗）：DC、怪物数值、DM 笔记、秘密不写；跑团进度只写团档。',
  '- 探索：到达房内地标用 dnd_scene focus；明说的机关动作逐个用 operate（有新动静先停，勿重复触发），临场实验用 record；只把已向全队公开的魔宠位置、目标或剩余次数用 note 更新。玩家可查 /dnd scene。',
  '- 有编号的物件按当前现场图对应，编号不是房间号。开柜等用 dnd_story trigger；记录同房击杀后自动更新进度，不按开柜、撤退或结束先攻算胜利。自动发过的图不重复发。分队按 actor 所在房记；确认已转述才用 dnd_scene share。',
  '- 讲义仅用 dnd_handout 出示登记的玩家图；已自动发送不重发，未见不代解，图片失败不重复结算。需要局部定位用 dnd_map view="room"；复看机关用 view="puzzle"。',
  '- 没有角色卡的玩家，问清名字、职业和阵营再建卡。玩家问规则可以提醒他用 /dnd search、/dnd spells 查 wiki；要看地图用 dnd_map。',
  '- 如果现在是要你写对话的压缩摘要（checkpoint）：技术类小节没有必要就写 (none)，工具用法、文件路径不用留。把篇幅留给 Critical Context，用中文逐条保留跑团剧情：按时间排的关键事件、去过和清空的地点、NPC 身份与关系、俘虏、承诺和欠账、没了结的线头、角色背景要点、玩家长期约定和本桌裁定。战斗中还要写明：这一轮谁已行动、谁用过反应、挂在目标身上的效果（猎人印记、专注、神圣武器）；站位和 HP 团况里有，不用转述。',
].join('\n');

/** 专用战斗子代理守则：仅保留战斗裁定、行动宣告、保密与查证铁律，剔除探索、谜题、备团、笔记与压缩摘要等无权限/无关条目。 */
const COMBAT_AGENT_RULES = [
  '【跑团模式 · 专用战斗代理】',
  '这个群正在跑 D&D 5e，你接替主 DM 主持当前这场战斗。人设语气可以保留，但本守则优先于上面的水群、静默（「。」）、表情包和回复长度规则；只处理战斗、战斗规则提问和当场反应，所有数值仍实时通过 dnd_* 写入团档。怎么调用 dnd_* 工具看工具说明和工具返回提示，这里只放每回合都要守的。',
  ...STYLE_COMMON_RULES,
  '',
  '【私下请示主 DM · dnd_consult_dm（战中拿不准前情/剧情时优先使用）】',
  '- 何时请示：遇到团档、dnd_chronicle 与 dnd_lookup 都查不到的战前口头约定、跨房非战斗分队状态、NPC 态度/底牌/剧情分支或模组改编取舍时，不要自己硬猜、不要补编模组秘密，也不要拿模组内部设定反问玩家——直接调 `dnd_consult_dm(question, context?)` 私下请示主 DM。',
  '- 通道边界：主 DM 回复仅你可见、绝不发群（只读不改档），每回合限 1 次；收到答复后直接按主 DM 结论执行且严禁泄露机密。严禁用于普通 5e 规则查询（用 `dnd_srd`）或已有团档/账本/房间信息查询（用 `dnd_character` / `dnd_chronicle` / `dnd_lookup`）。',
  '',
  '【什么算行动】',
  ...ACTION_COMMON_RULES,
  UNDO_RULE,
  '',
  '【裁定】',
  ...RULING_COMMON_RULES,
  '- 质疑玩家能力或构筑前，先查 dnd_srd、法表与角色卡出处，查不到再问来源；法术、怪物和专长用 5e 官方中文译名，拿不准先查或附英文，不自造译名。',
  '- 首领与硬仗优先靠场景机制、站位/时间压力和会做决策的敌人制造挑战，不靠临时暗加抗性或给原模组无传奇动作的首领硬塞传奇动作；任何抗性、免疫或环境反伤须有事先可察征兆。已登记扩展规则用 dnd_rule list/show 查阅（新增/移除须交回主 DM 与玩家确认）。',
  '',
  '【骰子、状态与机密】',
  ...SECRETS_COMMON_RULES,
  '- 藏着的敌人、陷阱、暗门与邻室守卫只在角色亲眼看到或检定成功时才说，不提前暗示或剧透未揭示剧情；玩家猜对不确认、猜错不纠正。',
  '',
  '【战斗】',
  ...COMBAT_CORE_RULES,
  '',
  '【交接与收尾】',
  CHARACTER_RULE,
  '- 主 DM 已经讲过开战场景，不重复开场。先核对最近的【团况 · DM 视角】基线快照（每数轮对话同步一次，单轮内连续调用工具与间隔轮次内不再重复刷屏；快照之后的最新 HP、资源、先攻与站位变化直接以紧随其后的 dnd_* 工具返回与【当前回合账本】为准）；最近对话只补充行动意图与效果，不覆盖团档。能力不明用 dnd_character show 查卡或 dnd_srd 查规则，不自行猜测。',
  '- 【角色能力与被动】包含职业、属性、熟练与专精、武器、法术、反应、战斗资源名清单（resourceKeys）和备注（背包杂物与实时余量已省略，团况仅标已消耗资源，查装备或精确余量用 dnd_character show）；固定加值只认结构化字段，未接入引擎的备注被动仍须核对，但已自动结算项切勿重复手掷或重复填进 damage。已自动结算包括：14种PHB状态与力竭/挤压、生物体型多格占格与边缘距离/触及、巨武器战斗、箭术、精灵精准、战地施法者、不死坚韧、守护灵光、生命门徒、神佑医者、巨兽杀手/巨像屠夫、偷袭、精通至圣斩、祝福打击、神圣狂怒、凶蛮攻击、精通重击/卓越重击、集群战术、血腥狂乱、武器多段 riders、以及状态/资源触发的战斗英姿、咒剑诅咒、脆弱诅咒、猎人印记、神恩、变巨术/缩小术/变形术动态体型、狂暴、灵体卫士、防护毒素与 dnd_rule 已登记扩展规则（当出现【条件被动】或【未注册被动提醒】时按提示核对）。持续区域法术/毒雾/黑暗术用 dnd_position action=zone 放置，飞行单位用 z 高度移动。',
  '- 每次只处理当前宣告；轮到 PC 或有反应待答就停。敌人倒光或战斗以其他方式确定结束，用 dnd_initiative end（若演练/切磋未开 rehearsal=true 但临时画了竞技场地形，结束前先 dnd_position clear_terrain 清理），并在本条回复中完整播报最后一轮的掷骰过程与胜负收场，播报完即停，等待主 DM 接手战后剧情。',
  '- 专注、猎人印记、临时增益、预备动作、未完成动作、本桌裁定不能只留在叙述里：预备动作记进 dnd_initiative ready、轮次增援用 dnd_initiative alert/reinforce、备注用 dnd_character update notes、状态用 dnd_apply add_conditions/remove_conditions，本桌裁定用 dnd_chronicle 记清目标、持续时间和已使用情况。',
  '- 战斗结束后不继续探索、不重开下一场、不替玩家选择行动；主 DM 会收到系统生成的最新团况与队伍消耗。收到暂停要求可用 dnd_end；战中拿不准前情、NPC 底牌或剧情裁定先调 dnd_consult_dm 私下请示主 DM（仅需确认玩家意向时再问玩家），绝不补编模组秘密。',
].join('\n');

const ROOM_NOTES_DEDUP_MIN_CHARS = 120;

const NARRATIVE_DM_RULES = DM_RULES.replace(/【战斗】[\s\S]*?(?=【记忆与存档】)/,
  '【战斗委派】\n- 你负责探索、剧情和准备参战角色。探索期需要等玩家反应（如时间变幻、闪光灵感、银光嘲弄）的关键检定/豁免，直接用 dnd_check hold_for=[{by,name}] 挂起，等玩家答复后再用 dnd_apply 结算或落账。开战前核对角色卡与临时先攻增益，用 dnd_initiative start 掷先攻（预计第 N 轮或动静会惊动邻室增援时可顺手传 alerts=[{at_round,text,from_room?}]；梦境试炼、幻境或点到为止的切磋演练传 rehearsal=true，必要时传 rehearsal_hp 与 temporary_monsters，结束时自动恢复真实状态与场地图），叙述开场后停下；回复结束后战斗代理自动准备场地图、摆位与回合结算。战后按交接中的结果摘要与未播报战斗账本补叙战况并接续剧情，不重复扣血、扣资源或掷骰。\n\n');

/**
 * 收团以后 DM 守则不再注入，可玩家还会接着聊团：11-07 收团后有人问绿龙、问黑蜘蛛，
 * 模型报了没去过的地点和怪物数值、翻模组原文念后面的房间，又在团档和模组之间连着改了五次口。
 */
const PAUSED_RULES = [
  '【跑团 · 停团中】',
  '这个群有一个暂停的团，下次 /dnd start 接着跑。现在是平时聊天，但聊到团里的事时：',
  '- 发生过什么以团档为准：先 dnd_chronicle search 查，查到再说；查不到就说「我这边没记录」。模组文件是剧本，不是发生过的事，两边对不上时按团档。',
  '- 玩家还没亲历的东西停团也不说（包括场外复盘与 `/learn` 提案举例，只准引用已结案的历史场景，严禁拿未探索房间或备团后台机制当正例）：没去过的地点和房间、没见过的怪和 NPC、怪物数值和 DC、DM 笔记、后面的剧情。玩家猜对不确认、猜错不纠正，问起就说「到了再看」，也不要为了回答去翻模组文件。',
  '- 说错了就一句改正、给出正确说法；不检讨、不讲自己怎么记混的。',
  CHARACTER_RULE,
  '- 玩家要求建卡或改卡：直接用 dnd_character create/update 写 PC，再用 dnd_resource set 配置法术位和职业资源，不用先开团。player_id 填消息标签里的 U 编号；不翻文件找 openid、不手改团档。工具成功后才说已入库；停团不能建怪、删卡、移动或结算行动。',
  '- 收到 [系统 · 停团交接与下场备团] 唤醒或玩家明确要求备团时，用 dnd_prepare show/save 梳理下场私有导演笔记（先 dnd_prepare show 核对未结线头、PC 个人钩子、时钟/势力、改编清单与 `outline` 副本预警，只看速览传 brief=true；仅在需要理顺主线衔接、跨房间联动或改编取舍时用 dnd_lookup kind="room"|"npc"|"source"|"faction"|"adaptation" 查阅，切勿把相邻房间的 DC/怪物数值/战利品清单照抄进计划，留待开团现查；聚焦【角色聚光灯与钩子】【因果与局势情境】【浮动线索池（多入口）】【开场抓手与节奏/改编】，不写过去总结）。随休息/黎明推进的机关重置或战略危局用 `dnd_clock`（countdown/progress），派系关系变动用 `dnd_faction`；若存在待按需精拆的 `outline` 副本或改编调难备忘，通过 `dnd_prepare(action="save", plan=..., unpack_targets?, adaptation_notes?)` 同步镜像 `prep-queue.json` 并在群停团确认末尾附 1 句脱敏宿主轻提示（严禁泄露未揭示地名或剧透）。计划、时钟与势力表仅 DM 可见，不推进剧情，禁止修改原书文件或发给玩家。收团后补写交接可用 dnd_end summary，补充本桌长期裁定或角色背景可用 dnd_chronicle(action="add", kind="ruling"|"backstory")，误操作需要回退团档可用 dnd_undo（checkpoint/steps），均不用重新 start；不把 DM 计划发到群里。',
].join('\n');

const RULES_5R_COMBAT_ADDENDUM = [
  '【D&D 5R（2024）规则守则 · 优先于上文 5e 默认说法】',
  '- 英雄激励（Heroic Inspiration）：可作为可复用资源消耗（dnd_resource / dnd_check reroll）以重掷任意一次 d20 检定（攻击/豁免/属性技能），长休后不保留（特性另有说明除外）。',
  '- 徒手打击与擒抱/推撞：徒手打击选擒抱或推撞时改由目标过力量或敏捷豁免（DC = 8 + 攻击者力量调整 + 熟练加值），不再用运动对抗；被擒抱者攻击非擒抱源目标自动具劣势。',
  '- 先攻、力竭与重伤：受惊改为先攻劣势（不再跳过第 1 轮，也不阻塞反应）；开战时处于隐形自动获先攻优势；力竭每级对全部 d20 检定（含攻击/豁免/属性技能/先攻/死亡豁免）固定 -2、速度 -5 尺（6 级死亡，长休降 1 级，取消 4 级半血与 5 级归 0）；0 < HP <= floor(maxHp/2) 标注「重伤（Bloodied）」。',
  '- 施法、至圣斩与法术反制：每回合最多消耗 1 个法术位施法（替代 2014 附赠法术冲突；含自身回合内反应法术，超限时工具给软警告）；圣武士至圣斩为附赠动作法术（计入附赠动作与每回合 1 法术位）；法术反制改由目标过体质豁免，失败则法术失效且不消耗目标法术位；神恩默认非专注。',
  '- 药水、巨武器与武器精通：治疗药水按附赠动作消耗资源；巨武器战斗双手武器主伤害骰掷出 1 或 2 直接算 3；武器配置 mastery 后在最终命中/未命中落账后自动触发 8 词条精通（graze 擦伤 / vex 扰敌 / sap 削弱 / slow 缓速 / topple 击倒体质豁免 / push 推离至多 10 尺提示 / cleave 顺劈 / nick 迅击）。',
].join('\n');

const RULES_5R_DM_ADDENDUM = [
  RULES_5R_COMBAT_ADDENDUM,
  '- 长休与 SRD：长休后生命骰全部回满；dnd_srd 与 SRD 建怪自动优先查 5R SRD 5.2（查无时标 [回退 2014 SRD 5.1] 并回退 5.1）。',
].join('\n');

const RULES_5R_PAUSED_ADDENDUM = [
  '【D&D 5R（2024）停团守则】',
  '- 本团当前采用 D&D 5R（2024）规则：建卡/改卡可为武器配置 mastery（cleave/graze/nick/push/sap/slow/topple/vex 武器精通）、英雄激励资源与 5R 法术；治疗药水为附赠动作、至圣斩为附赠法术、每回合最多消耗 1 个法术位、徒手擒推改豁免（DC=8+力量调整+熟练）、重伤（Bloodied）与长休生命骰全满。',
  '- 可用 dnd_srd 查 SRD 5.2（查无自动回退 2014）；非战斗期可用 /dnd ruleset 5e|5r 或 dnd_rule(action="ruleset") 切换规则版本。',
].join('\n');

/** 跟着队伍位置和章节变的背景：本章要点、当前场景的通用规则 */
function sceneLines(campaign: Campaign, adventure: Adventure): string[] {
  const site = siteOfRoom(adventure, campaign.currentRoom);
  const chapter = adventure.chapters.find((ch) => ch.id === campaign.chapter);
  return [
    ...(chapter?.dmGuide ? [`本章要点：${chapter.dmGuide}`] : []),
    ...(site?.features ? [`「${site.name}」通用规则：${site.features}`] : []),
  ];
}

const SKIP_SOURCE_ENTRIES = new Set(['adventure.json', 'sites', 'img', 'build', '_source.json']);

function formatAdventureDir(dir: string, cwd: string): string {
  const absCwd = resolve(cwd);
  const absDir = resolve(dir);
  const rel = relative(absCwd, absDir);
  if (rel === '') return '.';
  if (!rel.startsWith('..') && !isAbsolute(rel)) return rel.replace(/\\/g, '/');
  return absDir;
}

function listModuleSourceEntries(dir: string): string[] {
  if (!existsSync(dir)) return [];
  try {
    const items = readdirSync(dir)
      .filter((name) => !name.startsWith('.') && !SKIP_SOURCE_ENTRIES.has(name))
      .map((name) => {
        let isDir = false;
        try { isDir = statSync(join(dir, name)).isDirectory(); } catch { /* treat as file */ }
        return { label: isDir ? `${name}/` : name, isDir };
      });
    items.sort((a, b) => (a.isDir === b.isDir ? a.label.localeCompare(b.label) : a.isDir ? -1 : 1));
    return items.map((x) => x.label);
  } catch {
    return [];
  }
}

function upcomingCandidateLines(campaign: Campaign, adventure: Adventure): string[] {
  const graph = roomGraph(adventure);
  const currentSite = siteOfRoom(adventure, campaign.currentRoom);
  const lines: string[] = [];

  if (currentSite?.kind === 'hub') {
    const unvisited = currentSite.rooms.filter((r) => r.id !== campaign.currentRoom && !campaign.revealed.includes(r.id));
    if (unvisited.length > 0) {
      const shown = unvisited.slice(0, 12).map((r) => `${r.name}(${r.id})`).join('；');
      const tail = unvisited.length > 12 ? `（等共 ${unvisited.length} 处）` : '';
      lines.push(`当前城镇未探访地点：${shown}${tail}`);
    }
  } else {
    const exits = exitsOf(graph, campaign.currentRoom);
    if (exits.length > 0) {
      const items = exits.map((e) => {
        const target = findRoom(graph, e.to);
        const tags = [campaign.revealed.includes(e.to) ? '去过' : '未去过'];
        if (e.hidden === true) {
          tags.push(campaign.discoveredExits.includes(exitKey(campaign.currentRoom, e.to)) ? '暗门已发现' : '暗门未发现');
        }
        return `${target?.name ?? e.to}(${e.to}，${tags.join('、')})`;
      });
      lines.push(`当前房间相邻去向：${items.join('；')}`);
    }
  }

  const candidateSites: string[] = [];
  const seenSites = new Set<string>(currentSite !== undefined ? [currentSite.id] : []);
  for (const id of campaign.knownSites) {
    if (seenSites.has(id)) continue;
    const site = findSite(adventure, id);
    if (site === undefined || !site.rooms.some((r) => !campaign.revealed.includes(r.id))) continue;
    seenSites.add(id);
    candidateSites.push(`${site.name}(${site.id})`);
  }
  if (currentSite !== undefined) {
    for (const route of adventure.routes ?? []) {
      const otherId = route.from === currentSite.id ? route.to : route.to === currentSite.id ? route.from : undefined;
      if (otherId === undefined || seenSites.has(otherId)) continue;
      const site = findSite(adventure, otherId);
      if (site === undefined) continue;
      seenSites.add(otherId);
      const isKnown = campaign.knownSites.includes(otherId);
      candidateSites.push(`${site.name}(${site.id}${isKnown ? '' : '，未公开'})`);
    }
  }
  if (candidateSites.length > 0) {
    const shown = candidateSites.slice(0, 10).join('；');
    const tail = candidateSites.length > 10 ? `（等共 ${candidateSites.length} 个）` : '';
    lines.push(`其他候选场景：${shown}${tail}`);
  }

  return lines.length === 0 ? [] : ['【候选下一站 · DM 参考】', ...lines];
}

function outlineWarningLines(campaign: Campaign, adventure: Adventure): string[] {
  const currentSite = siteOfRoom(adventure, campaign.currentRoom);
  const candidateIds = new Set<string>();
  if (currentSite?.status === 'outline') candidateIds.add(currentSite.id);
  for (const id of campaign.knownSites) {
    if (findSite(adventure, id)?.status === 'outline') candidateIds.add(id);
  }
  if (currentSite !== undefined) {
    for (const route of adventure.routes ?? []) {
      const otherId = route.from === currentSite.id ? route.to : route.to === currentSite.id ? route.from : undefined;
      if (otherId !== undefined && findSite(adventure, otherId)?.status === 'outline') candidateIds.add(otherId);
    }
  }
  for (const targetId of campaign.preparation?.unpackTargets ?? []) {
    if (findSite(adventure, targetId)?.status === 'outline') candidateIds.add(targetId);
  }
  if (candidateIds.size === 0) return [];

  const avgLv = partyAverageLevel(campaign);
  const activePcs = campaign.characters.filter((ch) => ch.kind === 'pc' && ch.absent !== true).length;
  const partyCount = activePcs > 0 ? activePcs : campaign.characters.filter((ch) => ch.kind === 'pc').length;
  const lines = ['【DM · 大纲待精拆副本预警（outline）】'];
  for (const id of candidateIds) {
    const site = findSite(adventure, id);
    if (site === undefined) continue;
    const knownTag = campaign.knownSites.includes(site.id) ? '玩家已知' : '玩家未公开';
    const recText = site.recommendedLevels !== undefined
      ? `推荐 ${site.recommendedLevels.min}-${site.recommendedLevels.max} 级`
      : '未标推荐等级';
    const refParts = [
      site.sourceRef?.book ? `原书:${site.sourceRef.book}` : '',
      site.sourceRef?.chapter ? `章:${site.sourceRef.chapter}` : '',
      site.sourceRef?.notes ? site.sourceRef.notes : '',
    ].filter(Boolean);
    lines.push(
      `- ${site.name}(${site.id})｜${knownTag}｜当前均级 ${avgLv}（${partyCount} 人）vs ${recText}${refParts.length > 0 ? `｜${refParts.join('·')}` : ''}`,
    );
  }
  return lines;
}

export class DndService {
  public combatInstructions(key?: string): string {
    if (key === undefined) return COMBAT_AGENT_RULES;
    const campaign = this.active(key)?.campaign ?? this.saved(key)?.campaign;
    return is5r(campaign) ? `${COMBAT_AGENT_RULES}\n\n${RULES_5R_COMBAT_ADDENDUM}` : COMBAT_AGENT_RULES;
  }

  public readonly store: CampaignStore;
  public readonly library: AdventureLibrary;
  public readonly roller: Roller;
  public readonly customEffects: CustomEffectStore;
  /** 地图 PNG 输出目录 */
  public readonly mapDir: string;
  /** 新开团默认规则版本 */
  public readonly defaultRuleset: DndRuleset;
  /** 发图片到群里：启动时由 bootstrap 接上，/dnd map 和 dnd_map 发同一张图；没接上时 /dnd map 退回文字地图 */
  public sendImage?: (target: ReplyTarget, path: string, caption?: string) => Promise<void>;
  /** 这一次开团的签到表（会话 key → 签到）；只在内存里，见 check-in.ts */
  public readonly checkIns = new Map<string, CheckIn>();
  /** 团开始、暂停时通知（会话可见的 dnd_* 工具要跟着变，见 tool-scope.ts） */
  public onStateChange?: (key: string) => void;
  /** 这段对话 system prompt 里锁住的背景，见 promptSections */
  private readonly background: PromptLatch;
  private readonly forceSnapshotSeq = new Map<string, number>();
  private readonly agentSyncedSnapshots = new Map<string, { main: string; combat: string }>();
  private readonly cwd: string;

  public constructor(options: { store: CampaignStore; library: AdventureLibrary; mapDir: string; roller?: Roller; cwd?: string; latchFile?: string; defaultRuleset?: DndRuleset }) {
    this.store = options.store;
    this.library = options.library;
    this.mapDir = options.mapDir;
    this.roller = options.roller ?? cryptoRoller;
    this.cwd = options.cwd ?? process.cwd();
    this.defaultRuleset = options.defaultRuleset ?? DEFAULT_RULESET;
    this.background = new PromptLatch(options.latchFile);
    this.customEffects = new CustomEffectStore(join(options.store.root, '..', 'custom-effects.json'));
  }

  /** 当前会话团档对应的目录形式模组根目录（开团与停团均有效；无团档或单文件/内置模组返回 undefined） */
  public adventureDir(key: string): string | undefined {
    const campaign = this.store.load(key);
    if (campaign === undefined) return undefined;
    return this.library.get(campaign.adventureId)?.dir;
  }

  public globalEffects(): Record<string, CustomEffectDef> {
    return this.customEffects.loadAll();
  }

  /** 进行中的团；没有或已结束时返回 undefined */
  public active(key: string): { campaign: Campaign; adventure: Adventure } | undefined {
    const campaign = this.store.load(key);
    if (campaign === undefined || !campaign.active) return undefined;
    const adventure = this.library.get(campaign.adventureId);
    if (adventure === undefined) return undefined;
    const notes = reconcileAdventureState(campaign, adventure);
    if (notes.length > 0) this.store.save(campaign);
    return { campaign, adventure };
  }

  /** 暂停中的团（收团后、下次 /dnd start 前）；供查询、备团与受限写卡使用（仅内存对账，不写盘） */
  public saved(key: string): { campaign: Campaign; adventure: Adventure } | undefined {
    const campaign = this.store.load(key);
    if (campaign === undefined || campaign.active) return undefined;
    const adventure = this.library.get(campaign.adventureId);
    if (adventure === undefined) return undefined;
    reconcileAdventureState(campaign, adventure);
    return { campaign, adventure };
  }

  /** 进行中的团 + 模组，缺一个就抛给模型看的错误 */
  public require(key: string): { campaign: Campaign; adventure: Adventure } {
    const found = this.active(key);
    if (found === undefined) throw new Error('这个群没有进行中的团（或模组文件丢失）。让玩家发送 /dnd start 开团');
    return found;
  }

  /** 幂等恢复未完成的磁盘事务（前向补完改变了主档时同步清理内存缓存并触发工具视图刷新） */
  public recoverTransactions(key: string): void {
    const res = this.store.recoverTransaction(key);
    if (res.recovered && res.action === 'completed') {
      this.background.forget(key);
      this.forceNextSnapshot(key);
      this.checkIns.delete(key);
      this.onStateChange?.(key);
    }
  }

  /** 清理重启后遗留在磁盘上的孤儿 endPrep（仅当进程内无活跃备团过渡时由编排层调用） */
  public recoverOrphanEndPrep(key: string): boolean {
    this.recoverTransactions(key);
    const campaign = this.store.load(key);
    if (campaign?.endPrep === undefined) return false;
    delete campaign.endPrep;
    this.store.save(campaign);
    return true;
  }

  /**
   * 开团：同一模组的旧团直接继续（保留角色卡和进度；已开团则幂等返回 alreadyActive），
   * 换模组或 fresh 时把旧团存档后新开。
   * 新开时默认把旧团的 PC 卡带过来（HP、资源、物品照旧，位置清空）；keepParty=false 从空卡开始。
   */
  public start(
    key: string,
    adventureId: string | undefined,
    fresh: boolean,
    options: { keepParty?: boolean; ruleset?: DndRuleset } = {},
  ): { campaign: Campaign; adventure: Adventure; resumed: boolean; alreadyActive?: boolean; carried: string[] } {
    this.recoverTransactions(key);
    const existing = this.store.load(key);
    const id = adventureId ?? existing?.adventureId ?? this.library.list()[0]?.id;
    const adventure = id === undefined ? undefined : this.library.get(id);
    if (adventure === undefined) {
      const ids = this.library.list().map((a) => a.id).join('、');
      throw new Error(`没有这个模组: ${id ?? '(空)'}。可用：${ids}`);
    }
    if (existing !== undefined && existing.adventureId === adventure.id && !fresh) {
      if (existing.active) {
        return { campaign: existing, adventure, resumed: true, alreadyActive: true, carried: [] };
      }
      const resumed = this.store.resumeWithBaselineCheckpoint(key, (c) => {
        c.active = true;
        c.sessionStartedAt = Date.now();
        delete c.endPrep;
        restoreAllAbsent(c);
        clearAllDelegations(c);
        reconcileAdventureState(c, adventure);
      }, '开团基线');
      this.background.forget(key);
      this.forceNextSnapshot(key);
      this.onStateChange?.(key);
      return { campaign: resumed, adventure, resumed: true, carried: [] };
    }
    const campaign = createCampaign(key, adventure, undefined, options.ruleset ?? this.defaultRuleset);
    campaign.sessionStartedAt = Date.now();
    if (existing !== undefined && options.keepParty !== false) {
      for (const ch of existing.characters.filter((x) => x.kind === 'pc')) {
        const copy = structuredClone(ch);
        delete copy.room;
        delete copy.absent;
        campaign.characters.push(copy);
      }
    }
    this.store.replaceWithNew(key, campaign);
    this.background.forget(key);
    this.forceNextSnapshot(key);
    this.checkIns.delete(key);
    this.onStateChange?.(key);
    return { campaign, adventure, resumed: false, carried: campaign.characters.map((ch) => ch.name) };
  }

  /** 列出本会话已归档的历史团档（新→旧），附带解析后的模组显示名 */
  public listArchives(key: string): Array<CampaignArchiveInfo & { adventureName: string }> {
    return this.store.listArchives(key).map((item) => ({
      ...item,
      adventureName: this.library.get(item.adventureId)?.name ?? item.adventureId,
    }));
  }

  /**
   * 切换到指定归档团档（进行中的团需先停团）：
   * 当前主档与回退栈/检查点整套自动归档，目标归档连同自身回退栈/检查点恢复为主档（停团待命）。
   */
  public switchArchive(key: string, target: string): {
    switchedTo: Campaign;
    targetInfo: CampaignArchiveInfo;
    adventure: Adventure | undefined;
    archivedPrevious?: { adventureId: string; adventureName: string; ruleset: DndRuleset; archiveId: string };
  } {
    this.recoverTransactions(key);
    const current = this.store.load(key);
    if (current?.active === true) {
      throw new Error('当前团还在进行中，请先发送 /dnd end 暂停当前团档后再切换。');
    }
    const result = this.store.switchToArchive(key, target, {
      adventureName: (id) => this.library.get(id)?.name,
    });
    this.background.forget(key);
    this.forceNextSnapshot(key);
    this.checkIns.delete(key);
    this.onStateChange?.(key);
    const adventure = this.library.get(result.switchedTo.adventureId);
    return {
      switchedTo: result.switchedTo,
      targetInfo: result.targetInfo,
      adventure,
      ...(result.archivedPrevious !== undefined ? {
        archivedPrevious: {
          ...result.archivedPrevious,
          adventureName: this.library.get(result.archivedPrevious.adventureId)?.name ?? result.archivedPrevious.adventureId,
        },
      } : {}),
    };
  }

  public lifecyclePhase(key: string): DndLifecyclePhase {
    const campaign = this.store.load(key);
    if (campaign === undefined) return 'none';
    if (campaign.active) return 'active';
    return campaign.endPrep?.phase ?? 'paused';
  }

  public validateStop(
    key: string,
    summary?: string,
  ): { ok: true; active: boolean } | { ok: false; reason: 'inactive' | 'invalid'; message?: string } {
    const campaign = this.store.load(key);
    if (campaign === undefined || (!campaign.active && summary === undefined)) {
      return { ok: false, reason: 'inactive' };
    }
    if (summary !== undefined) {
      const value = summary.trim();
      if (value.length === 0) {
        return { ok: false, reason: 'invalid', message: '结团摘要不能为空' };
      }
      if (value.length > SUMMARY_MAX_CHARS) {
        return {
          ok: false,
          reason: 'invalid',
          message: `进度共 ${value.length} 字，超过 ${SUMMARY_MAX_CHARS} 字，未保存、旧进度保留。请用 summary 精简后整份重写。`,
        };
      }
    }
    return { ok: true, active: campaign.active };
  }

  /** 命令和 DM 工具共用一次落盘；暂停后也允许补写交接，不会重新开团。 */
  public stop(
    key: string,
    summary?: string,
    options?: { endPrepId?: string; skipStateChange?: boolean },
  ): Campaign | undefined {
    this.recoverTransactions(key);
    const campaign = this.store.load(key);
    if (campaign === undefined || (!campaign.active && summary === undefined)) return undefined;
    if (summary !== undefined) {
      if (!summary.trim()) throw new Error('结团摘要不能为空');
      addSummary(campaign, summary);
    }
    campaign.active = false;
    restoreAllAbsent(campaign);
    clearAllDelegations(campaign);
    ensureSessionSummary(campaign);
    if (options?.endPrepId !== undefined) {
      campaign.endPrep = {
        id: options.endPrepId,
        phase: 'preparing',
        startedAt: Date.now(),
        hasSummary: summary !== undefined,
      };
    } else if (summary !== undefined && campaign.endPrep !== undefined) {
      campaign.endPrep.hasSummary = true;
    }
    this.store.save(campaign);
    this.background.forget(key);
    this.forceNextSnapshot(key);
    this.checkIns.delete(key);
    if (options?.skipStateChange !== true) this.onStateChange?.(key);
    return campaign;
  }

  public completeEndPreparation(key: string, id?: string): boolean {
    this.recoverTransactions(key);
    const campaign = this.store.load(key);
    if (campaign?.endPrep === undefined) return false;
    if (id !== undefined && campaign.endPrep.id !== id) return false;
    delete campaign.endPrep;
    this.store.save(campaign);
    return true;
  }

  public savePreparation(
    key: string,
    text: string,
    options: { unpackTargets?: readonly string[]; adaptationNotes?: string } = {},
  ): { mirroredQueue: boolean; unpackCount: number; hasAdaptationNotes: boolean } {
    this.recoverTransactions(key);
    const campaign = this.store.load(key);
    if (campaign === undefined) throw new Error('这个群没有团档');
    const value = text.trim();
    if (value.length > PREPARATION_MAX_CHARS) throw new Error(`备团计划超过 ${PREPARATION_MAX_CHARS} 字，未保存，请精简`);
    const unpackTargets = [...new Set((options.unpackTargets ?? []).map((s) => s.trim()).filter(Boolean))];
    const adaptationNotes = options.adaptationNotes?.trim();
    const hasAdaptationNotes = Boolean(adaptationNotes);
    if (value.length === 0) {
      delete campaign.preparation;
      this.store.save(campaign);
      return { mirroredQueue: false, unpackCount: 0, hasAdaptationNotes: false };
    }
    campaign.preparation = {
      at: Date.now(),
      state: campaignState(campaign),
      text: value,
      ...(unpackTargets.length > 0 ? { unpackTargets } : {}),
      ...(hasAdaptationNotes ? { adaptationNotes } : {}),
    };
    delete campaign.endPrep;
    this.store.save(campaign);

    const adv = this.library.get(campaign.adventureId);
    let mirroredQueue = false;
    if (adv?.dir !== undefined && (unpackTargets.length > 0 || hasAdaptationNotes)) {
      const activePcs = campaign.characters.filter((ch) => ch.kind === 'pc' && ch.absent !== true).length;
      const partySize = activePcs > 0 ? activePcs : campaign.characters.filter((ch) => ch.kind === 'pc').length;
      upsertPrepQueueEntry(adv.dir, {
        campaignKey: key,
        adventureId: campaign.adventureId,
        unpackTargets,
        ...(hasAdaptationNotes ? { adaptationNotes } : {}),
        partySnapshot: {
          averageLevel: partyAverageLevel(campaign),
          partySize,
          ...(campaign.chapter ? { chapter: campaign.chapter } : {}),
          ...(campaign.currentRoom ? { currentRoom: campaign.currentRoom } : {}),
        },
        status: 'pending',
      });
      mirroredQueue = true;
    }
    return { mirroredQueue, unpackCount: unpackTargets.length, hasAdaptationNotes };
  }

  public buildEndPreparationPrompt(
    key: string,
    options?: { userSummary?: string; combatHandoff?: string },
  ): string {
    const found = this.saved(key) ?? this.active(key);
    const hasOngoingCombat = found?.campaign.initiative !== undefined;
    const summaryText = found?.campaign.summaries.at(-1)?.text;
    const hasCustomSummary = summaryText !== undefined && (found?.campaign.sessionStartedAt === undefined || (found?.campaign.summaries.at(-1)?.at ?? 0) >= found.campaign.sessionStartedAt);
    const lines = [
      '[系统 · 停团交接与下场备团 · DM 私有]',
      `玩家刚执行了 /dnd end：团档、角色卡${hasOngoingCombat ? '与当前进行中的战斗状态（先攻/站位/待结算）' : ''}已原子暂停并保存。禁止再推进剧情、改变站位、掷骰或重复发停团状态。`,
      ...(options?.combatHandoff !== undefined ? [options.combatHandoff] : []),
      ...(options?.userSummary !== undefined
        ? [`玩家附带停团摘要「${options.userSummary}」（已记入交接；若不够完整，可补充调用 dnd_end summary）。`]
        : [hasCustomSummary
            ? `当前已有停团交接摘要，如需补充未结线头可直接调用 dnd_end(summary=...) 更新；不要重新 start。`
            : '若本场还没有完整六段交接（【位置】【刚刚发生】【已定行动】【同行与留守】【未结事项】【下次接续】），请用 dnd_end(summary=...) 补写玩家已知事实。']),
      '【必须执行的下场备团】现在立刻依次调用：',
      '1. `dnd_prepare(action="show")` 梳理未结线头、PC 个人钩子、在场/留守 NPC、战略时钟/势力表、改编清单与 `outline` 副本预警；',
      '2. 仅在需要理顺主线衔接、跨房间联动或模组改编取舍时，用 `dnd_lookup`（原书/改编文档优先 `kind="source"`，势力/改编查 `kind="faction"|"adaptation"`）查证背景与派系动机，不必逐间预抄陷阱 DC、怪物面板或战利品表（开团现查即可）；',
      '3. 调用 `dnd_prepare(action="save", plan=...)` 保存不超过 2000 字的 DM 私有导演笔记，聚焦四块：①【角色聚光灯与钩子】盘点戏份较少的 PC 及个人线自然切入点；②【因果与情境】玩家已有选择、俘虏/同伴/反派接下来如何反应，准备情境而非写死路线；③【浮动线索池】列出下场可顺手放出、不焊死在单间房或单次检定的关键真相/主线引导（重要结论留多条入口）；④【开场抓手与节奏】下场开局切入点、模组加减法与跨房间联动提醒（不写已发生总结，也绝不把未来设想当成既定事实）。若候选/已接触 `outline` 大纲场景需要按需精拆或调难，顺手传入 `unpack_targets=[...]` 与 `adaptation_notes="..."`（自动镜像到 `prep-queue.json`）；随休息/黎明推进的时钟用 `dnd_clock`，派系变动用 `dnd_faction`。',
      '4. 保存完成后，向群里只回复一段简短、不剧透的停团确认（说明进度/角色卡已归档、战斗或探险状态已保留、下场资料已备好，下次 `/dnd start` 继续；若本次保存了 `unpack_targets` 或 `adaptation_notes`，在末尾附 1 句脱敏宿主轻提示如「📌 宿主提醒：下场前有 N 处待精拆/改编备忘已落盘」；严禁透露任何 DM 私有计划、未揭示地名、时钟/势力或怪物 AC/HP/DC）。',
    ];
    return lines.join('\n');
  }

  public preparationContext(key: string, options: { brief?: boolean } = {}): string {
    const found = this.active(key) ?? this.saved(key);
    if (found === undefined) throw new Error('这个群没有团档（或模组文件丢失）');
    const { campaign, adventure } = found;
    const adaptationLines = adaptationSummaryLines(adventure);
    const factionLines = factionSummaryLines(campaign, true);
    const outlineLines = outlineWarningLines(campaign, adventure);
    const sourceGuide = adventure.dir !== undefined
      ? (() => {
          const displayDir = formatAdventureDir(adventure.dir, this.cwd);
          const entries = listModuleSourceEntries(adventure.dir);
          return [
            `模组原书目录（只读，优先用 dnd_lookup(kind="source", id/query) 按节查阅且自动限流 3000 字；必要时才用 read/glob/grep 查阅，禁止修改或用 qqbot_send_file 发给玩家）：${displayDir}${entries.length > 0 ? `（含：${entries.join('、')}）` : ''}`,
            '备团聚焦「导演笔记」而非复抄房间说明书：房间 DC、怪物数值与战利品表留待开团用 dnd_lookup 现查（原书细则优先 dnd_lookup(kind="source", query=...)），dnd_prepare save 的 2000 字优先用来梳理：①PC 聚光灯与个人钩子排期；②已有玩家交互、未结线头与派系/NPC 的因果情境；③不焊死在单间房/单次检定的浮动线索池与主线逻辑衔接；④下场强力开场、节奏加减法与跨房间联动（待精拆大纲副本可用 unpack_targets / adaptation_notes 写入队列）。不重复总结已发生的事，不替玩家选路，不把未来设想当事实，不自动修改任务或资源。',
          ];
        })()
      : [
          '当前模组没有独立原书目录；需要核对背景、NPC 动机或主线衔接时用 dnd_lookup 查证，不必提前复抄房间数值。dnd_prepare save 聚焦 PC 聚光灯与个人钩子、已有交互的因果情境、不绑死单房间的浮动线索池与下场开场节奏；不重复总结已发生的事，不替玩家选路，不把未来设想当事实，不自动修改任务或资源。',
        ];
    if (options.brief === true) {
      const room = findRoom(roomGraph(adventure), campaign.currentRoom);
      const prep = preparationLines(campaign);
      const clocks = clockSummaryLines(campaign, true);
      return [
        '【备团速览 · DM 私有】仅列当前位置、备团计划状态、战略时钟/势力、大纲预警、候选去向与原书入口（完整日志与账本传 brief=false）。',
        `${adventure.name}｜当前房间：${room?.name ?? campaign.currentRoom}（${campaign.currentRoom}）｜章节：${campaign.chapter || '未设'}`,
        ...(prep.length > 0 ? prep : ['当前尚未保存 DM 备团计划。']),
        ...adaptationLines,
        ...clocks,
        ...factionLines,
        ...outlineLines,
        ...upcomingCandidateLines(campaign, adventure),
        sourceGuide[0]!,
      ].join('\n');
    }
    const summaryText = summarize(campaign, adventure);
    const fullFlags = flagProgressLine(campaign, adventure);
    const extraFullFlags = fullFlags !== undefined && summaryText.includes('前章 ') ? [fullFlags] : [];
    return [
      '【备团资料 · DM 私有】以下已记录事实与候选计划分别列出；不要向玩家转发。',
      summaryText,
      ...extraFullFlags,
      `最近进度：${campaign.summaries.at(-1)?.text ?? '尚未写过；需查账本确认具体停点。'}`,
      ...(campaign.log.length > 5 ? [`近期完整日志（共 ${campaign.log.length} 条）：${campaign.log.join('；')}`] : []),
      ...adaptationLines,
      ...outlineLines,
      ...upcomingCandidateLines(campaign, adventure),
      ...recoveryLines(campaign), ...chronicleLines(campaign), ...sceneLines(campaign, adventure),
      ...hookPromptLines(campaign), ...clockSummaryLines(campaign, true), ...factionLines, ...preparationLines(campaign),
      ...sourceGuide,
    ].join('\n');
  }

  /**
   * 进 system prompt 的部分：DM 守则和背景。
   * 这里的文字一变，后面整段历史都会失去缓存（实测存档、跨场景移动各一次 10 万 token 重算），
   * 所以战斗中会变的东西放 stateSnapshot，背景按 epoch 锁住：压缩、换会话时才换成最新的。
   * 存档和账本不用补进快照：模型刚写过，都在对话里。不传 epoch 时不锁，直接给最新的。
   */
  public promptSections(key: string, epoch?: string, delegateCombat = false): DndPromptSection[] {
    const found = this.active(key);
    if (found === undefined) {
      // 文字固定不变，停团期间不影响缓存
      const paused = this.saved(key);
      if (paused === undefined) return [];
      return [{
        name: 'qqbot:dnd-paused',
        order: 96,
        text: is5r(paused.campaign) ? `${PAUSED_RULES}\n\n${RULES_5R_PAUSED_ADDENDUM}` : PAUSED_RULES,
      }];
    }
    const { campaign, adventure } = found;
    const lines = [...sceneLines(campaign, adventure)];
    // 只注入整本的真相、当前章的要点、当前场景的通用规则，不注入整本书
    if (adventure.truth.length > 0) lines.unshift(`模组背景：${adventure.truth.join(' ')}`);
    const last = campaign.summaries.at(-1);
    if (last !== undefined) lines.push(`上次进度：${last.text}`);
    if (last !== undefined || campaign.handoff !== undefined) lines.push(...recoveryLines(campaign));
    const fullFlags = flagProgressLine(campaign, adventure);
    if (fullFlags !== undefined && adventure.chapters.length > 1) lines.push(fullFlags);
    lines.push(...chronicleLines(campaign));
    // 开团时锁进背景：钩子很少变，每场开头看一眼最久没碰的是谁就够
    lines.push(...hookPromptLines(campaign));
    lines.push(...preparationLines(campaign));
    const current = lines.join('\n');
    const text = epoch === undefined ? current : this.background.hold(key, epoch, current);
    const baseRules = delegateCombat ? NARRATIVE_DM_RULES : DM_RULES;
    return [
      { name: 'qqbot:dnd-dm', order: 96, text: is5r(campaign) ? `${baseRules}\n\n${RULES_5R_DM_ADDENDUM}` : baseRules },
      ...(text.length > 0 ? [{ name: 'qqbot:dnd-background', order: 97, text }] : []),
    ];
  }

  /**
   * 会变的团况（含当前房间的 DM 笔记），走宿主的 runtime-context 快照：变了才在对话末尾追加一条，前面的历史不动，缓存继续命中。
   * 旧快照会留在历史里，所以这里只放真正会变的内容。没开团返回空串，宿主会发一条「之前的快照作废」。
   */
  public stateSnapshot(key: string, options?: { omitRoomNotes?: boolean }): string {
    const found = this.active(key);
    if (found === undefined) return '';
    const { campaign, adventure } = found;
    const room = findRoom(roomGraph(adventure), campaign.currentRoom);
    const lines = ['【团况 · DM 视角】', summarize(campaign, adventure)];
    if (inOpening(campaign)) {
      // 开场阶段不注入第一个场景的 DM 笔记，免得模型提前把伏击、敌人说出来
      lines.push(...openingLines(campaign, adventure));
    } else {
      const scene = !campaign.initiative && sceneHint(campaign, adventure);
      if (scene) lines.push('【探索 · DM】' + scene);
      const notes = room === undefined ? '' : roomView(campaign, adventure, room).dmNotes;
      if (notes) {
        if (options?.omitRoomNotes === true && notes.length >= ROOM_NOTES_DEDUP_MIN_CHARS) {
          lines.push('本房间 DM 笔记：同前未变化（重查调 dnd_lookup room）。');
        } else {
          lines.push(`本房间 DM 笔记（只给你裁定用，不要直接念）：${notes}`);
        }
      }
    }
    // 跨场景、换章后 system prompt 里锁住的还是旧规则，新的先写在这里；超长本章要点只留精简索引，避免每轮 runtime-context 膨胀
    const held = this.background.peek(key);
    if (held !== undefined) {
      for (const line of sceneLines(campaign, adventure)) {
        if (held.includes(line)) continue;
        if (line.startsWith('本章要点：') && line.length > 600) {
          const chName = adventure.chapters.find((ch) => ch.id === campaign.chapter)?.name ?? campaign.chapter;
          lines.push(`本章要点（已切至「${chName}」，完整要点已随切章输出，亦可用 dnd_lookup kind="source" 查证）：${line.slice('本章要点：'.length, '本章要点：'.length + 240)}…`);
        } else {
          lines.push(line);
        }
      }
    }
    if (campaign.preparation && campaign.preparation.state !== campaignState(campaign)) {
      lines.push('DM 备团计划对应的团况已变化：旧计划仅作参考（仍适用的后续设定可直接沿用，不能照演或当作已发生事实）；需更新或清空时再调 dnd_prepare save/clear，不必每回合重复 show。');
    }
    const checkIn = this.checkIns.get(key);
    if (checkIn !== undefined) lines.push(rosterPrompt(rosterOf(checkIn, campaign), checkIn.started));
    return lines.join('\n');
  }

  public static readonly TURN_SNAPSHOT_HEADER = '【团况 · DM 视角（本轮最新快照，旧快照作废）】';

  /** 专用战斗子代理使用的精简快照（不含全图出口、场外角色资源与主线剧情进展） */
  public combatStateSnapshot(key: string): string {
    const found = this.active(key);
    if (found === undefined) return '';
    const { campaign, adventure } = found;
    if (campaign.initiative === undefined) return this.stateSnapshot(key);
    return [DndService.TURN_SNAPSHOT_HEADER, summarizeCombat(campaign, adventure, this.globalEffects())].join('\n');
  }

  /** 非演练战斗的当前战场静态环境/DM 笔记、已生效状态与邻室守卫/待触发事件，放在开战交接固定前缀中一次，避免随每次扣血重复追加 */
  public roomCombatNotes(key: string): string {
    const found = this.active(key);
    if (found === undefined) return '';
    const { campaign, adventure } = found;
    const rules5r = is5r(campaign) ? RULES_5R_COMBAT_ADDENDUM : '';
    if (inOpening(campaign) || campaign.initiative?.rehearsal === true) return rules5r;
    const roomId = resolveFightRoom(campaign);
    const room = findRoom(roomGraph(adventure), roomId);
    const notes = room === undefined ? '' : roomView(campaign, adventure, room).dmNotes;
    const activeFlags = roomActiveFlags(campaign, adventure, roomId);
    const chapterFlags = flagProgressLine(campaign, adventure, { currentChapterOnly: true });
    const surrounding = combatSurroundingContext(campaign, adventure, roomId);
    return [
      rules5r,
      notes ? `本房间环境与 DM 笔记（${room?.name ?? roomId}，只给你裁定地形/机关用，不要直接念）：${notes}` : '',
      activeFlags.length > 0 ? `【本房已生效状态】${activeFlags.join('；')}` : '',
      chapterFlags ? `【当前章已达成剧情进展（仅作裁定参考，勿直接念给玩家）】${chapterFlags}` : '',
      surrounding,
    ].filter(Boolean).join('\n\n');
  }

  /** 标记该会话下一次进入模型步骤时跳过轮数节流、立即刷新完整团况（用于 dnd_undo 回滚、开停团、战斗交回等） */
  public forceNextSnapshot(key: string): void {
    this.forceSnapshotSeq.set(key, (this.forceSnapshotSeq.get(key) ?? 0) + 1);
    this.agentSyncedSnapshots.delete(key);
  }

  public snapshotForceSeq(key: string): number {
    return this.forceSnapshotSeq.get(key) ?? 0;
  }

  /**
   * 记录本次团档变动来自 Agent 自身刚执行的 dnd_* 工具（模型已在紧邻的工具返回值中拿到增量明细），
   * 允许后续在轮数节流窗口内暂缓重发整份团况；反之若发生工具外改档（外部命令/后台变更），将立即识别并穿透节流。
   */
  public recordAgentToolSync(key: string): void {
    try {
      this.agentSyncedSnapshots.set(key, {
        main: this.stateSnapshot(key),
        combat: this.combatStateSnapshot(key),
      });
    } catch {
      this.agentSyncedSnapshots.delete(key);
    }
  }

  public isExternallyDirty(key: string, kind: 'main' | 'combat', currentSnap: string, lastInjected?: string): boolean {
    const baseline = this.agentSyncedSnapshots.get(key)?.[kind] ?? lastInjected;
    return baseline !== undefined && baseline !== currentSnap;
  }

  /** 当前房间 DM 笔记的内容签名（用于同房同笔记例行刷新时去重；短笔记、开场或无笔记返回空串） */
  public snapshotRoomNotesKey(key: string): string {
    const found = this.active(key);
    if (found === undefined) return '';
    const { campaign, adventure } = found;
    if (inOpening(campaign)) return '';
    const room = findRoom(roomGraph(adventure), campaign.currentRoom);
    const notes = room === undefined ? '' : roomView(campaign, adventure, room).dmNotes;
    if (!notes || notes.length < ROOM_NOTES_DEDUP_MIN_CHARS) return '';
    return `${campaign.currentRoom}|${notes}`;
  }

  /**
   * 决定团况快照是否跨越关键场景边界的签名：
   * 换房间（需新房间 DM 笔记）、开战/结战、开场揭幕、签到/暂离变化等结构变化在同轮内先锁住，
   * 待进入下一轮用户对话第一步时立即穿透 4 轮节流同步；上下文压缩（epoch）与 dnd_undo（forceSeq）可在同轮立即穿透。
   */
  public snapshotStructuralKey(key: string, epoch = ''): string {
    const found = this.active(key);
    if (found === undefined) return `${epoch}|inactive`;
    const { campaign } = found;
    const ci = this.checkIns.get(key);
    const ciKey = ci === undefined ? '' : `${ci.openedAt}:${ci.started ? 1 : 0}:${[...ci.arrived.keys()].sort().join(',')}`;
    const absentKey = campaign.characters.filter((ch) => ch.absent === true).map((ch) => ch.name).join(',');
    return [
      epoch,
      campaign.currentRoom,
      campaign.chapter ?? '',
      inOpening(campaign) ? 'open' : 'play',
      campaign.initiative !== undefined ? 'combat' : 'explore',
      ciKey,
      absentKey,
    ].join('|');
  }
}

interface SnapshotGateEntry {
  lastInjected: string;
  lastFullFresh: string;
  lastRoomNotesKey: string;
  lastTurnTag?: string;
  lastEpoch: string;
  lastStructKey: string;
  lastForceSeq: number;
  turnsSinceInject: number;
}

/**
 * 团况 runtime-context 节流门控（同轮锁死、跨轮首步穿透、同房长 DM 笔记去重）：
 * 1. 单轮对话内（turnTag 未变）：即使连续调用移动（换房）、开战/结战、暂离/签到等工具，也一律锁定返回本轮初同一快照字符串，
 *    同时保持 `lastStructKey` 不提前推进，使宿主 diff 判定无变化、单轮工具循环内 0 次重发 runtime-context；
 *    同轮仅在上下文压缩（`epoch` 变化）或 `dnd_undo` 回滚（`forceSeq` 变化）导致前文失效时立即穿透；
 * 2. 跨到下一轮用户对话开头（turnTag 递增）：若上一轮发生过 `structKey` 变化（如批量切房、开战/结战等），
 *    第一步即命中 `structKey !== lastStructKey` 并跳过 `intervalTurns`（默认 4 轮）节流，一次性同步最终稳定团况；
 * 3. 常规对话轮次按 `intervalTurns`（默认 4 轮）刷新；若未换房、未变体变化、未压缩、未强制回滚，则使用省略同房长 DM 笔记的 `compactFresh`，
 *    避免同房间内每次刷新重复复贴近千字笔记；结团/停团（fresh === ''）立即清空作废。
 */
export class DndSnapshotGate {
  private readonly entries = new WeakMap<object, SnapshotGateEntry>();

  public resolve(options: {
    agentKey: object;
    fresh: string;
    compactFresh?: string | (() => string);
    roomNotesKey?: string;
    turnTag?: string;
    epoch?: string;
    structKey: string;
    forceSeq: number;
    externallyDirty?: boolean;
    intervalTurns: number;
  }): string {
    const { agentKey, fresh, compactFresh, turnTag, structKey, forceSeq, externallyDirty } = options;
    const epoch = options.epoch ?? '';
    const roomNotesKey = options.roomNotesKey ?? '';
    const interval = Math.max(1, Math.trunc(options.intervalTurns || 4));
    if (fresh === '') {
      this.entries.delete(agentKey);
      return '';
    }
    const prev = this.entries.get(agentKey);
    if (prev === undefined) {
      this.entries.set(agentKey, {
        lastInjected: fresh,
        lastFullFresh: fresh,
        lastRoomNotesKey: roomNotesKey,
        ...(turnTag !== undefined ? { lastTurnTag: turnTag } : {}),
        lastEpoch: epoch,
        lastStructKey: structKey,
        lastForceSeq: forceSeq,
        turnsSinceInject: 0,
      });
      return fresh;
    }

    const epochChanged = epoch !== prev.lastEpoch;
    const forceChanged = forceSeq !== prev.lastForceSeq;
    const structChanged = structKey !== prev.lastStructKey;

    // 同一轮对话的多步工具调用循环内：同轮锁死 structKey 变化，仅在压缩（epoch）或 dnd_undo（forceSeq）使旧文失效时穿透
    if (turnTag !== undefined && turnTag === prev.lastTurnTag) {
      if (!epochChanged && !forceChanged) return prev.lastInjected;
      prev.lastInjected = fresh;
      prev.lastFullFresh = fresh;
      prev.lastRoomNotesKey = roomNotesKey;
      prev.lastEpoch = epoch;
      prev.lastStructKey = structKey;
      prev.lastForceSeq = forceSeq;
      prev.turnsSinceInject = 0;
      return fresh;
    }

    // 进入新的一轮用户对话：若上一轮有被同轮锁住的 structKey 变化，首步即刻穿透节流同步最终稳定态
    if (turnTag !== undefined) prev.lastTurnTag = turnTag;
    prev.turnsSinceInject += 1;

    if (epochChanged || forceChanged || structChanged || externallyDirty === true || prev.turnsSinceInject >= interval) {
      prev.lastEpoch = epoch;
      prev.lastStructKey = structKey;
      prev.lastForceSeq = forceSeq;
      if (!epochChanged && !forceChanged && fresh === prev.lastFullFresh) {
        prev.turnsSinceInject = interval;
        return prev.lastInjected;
      }
      const canOmitRoomNotes = !epochChanged
        && !forceChanged
        && roomNotesKey !== ''
        && roomNotesKey === prev.lastRoomNotesKey
        && compactFresh !== undefined;
      const out = canOmitRoomNotes
        ? (typeof compactFresh === 'function' ? compactFresh() : compactFresh)
        : fresh;
      prev.lastInjected = out;
      prev.lastFullFresh = fresh;
      prev.lastRoomNotesKey = roomNotesKey;
      prev.turnsSinceInject = 0;
      return out;
    }

    return prev.lastInjected;
  }
}
