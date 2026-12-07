/**
 * 宿主 Composer 风格的统一模型路由选择器（纯 React.createElement，无 JSX）。
 *
 * 复刻 `@deepseek-ai/dsh-client-ui-model-selection` 的核心视觉与交互：
 * - 触发器展示「模型名 + 角标 + Provider 副标 + 推理档位」；
 * - 浮层通过 `createPortal(..., document.body)` 脱离抽屉裁切并自适应上下翻转；
 * - 支持推理联动的槽位呈现「模型 / 推理强度」两级下钻面板（未选模型时直达模型列表）；
 * - 超过 4 个模型自动显示模糊搜索框，支持 `↑/↓` 循环高亮、`Enter` 确认、`Esc` 逐级返回；
 * - 按 Provider 分组（吸顶标题），保留「继承默认/留空」项与「手动填写 ID」兜底；
 * - 已保存但暂不在当前宿主目录中的路由保留原值并带琥珀色提示，不静默清空用户配置。
 */
import {
  createElement,
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import type { ModelCatalogBadgeWire, ModelCatalogModelWire } from '../../shared/bind-protocol.ts';
import {
  filterAndRankCatalogGroups,
  findCatalogModel,
  formatEffortDisplay,
  modelExplicitlyLacksImage,
  modelSupportsImage,
  reconcileEffortForModel,
  type ModelCatalogState,
} from './model-catalog.ts';

type PickerPane = 'root' | 'model' | 'effort' | 'manual';

export interface ModelRouteChange {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

export interface ModelRoutePickerProps {
  label: string;
  help?: string;
  catalog: ModelCatalogState;
  provider: string;
  model: string;
  /** 仅当 `supportsReasoning` 为 true 时生效 */
  reasoningEffort?: string;
  /** 启用类似宿主 Composer 的「模型 + 推理强度」联动两级选择 */
  supportsReasoning?: boolean;
  /** 留空时在触发器和列表首行展示的语义文案（如「继承宿主默认」「跟随当前群主模型」） */
  emptyLabel: string;
  /** 留空时实际会继承的路由（用于提示当前将生效的模型及参考推理档位） */
  inheritedRoute?: { provider: string; model: string } | null;
  /** 推理强度留空时的说明文案 */
  emptyEffortLabel?: string;
  /** 为支持 image 输入的模型标注「看图」标签 */
  highlightImageCapable?: boolean;
  /** 当选中了目录中明确不支持 image 的模型时显示温和提示 */
  warnIfNoImage?: boolean;
  onChange: (next: ModelRouteChange) => void;
}

interface FloatingPosition {
  top?: number;
  bottom?: number;
  left: number;
  width: number;
  maxHeight: number;
}

interface FlatChoice {
  kind: 'clear' | 'model';
  key: string;
  provider: string;
  model: string;
  modelEntry?: ModelCatalogModelWire;
}

function IconModelGlyph(): ReactNode {
  return createElement('svg', {
    className: 'imqb2-mp-icon', width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true,
  },
    createElement('rect', { x: 2.25, y: 2.25, width: 4.5, height: 4.5, rx: 1.2, stroke: 'currentColor', strokeWidth: 1.3 }),
    createElement('rect', { x: 9.25, y: 2.25, width: 4.5, height: 4.5, rx: 1.2, stroke: 'currentColor', strokeWidth: 1.3 }),
    createElement('rect', { x: 2.25, y: 9.25, width: 4.5, height: 4.5, rx: 1.2, stroke: 'currentColor', strokeWidth: 1.3 }),
    createElement('circle', { cx: 11.5, cy: 11.5, r: 2.25, stroke: 'currentColor', strokeWidth: 1.3 }),
  );
}

function IconChevronDown({ open }: { open: boolean }): ReactNode {
  return createElement('svg', {
    className: `imqb2-mp-chevron${open ? ' imqb2-mp-chevron--open' : ''}`,
    width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true,
  },
    createElement('path', {
      d: 'M4.25 6.25L8 10L11.75 6.25',
      stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
    }),
  );
}

function IconChevronRight(): ReactNode {
  return createElement('svg', {
    className: 'imqb2-mp-cell-chevron',
    width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true,
  },
    createElement('path', {
      d: 'M6.25 4.25L10 8L6.25 11.75',
      stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
    }),
  );
}

function IconChevronLeft(): ReactNode {
  return createElement('svg', {
    width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true,
  },
    createElement('path', {
      d: 'M9.75 4.25L6 8L9.75 11.75',
      stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
    }),
  );
}

function IconCheck(): ReactNode {
  return createElement('svg', {
    width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true,
  },
    createElement('path', {
      d: 'M3.5 8.5L6.5 11.5L12.5 4.75',
      stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
    }),
  );
}

function IconClose(): ReactNode {
  return createElement('svg', {
    width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true,
  },
    createElement('path', {
      d: 'M4.5 4.5L11.5 11.5M11.5 4.5L4.5 11.5',
      stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round',
    }),
  );
}

function renderBadge(badge: ModelCatalogBadgeWire | undefined): ReactNode {
  if (badge === undefined) return null;
  return createElement('span', { className: `imqb2-mp-tag imqb2-mp-tag--${badge.tone}` }, badge.text);
}

function isCoarsePointer(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(pointer: coarse)').matches;
}

function computeFloatingPosition(anchor: HTMLElement): FloatingPosition {
  const rect = anchor.getBoundingClientRect();
  const margin = 12;
  const gap = 6;
  const viewportW = typeof window !== 'undefined' ? window.innerWidth : 1024;
  const viewportH = typeof window !== 'undefined' ? window.innerHeight : 768;
  const width = Math.min(Math.max(rect.width, 280), Math.min(440, viewportW - margin * 2));
  const left = Math.max(margin, Math.min(rect.left, viewportW - width - margin));
  const spaceBelow = viewportH - rect.bottom - gap - margin;
  const spaceAbove = rect.top - gap - margin;
  const preferBelow = spaceBelow >= 260 || spaceBelow >= spaceAbove;
  if (preferBelow) {
    return {
      top: Math.max(margin, rect.bottom + gap),
      left,
      width,
      maxHeight: Math.max(180, Math.min(380, spaceBelow)),
    };
  }
  return {
    bottom: Math.max(margin, viewportH - rect.top + gap),
    left,
    width,
    maxHeight: Math.max(180, Math.min(380, spaceAbove)),
  };
}

export function ModelRoutePicker({
  label,
  help,
  catalog,
  provider,
  model,
  reasoningEffort,
  supportsReasoning = false,
  emptyLabel,
  inheritedRoute = null,
  emptyEffortLabel = '模型默认',
  highlightImageCapable = false,
  warnIfNoImage = false,
  onChange,
}: ModelRoutePickerProps): ReactNode {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [pane, setPane] = useState<PickerPane>('model');
  const [query, setQuery] = useState('');
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [position, setPosition] = useState<FloatingPosition | null>(null);
  const [manualProvider, setManualProvider] = useState(provider);
  const [manualModel, setManualModel] = useState(model);
  const [manualEffort, setManualEffort] = useState(reasoningEffort ?? '');

  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const trimmedProvider = provider.trim();
  const trimmedModel = model.trim();
  const trimmedEffort = (reasoningEffort ?? '').trim();
  const hasExplicitRoute = trimmedProvider !== '' || trimmedModel !== '';
  const hasCompleteRoute = trimmedProvider !== '' && trimmedModel !== '';
  const isPartialRoute = hasExplicitRoute && !hasCompleteRoute;

  const matchedCurrent = useMemo(
    () => findCatalogModel(catalog.data, trimmedProvider, trimmedModel),
    [catalog.data, trimmedProvider, trimmedModel],
  );
  const matchedInherited = useMemo(
    () => inheritedRoute !== null
      ? findCatalogModel(catalog.data, inheritedRoute.provider, inheritedRoute.model)
      : undefined,
    [catalog.data, inheritedRoute],
  );

  // 支持推理联动时：若当前模型已选则用当前模型元数据；若留空则参考继承模型的元数据
  const activeReasoning = supportsReasoning
    ? (hasCompleteRoute ? matchedCurrent?.model.reasoning : matchedInherited?.model.reasoning)
    : undefined;
  const hasRootPane = supportsReasoning && (
    (activeReasoning !== undefined && activeReasoning.efforts.length > 0)
    || trimmedEffort !== ''
  );

  const groups = catalog.data?.groups ?? [];
  const totalModels = useMemo(
    () => groups.reduce((sum, group) => sum + group.models.length, 0),
    [groups],
  );
  const showSearch = totalModels > 4;
  const filteredGroups = useMemo(
    () => filterAndRankCatalogGroups(groups, showSearch ? query : ''),
    [groups, query, showSearch],
  );

  const flatChoices = useMemo<FlatChoice[]>(() => {
    const items: FlatChoice[] = [];
    if (query.trim() === '') {
      items.push({ kind: 'clear', key: '__clear__', provider: '', model: '' });
    }
    for (const group of filteredGroups) {
      for (const entry of group.models) {
        items.push({
          kind: 'model',
          key: `${group.id}\0${entry.id}`,
          provider: group.id,
          model: entry.id,
          modelEntry: entry,
        });
      }
    }
    return items;
  }, [filteredGroups, query]);

  const activeChoiceIndex = flatChoices.length === 0
    ? -1
    : Math.max(0, Math.min(highlightedIndex, flatChoices.length - 1));

  const updatePosition = useCallback(() => {
    if (triggerRef.current === null) return;
    setPosition(computeFloatingPosition(triggerRef.current));
  }, []);

  const close = useCallback((restoreFocus = false) => {
    setOpen(false);
    setQuery('');
    if (restoreFocus) {
      queueMicrotask(() => { triggerRef.current?.focus(); });
    }
  }, []);

  const openMenu = useCallback((initialPane?: PickerPane) => {
    setManualProvider(provider);
    setManualModel(model);
    setManualEffort(reasoningEffort ?? '');
    setQuery('');
    const targetPane: PickerPane = initialPane ?? (hasRootPane ? 'root' : 'model');
    setPane(targetPane);
    if (triggerRef.current !== null) {
      setPosition(computeFloatingPosition(triggerRef.current));
    }
    setOpen(true);
    if (catalog.status === 'idle' || catalog.status === 'error') {
      catalog.reload();
    }
  }, [catalog, hasRootPane, model, provider, reasoningEffort]);

  // 定位跟随滚动与窗口缩放
  useEffect(() => {
    if (!open) return;
    updatePosition();
    const handleReposition = (): void => { updatePosition(); };
    window.addEventListener('resize', handleReposition);
    window.addEventListener('scroll', handleReposition, true);
    return () => {
      window.removeEventListener('resize', handleReposition);
      window.removeEventListener('scroll', handleReposition, true);
    };
  }, [open, pane, filteredGroups.length, updatePosition]);

  // 点击外部关闭
  useEffect(() => {
    if (!open) return;
    const handleOutside = (event: MouseEvent): void => {
      const target = event.target as Node | null;
      if (target === null) return;
      if (rootRef.current?.contains(target) === true) return;
      if (menuRef.current?.contains(target) === true) return;
      close(false);
    };
    document.addEventListener('mousedown', handleOutside);
    return () => { document.removeEventListener('mousedown', handleOutside); };
  }, [open, close]);

  // 切换到模型列表时：高亮当前选中项并按需聚焦搜索框或选中项
  useEffect(() => {
    if (!open || pane !== 'model') return;
    const selectedIdx = flatChoices.findIndex((item) => (
      item.kind === 'clear'
        ? !hasExplicitRoute
        : item.provider === trimmedProvider && item.model === trimmedModel
    ));
    const nextIndex = selectedIdx >= 0 ? selectedIdx : 0;
    setHighlightedIndex(nextIndex);
    if (showSearch && !isCoarsePointer()) {
      queueMicrotask(() => { searchRef.current?.focus(); });
    } else if (!showSearch) {
      queueMicrotask(() => { optionRefs.current[nextIndex]?.focus(); });
    }
  }, [open, pane, showSearch]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    if (!open || pane !== 'model' || activeChoiceIndex < 0) return;
    optionRefs.current[activeChoiceIndex]?.scrollIntoView({ block: 'nearest' });
  }, [open, pane, activeChoiceIndex]);

  const commitModel = useCallback((nextProvider: string, nextModel: string, entry?: ModelCatalogModelWire) => {
    const p = nextProvider.trim();
    const m = nextModel.trim();
    if (!supportsReasoning) {
      onChange({ provider: p, model: m });
      close(true);
      return;
    }
    const nextEffort = p === '' && m === ''
      ? reconcileEffortForModel(trimmedEffort, matchedInherited?.model)
      : reconcileEffortForModel(trimmedEffort, entry);
    onChange({ provider: p, model: m, reasoningEffort: nextEffort });
    close(true);
  }, [close, matchedInherited?.model, onChange, supportsReasoning, trimmedEffort]);

  const commitEffort = useCallback((nextEffort: string) => {
    onChange({
      provider: trimmedProvider,
      model: trimmedModel,
      reasoningEffort: nextEffort.trim(),
    });
    close(true);
  }, [close, onChange, trimmedModel, trimmedProvider]);

  const applyManual = useCallback(() => {
    const nextP = manualProvider.trim();
    const nextM = manualModel.trim();
    if (supportsReasoning) {
      onChange({ provider: nextP, model: nextM, reasoningEffort: manualEffort.trim() });
    } else {
      onChange({ provider: nextP, model: nextM });
    }
    close(true);
  }, [close, manualEffort, manualModel, manualProvider, onChange, supportsReasoning]);

  const onMenuKeyDown = useCallback((event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (pane !== 'root' && hasRootPane) {
        setPane('root');
      } else {
        close(true);
      }
      return;
    }
    if (pane !== 'model' || flatChoices.length === 0) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      setHighlightedIndex((prev) => (prev + delta + flatChoices.length) % flatChoices.length);
      return;
    }
    if (event.key === 'Enter' && event.target === searchRef.current) {
      event.preventDefault();
      const choice = flatChoices[activeChoiceIndex];
      if (choice !== undefined) {
        commitModel(choice.provider, choice.model, choice.modelEntry);
      }
    }
  }, [activeChoiceIndex, close, commitModel, flatChoices, hasRootPane, pane]);

  // ── 触发器展示文案计算 ──
  const inheritedDisplayName = matchedInherited !== undefined
    ? matchedInherited.model.name
    : inheritedRoute !== null && inheritedRoute.provider !== '' && inheritedRoute.model !== ''
      ? `${inheritedRoute.provider}/${inheritedRoute.model}`
      : null;

  const isUnavailableStored = hasCompleteRoute && catalog.status === 'ready' && matchedCurrent === undefined;
  const effortCaption = supportsReasoning && (activeReasoning !== undefined || trimmedEffort !== '')
    ? formatEffortDisplay(trimmedEffort, activeReasoning, emptyEffortLabel)
    : undefined;

  let triggerMainText: string;
  let triggerSubText: string | null = null;
  let isPlaceholder = false;
  if (!hasExplicitRoute) {
    isPlaceholder = true;
    triggerMainText = emptyLabel;
    triggerSubText = inheritedDisplayName !== null ? `当前：${inheritedDisplayName}` : null;
  } else if (matchedCurrent !== undefined) {
    triggerMainText = matchedCurrent.model.name;
    triggerSubText = matchedCurrent.group.name;
  } else if (isPartialRoute) {
    triggerMainText = trimmedProvider !== '' ? `${trimmedProvider} / (未选模型)` : `(未选 Provider) / ${trimmedModel}`;
  } else {
    triggerMainText = trimmedModel;
    triggerSubText = trimmedProvider;
  }

  const showNoImageWarning = warnIfNoImage
    && matchedCurrent !== undefined
    && modelExplicitlyLacksImage(matchedCurrent.model);

  const menuStyle: CSSProperties | undefined = position === null
    ? undefined
    : {
        left: `${position.left}px`,
        width: `${position.width}px`,
        maxHeight: `${position.maxHeight}px`,
        ...(position.top !== undefined ? { top: `${position.top}px` } : {}),
        ...(position.bottom !== undefined ? { bottom: `${position.bottom}px` } : {}),
      };

  // 重置选项引用数组
  optionRefs.current = [];
  let flatIdx = 0;

  const renderModelPane = (): ReactNode => {
    const clearIndex = query.trim() === '' ? flatIdx++ : -1;
    return createElement(Fragment, null,
      createElement('div', { className: 'imqb2-mp-pane-head' },
        hasRootPane
          ? createElement('button', {
              type: 'button',
              className: 'imqb2-mp-back',
              onClick: () => { setPane('root'); },
            }, createElement(IconChevronLeft), createElement('span', null, '返回'))
          : createElement('span', { className: 'imqb2-mp-pane-title' }, '选择宿主模型'),
        createElement('button', {
          type: 'button',
          className: 'imqb2-mp-action-link',
          disabled: catalog.status === 'loading',
          onClick: () => { catalog.reload(); },
        }, catalog.status === 'loading' ? '刷新中…' : '刷新目录'),
      ),

      showSearch
        ? createElement('div', { className: 'imqb2-mp-search-row' },
            createElement('input', {
              ref: searchRef,
              type: 'text',
              role: 'searchbox',
              className: `imqb2-mp-search${query !== '' ? ' imqb2-mp-search--with-clear' : ''}`,
              placeholder: '搜索模型名、ID 或 Provider…',
              value: query,
              spellCheck: false,
              onChange: (event: ChangeEvent<HTMLInputElement>) => {
                setQuery(event.currentTarget.value);
                setHighlightedIndex(0);
              },
            }),
            query !== ''
              ? createElement('button', {
                  type: 'button',
                  className: 'imqb2-mp-search-clear',
                  'aria-label': '清空搜索',
                  onClick: () => {
                    setQuery('');
                    setHighlightedIndex(0);
                    searchRef.current?.focus();
                  },
                }, createElement(IconClose))
              : null,
          )
        : null,

      catalog.status === 'loading' && catalog.data === null
        ? createElement('div', { className: 'imqb2-mp-status' }, '正在读取宿主模型目录…')
        : null,

      catalog.error !== null
        ? createElement('div', { className: 'imqb2-mp-error', role: 'alert' },
            createElement('span', null, catalog.error),
            createElement('button', {
              type: 'button',
              className: 'imqb2-mp-retry',
              onClick: () => { catalog.reload(); },
            }, '重试'),
          )
        : null,

      ...(catalog.data?.failures ?? []).map((failure) => createElement('div', {
        key: `fail:${failure.id}`,
        className: 'imqb2-mp-warning',
      },
        createElement('span', null, `${failure.name} 加载失败：${failure.message}`),
        createElement('button', {
          type: 'button',
          className: 'imqb2-mp-retry',
          onClick: () => { catalog.reload(); },
        }, '重试'),
      )),

      createElement('div', { className: 'imqb2-mp-groups', role: 'menu', 'aria-label': label },
        clearIndex >= 0
          ? createElement('button', {
              ref: (node: HTMLButtonElement | null): void => { optionRefs.current[clearIndex] = node; },
              type: 'button',
              role: 'menuitemradio',
              'aria-checked': !hasExplicitRoute,
              className: `imqb2-mp-option imqb2-mp-option--clear${activeChoiceIndex === clearIndex ? ' imqb2-mp-option--active' : ''}`,
              onMouseMove: () => { if (activeChoiceIndex !== clearIndex) setHighlightedIndex(clearIndex); },
              onClick: () => { commitModel('', ''); },
            },
              createElement('span', { className: 'imqb2-mp-option-copy' },
                createElement('span', { className: 'imqb2-mp-option-title' }, emptyLabel),
                inheritedDisplayName !== null
                  ? createElement('span', { className: 'imqb2-mp-option-sub' }, `当前默认：${inheritedDisplayName}`)
                  : null,
              ),
              createElement('span', { className: 'imqb2-mp-check' }, !hasExplicitRoute ? createElement(IconCheck) : null),
            )
          : null,

        ...filteredGroups.map((group) => createElement('div', { key: group.id, className: 'imqb2-mp-group' },
          createElement('div', { className: 'imqb2-mp-group-label' },
            createElement('span', null, group.name),
            group.name !== group.id
              ? createElement('span', { className: 'imqb2-mp-group-id' }, group.id)
              : null,
          ),
          ...group.models.map((entry) => {
            const idx = flatIdx++;
            const selected = trimmedProvider === group.id && trimmedModel === entry.id;
            const canSeeImage = highlightImageCapable && modelSupportsImage(entry);
            return createElement('button', {
              key: `${group.id}/${entry.id}`,
              ref: (node: HTMLButtonElement | null): void => { optionRefs.current[idx] = node; },
              type: 'button',
              role: 'menuitemradio',
              'aria-checked': selected,
              title: `${group.id}/${entry.id}`,
              className: `imqb2-mp-option${selected ? ' imqb2-mp-option--selected' : ''}${activeChoiceIndex === idx ? ' imqb2-mp-option--active' : ''}`,
              onMouseMove: () => { if (activeChoiceIndex !== idx) setHighlightedIndex(idx); },
              onClick: () => { commitModel(group.id, entry.id, entry); },
            },
              createElement('span', { className: 'imqb2-mp-option-copy' },
                createElement('span', { className: 'imqb2-mp-option-title-row' },
                  createElement('span', { className: 'imqb2-mp-option-title' }, entry.name),
                  renderBadge(entry.badge),
                  canSeeImage
                    ? createElement('span', { className: 'imqb2-mp-tag imqb2-mp-tag--info' }, '支持看图')
                    : null,
                ),
                entry.name !== entry.id
                  ? createElement('span', { className: 'imqb2-mp-option-sub' }, entry.id)
                  : null,
              ),
              createElement('span', { className: 'imqb2-mp-check' }, selected ? createElement(IconCheck) : null),
            );
          }),
        )),

        catalog.status === 'ready' && filteredGroups.length === 0
          ? createElement('div', { className: 'imqb2-mp-empty', role: 'status' },
              totalModels === 0
                ? '宿主暂无可用模型（请先在宿主「模型」设置页配置 Provider，或使用下方手动填写）'
                : '没有匹配的模型',
            )
          : null,
      ),

      createElement('div', { className: 'imqb2-mp-footer' },
        createElement('button', {
          type: 'button',
          className: 'imqb2-mp-action-link',
          onClick: () => {
            setManualProvider(provider);
            setManualModel(model);
            setManualEffort(reasoningEffort ?? '');
            setPane('manual');
          },
        }, '手动填写 Provider / Model…'),
      ),
    );
  };

  const renderRootPane = (): ReactNode => createElement(Fragment, null,
    createElement('button', {
      type: 'button',
      role: 'menuitem',
      className: 'imqb2-mp-cell',
      onClick: () => { setPane('model'); },
    },
      createElement('span', { className: 'imqb2-mp-cell-label' }, '模型'),
      createElement('span', { className: 'imqb2-mp-cell-value' },
        hasExplicitRoute ? triggerMainText : emptyLabel,
      ),
      createElement(IconChevronRight),
    ),
    createElement('button', {
      type: 'button',
      role: 'menuitem',
      className: 'imqb2-mp-cell',
      onClick: () => { setPane('effort'); },
    },
      createElement('span', { className: 'imqb2-mp-cell-label' }, '推理强度'),
      createElement('span', { className: 'imqb2-mp-cell-value' }, effortCaption ?? emptyEffortLabel),
      createElement(IconChevronRight),
    ),
    createElement('div', { className: 'imqb2-mp-divider' }),
    hasExplicitRoute || trimmedEffort !== ''
      ? createElement('button', {
          type: 'button',
          role: 'menuitem',
          className: 'imqb2-mp-cell imqb2-mp-cell--subtle',
          onClick: () => {
            onChange(supportsReasoning ? { provider: '', model: '', reasoningEffort: '' } : { provider: '', model: '' });
            close(true);
          },
        }, createElement('span', { className: 'imqb2-mp-cell-label' }, `重置为默认（${emptyLabel}）`))
      : null,
    createElement('button', {
      type: 'button',
      role: 'menuitem',
      className: 'imqb2-mp-cell imqb2-mp-cell--subtle',
      onClick: () => {
        setManualProvider(provider);
        setManualModel(model);
        setManualEffort(reasoningEffort ?? '');
        setPane('manual');
      },
    }, createElement('span', { className: 'imqb2-mp-cell-label' }, '手动填写 ID…')),
  );

  const renderEffortPane = (): ReactNode => {
    const efforts = activeReasoning?.efforts ?? [];
    const customEffortUnknown = trimmedEffort !== '' && !efforts.some((item) => item.id === trimmedEffort);
    return createElement(Fragment, null,
      createElement('div', { className: 'imqb2-mp-pane-head' },
        createElement('button', {
          type: 'button',
          className: 'imqb2-mp-back',
          onClick: () => { setPane('root'); },
        }, createElement(IconChevronLeft), createElement('span', null, '返回')),
        createElement('span', { className: 'imqb2-mp-pane-title' }, '推理强度'),
      ),
      createElement('div', { className: 'imqb2-mp-groups', role: 'menu', 'aria-label': '推理强度' },
        createElement('button', {
          type: 'button',
          role: 'menuitemradio',
          'aria-checked': trimmedEffort === '',
          className: `imqb2-mp-option${trimmedEffort === '' ? ' imqb2-mp-option--selected' : ''}`,
          onClick: () => { commitEffort(''); },
        },
          createElement('span', { className: 'imqb2-mp-option-copy' },
            createElement('span', { className: 'imqb2-mp-option-title' },
              formatEffortDisplay('', activeReasoning, emptyEffortLabel),
            ),
          ),
          createElement('span', { className: 'imqb2-mp-check' }, trimmedEffort === '' ? createElement(IconCheck) : null),
        ),
        ...efforts.map((effort) => {
          const selected = trimmedEffort === effort.id;
          const isDefault = activeReasoning?.defaultEffort === effort.id;
          return createElement('button', {
            key: effort.id,
            type: 'button',
            role: 'menuitemradio',
            'aria-checked': selected,
            className: `imqb2-mp-option${selected ? ' imqb2-mp-option--selected' : ''}`,
            onClick: () => { commitEffort(effort.id); },
          },
            createElement('span', { className: 'imqb2-mp-option-copy' },
              createElement('span', { className: 'imqb2-mp-option-title-row' },
                createElement('span', { className: 'imqb2-mp-option-title' }, effort.name),
                isDefault
                  ? createElement('span', { className: 'imqb2-mp-tag imqb2-mp-tag--neutral' }, '默认')
                  : null,
              ),
              effort.description !== undefined
                ? createElement('span', { className: 'imqb2-mp-option-sub' }, effort.description)
                : null,
            ),
            createElement('span', { className: 'imqb2-mp-check' }, selected ? createElement(IconCheck) : null),
          );
        }),
        customEffortUnknown
          ? createElement('div', { className: 'imqb2-mp-warning' },
              createElement('span', null, `当前已保存自定义档位「${trimmedEffort}」不在宿主公布档位中，可在上方重新选择或点击下方手动修改`),
            )
          : null,
      ),
      createElement('div', { className: 'imqb2-mp-footer' },
        createElement('button', {
          type: 'button',
          className: 'imqb2-mp-action-link',
          onClick: () => {
            setManualProvider(provider);
            setManualModel(model);
            setManualEffort(reasoningEffort ?? '');
            setPane('manual');
          },
        }, '手动填写自定义档位…'),
      ),
    );
  };

  const onManualInputKeyDown = useCallback((event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter') {
      // Portal 位于 document.body，但 React 合成事件仍会沿组件树冒泡到外层 <form>；此处拦截并应用手动编辑
      event.preventDefault();
      applyManual();
    }
  }, [applyManual]);

  const renderManualPane = (): ReactNode => createElement('div', { className: 'imqb2-mp-manual' },
    createElement('div', { className: 'imqb2-mp-pane-head' },
      createElement('button', {
        type: 'button',
        className: 'imqb2-mp-back',
        onClick: () => { setPane(hasRootPane ? 'root' : 'model'); },
      }, createElement(IconChevronLeft), createElement('span', null, '返回目录')),
      createElement('span', { className: 'imqb2-mp-pane-title' }, '手动填写'),
    ),
    createElement('div', { className: 'imqb2-mp-manual-body' },
      createElement('label', { className: 'imqb2-mp-manual-label' },
        createElement('span', null, 'Provider ID'),
        createElement('input', {
          className: 'imqb2-input',
          value: manualProvider,
          placeholder: '留空继承默认',
          spellCheck: false,
          onKeyDown: onManualInputKeyDown,
          onChange: (event: ChangeEvent<HTMLInputElement>) => { setManualProvider(event.currentTarget.value); },
        }),
      ),
      createElement('label', { className: 'imqb2-mp-manual-label' },
        createElement('span', null, 'Model ID'),
        createElement('input', {
          className: 'imqb2-input',
          value: manualModel,
          placeholder: '留空继承默认',
          spellCheck: false,
          onKeyDown: onManualInputKeyDown,
          onChange: (event: ChangeEvent<HTMLInputElement>) => { setManualModel(event.currentTarget.value); },
        }),
      ),
      supportsReasoning
        ? createElement('label', { className: 'imqb2-mp-manual-label' },
            createElement('span', null, '推理强度（可选）'),
            createElement('input', {
              className: 'imqb2-input',
              value: manualEffort,
              placeholder: emptyEffortLabel,
              spellCheck: false,
              onKeyDown: onManualInputKeyDown,
              onChange: (event: ChangeEvent<HTMLInputElement>) => { setManualEffort(event.currentTarget.value); },
            }),
          )
        : null,
      createElement('div', { className: 'imqb2-mp-manual-actions' },
        createElement('button', {
          type: 'button',
          className: 'imqb2-btn-secondary',
          onClick: () => { close(true); },
        }, '取消'),
        createElement('button', {
          type: 'button',
          className: 'imqb2-save',
          onClick: applyManual,
        }, '应用'),
      ),
    ),
  );

  const menuPortal = open && typeof document !== 'undefined' && document.body !== null
    ? createPortal(
        createElement('div', {
          ref: menuRef,
          id: `${id}-menu`,
          className: 'imqb2-mp-menu',
          style: menuStyle,
          role: 'dialog',
          'aria-label': `${label}选择器`,
          onKeyDown: onMenuKeyDown,
        },
          pane === 'root'
            ? renderRootPane()
            : pane === 'effort'
              ? renderEffortPane()
              : pane === 'manual'
                ? renderManualPane()
                : renderModelPane(),
        ),
        document.body,
      )
    : null;

  return createElement('div', { ref: rootRef, className: 'imqb2-field' },
    createElement('span', { className: 'imqb2-label' }, label),
    createElement('button', {
      ref: triggerRef,
      type: 'button',
      className: `imqb2-mp-trigger${open ? ' imqb2-mp-trigger--open' : ''}${isPlaceholder ? ' imqb2-mp-trigger--empty' : ''}`,
      'aria-haspopup': 'menu',
      'aria-expanded': open,
      'aria-controls': open ? `${id}-menu` : undefined,
      title: hasCompleteRoute ? `${trimmedProvider}/${trimmedModel}` : triggerMainText,
      onClick: () => {
        if (open) close(true);
        else openMenu();
      },
      onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
        if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
          event.preventDefault();
          openMenu();
        }
      },
    },
      createElement(IconModelGlyph),
      createElement('span', { className: 'imqb2-mp-trigger-main' },
        createElement('span', { className: 'imqb2-mp-trigger-name' }, triggerMainText),
        matchedCurrent !== undefined ? renderBadge(matchedCurrent.model.badge) : null,
        highlightImageCapable && matchedCurrent !== undefined && modelSupportsImage(matchedCurrent.model)
          ? createElement('span', { className: 'imqb2-mp-tag imqb2-mp-tag--info' }, '支持看图')
          : null,
        isUnavailableStored
          ? createElement('span', { className: 'imqb2-mp-tag imqb2-mp-tag--warning' }, '未在宿主目录')
          : null,
        triggerSubText !== null
          ? createElement('span', { className: 'imqb2-mp-trigger-provider' }, triggerSubText)
          : null,
      ),
      effortCaption !== undefined
        ? createElement('span', { className: 'imqb2-mp-trigger-effort' }, effortCaption)
        : null,
      createElement(IconChevronDown, { open }),
    ),
    isUnavailableStored
      ? createElement('p', { className: 'imqb2-hint imqb2-mp-warn-line' },
          `已保存路由 ${trimmedProvider}/${trimmedModel} 当前不在宿主可用目录中（可能未登录或已移除该渠道），点击上方可重新选择或手动修改。`)
      : null,
    isPartialRoute
      ? createElement('p', { className: 'imqb2-hint imqb2-mp-warn-line' },
          'Provider 与 Model 需成对配置才能生效，请从上方选择一个完整模型或重置为默认。')
      : null,
    showNoImageWarning
      ? createElement('p', { className: 'imqb2-hint imqb2-mp-warn-line' },
          '宿主目录显示当前模型未声明支持 image 输入，外部识图可能报错，建议改选带「支持看图」标记的模型。')
      : null,
    help === undefined ? null : createElement('p', { className: 'imqb2-hint' }, help),
    menuPortal,
  );
}
