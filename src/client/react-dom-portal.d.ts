/**
 * `react-dom` 在 DSH 浏览器客户端由宿主平台种子表（`staticModules`）提供，
 * 插件构建配置 `tsdown.client.config.ts` 已将其列入 `BASELINE_EXTERNALS`。
 * 此处以无顶层 import 的 ambient 声明补齐 `createPortal` 签名，避免引入冗余 npm 依赖。
 */
declare module 'react-dom' {
  export function createPortal(
    children: import('react').ReactNode,
    container: Element | DocumentFragment,
    key?: string | null,
  ): import('react').ReactPortal;
}
