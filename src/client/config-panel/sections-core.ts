import { createElement, Fragment, type ReactNode } from 'react';
import type { GroupTriggerMode } from '../../config.ts';
import { DEFAULT_STEER_WINDOW_MS, DEFAULT_TURN_MESSAGE_MODE, type TurnMessageMode } from '../../features/turn-message.ts';
import { AreaRow, FieldRow, ListRow, NumberRow, SegmentedRow, SelectRow, SwitchRow } from './controls.ts';
import type { ModelCatalogState } from './model-catalog.ts';
import { ModelRoutePicker } from './model-picker.ts';
import { PersonasManager } from './personas-manager.ts';
import {
  GROUP_TRIGGER_OPTIONS,
  MODE_OPTIONS,
  REPLY_JUDGE_DEFAULTS,
  TURN_MESSAGE_OPTIONS,
  type AccessControlWire,
  type AccessMode,
  type CleanupWire,
  bindFields,
  type ConfigWire,
  type PatchFn,
  type PersonasWire,
  type ReplyDesireWire,
  type ReplyJudgeWire,
  type StickersWire,
  type ToolAccessWire,
} from './types.ts';

/** 首屏必看区：访问范围、主人 openid（含 /bot-me 指引）与群触发方式。 */
export function QuickStartCoreSection({
  form,
  patch,
  modelCatalog,
}: {
  form: ConfigWire;
  patch: PatchFn;
  modelCatalog: ModelCatalogState;
}): ReactNode {
  const access: AccessControlWire = form.access ?? { c2cMode: 'open', c2cAllow: [], groupMode: 'open', groupAllow: [] };
  const replyDesire: ReplyDesireWire = {
    enabled: false, threshold: 0.6, engagedMs: 90000, engagedMaxTurns: 8,
    ...form.replyDesire,
    judge: { ...REPLY_JUDGE_DEFAULTS, ...form.replyDesire?.judge },
  };
  const judge = replyDesire.judge;
  const patchDesire = (next: Partial<ReplyDesireWire>): void => {
    patch('replyDesire', { ...replyDesire, enabled: true, ...next });
  };
  const patchJudge = (next: Partial<ReplyJudgeWire>): void => {
    patchDesire({ judge: { ...judge, enabled: true, ...next } });
  };
  const inheritedPrimaryRoute = form.provider?.trim() && form.model?.trim()
    ? { provider: form.provider.trim(), model: form.model.trim() }
    : (modelCatalog.data?.default ?? null);
  const effectiveTriggerMode: GroupTriggerMode = form.groupTriggerMode ?? (
    form.requireMention === false
      ? 'all'
      : (replyDesire.enabled ? 'desire' : ((form.groupReplyProbability ?? 0) > 0 ? 'probability' : 'mention'))
  );

  return createElement(Fragment, null,
    createElement('div', { className: 'imqb2-group-title' }, '快速上手'),
    createElement(SegmentedRow<AccessMode>, {
      label: '私聊权限', value: access.c2cMode, options: MODE_OPTIONS,
      help: '启用白名单时，请把主人也加入名单。空名单会拒绝全部私聊。',
      onChange: (v) => { patch('access', { ...access, c2cMode: v }); },
    }),
    access.c2cMode === 'allowlist'
      ? createElement(AreaRow, {
          label: '私聊白名单', help: '请输入用户 openid，多个请换行输入', rows: 3,
          value: access.c2cAllow.join('\n'),
          onChange: (v) => { patch('access', { ...access, c2cAllow: v.split('\n').map((s) => s.trim()) }); },
        })
      : null,
    createElement(SegmentedRow<AccessMode>, {
      label: '群聊权限', value: access.groupMode, options: MODE_OPTIONS,
      help: '控制哪些 QQ 群可与机器人互动；白名单为空时默认不放行任何群',
      onChange: (v) => { patch('access', { ...access, groupMode: v }); },
    }),
    access.groupMode === 'allowlist'
      ? createElement(AreaRow, {
          label: '群聊白名单', help: '请输入群 openid（给群里机器人发 /bot-me 获取），多个请换行输入', rows: 3,
          value: access.groupAllow.join('\n'),
          onChange: (v) => { patch('access', { ...access, groupAllow: v.split('\n').map((s) => s.trim()) }); },
        })
      : null,
    createElement(FieldRow, {
      label: '主人 openid', value: form.ownerOpenid ?? '',
      placeholder: '私聊或群里给机器人发 /bot-me 获取，留空表示未设置',
      help: '首次扫码可确认主人。手动设置时发 /bot-me 获取个人 OpenID，请勿填群 ID。主人私聊可调用终端，也能审批群权限申请。',
      onChange: (v) => { patch('ownerOpenid', v); },
    }),
    createElement(SelectRow, {
      label: '群聊触发模式', value: effectiveTriggerMode, options: GROUP_TRIGGER_OPTIONS,
      help: '统一控制群里未 @ 机器人时如何决定是否接话（私聊始终直接回复）',
      onChange: (v) => { patch('groupTriggerMode', v as GroupTriggerMode); },
    }),
    effectiveTriggerMode === 'probability'
      ? createElement(NumberRow, {
          label: '群聊未 @ 时回复概率', value: form.groupReplyProbability ?? 0,
          min: 0, max: 1, step: 0.05,
          help: '0.1 表示约 10% 的群消息会主动接话',
          onChange: (v) => { patch('groupReplyProbability', v); },
        })
      : null,
    ...(effectiveTriggerMode === 'desire' ? [
      createElement('div', { className: 'imqb2-group-title' }, '回复欲望（灰区模型打分）'),
      createElement(NumberRow, {
        label: '放行阈值（0-1）', value: replyDesire.threshold, min: 0, max: 1, step: 0.05,
        help: '越高越安静：除 @ 别人 / 命令 / 纯语气词与表情包防复读冷却外，未 @ 消息统一交灰区模型综合打分；默认 0.6',
        onChange: (v) => { patchDesire({ threshold: v }); },
      }),
      createElement(NumberRow, {
        label: '对话窗口时长（毫秒）', value: replyDesire.engagedMs, min: 5000, max: 600000, step: 5000,
        help: '被 @ 或接话后开窗；窗口内作为线索喂给裁判，并尝试附带最新 2 张图片（含纯图截图与非冷却表情包）参与多模态打分，默认 90000（90 秒）',
        onChange: (v) => { patchDesire({ engagedMs: v }); },
      }),
      createElement(NumberRow, {
        label: '窗口内连续接话轮数上限', value: replyDesire.engagedMaxTurns, min: 0, max: 50, step: 1,
        help: '窗口内靠打分接的轮数到上限就关窗（这一条仍接）；0 = 关闭对话窗口，默认 8',
        onChange: (v) => { patchDesire({ engagedMaxTurns: v }); },
      }),
      createElement(ModelRoutePicker, {
        label: '打分模型与推理强度',
        catalog: modelCatalog,
        provider: judge.provider,
        model: judge.model,
        reasoningEffort: judge.reasoningEffort,
        supportsReasoning: true,
        highlightInput: 'image',
        emptyLabel: '跟随当前群主模型',
        inheritedRoute: inheritedPrimaryRoute,
        emptyEffortLabel: '自动选最低档',
        help: '灰区回复欲望裁判使用的宿主模型与推理档位；建议配低延迟小模型控制成本，带「支持看图」标记的模型会在对话窗口内自动看图打分',
        onChange: ({ provider, model, reasoningEffort }) => {
          patchJudge({
            provider,
            model,
            ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
          });
        },
      }),
      createElement(NumberRow, {
        label: '安静多久才打分（毫秒）', value: judge.debounceMs, min: 0, max: 60000, step: 500,
        help: '连着说的几条只给最后一条打一次分，默认 2500',
        onChange: (v) => { patchJudge({ debounceMs: v }); },
      }),
      createElement(NumberRow, {
        label: '最多攒多久也要打分（毫秒）', value: judge.maxWaitMs, min: 0, max: 300000, step: 1000,
        help: '群里一直有人说话时的上限，默认 15000',
        onChange: (v) => { patchJudge({ maxWaitMs: v }); },
      }),
      createElement(NumberRow, {
        label: '给模型看的消息条数', value: judge.contextMessages, min: 1, max: 100, step: 1,
        help: '越多越准也越贵，默认 20',
        onChange: (v) => { patchJudge({ contextMessages: v }); },
      }),
      createElement(NumberRow, {
        label: '打分超时（毫秒）', value: judge.timeoutMs, min: 1000, max: 120000, step: 1000,
        help: '超时按不接处理，默认 15000',
        onChange: (v) => { patchJudge({ timeoutMs: v }); },
      }),
    ] : []),
  );
}

