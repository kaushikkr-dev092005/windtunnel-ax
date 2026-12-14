/**
 * Vendor adapters. Each translates the neutral AgentMessage/ToolSpec contract into one official SDK.
 * Credentials and base URLs come from the environment variables that Netlify AI Gateway injects;
 * no keys are ever read from the browser or from request bodies.
 *
 *  - Claude   -> @anthropic-ai/sdk       (ANTHROPIC_API_KEY, ANTHROPIC_BASE_URL)
 *  - GPT      -> openai                  (OPENAI_API_KEY, OPENAI_BASE_URL)
 *  - Gemini   -> @google/genai           (GEMINI_API_KEY, GOOGLE_GEMINI_BASE_URL)
 *  - DeepSeek / Kimi / Qwen -> openai SDK against OpenRouter (OPENROUTER_API_KEY, OPENROUTER_BASE_URL)
 */
import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenAI } from '@google/genai';
import OpenAI from 'openai';
import {
  normalizeProviderError,
  ProviderError,
  type AgentMessage,
  type ModelSpec,
  type ProviderAdapter,
  type ToolCall,
  type TurnRequest,
  type TurnResult,
} from './types.ts';

const temperature = (): number | undefined => {
  const t = process.env.WT_TEMPERATURE;
  if (t === 'none') return undefined;
  const n = t === undefined ? 0 : Number(t);
  return Number.isFinite(n) ? n : 0;
};

function safeParse(s: string | undefined): Record<string, unknown> {
  if (!s) return {};
  try {
    const v: unknown = JSON.parse(s);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : { _invalid_arguments: s.slice(0, 500) };
  } catch {
    return { _invalid_arguments: s.slice(0, 500) };
  }
}

// ---------------------------------------------------------------- Anthropic
export class AnthropicAdapter implements ProviderAdapter {
  private client: Anthropic;
  readonly spec: ModelSpec;
  constructor(spec: ModelSpec) {
    this.spec = spec;
    this.client = new Anthropic({ maxRetries: 0, timeout: spec.timeoutMs }); // reads ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL
  }
  async complete(req: TurnRequest): Promise<TurnResult> {
    const messages: Anthropic.MessageParam[] = req.messages.map((m): Anthropic.MessageParam => {
      if (m.role === 'user') return { role: 'user', content: m.text };
      if (m.role === 'assistant') {
        if (m.raw) return { role: 'assistant', content: m.raw as Anthropic.ContentBlockParam[] };
        const blocks: Anthropic.ContentBlockParam[] = [];
        if (m.text) blocks.push({ type: 'text', text: m.text });
        for (const c of m.toolCalls) blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args });
        return { role: 'assistant', content: blocks };
      }
      return { role: 'user', content: m.results.map((r) => ({ type: 'tool_result' as const, tool_use_id: r.callId, content: r.content, is_error: r.isError })) };
    });
    try {
      const t = temperature();
      const res = await this.client.messages.create(
        {
          model: this.spec.modelId,
          max_tokens: req.maxOutputTokens,
          system: req.system,
          messages,
          tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema as Anthropic.Tool.InputSchema })),
          ...(t === undefined ? {} : { temperature: t }),
        },
        { signal: req.signal },
      );
      const toolCalls: ToolCall[] = [];
      let text = '';
      for (const b of res.content) {
        if (b.type === 'text') text += b.text;
        else if (b.type === 'tool_use') toolCalls.push({ id: b.id, name: b.name, args: (b.input ?? {}) as Record<string, unknown> });
      }
      return { text, toolCalls, usage: { inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens }, stopReason: String(res.stop_reason), raw: res.content };
    } catch (err) {
      throw normalizeProviderError(err);
    }
  }
}

