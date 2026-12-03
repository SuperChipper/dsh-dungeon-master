import { createElement, Fragment, useState, type ReactNode } from 'react';
import { FieldRow, NumberRow, SelectRow, SwitchRow } from './controls.ts';
import {
  COMBAT_PERSONA_MODE_OPTIONS,
  DND_RULESET_OPTIONS,
  combatPersonaModeOf,
  type CombatPersonaMode,
  type ConfigWire,
  type DndWire,
  type FanartWire,
  type ModelFailoverWire,
  type NoteJudgeWire,
  type NotesSemanticWire,
  type NotesWire,
  type PatchFn,
  type ReverseImageWire,
} from './types.ts';

function readDndWire(form: ConfigWire): DndWire {
  return form.dnd ?? { enabled: true, root: '', turnButtons: true, interjections: true, defaultRuleset: '5e' };
}

/** 首屏跑团基础开关。 */
export function DndCoreSection({ form, patch }: { form: ConfigWire; patch: PatchFn }): ReactNode {
  const dnd = readDndWire(form);
  return createElement(Fragment, null,
    createElement('div', { className: 'imqb2-group-title' }, '跑团'),
    createElement(SwitchRow, {
      label: '启用跑团', checked: dnd.enabled,
      help: '/dnd 命令与 dnd_* 工具',
      onChange: (v) => { patch('dnd', { ...dnd, enabled: v }); },
    }),
    createElement(SelectRow, {
      label: '默认规则版本',
      value: dnd.defaultRuleset ?? '5e',
      options: DND_RULESET_OPTIONS,
      help: '新开团默认使用的 D&D 规则版本；已有团档保持原版本（非战斗中可用 /dnd ruleset 切换）',
      onChange: (v) => { patch('dnd', { ...dnd, defaultRuleset: v === '5r' ? '5r' : '5e' }); },
    }),
    createElement(SwitchRow, {
      label: '回合按钮', checked: dnd.turnButtons,
      help: '轮到 PC 时发「结束回合 / 查看状态」按钮',
      onChange: (v) => { patch('dnd', { ...dnd, turnButtons: v }); },
    }),
    createElement(SwitchRow, {
      label: '开团后允许旁观插嘴', checked: dnd.interjections,
      help: '只吐槽、不结算；desire 模式改用极克制的旁观 DM 灰区打分（战术讨论一律低分），关闭后开团仅回 @',
      onChange: (v) => { patch('dnd', { ...dnd, interjections: v }); },
    }),
  );
}

