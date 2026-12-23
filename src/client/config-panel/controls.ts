import { createElement, useEffect, type CSSProperties, type ChangeEvent, type ReactNode } from 'react';
import type { AccessMode } from './types.ts';

/** 样式注入标记（幂等） */
const STYLE_ID = 'im-qqbot-config-panel-styles';

/** DSW 通用设置风格（settings-form / Switch / SegmentedControl 原语复刻） */
export function useConfigPanelStyles(): void {
  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (document.getElementById(STYLE_ID) !== null) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
.imqb2-form { display: flex; flex-direction: column; width: 100%; }
.imqb2-group-title {
  padding: 14px 0 2px; font-size: 12px; font-weight: 600; line-height: 18px;
  color: var(--dsw-alias-label-tertiary); text-transform: uppercase; letter-spacing: .04em;
}
.imqb2-field { display: flex; flex-direction: column; gap: 6px; padding: 12px 0; }
.imqb2-field + .imqb2-field { border-top: 0.5px solid var(--dsw-alias-border-l2); }
.imqb2-head { display: flex; align-items: center; gap: 8px; min-height: 28px; }
.imqb2-label {
  flex: 1; min-width: 0; font-size: 13px; font-weight: 500; line-height: 1.5;
  color: var(--dsw-alias-label-primary);
}
.imqb2-help { margin: 0; font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-secondary); }
.imqb2-hint { margin: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }
/* Switch（aria-checked 驱动，视觉态与无障碍态同源） */
.imqb2-switch {
  box-sizing: border-box; position: relative; flex: 0 0 auto;
  width: 36px; height: 20px; padding: 2px; border: 0; border-radius: 999px;
  background: var(--dsw-alias-border-l3); cursor: pointer; font: inherit;
}
.imqb2-switch[aria-checked='true'] { background: var(--dsw-alias-brand-primary); }
.imqb2-switch:disabled { cursor: default; opacity: 0.5; }
.imqb2-switch:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}
.imqb2-switch-thumb {
  display: block; width: 16px; height: 16px; border-radius: 50%;
  background: var(--dsw-alias-switch-thumb, #ffffff);
  transition: transform 120ms ease;
}
.imqb2-switch[aria-checked='true'] .imqb2-switch-thumb {
  background: var(--dsw-alias-label-primary-foreground, #ffffff);
  transform: translateX(16px);
}
/* 输入（官方 fields.input 复刻） */
.imqb2-input {
  box-sizing: border-box; width: 100%; height: 34px; padding: 0 12px;
  border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-layer-3); font: inherit; font-size: 13px; line-height: 1.5;
  color: var(--dsw-alias-label-primary); outline: none;
}
.imqb2-input:focus { outline: none; border-color: var(--dsw-alias-state-business-primary); }
.imqb2-input:disabled { color: var(--dsw-alias-label-tertiary); cursor: default; }
.imqb2-textarea { height: auto; min-height: 68px; padding: 8px 12px; resize: vertical; line-height: 1.5; }
/* 分段控件（官方 SegmentedControl 复刻：指示器按段数/索引定位） */
.imqb2-seg {
  position: relative; display: inline-grid; grid-auto-flow: column; grid-auto-columns: 1fr;
  gap: 2px; padding: 4px; border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-interactive-bg-hover);
}
.imqb2-seg-indicator {
  position: absolute; top: 4px; left: 4px;
  width: calc((100% - 8px - 2px * (var(--imqb2-seg-count) - 1)) / var(--imqb2-seg-count));
  height: calc(100% - 8px);
  border: 0; border-radius: var(--dsw-radius-sm, 6px);
  background: var(--dsw-alias-bg-layer-1);
  box-shadow: var(--dsw-elevation-soft, 0 1px 3px rgba(0,0,0,.08));
  transform: translateX(calc(var(--imqb2-seg-index) * (100% + 2px)));
  transition: transform 160ms ease;
  pointer-events: none;
}
.imqb2-seg-tab {
  box-sizing: border-box; position: relative; z-index: 1; height: 28px; padding: 0 16px;
  border: 0; border-radius: var(--dsw-radius-sm, 6px); background: transparent;
  color: var(--dsw-alias-label-secondary); font: inherit; font-size: 13px; line-height: 20px;
  font-weight: 500; white-space: nowrap; cursor: pointer; transition: color 120ms ease;
}
.imqb2-seg-tab:hover, .imqb2-seg-tab[aria-selected='true'] { color: var(--dsw-alias-label-primary); }
.imqb2-seg-tab:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -2px;
}
/* 折叠抽屉（原生 details + summary，保持 DSW 分隔线和层次） */
.imqb2-drawer {
  margin-top: 12px; border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-layer-2, transparent);
}
.imqb2-drawer-summary {
  list-style: none; display: flex; align-items: center; gap: 8px;
  padding: 10px 12px; cursor: pointer; user-select: none;
}
.imqb2-drawer-summary::-webkit-details-marker { display: none; }
.imqb2-drawer-chevron {
  display: inline-block; font-size: 11px; line-height: 1;
  color: var(--dsw-alias-label-tertiary); transition: transform 140ms ease;
}
.imqb2-drawer[open] .imqb2-drawer-chevron { transform: rotate(90deg); }
.imqb2-drawer-title {
  flex: 1; min-width: 0; font-size: 13px; font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.imqb2-drawer-badge {
  font-size: 12px; color: var(--dsw-alias-label-tertiary); white-space: nowrap;
}
.imqb2-drawer-body {
  padding: 0 12px 6px; border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.imqb2-drawer-body > .imqb2-group-title:first-child { padding-top: 10px; }
/* 底栏（官方 SettingsForm.footer 复刻） */
.imqb2-footer { display: flex; align-items: center; gap: 8px; padding-top: 16px; }
.imqb2-note { flex: 1; min-width: 0; margin: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }
.imqb2-note--error { color: var(--dsw-alias-state-error-primary, var(--dsw-alias-label-error)); }
.imqb2-note--ok { color: var(--dsw-alias-label-secondary); }
.imqb2-save {
  appearance: none; flex: none; border: 1px solid transparent;
  border-radius: var(--dsw-radius-md, 8px); padding: 5px 14px;
  font: inherit; font-size: 13px; line-height: 1.5; cursor: pointer;
  background: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-layer-3);
}
.imqb2-save:disabled { opacity: 0.4; cursor: default; }
.imqb2-save:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}
/* cwd 只读行 */
.imqb2-readonly { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: var(--dsw-alias-label-secondary); word-break: break-all; margin: 0; }
/* 人设目录操作与列表 */
.imqb2-btn-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.imqb2-btn-secondary {
  appearance: none; border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-md, 8px); padding: 5px 12px;
  font: inherit; font-size: 12px; line-height: 1.5; cursor: pointer;
  background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-primary);
}
.imqb2-btn-secondary:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.imqb2-btn-secondary:disabled { opacity: 0.5; cursor: default; }
.imqb2-chip-list { display: flex; flex-wrap: wrap; gap: 6px; }
.imqb2-chip {
  display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px;
  border: 0.5px solid var(--dsw-alias-border-l3); border-radius: 999px;
  font-size: 12px; line-height: 1.5;
  background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-secondary);
}
.imqb2-subcard {
  display: flex; flex-direction: column; gap: 8px; margin-top: 4px; padding: 10px 12px;
  border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-layer-1, transparent);
}
/* 宿主 Composer 风格模型选择器（ModelRoutePicker） */
.imqb2-mp-trigger {
  box-sizing: border-box; display: flex; align-items: center; gap: 6px;
  width: 100%; min-height: 34px; padding: 5px 10px;
  border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-primary);
  font: inherit; font-size: 13px; line-height: 20px; text-align: left; cursor: pointer;
  outline: none; transition: background 120ms ease, border-color 120ms ease;
}
.imqb2-mp-trigger:hover { background: var(--dsw-alias-interactive-bg-hover); }
.imqb2-mp-trigger--open, .imqb2-mp-trigger:focus-visible {
  border-color: var(--dsw-alias-state-business-primary);
}
.imqb2-mp-trigger--empty .imqb2-mp-trigger-name { color: var(--dsw-alias-label-secondary); }
.imqb2-mp-icon { flex: 0 0 auto; color: var(--dsw-alias-label-tertiary); }
.imqb2-mp-trigger-main {
  display: flex; align-items: center; gap: 6px; flex: 1 1 auto; min-width: 0; overflow: hidden;
}
.imqb2-mp-trigger-name {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 400;
}
.imqb2-mp-trigger-provider {
  flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: 12px; color: var(--dsw-alias-label-tertiary);
}
.imqb2-mp-trigger-effort {
  flex: 0 1000 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  padding-left: 6px; border-left: 0.5px solid var(--dsw-alias-border-l2);
  font-size: 12px; color: var(--dsw-alias-label-caption, var(--dsw-alias-label-tertiary));
}
.imqb2-mp-chevron {
  flex: 0 0 auto; color: var(--dsw-alias-label-caption, var(--dsw-alias-label-tertiary));
  transition: transform 120ms ease;
}
.imqb2-mp-chevron--open { transform: rotate(180deg); }
.imqb2-mp-warn-line { color: var(--dsw-alias-state-warn-label, #b45309); }
/* Body Portal 浮层（复刻宿主 MenuSurface 质感） */
.imqb2-mp-menu {
  box-sizing: border-box; position: fixed; z-index: 1200;
  display: flex; flex-direction: column; overflow: hidden; padding: 4px;
  border: 0.5px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l3));
  border-radius: var(--dsw-radius-lg, 10px);
  background: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-layer-3, #ffffff));
  box-shadow: var(--dsw-elevation-prominent, 0 8px 28px rgba(0, 0, 0, 0.14));
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
}
.imqb2-mp-pane-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 4px 6px; flex: 0 0 auto;
}
.imqb2-mp-pane-title {
  font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary);
}
.imqb2-mp-back {
  display: inline-flex; align-items: center; gap: 3px; padding: 2px 6px 2px 2px;
  border: 0; border-radius: var(--dsw-radius-sm, 6px); background: transparent;
  color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; cursor: pointer;
}
.imqb2-mp-back:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.imqb2-mp-action-link {
  padding: 2px 6px; border: 0; border-radius: var(--dsw-radius-sm, 6px);
  background: transparent; color: var(--dsw-alias-label-tertiary);
  font: inherit; font-size: 12px; cursor: pointer;
}
.imqb2-mp-action-link:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary);
}
.imqb2-mp-action-link:disabled { opacity: 0.5; cursor: default; }
.imqb2-mp-search-row { position: relative; flex: 0 0 auto; margin: 2px 2px 4px; }
.imqb2-mp-search {
  box-sizing: border-box; width: 100%; padding: 6px 8px; border: 0;
  border-radius: var(--dsw-radius-md, 8px); background: transparent;
  color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; line-height: 18px;
  outline: none;
}
.imqb2-mp-search:focus { background: var(--dsw-alias-interactive-bg-hover); }
.imqb2-mp-search::placeholder { color: var(--dsw-alias-label-caption, var(--dsw-alias-label-tertiary)); }
.imqb2-mp-search--with-clear { padding-right: 30px; }
@media (pointer: coarse) {
  .imqb2-mp-search { font-size: 16px; }
}
.imqb2-mp-search-clear {
  position: absolute; top: 50%; right: 4px; transform: translateY(-50%);
  display: inline-flex; align-items: center; justify-content: center;
  width: 22px; height: 22px; padding: 0; border: 0; border-radius: 50%;
  background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer;
}
.imqb2-mp-search-clear:hover { background: var(--dsw-alias-interactive-bg-hover); }
.imqb2-mp-groups {
  flex: 1 1 auto; min-height: 0; overflow-x: hidden; overflow-y: auto;
}
.imqb2-mp-group + .imqb2-mp-group { margin-top: 4px; }
.imqb2-mp-group-label {
  position: sticky; top: 0; z-index: 1; display: flex; align-items: baseline; gap: 6px;
  padding: 5px 8px 3px;
  border-radius: var(--dsw-radius-sm, 6px);
  background: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-layer-3, #ffffff));
  font-size: 11px; font-weight: 600; line-height: 16px; color: var(--dsw-alias-label-tertiary);
}
.imqb2-mp-group-id { font-weight: 400; opacity: 0.75; }
.imqb2-mp-option, .imqb2-mp-cell {
  box-sizing: border-box; display: flex; align-items: center; gap: 6px;
  width: 100%; min-height: 34px; padding: 5px 8px; border: 0;
  border-radius: var(--dsw-radius-md, 8px); background: transparent;
  color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 18px;
  text-align: left; cursor: pointer; outline: none;
}
.imqb2-mp-option:hover, .imqb2-mp-option--active, .imqb2-mp-option:focus-visible,
.imqb2-mp-cell:hover, .imqb2-mp-cell:focus-visible {
  background: var(--dsw-alias-interactive-bg-hover);
}
.imqb2-mp-option--clear { margin-bottom: 2px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md, 8px) var(--dsw-radius-md, 8px) 0 0; }
.imqb2-mp-option-copy { display: flex; flex: 1 1 auto; flex-direction: column; min-width: 0; gap: 1px; }
.imqb2-mp-option-title-row { display: flex; align-items: center; gap: 5px; min-width: 0; }
.imqb2-mp-option-title {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: 13px; line-height: 18px; font-weight: 400;
}
.imqb2-mp-option-sub {
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-tertiary);
}
.imqb2-mp-check {
  display: grid; place-items: center; flex: 0 0 16px; color: var(--dsw-alias-label-primary);
}
.imqb2-mp-cell-label { flex: 0 0 auto; white-space: nowrap; }
.imqb2-mp-cell-value {
  flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  text-align: right; color: var(--dsw-alias-label-tertiary); font-size: 12px;
}
.imqb2-mp-cell-chevron {
  flex: 0 0 auto; color: var(--dsw-alias-menu-icon, var(--dsw-alias-label-tertiary));
}
.imqb2-mp-cell--subtle .imqb2-mp-cell-label { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.imqb2-mp-divider { height: 0.5px; margin: 4px 6px; background: var(--dsw-alias-border-l2); }
.imqb2-mp-footer {
  display: flex; align-items: center; justify-content: space-between;
  margin-top: 4px; padding: 4px 4px 2px; border-top: 0.5px solid var(--dsw-alias-border-l2);
  flex: 0 0 auto;
}
.imqb2-mp-status, .imqb2-mp-empty {
  padding: 10px 8px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary);
}
.imqb2-mp-error, .imqb2-mp-warning {
  display: flex; align-items: flex-start; justify-content: space-between; gap: 6px;
  margin: 2px 4px 4px; padding: 6px 8px; border-radius: var(--dsw-radius-md, 8px);
  font-size: 11px; line-height: 16px;
}
.imqb2-mp-error {
  background: var(--dsw-alias-interactive-bg-hover-danger, rgba(220, 38, 38, 0.08));
  color: var(--dsw-alias-state-error-primary, #dc2626);
}
.imqb2-mp-warning {
  background: var(--dsw-alias-bg-module-platform, rgba(180, 83, 9, 0.08));
  color: var(--dsw-alias-state-warn-label, #b45309);
}
.imqb2-mp-retry {
  flex: 0 0 auto; padding: 0; border: 0; background: transparent;
  color: inherit; font: inherit; font-weight: 600; cursor: pointer;
}
.imqb2-mp-tag {
  flex: 0 0 auto; padding: 0 5px; border-radius: 4px;
  font-size: 10px; line-height: 16px; font-weight: 500; white-space: nowrap;
}
.imqb2-mp-tag--neutral {
  background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary);
}
.imqb2-mp-tag--info {
  background: var(--dsw-alias-bg-module-platform, rgba(59, 130, 246, 0.12));
  color: var(--dsw-alias-state-business-primary, #2563eb);
}
.imqb2-mp-tag--success {
  background: rgba(16, 185, 129, 0.12); color: var(--dsw-alias-state-success-primary, #059669);
}
.imqb2-mp-tag--warning {
  background: rgba(245, 158, 11, 0.14); color: var(--dsw-alias-state-warn-label, #b45309);
}
.imqb2-mp-manual { display: flex; flex-direction: column; gap: 6px; padding: 2px 4px 6px; }
.imqb2-mp-manual-body { display: flex; flex-direction: column; gap: 8px; padding: 4px; }
.imqb2-mp-manual-label {
  display: flex; flex-direction: column; gap: 4px;
  font-size: 12px; font-weight: 500; color: var(--dsw-alias-label-secondary);
}
.imqb2-mp-manual-actions { display: flex; justify-content: flex-end; gap: 6px; padding-top: 4px; }
    `;
    document.head.appendChild(style);
    return () => { style.remove(); };
  }, []);
}

/** 开关（官方 Switch 原语结构：aria-checked 驱动视觉态） */
export function Switch({ checked, label, onChange }: {
  checked: boolean; label: string; onChange: (next: boolean) => void;
}): ReactNode {
  return createElement('button', {
    type: 'button', role: 'switch', 'aria-checked': checked, 'aria-label': label,
    className: 'imqb2-switch',
    onClick: () => { onChange(!checked); },
  }, createElement('span', { className: 'imqb2-switch-thumb' }));
}

/** 访问模式分段选择（官方 SegmentedControl 结构：CSS 变量定位滑动指示器） */
export function Segmented({ value, options, onChange, label }: {
  value: AccessMode; options: ReadonlyArray<{ value: AccessMode; label: string }>;
  onChange: (next: AccessMode) => void; label: string;
}): ReactNode {
  const index = Math.max(0, options.findIndex((o) => o.value === value));
  const trackStyle = {
    '--imqb2-seg-count': options.length,
    '--imqb2-seg-index': index,
  } as CSSProperties;
  return createElement('div', { className: 'imqb2-seg', role: 'tablist', 'aria-label': label, style: trackStyle },
    createElement('span', { className: 'imqb2-seg-indicator' }),
    options.map((o) => createElement('button', {
      key: o.value, type: 'button', role: 'tab', 'aria-selected': o.value === value,
      className: 'imqb2-seg-tab', onClick: () => { onChange(o.value); },
    }, o.label)),
  );
}

/** 开关行（label 左 + Switch 右 + 可选 help） */
export function SwitchRow({ label, help, checked, onChange }: {
  label: string; help?: string; checked: boolean; onChange: (next: boolean) => void;
}): ReactNode {
  return createElement('div', { className: 'imqb2-field' },
    createElement('div', { className: 'imqb2-head' },
      createElement('span', { className: 'imqb2-label' }, label),
      createElement(Switch, { checked, label, onChange }),
    ),
    help === undefined ? null : createElement('p', { className: 'imqb2-help' }, help),
  );
}

/** 文本行（label 上 + 输入下，与官方 fields 布局一致） */
export function FieldRow({ label, help, value, placeholder, onChange }: {
  label: string; help?: string; value: string; placeholder?: string; onChange: (next: string) => void;
}): ReactNode {
  return createElement('div', { className: 'imqb2-field' },
    createElement('span', { className: 'imqb2-label' }, label),
    createElement('input', {
      className: 'imqb2-input', value, placeholder, spellCheck: false,
      onChange: (event: ChangeEvent<HTMLInputElement>) => { onChange(event.currentTarget.value); },
    }),
    help === undefined ? null : createElement('p', { className: 'imqb2-hint' }, help),
  );
}

/** 数字行（label 上 + number 输入下） */
export function NumberRow({ label, help, value, min, max, step, onChange }: {
  label: string; help?: string; value: number; min?: number; max?: number; step?: number | 'any';
  onChange: (next: number) => void;
}): ReactNode {
  return createElement('div', { className: 'imqb2-field' },
    createElement('span', { className: 'imqb2-label' }, label),
    createElement('input', {
      className: 'imqb2-input', type: 'number', value, min, max, step,
      onChange: (event: ChangeEvent<HTMLInputElement>) => {
        const next = event.currentTarget.valueAsNumber;
        if (Number.isFinite(next)) onChange(next);
      },
    }),
    help === undefined ? null : createElement('p', { className: 'imqb2-hint' }, help),
  );
}

/** 多行文本行 */
export function AreaRow({ label, help, value, placeholder, rows, onChange }: {
  label: string; help?: string; value: string; placeholder?: string; rows?: number; onChange: (next: string) => void;
}): ReactNode {
  return createElement('div', { className: 'imqb2-field' },
    createElement('span', { className: 'imqb2-label' }, label),
    createElement('textarea', {
      className: 'imqb2-input imqb2-textarea', value, placeholder, rows: rows ?? 3,
      onChange: (event: ChangeEvent<HTMLTextAreaElement>) => { onChange(event.currentTarget.value); },
    }),
    help === undefined ? null : createElement('p', { className: 'imqb2-hint' }, help),
  );
}

/** 列表行（每行一条；编辑期保留空行，提交时统一 trim/filter） */
export function ListRow({ label, help, value, rows, onChange }: {
  label: string; help?: string; value: readonly string[]; rows?: number; onChange: (next: string[]) => void;
}): ReactNode {
  return createElement(AreaRow, {
    label, help, rows: rows ?? 2,
    value: value.join('\n'),
    onChange: (next: string) => { onChange(next.split('\n').map((line) => line.trim())); },
  });
}

/** 访问模式分段选择行 */
export function SegmentedRow({ label, help, value, options, onChange }: {
  label: string; help?: string; value: AccessMode;
  options: ReadonlyArray<{ value: AccessMode; label: string }>; onChange: (next: AccessMode) => void;
}): ReactNode {
  return createElement('div', { className: 'imqb2-field' },
    createElement('div', { className: 'imqb2-head' },
      createElement('span', { className: 'imqb2-label' }, label),
      createElement(Segmented, { value, options, onChange, label }),
    ),
    help === undefined ? null : createElement('p', { className: 'imqb2-hint' }, help),
  );
}

/** 通用下拉（label + select，help 可选） */
export function SelectRow({ label, help, value, options, onChange }: {
  label: string; help?: string; value: string; options: Array<{ value: string; label: string }>;
  onChange: (value: string) => void;
}): ReactNode {
  return createElement('div', { className: 'imqb2-field' },
    createElement('span', { className: 'imqb2-label' }, label),
    createElement('select', { className: 'imqb2-input', value, onChange: (e: ChangeEvent<HTMLSelectElement>) => { onChange(e.target.value); } },
      options.map((o) => createElement('option', { key: o.value, value: o.value }, o.label))),
    help === undefined ? null : createElement('p', { className: 'imqb2-hint' }, help),
  );
}

export function CollapsibleSection({ title, summary, defaultOpen = false, children }: {
  title: string; summary?: string; defaultOpen?: boolean; children?: ReactNode;
}): ReactNode {
  return createElement('details', { className: 'imqb2-drawer', open: defaultOpen },
    createElement('summary', { className: 'imqb2-drawer-summary' },
      createElement('span', { className: 'imqb2-drawer-chevron', 'aria-hidden': true }, '▸'),
      createElement('span', { className: 'imqb2-drawer-title' }, title),
      summary === undefined || summary === ''
        ? null
        : createElement('span', { className: 'imqb2-drawer-badge' }, summary),
    ),
    createElement('div', { className: 'imqb2-drawer-body' }, children),
  );
}
