import { createElement, Fragment, useState, type ReactNode } from 'react';
import { FieldRow, NumberRow, SelectRow, SwitchRow } from './controls.ts';
import type { ModelCatalogState } from './model-catalog.ts';
import { ModelRoutePicker } from './model-picker.ts';
import {
  COMBAT_PERSONA_MODE_OPTIONS,
  DND_RULESET_OPTIONS,
  combatPersonaModeOf,
  type CombatPersonaMode,
  bindFields,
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
export function DndAdvancedSection({
  form,
  patch,
  modelCatalog,
}: {
  form: ConfigWire;
  patch: PatchFn;
  modelCatalog: ModelCatalogState;
}): ReactNode {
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
    createElement(ModelRoutePicker, {
      label: '战斗代理模型与推理强度',
      catalog: modelCatalog,
      provider: combatAgent.provider,
      model: combatAgent.model,
      reasoningEffort: combatAgent.reasoningEffort,
      supportsReasoning: true,
      emptyLabel: '未指定（由主 DM 主持）',
      emptyEffortLabel: '沿用模型默认',
      help: '独立战斗代理使用的宿主模型与推理档位（建议选用工具调用稳定、响应快的模型）；留空时不会接管，不可用时自动回退备用通道或主 DM',
      onChange: ({ provider, model, reasoningEffort }) => {
        patch('dnd', {
          ...dnd,
          combatAgent: {
            ...combatAgent,
            provider,
            model,
            ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
          },
        });
      },
    }),
    createElement(NumberRow, {
      label: '战斗交接字数', value: combatAgent.contextChars, min: 1000, max: 30000, step: 1000,
      help: '开战时从主会话摘入战斗子代理的最近对话字数上限（默认 8000），避免复制整段长历史',
      onChange: (v) => { patch('dnd', { ...dnd, combatAgent: { ...combatAgent, contextChars: v } }); },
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

function formNotes(form: ConfigWire): NotesWire {
  return form.notes ?? {
    enabled: true, root: '', autoInject: true, injectTopK: 2, injectMaxChars: 600, injectPerNoteChars: 0, groupInjectMaxChars: 0, injectMinCoverage: 0.4,
  };
}

export function ArchiveReviewSection({ form, patch, modelCatalog }: {
  form: ConfigWire; patch: PatchFn; modelCatalog: ModelCatalogState;
}): ReactNode {
  const notes = formNotes(form);
  const judge = form.replyDesire?.judge;
  const inheritJudge = notes.judge?.enabled && judge?.provider && judge.model ? judge : null;
  return createElement(Fragment, null,
    createElement(SwitchRow, {
      label: '主人私聊日终提炼与周审', checked: notes.dailySummary ?? false,
      onChange: (v: boolean) => patch('notes', { ...notes, dailySummary: v }),
      help: '默认关闭。开启后将筛选过的主人私聊片段发给下方模型，仅生成待审建议。过滤不能保证完全匿名；选择模型不会自行打开开关。',
    }),
    createElement(ModelRoutePicker, {
      label: '日终归档模型与推理强度', catalog: modelCatalog, supportsReasoning: true,
      provider: notes.dailySummaryModel?.provider ?? '', model: notes.dailySummaryModel?.model ?? '',
      reasoningEffort: notes.dailySummaryModel?.reasoningEffort, inheritedRoute: inheritJudge,
      emptyLabel: inheritJudge ? '跟随打分模型' : '未指定（日终暂停）',
      emptyEffortLabel: notes.dailySummaryModel?.model ? '自动选最低档' : '跟随打分档位',
      help: '北京时间每天 23:50 提炼候选。可直接指定模型，不必开启笔记打分；留空仅继承已启用并明确配置的打分模型。',
      onChange: route => patch('notes', { ...notes, dailySummaryModel: route }),
    }),
    createElement(ModelRoutePicker, {
      label: '周审模型与推理强度', catalog: modelCatalog, supportsReasoning: true,
      provider: notes.weeklyReviewModel?.provider ?? '', model: notes.weeklyReviewModel?.model ?? '',
      reasoningEffort: notes.weeklyReviewModel?.reasoningEffort,
      emptyLabel: '跟随主人私聊主模型',
      emptyEffortLabel: notes.weeklyReviewModel?.model ? '自动选最低档' : '跟随主模型档位',
      help: '周日复核候选和对应片段。留空使用当时的私聊主模型。若只想在本地处理，请两处都选本地模型。',
      onChange: route => patch('notes', { ...notes, weeklyReviewModel: route }),
    }),
    notes.dailySummary && (!notes.enabled || (!notes.dailySummaryModel?.model && !inheritJudge))
      ? createElement('p', { className: 'imqb2-hint' }, notes.enabled ? '请指定日终归档模型，或启用笔记打分并配置打分渠道和模型。' : '请先在「共享笔记」中启用笔记库。')
      : null,
  );
}

/** 折叠抽屉 4：共享笔记、上游模型故障切换与默认关闭的扩展工具。 */
export function NotesAndExtrasSection({
  form,
  patch,
  modelCatalog,
}: {
  form: ConfigWire;
  patch: PatchFn;
  modelCatalog: ModelCatalogState;
}): ReactNode {
  const notes = formNotes(form);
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

  const notesFields = bindFields(notes, next => patch('notes', next));
  const semanticFields = bindFields(semantic, next => patch('notes', { ...notes, semantic: next }));
  const noteJudgeFields = bindFields(noteJudge, next => patch('notes', { ...notes, judge: next }));
  const failoverFields = bindFields(failover, next => patch('modelFailover', next));
  const fanartFields = bindFields(fanart, next => patch('fanart', next));

  return createElement(Fragment, null,
    createElement('div', { className: 'imqb2-group-title' }, '共享笔记'),
    createElement(SwitchRow, {
      label: '启用共享笔记库', ...notesFields.toggle('enabled'),
      help: 'qqbot_notes(search / save) + 自动召回',
    }),
    createElement(FieldRow, {
      label: '笔记目录', ...notesFields.value('root'), placeholder: '留空 = 工作目录/notes',
      help: '存放共享 Markdown 笔记（.md）；跨群共享笔记放根目录，本群私有笔记放对应群子目录',
    }),
    createElement(SwitchRow, {
      label: '自动注入相关笔记', ...notesFields.toggle('autoInject'),
      help: '每条消息前检索并注入相关片段',
    }),
    createElement(NumberRow, {
      label: '最多注入片段数', ...notesFields.value('injectTopK'), min: 0, max: 8, step: 1,
      help: '每轮最多自动召回的笔记条数（默认 2）；0 = 不注入',
    }),
    createElement(NumberRow, {
      label: '注入总字数上限', ...notesFields.value('injectMaxChars'), min: 0, max: 4000, step: 50,
      help: '单轮自动召回笔记的总字符预算（默认 600）',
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
      label: '最低查询词覆盖率', ...notesFields.value('injectMinCoverage'), min: 0, max: 1, step: 0.05,
      help: '0-1，越高越保守',
    }),
    createElement(SwitchRow, {
      label: '语义检索（向量）', ...semanticFields.toggle('enabled'),
      help: '关键词和字面匹配之外再按意思找笔记（同义词、换种说法）；密钥请用环境变量 QQBOT_EMBEDDING_API_KEY 或 patch 配置',
    }),
    createElement(FieldRow, {
      label: '向量接口地址', ...semanticFields.value('baseUrl'), placeholder: 'https://api.siliconflow.cn/v1',
      help: 'OpenAI 兼容的 /embeddings 接口前缀',
    }),
    createElement(FieldRow, {
      label: '向量模型', ...semanticFields.value('model'), placeholder: 'BAAI/bge-m3',
      help: '用于生成笔记与查询向量的 embedding 模型 ID（切换模型后会自动重建本地索引）',
    }),
    createElement(NumberRow, {
      label: '高出全库中位数至少', ...semanticFields.value('minMargin'), min: 0, max: 1, step: 0.01,
      help: '主门槛：片段要比这条消息对全部笔记的一般相似度明显更高；过门槛的片段即使没有关键词命中也会注入',
    }),
    createElement(NumberRow, {
      label: '最低语义相似度', ...semanticFields.value('minSimilarity'), min: 0, max: 1, step: 0.05,
      help: '绝对下限兜底（笔记很少时中位数不可靠）',
    }),
    createElement(NumberRow, {
      label: '向量请求超时（毫秒）', ...semanticFields.value('timeoutMs'), min: 500, max: 30000, step: 500,
      help: '超时的那条消息只用关键词检索，不会卡住回复',
    }),
    createElement(SwitchRow, {
      label: '注入相关性打分', ...noteJudgeFields.toggle('enabled'),
      help: '每轮回复结束后，让模型评这轮自动注入的笔记和用户消息相不相关（0/1/2 三档），分数记进注入账本；不拖慢回复。用的是「回复欲望」里配的打分模型，那边没填就用会话的主模型',
    }),
    createElement(NumberRow, {
      label: '打分抽样比例', ...noteJudgeFields.value('sampleRate'), min: 0, max: 1, step: 0.05,
      help: '1 = 每轮注入都评；调低可以省调用',
    }),
    createElement(NumberRow, {
      label: '静音阈值（平均相关分）', ...noteJudgeFields.value('muteBelow'), min: 0, max: 1, step: 0.05,
      help: '0 = 只打分、不改变注入。大于 0 时，评够次数且平均分低于它的片段不再自动注入（qqbot_notes action="search" 仍查得到；笔记文件改过会自动恢复）',
    }),
    createElement(NumberRow, {
      label: '静音前至少评几次', ...noteJudgeFields.value('minSamples'), min: 1, max: 1000, step: 1,
      help: '同一条笔记至少累计这么多次评分后才允许被自动静音，避免偶发误判（默认 8）',
    }),
    createElement(NumberRow, {
      label: '打分超时（毫秒）', ...noteJudgeFields.value('timeoutMs'), min: 1000, max: 120000, step: 1000,
      help: '后台相关性评判超时上限（默认 15000），超时直接放弃本次记分',
    }),

    createElement('div', { className: 'imqb2-group-title' }, '上游监测'),
    createElement(SwitchRow, {
      label: '监测 upstream 状态并自动切模型', ...failoverFields.toggle('enabled'),
      help: 'opencode / opencode-go 优先读免费状态页，其余宿主 Provider 直接通过宿主 ctx.llm 发极小流式请求测首 token 时延（自动复用宿主已配凭据，无需重复填环境变量）；主用降级就切到备用，恢复后再切回',
    }),
    createElement(NumberRow, {
      label: '轮询间隔（分钟）', ...failoverFields.value('intervalMinutes'), min: 1, max: 60,
      help: '后台定时检查上游健康状态的周期（默认 10 分钟）',
    }),
    createElement(NumberRow, {
      label: '连续几次异常才切换', ...failoverFields.value('failThreshold'), min: 1, max: 10,
      help: '连续探测失败达到该次数后触发切往备用通道（默认 1）',
    }),
    createElement(NumberRow, {
      label: '连续几次正常才切回', ...failoverFields.value('recoverThreshold'), min: 1, max: 20,
      help: '主用连续恢复正常达到该次数后再切回，避免频繁抖动（默认 3）',
    }),
    createElement(ModelRoutePicker, {
      label: '备用模型',
      catalog: modelCatalog,
      provider: failover.backupProvider,
      model: failover.backupModel,
      emptyLabel: '未指定（不启用故障切换）',
      help: '主用通道降级时所有活跃会话切换至此备用宿主模型（直接复用宿主已配置的对应 Provider 凭证）；留空则不启用',
      onChange: ({ provider, model }) => {
        patch('modelFailover', { ...failover, backupProvider: provider, backupModel: model });
      },
    }),
    createElement(NumberRow, {
      label: '首 token 时延阈值（毫秒）', ...failoverFields.value('ttftThresholdMs'), min: 1000, max: 60000,
      help: '没有公开状态接口的 Provider 走宿主 ctx.llm 流式探测并在收到首 token 后立即中止；首 token 超过该阈值判降级',
    }),
    createElement(SwitchRow, {
      label: '切换时通知主人', ...failoverFields.toggle('notify'),
      help: '主备自动切换或恢复时向主人 openid 发送 QQ 私聊提醒',
    }),

    createElement('div', { className: 'imqb2-group-title' }, '扩展工具（默认关闭）'),
    createElement(SwitchRow, {
      label: '启用以图搜图工具', checked: reverseImage.enabled,
      help: 'qqbot_reverse_image（trace.moe + SauceNAO，上传图片查出处）',
      onChange: (v) => { patch('reverseImage', { ...reverseImage, enabled: v }); },
    }),

    createElement('div', { className: 'imqb2-group-title' }, '搜图'),
    createElement(SwitchRow, {
      label: '启用 qqbot_fanart 搜图', ...fanartFields.toggle('enabled'),
      help: '从 Pixiv / Safebooru 检索角色同人图并拼候选对比图供挑选发送',
    }),
    createElement(FieldRow, {
      label: 'HTTP 代理', ...fanartFields.value('proxy'), placeholder: '留空 = HTTPS_PROXY 或系统代理',
      help: '访问 Pixiv / Safebooru 所需代理地址（如 http://127.0.0.1:7890）；直连环境留空即可',
    }),
    createElement(FieldRow, {
      label: '标签池目录', ...fanartFields.value('poolDir'), placeholder: '留空 = 插件根目录/scripts',
      help: '存放角色标签池文件（pixiv-tags.json / fanart-tags.json）的目录',
    }),
  );
}