/** 折叠抽屉 1：跑团数据目录、快照节流与独立战斗代理。 */
export function DndAdvancedSection({ form, patch }: { form: ConfigWire; patch: PatchFn }): ReactNode {
  const dnd = readDndWire(form);
  const combatAgent = dnd.combatAgent ?? { enabled: false, provider: '', model: '', reasoningEffort: '', contextChars: 8000, persona: 'default' };
  const storedMode = combatPersonaModeOf(combatAgent.persona);
  const [standaloneSelected, setStandaloneSelected] = useState(storedMode === 'standalone');
  const [standaloneDraft, setStandaloneDraft] = useState(storedMode === 'standalone' ? (combatAgent.persona ?? '') : '');
  const effectivePersonaMode: CombatPersonaMode = storedMode === 'standalone' ? 'standalone' : (standaloneSelected ? 'standalone' : storedMode);
  const standaloneValue = storedMode === 'standalone' ? (combatAgent.persona ?? '') : standaloneDraft;

  return createElement(Fragment, null,
    createElement(FieldRow, {
      label: '跑团数据目录', value: dnd.root, placeholder: '留空 = 工作目录/dnd',
      help: '存放团档（campaigns/）与自定义模组（adventures/、dungeons/）；修改后需重启进程生效',
      onChange: (v) => { patch('dnd', { ...dnd, root: v }); },
    }),
    createElement(NumberRow, {
      label: '团况快照注入轮数间隔', value: dnd.snapshotIntervalTurns ?? 4, min: 1, max: 20, step: 1,
      help: '默认每 4 轮对话同步 1 次完整团况（1 = 每轮对话最多 1 次）；单轮内多次攻击/移动工具调用始终锁定零重发，换房间/开战结战/撤销/压缩时自动立即刷新',
      onChange: (v) => { patch('dnd', { ...dnd, snapshotIntervalTurns: v }); },
    }),
    createElement(SwitchRow, {
      label: '独立战斗代理', checked: combatAgent.enabled,
      help: '开战后的下一次回复交给战斗模型，战后把团况交回主 DM；每场独立上下文，用量可用 /dnd combat 查看',
      onChange: (v) => { patch('dnd', { ...dnd, combatAgent: { ...combatAgent, enabled: v } }); },
    }),
    createElement(FieldRow, {
      label: '战斗 Provider', value: combatAgent.provider, placeholder: '填写已配置的 provider id',
      help: '独立战斗代理使用的 Provider ID（需已在 DSH 配好凭证）；留空时不会接管，自动由主 DM 主持',
      onChange: (v) => { patch('dnd', { ...dnd, combatAgent: { ...combatAgent, provider: v.trim() } }); },
    }),
    createElement(FieldRow, {
      label: '战斗模型', value: combatAgent.model, placeholder: '填写模型 id（如 deepseek-chat / deepseek-v4.1-flash）',
      help: '建议选用工具调用稳定、响应快的模型；不可用时若启用上游监测会自动回退备用通道或主 DM',
      onChange: (v) => { patch('dnd', { ...dnd, combatAgent: { ...combatAgent, model: v.trim() } }); },
    }),
    createElement(NumberRow, {
      label: '战斗交接字数', value: combatAgent.contextChars, min: 1000, max: 30000, step: 1000,
      help: '开战时从主会话摘入战斗子代理的最近对话字数上限（默认 8000），避免复制整段长历史',
      onChange: (v) => { patch('dnd', { ...dnd, combatAgent: { ...combatAgent, contextChars: v } }); },
    }),
    createElement(FieldRow, {
      label: '战斗推理强度', value: combatAgent.reasoningEffort, placeholder: '留空使用模型默认',
      help: '可选推理档位（如 low / medium / high，取决于战斗模型支持）；留空沿用模型默认',
      onChange: (v) => { patch('dnd', { ...dnd, combatAgent: { ...combatAgent, reasoningEffort: v.trim() } }); },
    }),
    createElement(SelectRow, {
      label: '战斗人设模式', value: effectivePersonaMode, options: COMBAT_PERSONA_MODE_OPTIONS,
      help: '决定战斗子代理的说话风格：默认用 default（肥鱼），inherit 跟随当前群激活人设，none 关闭人设，standalone 指定固定人设 ID',
      onChange: (next) => {
        const mode = next as CombatPersonaMode;
        if (mode === 'standalone') {
          setStandaloneSelected(true);
          const candidate = standaloneDraft.trim();
          if (candidate !== '' && combatPersonaModeOf(candidate) === 'standalone') {
            patch('dnd', { ...dnd, combatAgent: { ...combatAgent, persona: candidate } });
          }
          return;
        }
        setStandaloneSelected(false);
        patch('dnd', { ...dnd, combatAgent: { ...combatAgent, persona: mode } });
      },
    }),
    effectivePersonaMode === 'standalone'
      ? createElement(FieldRow, {
          label: '指定战斗人设 ID', value: standaloneValue,
          placeholder: '如 white-dragon / soft-whale / 自定义人设 ID',
          help: '填写人设目录中的人设 ID 或显示名（可在「会话、权限与人设进阶 → 人设目录」查看或新建）；留空或未找到时自动回退默认人设',
          onChange: (v) => {
            const trimmed = v.trim();
            setStandaloneDraft(trimmed);
            patch('dnd', { ...dnd, combatAgent: { ...combatAgent, persona: trimmed || 'default' } });
          },
        })
      : null,
  );
}

