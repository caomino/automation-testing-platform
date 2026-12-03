/**
 * @file index.ts
 * @description AI 配置层冻结接口（多厂商、模型在配置页统一配，不写死）
 * @frozen v1.1
 */
import type { AIVendor as _AIVendor, VendorPreset } from './vendors.js';
export type { VendorPreset };
export type AIVendor = _AIVendor;
export { VENDOR_PRESETS, getVendorPreset, listVendors, getModelsForVendor, getBaseUrlForVendor } from './vendors.js';

export type AIVendorLegacy = 'openai' | 'azure' | 'anthropic' | 'google' | 'deepseek' | 'qwen' | 'zhipu' | 'local' | 'custom';

export interface TestConnectionResult {
  success: boolean;
  status: number;
  message: string;
  latencyMs: number;
}

export interface AIProviderConfig {
  id: string;
  name: string;
  vendor: AIVendor;
  baseUrl: string;
  apiKeyRef: string;
  model: string;
  enabled: boolean;
  temperature?: number;
  maxTokens?: number;
}

export interface AIRequest {
  prompt: string;
  system?: string;
  temperature?: number;
}

export interface AIResponse {
  text: string;
  usage?: { promptTokens: number; completionTokens: number };
}

export interface AIClient {
  complete(req: AIRequest): Promise<AIResponse>;
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

interface ChatCompletionRequest {
  model: string;
  temperature: number;
  max_tokens?: number;
  messages: ChatMessage[];
}

interface ChatCompletionUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
}

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: string } }>;
  usage?: ChatCompletionUsage;
}

/** Minimal shape of the global fetch Response we rely on. */
interface JsonResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

const DEFAULT_TEMPERATURE = 0.7;

/**
 * ⭐ R80/S2（2026-11-24 真机 AI ON `batch_30f587f3…`）：外部 AI 服务**网络瞬断**
 * 让 3 个功能点 `ai_failed`，响应 reason 全是「类别=传输；AI 调用异常：fetch failed」。
 *
 * ✅ 只对 **`fetch()` 自身抛出的网络层异常**做有界重试（最多 3 次尝试、短退避）：
 *    · 重试成功 ⇒ 是**真实** AI 调用成功，不是伪装；
 *    · 重试耗尽 ⇒ 原错误照抛 ⇒ 上层仍分类 `transport` 并把功能点标 `ai_failed`
 *      ⇒ **PRD §16 第 7 条「AI 调用失败必须可见、不得自动回退无 AI」完全不受影响**。
 *
 * ⛔ 不重试 HTTP 4xx/5xx 响应（402 余额不足 / 401 鉴权 / 429 限流重试无意义，
 *    且 R71 要求错误体详情可读）；不重试 `response.json()` 解析失败。
 * ⛔ 判据零系统名 / 零厂商名 / 零状态码白名单（HARD RULE #0）。
 * ⚠ 重试在 `complete()` **内部**，不改变 `AIClient.complete` 的调用次数
 *    ⇒ `AI_CIRCUIT_THRESHOLD` 熔断冻结断言（`complete.mock.calls.length <= 3`）不变。
 */
const NETWORK_RETRY_DELAYS_MS = [80, 200] as const;

async function fetchWithNetworkRetry(
  url: string,
  init: Parameters<typeof fetch>[1],
): Promise<JsonResponse> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return (await fetch(url, init)) as unknown as JsonResponse;
    } catch (error) {
      if (attempt >= NETWORK_RETRY_DELAYS_MS.length) throw error;
      await new Promise<void>((resolve) => setTimeout(resolve, NETWORK_RETRY_DELAYS_MS[attempt]));
    }
  }
}

export function buildChatUrl(baseUrl: string): string {
  const url = (baseUrl || '').trim().replace(/\/+$/, '');
  if (!url) return '/chat/completions';

  if (url.endsWith('/chat/completions')) {
    return url;
  }
  if (/^https?:\/\/api\.minimax(i)?\.chat$/i.test(url)) {
    return `${url}/v1/chat/completions`;
  }
  if (/^https?:\/\/api\.openai\.com$/i.test(url)) {
    return `${url}/v1/chat/completions`;
  }
  if (/^https?:\/\/api\.deepseek\.com$/i.test(url)) {
    return `${url}/v1/chat/completions`;
  }
  if (/^https?:\/\/api\.moonshot\.cn$/i.test(url)) {
    return `${url}/v1/chat/completions`;
  }

  return `${url}/chat/completions`;
}

export function buildModelsUrl(baseUrl: string): string {
  let url = (baseUrl || '').trim().replace(/\/+$/, '');
  if (!url) return '/models';

  if (url.endsWith('/models')) {
    return url;
  }
  if (url.endsWith('/chat/completions')) {
    url = url.slice(0, -'/chat/completions'.length);
  }
  if (/^https?:\/\/api\.minimax(i)?\.chat$/i.test(url)) {
    return `${url}/v1/models`;
  }
  if (/^https?:\/\/api\.openai\.com$/i.test(url)) {
    return `${url}/v1/models`;
  }
  if (/^https?:\/\/api\.deepseek\.com$/i.test(url)) {
    return `${url}/v1/models`;
  }
  if (/^https?:\/\/api\.moonshot\.cn$/i.test(url)) {
    return `${url}/v1/models`;
  }
  return `${url}/models`;
}