/** 折叠抽屉 2：管理员、会话工具权限、上下文压缩、表情/人设、模型覆写与清理策略。 */
export function AdvancedSessionSection({
  form,
  patch,
  modelCatalog,
}: {
  form: ConfigWire;
  patch: PatchFn;
  modelCatalog: ModelCatalogState;
}): ReactNode {
  const fileAccess = form.fileAccess ?? { sensitivePaths: [] };
  const turnMessageMode = form.turnMessageMode ?? DEFAULT_TURN_MESSAGE_MODE;
  const toolAccess: ToolAccessWire = {
    enabled: true, ownerPrivateFiles: false, fullAccessGroups: [], fullAccessUsers: [], readRoots: [],
    ...form.toolAccess,
  };
  const stickers: StickersWire = form.stickers ?? {
    enabled: true, root: '', extraRoots: [], maxBytes: 8 * 1024 * 1024, maxAutoEntries: 200,
  };
  const personas: PersonasWire = { root: '', ...form.personas };
  const cleanup: CleanupWire = form.cleanup ?? { dryRun: false };
  const legacyPromptNames = [
    ...(form.groupPrompt?.trim() ? ['groupPrompt'] : []),
    ...(form.directPrompt?.trim() ? ['directPrompt'] : []),
  ];

  const stickersFields = bindFields(stickers, next => patch('stickers', next));
  const toolAccessFields = bindFields(toolAccess, next => patch('toolAccess', next));

  return createElement(Fragment, null,
    createElement('div', { className: 'imqb2-group-title' }, '管理员与文件访问'),
    createElement(AreaRow, {
      label: '管理员 openid', help: '每行一个；除主人外，允许修改模型/preset 和点击审批按钮', rows: 2,
      value: (form.adminOpenids ?? []).join('\n'),
      onChange: (v) => { patch('adminOpenids', v.split('\n').map((s) => s.trim())); },
    }),
    createElement(AreaRow, {
      label: '敏感路径（拦截）', help: '每行一个文件或目录，相对路径按工作目录解析。受限会话禁止访问，主人私聊的文件回传和表情工具也会拦截。', rows: 3,
      value: fileAccess.sensitivePaths.join('\n'),
      onChange: (v) => { patch('fileAccess', { sensitivePaths: v.split('\n').map((s) => s.trim()) }); },
    }),

    createElement('div', { className: 'imqb2-group-title' }, '工具权限'),
    createElement(SwitchRow, {
      label: '按会话限制工具', ...toolAccessFields.toggle('enabled'),
      help: '关闭后所有 QQ 会话都能用终端、读写任意路径',
    }),
    createElement(SwitchRow, {
      label: '主人私聊访问额外文件', ...toolAccessFields.toggle('ownerPrivateFiles'),
      help: '默认关闭。开启后，主人私聊可将允许目录外的文件发回本人，也可收藏和匹配图片。收藏后所有聊天共享。敏感路径和凭据仍受限，群聊和终端权限不变。',
    }),
    createElement(ListRow, {
      label: '可完全访问的群 openid', help: '每行一个；这些群里能用终端、读写任意路径',
      ...toolAccessFields.value('fullAccessGroups'), rows: 2,
    }),
    createElement(ListRow, {
      label: '可完全访问的用户 openid', help: '每行一个；主人私聊始终可以',
      ...toolAccessFields.value('fullAccessUsers'), rows: 2,
    }),
    createElement(ListRow, {
      label: '受限会话可读目录', help: '每行一个；media、表情库、临时目录始终允许',
      ...toolAccessFields.value('readRoots'), rows: 3,
    }),

    createElement('div', { className: 'imqb2-group-title' }, '会话与上下文压缩'),
    createElement(SwitchRow, {
      label: '流式输出', checked: form.streaming ?? true,
      help: '回复内容分段实时推送到聊天',
      onChange: (v) => { patch('streaming', v); },
    }),
    createElement(SwitchRow, {
      label: '显示工具调用结果', checked: form.showToolResults ?? false,
      help: '在聊天中展示 agent 工具调用的结构化结果',
      onChange: (v) => { patch('showToolResults', v); },
    }),
    createElement(NumberRow, {
      label: '群历史缓冲条数', value: form.historyLimit ?? 10,
      min: 0, max: 200, step: 1,
      help: '注入到群聊上下文的最近消息条数',
      onChange: (v) => { patch('historyLimit', v); },
    }),
    createElement(NumberRow, {
      label: '会话闲置超时（毫秒）', value: form.sessionIdleTimeout ?? 1800000,
      min: 0, max: 2592000000, step: 60000,
      help: '超过该时长未活动会回收会话；0 = 不回收，否则需 >= 60000（86400000 = 24 小时）',
      onChange: (v) => { patch('sessionIdleTimeout', v); },
    }),
    createElement(NumberRow, {
      label: '单条消息最大字符数', value: form.textChunkLimit ?? 4500,
      min: 200, max: 5000, step: 100,
      help: 'QQ 单条约 5000 字符上限，长回复会拆成多条',
      onChange: (v) => { patch('textChunkLimit', v); },
    }),
    createElement(SegmentedRow<TurnMessageMode>, {
      label: '轮中收到新消息', value: turnMessageMode, options: TURN_MESSAGE_OPTIONS,
      help: ({
        queue: '等本轮结束后合并处理。想立即补充时，发送 /steer 内容。',
        steer: '整轮都可插话，正在执行的工具会先完成。想留到下一轮时，发送 /queue 内容。',
        window: '短时间内连发会插入当前轮，超时后排队。可用 /queue 内容 或 /steer 内容 单独指定。',
      })[turnMessageMode] + '群聊需明确 @ 机器人才能插话。',
      onChange: (v) => { patch('turnMessageMode', v); },
    }),
    turnMessageMode === 'window' && createElement(NumberRow, {
      label: '插话窗口（毫秒）', value: form.steerWindowMs ?? DEFAULT_STEER_WINDOW_MS,
      min: 0, max: 300000, step: 1,
      help: '从上次提交消息起计算，默认 10000 毫秒（10 秒）。设为 0 时始终排队。',
      onChange: (v) => { patch('steerWindowMs', v); },
    }),
    createElement(NumberRow, {
      label: '并发队列上限', value: form.maxQueue ?? 20,
      min: 1, max: 100, step: 1,
      help: '同时排队的消息数，超出会拒绝新消息',
      onChange: (v) => { patch('maxQueue', v); },
    }),
    createElement(NumberRow, {
      label: '单次处理超时（毫秒）', value: form.processingTimeoutMs ?? 1800000,
      min: 10000, max: 21600000, step: 10000,
      help: '超时中断当前 LLM 调用',
      onChange: (v) => { patch('processingTimeoutMs', v); },
    }),
    createElement(NumberRow, {
      label: '待答问题超时（毫秒）', value: form.askTimeoutMs ?? 300000,
      min: 10000, max: 21600000, step: 10000,
      help: 'ask_user_question 等待用户回答的上限',
      onChange: (v) => { patch('askTimeoutMs', v); },
    }),
    createElement(NumberRow, {
      label: '轮末自动压缩阈值（token）', value: form.autoCompactTokens ?? 160000,
      min: 0, max: 1000000, step: 10000,
      help: '群聊达到阈值后在回复结束时压缩。设为 0 关闭 QQ 轮末压缩，不影响空闲压缩和 DSH 自身的策略',
      onChange: (v) => { patch('autoCompactTokens', v); },
    }),
    createElement(SwitchRow, {
      label: '私聊也启用 QQ 后台压缩', checked: form.autoCompactPrivate ?? false,
      help: '默认交给 DSH，压缩时保留近期原文。打开后私聊也按 QQ 的轮末和空闲规则压缩，可能只留最后一条原文。手动 /compact 不受影响',
      onChange: (v) => { patch('autoCompactPrivate', v); },
    }),
    form.autoCompactPrivate && createElement(NumberRow, {
      label: '私聊压缩阈值（占模型窗口）', value: form.autoCompactPrivateRatio ?? 0.5,
      min: 0, max: 0.9, step: 'any',
      help: '取窗口比例和轮末固定阈值中较大者；比例为 0 或窗口未知时用固定值。轮末固定阈值为 0 时不触发',
      onChange: (v) => { patch('autoCompactPrivateRatio', v); },
    }),
    createElement(SwitchRow, {
      label: '工具链进行中推迟压缩', checked: form.autoCompactDeferOnTools ?? true,
      help: '上一轮还在调工具时先不压，等一轮没调工具的收尾轮再压；上下文到阈值 1.5 倍时仍会强制压缩',
      onChange: (v) => { patch('autoCompactDeferOnTools', v); },
    }),
    createElement(NumberRow, {
      label: '空闲压缩：空闲分钟数', value: form.idleCompactMinutes ?? 20,
      min: 0, max: 1440, step: 5,
      help: '会话空闲这么久后压缩一次，之后的冷启动只读摘要；需小于会话闲置超时；0 = 关闭',
      onChange: (v) => { patch('idleCompactMinutes', v); },
    }),
    createElement(NumberRow, {
      label: '空闲压缩：上下文下限（token）', value: form.idleCompactTokens ?? 100000,
      min: 0, max: 1000000, step: 10000,
      help: '上下文低于该值不做空闲压缩；应低于上面的自动压缩阈值',
      onChange: (v) => { patch('idleCompactTokens', v); },
    }),
    createElement(FieldRow, {
      label: '空闲压缩：生效的 provider / 模型', value: form.idleCompactProviders ?? 'google, */*gemini*',
      placeholder: 'google, */*gemini*',
      help: '逗号分隔，支持 provider 名（如 google）、provider/model（如 opencode/*gemini*）或 model:*gemini* 通配；留空 = 全部。只有提示缓存几分钟就过期的上游/模型（如 Gemini）才需要',
      onChange: (v) => { patch('idleCompactProviders', v); },
    }),
    createElement(SwitchRow, {
      label: '调试模式', checked: form.debug ?? false,
      help: '输出更详细的运行日志',
      onChange: (v) => { patch('debug', v); },
    }),

    createElement('div', { className: 'imqb2-group-title' }, '表情收藏'),
    createElement(SwitchRow, {
      label: '允许 bot 自动收藏表情', ...stickersFields.toggle('enabled'),
      help: '开启后 bot 可在看到喜欢的图时调用 qqbot_sticker(action="save")；收藏会更新索引并进入后续对话的表情清单',
    }),
    createElement(FieldRow, {
      label: '表情包目录', ...stickersFields.value('root'), placeholder: '留空 = 插件根目录/stickers',
      help: '存放内置与自动收藏的表情图片及索引文件',
    }),
    createElement(ListRow, {
      label: '额外允许的收藏来源目录', help: '每行一个；media 目录始终允许', ...stickersFields.value('extraRoots'), rows: 2,
    }),
    createElement(NumberRow, {
      label: '单张表情大小上限（字节）', ...stickersFields.value('maxBytes'),
      min: 1024, max: 104857600, step: 1024,
      help: '默认 8388608（8 MB）；超限图片不会自动收藏',
    }),
    createElement(NumberRow, {
      label: '自动收藏条目上限', ...stickersFields.value('maxAutoEntries'),
      min: 0, max: 5000, step: 50,
      help: '防止索引无限增长',
    }),

    createElement('div', { className: 'imqb2-group-title' }, '模型与人设'),
    createElement(ModelRoutePicker, {
      label: '默认会话模型',
      catalog: modelCatalog,
      provider: form.provider ?? '',
      model: form.model ?? '',
      emptyLabel: '继承宿主默认',
      inheritedRoute: modelCatalog.data?.default ?? null,
      highlightInput: 'audio',
      help: '「支持音频」表示宿主目录声明该模型能接收音频。主人或管理员可用 /model 按会话切换，切换人设时保留会话选用的模型。',
      onChange: ({ provider, model }) => {
        patch('provider', provider);
        patch('model', model);
      },
    }),
    createElement(FieldRow, {
      label: 'Preset', value: form.preset ?? '', placeholder: '留空继承宿主默认（如 code / ptc）',
      help: 'DSH Agent 预设 ID，决定工具执行模式与基础行为（跑团推荐启用 PTC / Code 预设）；主人/管理员可用 /preset 切换',
      onChange: (v) => { patch('preset', v); },
    }),
    createElement(FieldRow, {
      label: '人设目录',
      value: personas.root,
      placeholder: '留空 = 插件根目录/personas 或 ~/.dsh-qqbot/personas',
      help: '存放 <id>.md / <id>.group.md / <id>.direct.md（相对路径按工作目录解析）；运行态会话绑定仍保存在 ~/.dsh-qqbot/persona-state.json',
      onChange: (v) => { patch('personas', { ...personas, root: v }); },
    }),
    createElement(SwitchRow, {
      label: '跨人格咨询（实验）', checked: form.personaConsult === true,
      help: '默认关闭。仅主人私聊可询问本聊天已用过的另一人设，问题和回答会进入对方历史。限单轮文字，忙时请重试；需要宿主跨会话消息能力。',
      onChange: (v) => { patch('personaConsult', v); },
    }),
    createElement(PersonasManager, null),
    legacyPromptNames.length > 0
      ? createElement('div', { className: 'imqb2-subcard' },
          createElement('p', { className: 'imqb2-help' },
            `检测到旧版内嵌提示词（${legacyPromptNames.join(' / ')}），0.9.0 起建议统一由上方人设目录管理；点击清除后请再点底部「保存设置」即可移除。`),
          createElement('div', { className: 'imqb2-btn-row' },
            createElement('button', {
              type: 'button',
              className: 'imqb2-btn-secondary',
              onClick: () => {
                if (form.groupPrompt !== undefined && form.groupPrompt !== '') patch('groupPrompt', '');
                if (form.directPrompt !== undefined && form.directPrompt !== '') patch('directPrompt', '');
              },
            }, '清除旧内嵌提示词'),
          ),
        )
      : null,

    createElement('div', { className: 'imqb2-group-title' }, '临时目录与清理'),
    createElement(FieldRow, {
      label: '临时目录', value: form.tmpDir ?? '', placeholder: '留空 = 工作目录/tmp',
      help: '下载、抽帧、截图等中间文件放这里',
      onChange: (v) => { patch('tmpDir', v); },
    }),
    createElement(NumberRow, {
      label: '临时文件保留（小时）', value: form.tmpTtlHours ?? 72, min: 0, max: 8760, step: 1,
      help: '0 = 不按时间清理',
      onChange: (v) => { patch('tmpTtlHours', v); },
    }),
    createElement(NumberRow, {
      label: '临时目录总量上限（MB）', value: form.tmpMaxTotalMB ?? 4096, min: 0, max: 1048576, step: 256,
      help: '0 = 不限',
      onChange: (v) => { patch('tmpMaxTotalMB', v); },
    }),
    createElement(SwitchRow, {
      label: '清理只记日志（dry run）', checked: cleanup.dryRun,
      help: '自定义清理规则（cleanup.rules）只能在 cordis.patch.yml 里配',
      onChange: (v) => { patch('cleanup', { ...cleanup, dryRun: v }); },
    }),
  );
}
