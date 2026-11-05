import { ProviderError, type Provider, type ProviderEvent, type StreamRequest } from "./types.js";

/**
 * 未配置模型 API key 时的占位 Provider。
 *
 * General 模式必须在没有 key 的情况下也能启动: 文件库/文档/表格的本地操作不依赖模型,
 * 只有真正发起对话时才返回明确的 auth 错误 (UI 据此提示去设置, 而不是隐藏文件管理)。
 * Coding 模式保持原行为 (无 key 不启动内核)。
 */
export class UnconfiguredProvider implements Provider {
  async *stream(_req: StreamRequest): AsyncIterable<ProviderEvent> {
    throw new ProviderError("auth", "尚未配置模型 API key — 请在设置中填写后重试", false);
  }
}