/** 折叠抽屉 4：共享笔记、上游模型故障切换与默认关闭的扩展工具。 */
export function NotesAndExtrasSection({ form, patch }: { form: ConfigWire; patch: PatchFn }): ReactNode {
  const notes: NotesWire = form.notes ?? {
    enabled: true, root: '', autoInject: true, injectTopK: 2, injectMaxChars: 600, injectPerNoteChars: 0, groupInjectMaxChars: 0, injectMinCoverage: 0.4,
  };
  const injectPerNoteChars = notes.injectPerNoteChars ?? 0;
  const groupInjectMaxChars = notes.groupInjectMaxChars ?? 0;
  const semantic: NotesSemanticWire = notes.semantic ?? {
    enabled: false, baseUrl: 'https://api.siliconflow.cn/v1', model: 'BAAI/bge-m3', minSimilarity: 0.5, minMargin: 0.16, timeoutMs: 3000,
  };
  const noteJudge: NoteJudgeWire = notes.judge ?? {
    enabled: false, timeoutMs: 15000, sampleRate: 1, minSamples: 8, muteBelow: 0,
  };
  const failover: ModelFailoverWire = form.modelFailover ?? {
    enabled: false,
    intervalMinutes: 10,
    failThreshold: 1,
    recoverThreshold: 3,
    primaryProvider: '',
    primaryModel: '',
    primaryApiKeyEnv: '',
    backupProvider: '',
    backupModel: '',
    backupApiKeyEnv: '',
    ttftThresholdMs: 8000,
    notify: true,
  };
  const reverseImage: ReverseImageWire = form.reverseImage ?? { enabled: false };
  const fanart: FanartWire = form.fanart ?? { enabled: false, proxy: '', poolDir: '' };

  return createElement(Fragment, null,
    createElement('div', { className: 'imqb2-group-title' }, '共享笔记'),
    createElement(SwitchRow, {
      label: '启用共享笔记库', checked: notes.enabled,
      help: 'qqbot_notes(search / save) + 自动召回',
      onChange: (v) => { patch('notes', { ...notes, enabled: v }); },
    }),
    createElement(FieldRow, {
      label: '笔记目录', value: notes.root, placeholder: '留空 = 工作目录/notes',
      help: '存放共享 Markdown 笔记（.md）；跨群共享笔记放根目录，本群私有笔记放对应群子目录',
      onChange: (v) => { patch('notes', { ...notes, root: v }); },
    }),
    createElement(SwitchRow, {
      label: '自动注入相关笔记', checked: notes.autoInject,
      help: '每条消息前检索并注入相关片段',
      onChange: (v) => { patch('notes', { ...notes, autoInject: v }); },
    }),
    createElement(NumberRow, {
      label: '最多注入片段数', value: notes.injectTopK, min: 0, max: 8, step: 1,
      help: '每轮最多自动召回的笔记条数（默认 2）；0 = 不注入',
      onChange: (v) => { patch('notes', { ...notes, injectTopK: v }); },
    }),
    createElement(NumberRow, {
      label: '注入总字数上限', value: notes.injectMaxChars, min: 0, max: 4000, step: 50,
      help: '单轮自动召回笔记的总字符预算（默认 600）',
      onChange: (v) => { patch('notes', { ...notes, injectMaxChars: v }); },
    }),
    createElement(NumberRow, {
      label: '单段注入字数上限', value: injectPerNoteChars, min: 0, max: 4000, step: 20,
      help: '0 = 不单独限制，在总预算内按需分配',
      onChange: (v) => { patch('notes', { ...notes, injectPerNoteChars: v }); },
    }),
    createElement(NumberRow, {
      label: '群聊注入总字数上限', value: groupInjectMaxChars, min: 0, max: 4000, step: 50,
      help: '0 = 与注入总字数上限相同；群聊可设更小预算',
      onChange: (v) => { patch('notes', { ...notes, groupInjectMaxChars: v }); },
    }),
    createElement(NumberRow, {
      label: '最低查询词覆盖率', value: notes.injectMinCoverage, min: 0, max: 1, step: 0.05,
      help: '0-1，越高越保守',
      onChange: (v) => { patch('notes', { ...notes, injectMinCoverage: v }); },
    }),
    createElement(SwitchRow, {
      label: '语义检索（向量）', checked: semantic.enabled,
      help: '关键词和字面匹配之外再按意思找笔记（同义词、换种说法）；密钥请用环境变量 QQBOT_EMBEDDING_API_KEY 或 patch 配置',
      onChange: (v) => { patch('notes', { ...notes, semantic: { ...semantic, enabled: v } }); },
    }),
    createElement(FieldRow, {
      label: '向量接口地址', value: semantic.baseUrl, placeholder: 'https://api.siliconflow.cn/v1',
      help: 'OpenAI 兼容的 /embeddings 接口前缀',
      onChange: (v) => { patch('notes', { ...notes, semantic: { ...semantic, baseUrl: v } }); },
    }),
    createElement(FieldRow, {
      label: '向量模型', value: semantic.model, placeholder: 'BAAI/bge-m3',
      help: '用于生成笔记与查询向量的 embedding 模型 ID（切换模型后会自动重建本地索引）',
      onChange: (v) => { patch('notes', { ...notes, semantic: { ...semantic, model: v } }); },
    }),
    createElement(NumberRow, {
      label: '高出全库中位数至少', value: semantic.minMargin, min: 0, max: 1, step: 0.01,
      help: '主门槛：片段要比这条消息对全部笔记的一般相似度明显更高；过门槛的片段即使没有关键词命中也会注入',
      onChange: (v) => { patch('notes', { ...notes, semantic: { ...semantic, minMargin: v } }); },
    }),
    createElement(NumberRow, {
      label: '最低语义相似度', value: semantic.minSimilarity, min: 0, max: 1, step: 0.05,
      help: '绝对下限兜底（笔记很少时中位数不可靠）',
      onChange: (v) => { patch('notes', { ...notes, semantic: { ...semantic, minSimilarity: v } }); },
    }),
    createElement(NumberRow, {
      label: '向量请求超时（毫秒）', value: semantic.timeoutMs, min: 500, max: 30000, step: 500,
      help: '超时的那条消息只用关键词检索，不会卡住回复',
      onChange: (v) => { patch('notes', { ...notes, semantic: { ...semantic, timeoutMs: v } }); },
    }),
    createElement(SwitchRow, {
      label: '注入相关性打分', checked: noteJudge.enabled,
      help: '每轮回复结束后，让模型评这轮自动注入的笔记和用户消息相不相关（0/1/2 三档），分数记进注入账本；不拖慢回复。用的是「回复欲望」里配的打分模型，那边没填就用会话的主模型',
      onChange: (v) => { patch('notes', { ...notes, judge: { ...noteJudge, enabled: v } }); },
    }),
    createElement(NumberRow, {
      label: '打分抽样比例', value: noteJudge.sampleRate, min: 0, max: 1, step: 0.05,
      help: '1 = 每轮注入都评；调低可以省调用',
      onChange: (v) => { patch('notes', { ...notes, judge: { ...noteJudge, sampleRate: v } }); },
    }),
    createElement(NumberRow, {
      label: '静音阈值（平均相关分）', value: noteJudge.muteBelow, min: 0, max: 1, step: 0.05,
      help: '0 = 只打分、不改变注入。大于 0 时，评够次数且平均分低于它的片段不再自动注入（qqbot_notes action="search" 仍查得到；笔记文件改过会自动恢复）',
      onChange: (v) => { patch('notes', { ...notes, judge: { ...noteJudge, muteBelow: v } }); },
    }),
    createElement(NumberRow, {
      label: '静音前至少评几次', value: noteJudge.minSamples, min: 1, max: 1000, step: 1,
      help: '同一条笔记至少累计这么多次评分后才允许被自动静音，避免偶发误判（默认 8）',
      onChange: (v) => { patch('notes', { ...notes, judge: { ...noteJudge, minSamples: v } }); },
    }),
    createElement(NumberRow, {
      label: '打分超时（毫秒）', value: noteJudge.timeoutMs, min: 1000, max: 120000, step: 1000,
      help: '后台相关性评判超时上限（默认 15000），超时直接放弃本次记分',
      onChange: (v) => { patch('notes', { ...notes, judge: { ...noteJudge, timeoutMs: v } }); },
    }),

    createElement('div', { className: 'imqb2-group-title' }, '上游监测'),
    createElement(SwitchRow, {
      label: '监测 upstream 状态并自动切模型', checked: failover.enabled,
      help: '目前仅支持 opencode / opencode-go（状态接口）与 commandcode（首 token 时延探测）互为主备；主用降级就切到备用，恢复后再切回',
      onChange: (v) => { patch('modelFailover', { ...failover, enabled: v }); },
    }),
    createElement(NumberRow, {
      label: '轮询间隔（分钟）', value: failover.intervalMinutes, min: 1, max: 60,
      help: '后台定时检查上游健康状态的周期（默认 10 分钟）',
      onChange: (v) => { patch('modelFailover', { ...failover, intervalMinutes: v }); },
    }),
    createElement(NumberRow, {
      label: '连续几次异常才切换', value: failover.failThreshold, min: 1, max: 10,
      help: '连续探测失败达到该次数后触发切往备用通道（默认 1）',
      onChange: (v) => { patch('modelFailover', { ...failover, failThreshold: v }); },
    }),
    createElement(NumberRow, {
      label: '连续几次正常才切回', value: failover.recoverThreshold, min: 1, max: 20,
      help: '主用连续恢复正常达到该次数后再切回，避免频繁抖动（默认 3）',
      onChange: (v) => { patch('modelFailover', { ...failover, recoverThreshold: v }); },
    }),
    createElement(FieldRow, {
      label: '备用 provider', help: '留空则不启用；切换后所有活跃会话都走这里',
      value: failover.backupProvider, placeholder: '填写备用 provider id',
      onChange: (v) => { patch('modelFailover', { ...failover, backupProvider: v }); },
    }),
    createElement(FieldRow, {
      label: '备用模型 id', value: failover.backupModel, placeholder: '填写备用模型 id',
      help: '属于上方备用 provider 的模型 ID（需已在 DSH 配好对应凭证）',
      onChange: (v) => { patch('modelFailover', { ...failover, backupModel: v }); },
    }),
    createElement(NumberRow, {
      label: '首 token 时延阈值（毫秒）', value: failover.ttftThresholdMs, min: 1000, max: 60000,
      help: '没有状态接口的 provider 靠发小请求测时延；超过阈值判降级',
      onChange: (v) => { patch('modelFailover', { ...failover, ttftThresholdMs: v }); },
    }),
    createElement(FieldRow, {
      label: '备用凭据环境变量', value: failover.backupApiKeyEnv,
      placeholder: '环境变量名，如 BACKUP_API_KEY',
      help: '优先读取宿主凭证库，其次环境变量（~/.dsh/.env）；仅 commandcode 等请求探测通道需要',
      onChange: (v) => { patch('modelFailover', { ...failover, backupApiKeyEnv: v }); },
    }),
    createElement(SwitchRow, {
      label: '切换时通知主人', checked: failover.notify,
      help: '主备自动切换或恢复时向主人 openid 发送 QQ 私聊提醒',
      onChange: (v) => { patch('modelFailover', { ...failover, notify: v }); },
    }),

    createElement('div', { className: 'imqb2-group-title' }, '扩展工具（默认关闭）'),
    createElement(SwitchRow, {
      label: '启用以图搜图工具', checked: reverseImage.enabled,
      help: 'qqbot_reverse_image（trace.moe + SauceNAO，上传图片查出处）',
      onChange: (v) => { patch('reverseImage', { ...reverseImage, enabled: v }); },
    }),

    createElement('div', { className: 'imqb2-group-title' }, '搜图'),
    createElement(SwitchRow, {
      label: '启用 qqbot_fanart 搜图', checked: fanart.enabled,
      help: '从 Pixiv / Safebooru 检索角色同人图并拼候选对比图供挑选发送',
      onChange: (v) => { patch('fanart', { ...fanart, enabled: v }); },
    }),
    createElement(FieldRow, {
      label: 'HTTP 代理', value: fanart.proxy, placeholder: '留空 = HTTPS_PROXY 或系统代理',
      help: '访问 Pixiv / Safebooru 所需代理地址（如 http://127.0.0.1:7890）；直连环境留空即可',
      onChange: (v) => { patch('fanart', { ...fanart, proxy: v }); },
    }),
    createElement(FieldRow, {
      label: '标签池目录', value: fanart.poolDir, placeholder: '留空 = 插件根目录/scripts',
      help: '存放角色标签池文件（pixiv-tags.json / fanart-tags.json）的目录',
      onChange: (v) => { patch('fanart', { ...fanart, poolDir: v }); },
    }),
  );
}