export function createAIClient(config: AIProviderConfig): AIClient {
  const url = buildChatUrl(config.baseUrl);

  return {
    async complete(req: AIRequest): Promise<AIResponse> {
      const messages: ChatMessage[] = [
        ...(req.system ? [{ role: 'system' as const, content: req.system }] : []),
        { role: 'user', content: req.prompt },
      ];

      const temperature = req.temperature ?? config.temperature ?? DEFAULT_TEMPERATURE;

      const body: ChatCompletionRequest = {
        model: config.model,
        temperature,
        max_tokens: config.maxTokens,
        messages,
      };

      // ⭐ R80/S2：网络瞬断有界重试（仅 fetch 抛错；HTTP 响应照旧不重试、失败照旧可见）。
      const response = await fetchWithNetworkRetry(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.apiKeyRef}`,
        },
        body: JSON.stringify(body),
      });

      if (!response.ok) {
        // ⭐ R71 真机（AI ON 批次 batch_fb8683a3…）：3 个点 ai_failed 的原因写成了
        //   `AI request failed (402): [object Object]` —— `response.json()` 返回的是对象，
        //   直接塞进模板串 ⇒ 真实错误体被吞掉，运维无法判断「余额不足 / 限流 / 鉴权失效」。
        //   ⇒ 按类型安全序列化（字符串原样、对象转 JSON、解析失败留空），截断 500 字。
        //   ⚠ 只改善**可观测性**，不重试、不放行、不改写失败状态：
        //     PRD §16 第 7 条要求 AI 调用失败必须可见，不得伪装成 AI 成功。
        const errorPayload: unknown = await response.json().catch(() => null);
        const errorText = errorPayload === null || errorPayload === undefined
          ? ''
          : typeof errorPayload === 'string' ? errorPayload : JSON.stringify(errorPayload);
        throw new Error(`AI request failed (${response.status}): ${errorText.slice(0, 500)}`);
      }

      const parsed = (await response.json()) as ChatCompletionResponse;

      const text = parsed.choices?.[0]?.message?.content ?? '';

      const usage = parsed.usage
        ? {
            promptTokens: parsed.usage.prompt_tokens ?? 0,
            completionTokens: parsed.usage.completion_tokens ?? 0,
          }
        : undefined;

      return { text, usage };
    },
  };
}

const providerStore = new Map<string, AIProviderConfig>();
let defaultProviderId: string | null = null;

export function addProvider(config: AIProviderConfig): void {
  providerStore.set(config.id, config);
  if (defaultProviderId === null && config.enabled) {
    defaultProviderId = config.id;
  }
}

export function getProvider(id: string): AIProviderConfig | undefined {
  return providerStore.get(id);
}

export function setDefault(id: string): void {
  if (!providerStore.has(id)) {
    throw new Error(`Provider "${id}" not found`);
  }
  defaultProviderId = id;
}

export function getDefault(): AIProviderConfig | undefined {
  if (defaultProviderId === null) return undefined;
  return providerStore.get(defaultProviderId);
}

export function listProviders(): AIProviderConfig[] {
  return Array.from(providerStore.values());
}

export function resetProviderStore(): void {
  providerStore.clear();
  defaultProviderId = null;
}

export async function testConnection(config: AIProviderConfig): Promise<TestConnectionResult> {
  const url = buildChatUrl(config.baseUrl);
  const start = performance.now();

  try {
    const body: ChatCompletionRequest = {
      model: config.model,
      temperature: 0.7,
      max_tokens: 10,
      messages: [{ role: 'user', content: 'ping' }],
    };

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKeyRef}`,
      },
      body: JSON.stringify(body),
    });

    const latencyMs = Math.round(performance.now() - start);

    if (response.ok) {
      return {
        success: true,
        status: response.status,
        message: '连接成功',
        latencyMs,
      };
    }

    let errorText = '';
    try {
      const parsed = (await response.json()) as { error?: { message?: string; msg?: string }; message?: string };
      errorText = parsed.error?.message ?? parsed.error?.msg ?? parsed.message ?? response.statusText;
    } catch {
      errorText = response.statusText;
    }

    return {
      success: false,
      status: response.status,
      message: `连接失败: ${errorText}`,
      latencyMs,
    };
  } catch (err: unknown) {
    const latencyMs = Math.round(performance.now() - start);
    const message = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      status: 0,
      message: `网络错误: ${message}`,
      latencyMs,
    };
  }
}

export async function fetchRemoteModels(
  baseUrl: string,
  apiKey: string,
): Promise<{ success: boolean; models: string[]; message: string }> {
  const url = buildModelsUrl(baseUrl);

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
    });

    if (!response.ok) {
      return {
        success: false,
        models: [],
        message: `获取模型列表失败 (${response.status})`,
      };
    }

    const parsed = (await response.json()) as { data?: Array<{ id?: string }> };
    const models = (parsed.data ?? [])
      .map((m) => m.id ?? '')
      .filter((id) => id.length > 0);

    return {
      success: true,
      models,
      message: `获取到 ${models.length} 个模型`,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      models: [],
      message: `获取模型列表失败: ${message}`,
    };
  }
}
