/// <reference types="vite/client" />

declare module "*.vue" {
  import type { DefineComponent } from "vue";
  const component: DefineComponent<{}, {}, any>;
  export default component;
}

interface UpdatePreviewOptions {
  version?: string
  emergency?: boolean
  reason?: string
  /** 预览"未安装"公告样式（安装失败规范） */
  failed?: boolean
}

interface Window {
  /** 仅当前端 DEBUG=true 时注册，用于预览更新完成公告，不触发真实更新。 */
  update?: (title: string, content: string, options?: UpdatePreviewOptions) => void
}