// ---------------------------------------------------------------- OpenAI + OpenRouter (chat completions)
export class OpenAICompatibleAdapter implements ProviderAdapter {
  private client: OpenAI;
  readonly spec: ModelSpec;
  constructor(spec: ModelSpec) {
    this.spec = spec;
    this.client =
      spec.sdk === 'openrouter'
        ? new OpenAI({ apiKey: process.env.OPENROUTER_API_KEY, baseURL: process.env.OPENROUTER_BASE_URL, maxRetries: 0, timeout: spec.timeoutMs })
        : new OpenAI({ maxRetries: 0, timeout: spec.timeoutMs }); // reads OPENAI_API_KEY / OPENAI_BASE_URL
  }
  async complete(req: TurnRequest): Promise<TurnResult> {
    const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [{ role: 'system', content: req.system }];
    for (const m of req.messages) {
      if (m.role === 'user') messages.push({ role: 'user', content: m.text });
      else if (m.role === 'assistant') {
        messages.push({
          role: 'assistant',
          content: m.text || null,
          ...(m.toolCalls.length ? { tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: JSON.stringify(c.args) } })) } : {}),
        });
      } else for (const r of m.results) messages.push({ role: 'tool', tool_call_id: r.callId, content: r.content });
    }
    const isOpenAI = this.spec.sdk === 'openai';
    const reasoningFamily = isOpenAI && /^(gpt-5|o\d)/.test(this.spec.modelId);
    const t = temperature();
    try {
      const res = await this.client.chat.completions.create(
        {
          model: this.spec.modelId,
          messages,
          tools: req.tools.map((tool) => ({ type: 'function' as const, function: { name: tool.name, description: tool.description, parameters: tool.schema } })),
          ...(isOpenAI ? { max_completion_tokens: req.maxOutputTokens } : { max_tokens: req.maxOutputTokens }),
          ...(t === undefined || reasoningFamily ? {} : { temperature: t }),
        },
        { signal: req.signal },
      );
      const choice = res.choices[0];
      if (!choice) throw new ProviderError('UNAVAILABLE', 'Provider returned no choices');
      const toolCalls: ToolCall[] = (choice.message.tool_calls ?? [])
        .filter((c): c is OpenAI.Chat.ChatCompletionMessageFunctionToolCall => c.type === 'function')
        .map((c) => ({ id: c.id, name: c.function.name, args: safeParse(c.function.arguments) }));
      return {
        text: choice.message.content ?? '',
        toolCalls,
        usage: { inputTokens: res.usage?.prompt_tokens ?? 0, outputTokens: res.usage?.completion_tokens ?? 0 },
        stopReason: choice.finish_reason,
      };
    } catch (err) {
      throw normalizeProviderError(err);
    }
  }
}

// ---------------------------------------------------------------- Gemini
export class GeminiAdapter implements ProviderAdapter {
  private ai: GoogleGenAI;
  readonly spec: ModelSpec;
  constructor(spec: ModelSpec) {
    this.spec = spec;
    const baseUrl = process.env.GOOGLE_GEMINI_BASE_URL;
    this.ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY, ...(baseUrl ? { httpOptions: { baseUrl } } : {}) });
  }
  async complete(req: TurnRequest): Promise<TurnResult> {
    const contents = req.messages.map((m: AgentMessage) => {
      if (m.role === 'user') return { role: 'user', parts: [{ text: m.text }] };
      if (m.role === 'assistant') {
        // Gemini 3 requires thought signatures to be replayed: reuse the provider-native content verbatim.
        if (m.raw) return m.raw as { role: string; parts: unknown[] };
        return { role: 'model', parts: [...(m.text ? [{ text: m.text }] : []), ...m.toolCalls.map((c) => ({ functionCall: { name: c.name, args: c.args } }))] };
      }
      return { role: 'user', parts: m.results.map((r) => ({ functionResponse: { name: r.name, response: { output: r.content, is_error: r.isError } } })) };
    });
    try {
      const t = temperature();
      const res = await this.ai.models.generateContent({
        model: this.spec.modelId,
        contents: contents as never,
        config: {
          systemInstruction: req.system,
          maxOutputTokens: req.maxOutputTokens,
          abortSignal: req.signal,
          ...(t === undefined ? {} : { temperature: t }),
          tools: [{ functionDeclarations: req.tools.map((tool) => ({ name: tool.name, description: tool.description, parametersJsonSchema: tool.schema })) }],
        },
      });
      const cand = res.candidates?.[0];
      const parts = cand?.content?.parts ?? [];
      const toolCalls: ToolCall[] = [];
      let text = '';
      parts.forEach((p, i) => {
        if (p.functionCall?.name) toolCalls.push({ id: p.functionCall.id ?? `call_${Date.now().toString(36)}_${i}`, name: p.functionCall.name, args: (p.functionCall.args ?? {}) as Record<string, unknown> });
        else if (p.text && !p.thought) text += p.text;
      });
      if (!cand && res.promptFeedback?.blockReason) throw new ProviderError('BAD_REQUEST', `Prompt blocked: ${res.promptFeedback.blockReason}`);
      return {
        text,
        toolCalls,
        usage: { inputTokens: res.usageMetadata?.promptTokenCount ?? 0, outputTokens: (res.usageMetadata?.candidatesTokenCount ?? 0) + (res.usageMetadata?.thoughtsTokenCount ?? 0) },
        stopReason: String(cand?.finishReason ?? 'unknown'),
        raw: cand?.content,
      };
    } catch (err) {
      throw normalizeProviderError(err);
    }
  }
}

export function createAdapter(spec: ModelSpec): ProviderAdapter {
  switch (spec.sdk) {
    case 'anthropic':
      return new AnthropicAdapter(spec);
    case 'openai':
    case 'openrouter':
      return new OpenAICompatibleAdapter(spec);
    case 'gemini':
      return new GeminiAdapter(spec);
    case 'scripted':
      throw new Error('Scripted agents are created by the run orchestrator, not the adapter factory');
  }
}
