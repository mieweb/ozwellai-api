import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type AIMessage,
  type MCPToolCall,
} from '@mieweb/ui';
import {
  SuperChat,
  type Participant,
  type SuperChatConversation,
} from '@mieweb/ui/components/SuperChat';
import { MarkdownContent } from './MarkdownContent';
import { reportClientError } from './ErrorBoundary';
import { AuthGate, REMEMBERED_KEY_STORAGE, type WidgetCredential } from './AuthGate';
import { buildSystemPrompt, getAuthKey } from './system-prompt';
import { createToolResultMessage } from './tool-results';
import type {
  ChatHistoryMessage,
  OpenAITool,
  OpenAIToolCall,
  OzwellConfig,
  PendingToolExecution,
  ThinkingMode,
  WidgetMessage,
  WidgetStateSnapshot,
} from './types';

const THINKING = { NONE: 0, PEEK: 1, SMART: 2, EXPANDED: 3 } as const;
const THINKING_LABELS: Record<ThinkingMode, string> = { 0: 'Never', 1: 'Collapsed', 2: 'Auto', 3: 'Expanded' };
const THINKING_OPTIONS: ThinkingMode[] = [THINKING.NONE, THINKING.PEEK, THINKING.SMART, THINKING.EXPANDED];
const MCP_TOOL_TIMEOUT_MS = 30000;
// A frame's WindowProxy survives reloads. This identity belongs to the loaded
// document, so hosts can retire its tool requests before accepting a new one.
const newWidgetDocumentId = () => [...crypto.getRandomValues(new Uint32Array(4))].map(value => value.toString(16).padStart(8, '0')).join('');
let widgetDocumentId = newWidgetDocumentId();
const ASSISTANT_UNAVAILABLE_MESSAGE = 'This assistant is temporarily unavailable. Please try again later.';
const USER_PARTICIPANT = 'user';
const ASSISTANT_PARTICIPANT = 'ozwell';
const SYSTEM_PARTICIPANT = 'system';

type ProviderModelOption = {
  provider: string;
  model: string;
  id: string;
  label: string;
  providerLabel?: string;
};

type ProviderModelSelection = Pick<ProviderModelOption, 'provider' | 'model'>;

const DEFAULT_CONFIG: Required<Pick<OzwellConfig, 'title' | 'placeholder' | 'endpoint' | 'debug' | 'thinkingEnabled' | 'thinkingDefaultMode'>> = {
  title: 'Ozwell',
  placeholder: 'Ask a question...',
  endpoint: '/v1/chat/completions',
  debug: false,
  thinkingEnabled: false,
  thinkingDefaultMode: THINKING.SMART,
};

declare global {
  interface Window {
    OZWELL_CONFIG?: OzwellConfig;
    OzwellDebug?: {
      disableTools: boolean;
      verbose: boolean;
      log: (message: string, ...args: unknown[]) => void;
      help: () => void;
      getState: () => WidgetStateSnapshot | null;
      getMessages: () => ChatHistoryMessage[];
      getTools: () => OpenAITool[];
      clearMessages: () => void;
      reset: () => void;
    };
  }
}

function createMessageId(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function parseToolArgs(rawArgs: unknown): Record<string, unknown> {
  try {
    return typeof rawArgs === 'string'
      ? (rawArgs.trim() ? JSON.parse(rawArgs) : {})
      : (rawArgs as Record<string, unknown>) || {};
  } catch {
    return { error: 'Failed to parse arguments' };
  }
}

function ensureToolCallId(toolCall: OpenAIToolCall, nextId: () => number) {
  if (toolCall.id == null) {
    toolCall.id = `ozwell_call_${nextId()}`;
  }
  return toolCall.id;
}

function getContentText(message: ChatHistoryMessage) {
  return typeof message.content === 'string' ? message.content : '';
}

function historyToRequestMessages(messages: ChatHistoryMessage[]) {
  return messages.map(({ thinking, ...rest }) => rest);
}

function requestHeaders(config: OzwellConfig) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const authKey = getAuthKey(config);
  if (authKey) headers.Authorization = `Bearer ${authKey}`;
  if (config.headers) Object.assign(headers, config.headers);
  return headers;
}

function effectiveModelsEndpoint(endpoint?: string) {
  let url: URL;
  try {
    url = new URL(endpoint || DEFAULT_CONFIG.endpoint, window.location.href);
  } catch {
    url = new URL(DEFAULT_CONFIG.endpoint, window.location.href);
  }
  url.pathname = '/v1/models/effective';
  url.search = '';
  url.hash = '';
  return url.toString();
}

type AgentOption = { id: string; label: string; defaultModel: { provider: string | null; model: string } | null };

function normalizeAgents(payload: unknown): AgentOption[] {
  const data = payload && typeof payload === 'object' && Array.isArray((payload as { data?: unknown[] }).data)
    ? (payload as { data: unknown[] }).data
    : [];
  return data.flatMap((item) => {
    const record = item as Record<string, unknown> | null;
    const id = typeof record?.id === 'string' ? record.id : '';
    if (!id) return [];
    const label = typeof record?.name === 'string' && record.name.trim() ? record.name : id;
    const dm = record?.default_model as { provider?: unknown; model?: unknown } | null | undefined;
    // Legacy agents expose only `model`; its provider is resolved against the effective list.
    const model = typeof dm?.model === 'string' ? dm.model : typeof record?.model === 'string' ? record.model : '';
    const provider = typeof dm?.provider === 'string' ? dm.provider : typeof record?.provider === 'string' ? record.provider : null;
    const defaultModel = model ? { provider, model } : null;
    return [{ id, label, defaultModel }];
  });
}

function apiOriginFor(endpoint?: string) {
  return new URL(effectiveModelsEndpoint(endpoint)).origin;
}

function normalizeEffectiveModels(payload: unknown): ProviderModelOption[] {
  const data = payload && typeof payload === 'object' && Array.isArray((payload as { data?: unknown[] }).data)
    ? (payload as { data: unknown[] }).data
    : [];
  const seen = new Set<string>();
  const models: ProviderModelOption[] = [];
  const mcpEnabled = Boolean((payload as { mcp_enabled?: unknown } | null)?.mcp_enabled);

  for (const item of data) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const provider = typeof record.provider === 'string' ? record.provider.trim() : '';
    const model = typeof record.model === 'string' ? record.model.trim() : '';
    if (!provider || !model) continue;
    const key = `${provider}:${model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const id = typeof record.id === 'string' && record.id.trim() ? record.id : model;
    const baseLabel = typeof record.label === 'string' && record.label.trim() ? record.label : model;
    const label = mcpEnabled && record.recommended_for_mcp === true ? `${baseLabel} (recommended)` : baseLabel;
    models.push({ provider, model, id, label, providerLabel: providerLabel(provider) });
  }

  return models;
}

function providerLabel(provider: string) {
  return provider
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ') || provider;
}

function sameProviderModel(left: ProviderModelSelection | null, right: ProviderModelSelection | null) {
  return left?.provider === right?.provider && left?.model === right?.model;
}

function resolveActiveModel(
  config: OzwellConfig,
  models: ProviderModelOption[],
  current: ProviderModelSelection | null
): ProviderModelSelection | null {
  if (models.length === 0) return null;
  if (config.provider && config.model) {
    const configured = models.find((item) => item.provider === config.provider && (item.model === config.model || item.id === config.model));
    if (configured) return { provider: configured.provider, model: configured.model };
  }

  if (config.model) {
    const matches = models.filter((item) => item.model === config.model || item.id === config.model);
    if (matches.length === 1) return { provider: matches[0].provider, model: matches[0].model };
  }

  const currentAllowed = current
    ? models.find((item) => item.provider === current.provider && item.model === current.model)
    : null;
  if (currentAllowed) return { provider: currentAllowed.provider, model: currentAllowed.model };

  return { provider: models[0].provider, model: models[0].model };
}

function parseToolCallsFromContent(content: string) {
  if (!content || typeof content !== 'string') return null;

  try {
    let jsonText = content.trim();
    const markdownMatch = jsonText.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/);
    if (markdownMatch) {
      jsonText = markdownMatch[1].trim();
    }
    const parsed = JSON.parse(jsonText);

    if (Array.isArray(parsed.tool_calls) && parsed.tool_calls.length > 0) {
      return {
        toolCalls: parsed.tool_calls.map((tc: any, idx: number) => ({
          id: tc.id || `call_${Date.now()}_${idx}`,
          type: tc.type || 'function',
          function: {
            name: tc.function?.name || tc.name,
            arguments: typeof tc.function?.arguments === 'string'
              ? tc.function.arguments
              : JSON.stringify(tc.function?.arguments || tc.arguments || {}),
          },
        })),
        shouldHideContent: true,
      };
    }

    if (parsed.name && parsed.arguments !== undefined) {
      return {
        toolCalls: [{
          id: `call_${Date.now()}_0`,
          type: 'function',
          function: {
            name: parsed.name,
            arguments: typeof parsed.arguments === 'string'
              ? parsed.arguments
              : JSON.stringify(parsed.arguments),
          },
        }],
        shouldHideContent: true,
      };
    }

    if (parsed.function?.name) {
      return {
        toolCalls: [{
          id: `call_${Date.now()}_0`,
          type: 'function',
          function: {
            name: parsed.function.name,
            arguments: typeof parsed.function.arguments === 'string'
              ? parsed.function.arguments
              : JSON.stringify(parsed.function.arguments || {}),
          },
        }],
        shouldHideContent: true,
      };
    }
    return null;
  } catch {
    return null;
  }
}

// Portkey/Anthropic and other vendors may emit reasoning under different keys or as content blocks.
function extractThinkingDelta(delta: Record<string, unknown>): string {
  for (const key of ['thinking', 'reasoning_content', 'reasoning']) {
    const value = delta[key];
    if (typeof value === 'string' && value) return value;
    if (value && typeof value === 'object' && typeof (value as { text?: unknown }).text === 'string') {
      return (value as { text: string }).text;
    }
  }
  return '';
}

function resolveToolCallIndex(toolCallDelta: { index?: unknown; id?: unknown }, accumulated: OpenAIToolCall[]): number {
  if (typeof toolCallDelta.index === 'number') return toolCallDelta.index;
  if (toolCallDelta.id) {
    const existing = accumulated.findIndex((tc) => tc?.id === toolCallDelta.id);
    if (existing !== -1) return existing;
    return accumulated.length;
  }
  // No index or id: continue the most recent tool call (argument fragments).
  return Math.max(accumulated.length - 1, 0);
}

const PAGE_TOOL_PREFIX = /^postMessage[_:]/;

// The UI kit uses toolName as the pill text, so it carries the source and short failure reason.
function toolLabel(rawName: string, server?: string, error?: string): string {
  const isPageTool = PAGE_TOOL_PREFIX.test(rawName);
  const name = rawName.replace(PAGE_TOOL_PREFIX, '').replace(/_/g, ' ');
  const source = server ? server.charAt(0).toUpperCase() + server.slice(1) : isPageTool ? 'Page' : '';
  const label = source ? `${name} · ${source}` : name;
  return error ? `${label} — ${shortError(error)}` : label;
}

function shortError(error: string): string {
  // Server errors look like "MCP tool 'x' on 'y' failed: request timed out"; keep the reason.
  const reason = /failed: (.+)$/.exec(error)?.[1] ?? error;
  return reason.length > 60 ? `${reason.slice(0, 57)}…` : reason;
}

function withLiveDuration(toolCall: MCPToolCall): MCPToolCall {
  if (toolCall.status !== 'running') return toolCall;
  // Whole seconds so the pill ticks once per second instead of jittering.
  const elapsed = Math.floor((Date.now() - new Date(toolCall.startedAt).getTime()) / 1000) * 1000;
  return { ...toolCall, duration: elapsed };
}

// The UI kit auto-expands finished cards; outside debug, drop the box content so they stay a one-line pill.
function compactFinishedTool(toolCall: MCPToolCall, debug: boolean | undefined): MCPToolCall {
  if (debug || toolCall.status === 'running') return toolCall;
  return { ...toolCall, parameters: [], error: undefined, result: undefined };
}

function createToolDisplay(toolCall: OpenAIToolCall, args: Record<string, unknown>, status: MCPToolCall['status'], server?: string): MCPToolCall {
  return {
    id: String(toolCall.id || createMessageId('tool')),
    toolName: toolLabel(toolCall.function?.name || 'unknown', server),
    parameters: Object.entries(args).map(([name, value]) => ({
      name,
      type: typeof value,
      value,
    })),
    status,
    startedAt: new Date(),
  };
}

function userDisplayMessage(content: string): WidgetMessage {
  return {
    id: createMessageId('user'),
    role: 'user',
    content: [{ type: 'text', text: content }],
    timestamp: new Date(),
    status: 'complete',
  };
}

function assistantDisplayMessage(content: string, thinking = '', mode: ThinkingMode = THINKING.SMART, status: AIMessage['status'] = 'complete'): WidgetMessage {
  const blocks: WidgetMessage['content'] = [];
  if (thinking && mode !== THINKING.NONE) {
    blocks.push({
      type: 'thinking',
      text: thinking,
      collapsed: shouldCollapseThinking(mode, status, Boolean(content)),
    });
  }
  if (content) {
    blocks.push({ type: 'text', text: content });
  }
  return {
    id: createMessageId('assistant'),
    role: 'assistant',
    content: blocks,
    timestamp: new Date(),
    status,
  };
}

function shouldCollapseThinking(mode: ThinkingMode, status: AIMessage['status'], hasContent: boolean) {
  if (mode === THINKING.EXPANDED) return false;
  if (mode === THINKING.SMART) return status !== 'streaming' || hasContent;
  return true;
}

// Display-only: stored thinking stays intact so switching modes can reveal it again.
function applyThinkingMode(content: WidgetMessage['content'], mode: ThinkingMode, status: AIMessage['status']): WidgetMessage['content'] {
  if (!content.some((block) => block.type === 'thinking')) return content;
  if (mode === THINKING.NONE) return content.filter((block) => block.type !== 'thinking');
  const hasText = content.some((block) => block.type === 'text' && Boolean(block.text));
  return content.map((block) => (
    block.type === 'thinking' ? { ...block, collapsed: shouldCollapseThinking(mode, status, hasText) } : block
  ));
}

function systemDisplayMessage(content: string): WidgetMessage {
  return {
    id: createMessageId('system'),
    role: 'system',
    content: [{ type: 'text', text: content }],
    timestamp: new Date(),
    status: 'complete',
  };
}

class AssistantUnavailableError extends Error {}
class ChatHttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
class ChatStreamError extends Error {}

// Fixed categories only: error messages can quote response bodies or streamed content.
function chatFailureCategory(error: unknown) {
  if (error instanceof AssistantUnavailableError) return 'assistant_unavailable';
  if (error instanceof DOMException && error.name === 'TimeoutError') return 'timeout';
  if (error instanceof ChatHttpError) return `http_${error.status}`;
  if (error instanceof ChatStreamError) return 'stream_error';
  return error instanceof Error ? `client_${error.name}` : 'unknown';
}

function chatRequestError(status: number, errorText: string) {
  try {
    const parsed = JSON.parse(errorText);
    if (parsed?.error?.code === 'configured_model_unavailable') {
      return new AssistantUnavailableError(ASSISTANT_UNAVAILABLE_MESSAGE);
    }
  } catch {
    // Keep the original response text for unknown non-JSON failures.
  }
  return new ChatHttpError(status, `Request failed with status ${status}: ${errorText}`);
}

export function WidgetApp() {
  const [config, setConfig] = useState<OzwellConfig>(() => ({
    ...DEFAULT_CONFIG,
    ...(window.OZWELL_CONFIG || {}),
  }));
  const [historyMessages, setHistoryMessages] = useState<ChatHistoryMessage[]>([]);
  const [displayMessages, setDisplayMessages] = useState<WidgetMessage[]>([]);
  const [sending, setSending] = useState(false);
  const [queuedMessage, setQueuedMessage] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [thinkingMode, setThinkingMode] = useState<ThinkingMode>(() => (window.OZWELL_CONFIG?.thinkingDefaultMode ?? THINKING.SMART) as ThinkingMode);
  const [effectiveModels, setEffectiveModels] = useState<ProviderModelOption[]>([]);
  const [activeModel, setActiveModel] = useState<ProviderModelSelection | null>(null);
  const [providerFilter, setProviderFilter] = useState<string | null>(null);
  const [agents, setAgents] = useState<AgentOption[]>([]);
  const [activeAgentId, setActiveAgentId] = useState<string | null>(null);
  const activeAgentIdRef = useRef<string | null>(null);
  const lastAgentIdRef = useRef<string | null>(null);
  // Agent and model pinned for the whole user turn, including tool follow-ups and retries.
  const turnRef = useRef<{ agentId: string | null; model: ProviderModelSelection | null }>({ agentId: null, model: null });
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [credentialSource, setCredentialSource] = useState<'host' | 'session' | 'user-key' | null>(
    () => (getAuthKey({ ...DEFAULT_CONFIG, ...(window.OZWELL_CONFIG || {}) }) ? 'host' : null)
  );
  const [userCredential, setUserCredential] = useState<WidgetCredential | null>(null);
  const userCredentialRef = useRef<WidgetCredential | null>(null);
  const [initialConfigReady, setInitialConfigReady] = useState(() => window.parent === window ||
    !!window.OZWELL_CONFIG || new URLSearchParams(window.location.search).get('ozwellLoader') !== '1');

  const configRef = useRef(config);
  const activeModelRef = useRef(activeModel);
  const historyRef = useRef(historyMessages);
  const parentOriginRef = useRef<string | null>(null);
  const pendingToolCallsRef = useRef<Record<string, true>>({});
  // Tool call ids from the current assistant turn that still need a result before the follow-up completion.
  const awaitingToolResultsRef = useRef<Set<string>>(new Set());
  const followUpPendingRef = useRef(false);
  const recordToolResultRef = useRef<(toolCallId: string | number, result: unknown) => void>(() => {});
  const mcpRequestIdRef = useRef(0);
  const activeToolCallsRef = useRef<Record<string, string | number>>({});
  const toolExecutionsRef = useRef<PendingToolExecution[]>([]);
  const queuedRef = useRef<string | null>(null);
  // True while `queuedMessage` holds host-composed content the user has not yet
  // confirmed, so the completion follow-up never auto-sends it.
  const queuedIsDraftRef = useRef(false);
  const [widgetOpen, setWidgetOpen] = useState(true);
  // Bumped on reset so SuperChat drops any in-flight dictation for the old conversation.
  const [conversationEpoch, setConversationEpoch] = useState(0);
  const sendingRef = useRef(false);
  const fallbackToastShownRef = useRef(false);
  const needsAuthentication = !getAuthKey(config) && !userCredential && credentialSource !== 'host';

  // A toolbar popup is already an explicit user action. Focus its composer
  // (or sign-in input) after configuration/authentication has rendered it.
  const focusInput = useCallback(() => {
    requestAnimationFrame(() => {
      const input = document.querySelector<HTMLTextAreaElement>('textarea:not(:disabled)') ||
        document.querySelector<HTMLInputElement>('input:not(:disabled):not([type="hidden"]):not([type="checkbox"])');
      input?.focus();
    });
  }, []);

  useEffect(() => {
    if (config.autoFocus && initialConfigReady && !needsAuthentication) focusInput();
  }, [config.autoFocus, initialConfigReady, needsAuthentication, focusInput]);

  useEffect(() => { configRef.current = config; }, [config]);
  useEffect(() => { activeModelRef.current = activeModel; }, [activeModel]);
  useEffect(() => { activeAgentIdRef.current = activeAgentId; }, [activeAgentId]);
  useEffect(() => { historyRef.current = historyMessages; }, [historyMessages]);
  useEffect(() => { queuedRef.current = queuedMessage; }, [queuedMessage]);
  useEffect(() => { sendingRef.current = sending; }, [sending]);

  const resetUserCredential = useCallback((rejectedKey?: string) => {
    if (!userCredentialRef.current || (rejectedKey && userCredentialRef.current.key !== rejectedKey)) return false;
    userCredentialRef.current = null;
    setUserCredential(null);
    setCredentialSource(null);
    try { localStorage.removeItem(REMEMBERED_KEY_STORAGE); } catch { /* storage blocked */ }
    historyRef.current = [];
    queuedRef.current = null;
    queuedIsDraftRef.current = false;
    setQueuedMessage(null);
    setHistoryMessages([]);
    setDisplayMessages([]);
    setConversationEpoch((epoch) => epoch + 1);
    setEffectiveModels([]);
    setActiveModel(null);
    setAgents([]);
    setActiveAgentId(null);
    activeAgentIdRef.current = null;
    return true;
  }, []);

  const requestConfig = useCallback((agentId: string | null = activeAgentIdRef.current): OzwellConfig => {
    const credential = userCredentialRef.current;
    if (!credential) return configRef.current;
    return {
      ...configRef.current,
      apiKey: credential.key,
      ...(agentId ? { headers: { ...configRef.current.headers, 'X-Ozwell-Agent-Id': agentId } } : {}),
    };
  }, []);

  // Keyless embeds only: restore a key the user opted to remember here.
  useEffect(() => {
    if (!initialConfigReady || getAuthKey(configRef.current)) return;
    let stored: string | null = null;
    try { stored = localStorage.getItem(REMEMBERED_KEY_STORAGE); } catch { /* storage blocked */ }
    if (!stored) return;
    setCredentialSource('user-key');
    const credential: WidgetCredential = { key: stored, source: 'user-key' };
    userCredentialRef.current = credential;
    setUserCredential(credential);
  }, [initialConfigReady]);

  useEffect(() => {
    const authKey = getAuthKey(requestConfig());
    if (!authKey) {
      setEffectiveModels([]);
      setActiveModel(null);
      return;
    }

    const controller = new AbortController();
    const endpoint = effectiveModelsEndpoint(config.endpoint);

    // Wait for the agent list so the first fetch is already scoped to the selected agent.
    if (agentsLoading) return;

    async function fetchEffectiveModels() {
      try {
        const response = await fetch(endpoint, {
          method: 'GET',
          headers: requestHeaders(requestConfig()),
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (response.status === 401 && resetUserCredential(authKey)) return;
        if (!response.ok) {
          reportClientError({ kind: 'chat', message: `Effective model fetch failed (${response.status})` });
          setEffectiveModels([]);
          return;
        }
        const payload = await response.json();
        setEffectiveModels(normalizeEffectiveModels(payload));
      } catch (error) {
        if (!controller.signal.aborted) {
          reportClientError({ kind: 'chat', message: `Effective model fetch failed: ${chatFailureCategory(error)}` });
        }
        if (!controller.signal.aborted && configRef.current.debug) {
          console.debug('[Ozwell] Effective model fetch failed', error);
        }
        if (!controller.signal.aborted) setEffectiveModels([]);
      }
    }

    void fetchEffectiveModels();

    return () => controller.abort();
  }, [config.endpoint, config.apiKey, config.openaiApiKey, config.headers, userCredential, requestConfig, resetUserCredential, activeAgentId, agentsLoading]);

  // Signed-in users pick one of their own agents, then a model that agent allows.
  useEffect(() => {
    const sessionKey = userCredential?.source === 'session' ? userCredential.key : '';
    if (!sessionKey) {
      setAgents([]);
      setActiveAgentId(null);
      setAgentsLoading(false);
      return;
    }
    setAgentsLoading(true);

    const controller = new AbortController();
    const url = new URL(effectiveModelsEndpoint(config.endpoint));
    url.pathname = '/v1/agents';

    async function fetchAgents() {
      try {
        const response = await fetch(url.toString(), {
          method: 'GET',
          headers: requestHeaders(requestConfig()),
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (response.status === 401 && resetUserCredential(sessionKey)) return;
        if (!response.ok) reportClientError({ kind: 'chat', message: `Agent list fetch failed (${response.status})` });
        const list = response.ok ? normalizeAgents(await response.json()) : [];
        setAgents(list);
        setActiveAgentId((current) => (
          current && list.some((item) => item.id === current) ? current : list[0]?.id ?? null
        ));
      } catch (error) {
        if (!controller.signal.aborted) {
          reportClientError({ kind: 'chat', message: `Agent list fetch failed: ${chatFailureCategory(error)}` });
          if (configRef.current.debug) console.debug('[Ozwell] Agent fetch failed', error);
          setAgents([]);
          setActiveAgentId(null);
        }
      } finally {
        if (!controller.signal.aborted) setAgentsLoading(false);
      }
    }

    void fetchAgents();
    return () => controller.abort();
  }, [config.endpoint, userCredential, requestConfig, resetUserCredential]);

  useEffect(() => {
    const agentDefault = agents.find((item) => item.id === activeAgentId)?.defaultModel;
    const defaultMatch = agentDefault && effectiveModels.find((item) => (
      item.model === agentDefault.model && (!agentDefault.provider || item.provider === agentDefault.provider)
    ));
    const agentChanged = lastAgentIdRef.current !== activeAgentId;
    lastAgentIdRef.current = activeAgentId;
    if (activeAgentId) {
      // Never auto-pick a fallback for an agent: an unset model lets the server apply (or reject) its default.
      const current = activeModelRef.current;
      const kept = !agentChanged && current && effectiveModels.some((item) => sameProviderModel(item, current)) ? current : null;
      const resolved = kept ?? (defaultMatch ? { provider: defaultMatch.provider, model: defaultMatch.model } : null);
      setActiveModel((existing) => sameProviderModel(existing, resolved) ? existing : resolved);
      return;
    }
    const resolved = resolveActiveModel(config, effectiveModels, activeModelRef.current);
    setActiveModel((current) => sameProviderModel(current, resolved) ? current : resolved);
  }, [config.provider, config.model, effectiveModels]);

  const postToParent = useCallback((message: Record<string, unknown>) => {
    window.parent.postMessage({ ...message, ozwellDocumentId: widgetDocumentId }, parentOriginRef.current || '*');
  }, []);

  // Bring host-selected content (e.g. an E-Chart selection) into the composer
  // as a draft. Appends by default so several selections accumulate. It is
  // marked draft-only so it is never auto-sent: the user must edit or send it,
  // which preserves conversation privacy.
  const insertIntoComposer = useCallback((content: string, replace = false) => {
    const trimmed = content.trim();
    if (!trimmed) return;
    queuedIsDraftRef.current = true;
    setQueuedMessage((current) => (
      replace || !current ? trimmed : `${current}\n\n${trimmed}`
    ));
    postToParent({ source: 'ozwell-chat-widget', type: 'composed', length: trimmed.length });
  }, [postToParent]);

  const mcpSend = useCallback((method: string, params?: Record<string, unknown>, explicitId?: string | number) => {
    const id = explicitId != null ? explicitId : ++mcpRequestIdRef.current;
    postToParent({
      jsonrpc: '2.0',
      id: id,
      method: method,
      params: params || {},
    });
    return id;
  }, [postToParent]);

  const mcpNotify = useCallback((method: string, params?: Record<string, unknown>) => {
    postToParent({
      jsonrpc: '2.0',
      method,
      params: params || {},
    });
  }, [postToParent]);

  const showToast = useCallback((message: string) => {
    if (fallbackToastShownRef.current) return;
    fallbackToastShownRef.current = true;
    setToast(message);
    window.setTimeout(() => setToast(null), 5000);
  }, []);

  const appendDisplay = useCallback((message: WidgetMessage) => {
    setDisplayMessages((current) => [...current, message]);
  }, []);

  const appendHistory = useCallback((message: ChatHistoryMessage) => {
    historyRef.current = [...historyRef.current, message];
    setHistoryMessages(historyRef.current);
  }, []);

  const clearHistory = useCallback(() => {
    historyRef.current = [];
    setHistoryMessages([]);
  }, []);

  const updateDisplayMessage = useCallback((id: string, updater: (message: WidgetMessage) => WidgetMessage) => {
    setDisplayMessages((current) => current.map((message) => (
      message.id === id ? updater(message) : message
    )));
  }, []);

  const toolsForRequest = useCallback((): OpenAITool[] => {
    if (window.OzwellDebug?.disableTools) {
      window.OzwellDebug.log('Tools bypassed for this request');
      return [];
    }
    return configRef.current.tools || [];
  }, []);

  const sendQueuedMessage = useCallback(() => {
    const next = queuedRef.current;
    // A draft (host-composed, unconfirmed) is never auto-sent.
    if (!next || queuedIsDraftRef.current) return;
    setQueuedMessage(null);
    void sendMessage(next);
  }, []);

  const trackPendingToolCall = useCallback((id: string | number) => {
    pendingToolCallsRef.current[String(id)] = true;
    window.setTimeout(() => {
      if (!pendingToolCallsRef.current[String(id)]) return;
      // Keep the history valid so the follow-up completion is not blocked by a missing tool message.
      recordToolResultRef.current(id, { error: 'Tool call timed out' });
    }, MCP_TOOL_TIMEOUT_MS);
  }, []);

  const executeToolCalls = useCallback((toolCalls: OpenAIToolCall[]) => {
    awaitingToolResultsRef.current = new Set(
      toolCalls
        .filter((tc) => tc.function?.name)
        .map((tc) => String(ensureToolCallId(tc, () => ++mcpRequestIdRef.current)))
    );

    for (const toolCall of toolCalls) {
      const toolName = toolCall.function?.name;
      if (!toolName) continue;
      const args = parseToolArgs(toolCall.function?.arguments);
      const toolCallId = ensureToolCallId(toolCall, () => ++mcpRequestIdRef.current);

      toolExecutionsRef.current.push({
        toolCallId,
        toolName,
        arguments: args,
        result: null,
        timestamp: Date.now(),
        completedAt: null,
      });
      appendDisplay({
        id: createMessageId('tool'),
        role: 'tool',
        content: [{ type: 'tool_use', toolCall: createToolDisplay(toolCall, args, 'running') }],
        timestamp: new Date(),
        status: 'complete',
        metadata: { source: 'tool', toolCallId },
      });

      activeToolCallsRef.current[toolName] = toolCallId;
      trackPendingToolCall(toolCallId);
      mcpSend('tools/call', { name: toolName, arguments: args }, toolCallId);
    }
  }, [appendDisplay, mcpSend, trackPendingToolCall]);

  async function sendMessageStreaming(text: string, tools: OpenAITool[], thinkingRetryCount = 0): Promise<void> {
    if (sendingRef.current) {
      followUpPendingRef.current = true;
      if (configRef.current.debug) {
        console.debug('[Ozwell] Completion already in flight; deferring follow-up request');
      }
      return;
    }
    setSending(true);
    sendingRef.current = true;
    let needsThinkingRetry = false;
    let assistantMessageId: string | null = null;
    const rawChunks: string[] = [];

    try {
      const turn = turnRef.current;
      const authConfig = requestConfig(turn.agentId);
      const systemPrompt = turn.agentId ? '' : buildSystemPrompt(authConfig);
      const requestMessages = historyToRequestMessages(historyRef.current);
      if (systemPrompt) {
        requestMessages.unshift({ role: 'system', content: systemPrompt });
      }

      const requestBody: Record<string, unknown> = {
        messages: requestMessages,
        stream: true,
      };
      const selectedModel = turn.model;
      if (selectedModel) {
        requestBody.provider = selectedModel.provider;
        requestBody.model = selectedModel.model;
      } else if (turn.agentId) {
        // No model resolved yet: let the agent's default apply server-side.
      } else if (configRef.current.provider && configRef.current.model) {
        requestBody.provider = configRef.current.provider;
        requestBody.model = configRef.current.model;
      } else if (configRef.current.model) requestBody.model = configRef.current.model;
      if (tools.length > 0) requestBody.tools = tools;

      const response = await fetch(configRef.current.endpoint || '/v1/chat/completions', {
        method: 'POST',
        headers: requestHeaders(authConfig),
        body: JSON.stringify(requestBody),
        signal: AbortSignal.timeout(120000),
      });

      if (!response.ok) {
        if (response.status === 401 && resetUserCredential(getAuthKey(authConfig))) return;
        const errorText = await response.text();
        throw chatRequestError(response.status, errorText);
      }
      if (!response.body) {
        throw new Error('Response body is null');
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let fullContent = '';
      let fullThinking = '';
      let sawThinking = false;
      const accumulatedToolCalls: OpenAIToolCall[] = [];
      const serverTools: MCPToolCall[] = [];
      const serverToolNames = new Map<string, { tool: string; server?: string }>();
      const withServerTools = (blocks: WidgetMessage['content']): WidgetMessage['content'] => [
        ...serverTools.map((toolCall) => ({ type: 'tool_use' as const, toolCall: compactFinishedTool(withLiveDuration(toolCall), configRef.current.debug) })),
        ...blocks,
      ];
      // A bubble with no text still keeps any MCP tool cards it showed.
      const dropAssistantBubble = () => {
        const id = assistantMessageId;
        if (!id) return;
        if (serverTools.length) {
          updateDisplayMessage(id, (message) => ({ ...message, content: withServerTools([]), status: 'complete' }));
        } else {
          setDisplayMessages((current) => current.filter((message) => message.id !== id));
        }
      };
      const modeAtStart = (configRef.current.thinkingDefaultMode ?? thinkingMode) as ThinkingMode;

      assistantMessageId = createMessageId('assistant');
      setDisplayMessages((current) => [...current, {
        id: assistantMessageId!,
        role: 'assistant',
        content: [],
        timestamp: new Date(),
        status: 'streaming',
        metadata: { agentId: turn.agentId },
      }]);

      // Outlives a single read: an `event:` line and its `data:` line can arrive in different chunks.
      let currentEventType: string | null = null;
      let streamError: string | null = null;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (line.trim() === '') {
            currentEventType = null;
            continue;
          }
          if (line.startsWith('event: ')) {
            currentEventType = line.slice(7).trim();
            continue;
          }
          if (!line.startsWith('data: ')) continue;

          const data = line.slice(6);
          if (data === '[DONE]') {
            currentEventType = null;
            continue;
          }

          if (currentEventType === 'warning') {
            try {
              const warning = JSON.parse(data);
              if (warning.type === 'model_fallback' || warning.type === 'mock_response' || warning.type === 'response_truncated') {
                showToast(warning.message);
              }
            } catch {
              // Ignore malformed warning events.
            }
            currentEventType = null;
            continue;
          }
          if (currentEventType === 'error') {
            try {
              const message = JSON.parse(data)?.error?.message;
              streamError = typeof message === 'string' && message ? message : 'The assistant could not complete this response.';
            } catch {
              streamError = 'The assistant could not complete this response.';
            }
            currentEventType = null;
            continue;
          }
          if (currentEventType === 'tool_history') {
            try {
              const { messages } = JSON.parse(data) as { messages?: ChatHistoryMessage[] };
              if (Array.isArray(messages)) {
                for (const message of messages) {
                  if (message && (message.role === 'assistant' || message.role === 'tool')) appendHistory(message);
                }
              }
            } catch {
              // Ignore malformed tool history events.
            }
            currentEventType = null;
            continue;
          }
          if (currentEventType === 'tool_status') {
            try {
              const event = JSON.parse(data);
              const id = String(event.id ?? '');
              const existing = serverTools.find((tool) => tool.id === id);
              if (existing) {
                existing.status = event.status;
                existing.completedAt = new Date();
                if (typeof event.duration === 'number') existing.duration = event.duration;
                if (typeof event.error === 'string') {
                  const names = serverToolNames.get(id);
                  existing.error = event.error;
                  if (names) existing.toolName = toolLabel(names.tool, names.server, event.error);
                }
              } else if (typeof event.tool === 'string') {
                const args = event.arguments && typeof event.arguments === 'object' ? event.arguments as Record<string, unknown> : {};
                const server = typeof event.server === 'string' && event.server ? event.server : undefined;
                serverToolNames.set(id, { tool: event.tool, server });
                serverTools.push(createToolDisplay({ id, type: 'function', function: { name: event.tool, arguments: '' } }, args, 'running', server));
              }
              updateDisplayMessage(assistantMessageId, (message) => ({
                ...message,
                content: withServerTools(assistantDisplayMessage(fullContent, fullThinking, fullContent ? THINKING.SMART : modeAtStart, 'streaming').content),
              }));
            } catch {
              // Ignore malformed tool status events.
            }
            currentEventType = null;
            continue;
          }
          currentEventType = null;

          if (configRef.current.debug) rawChunks.push(data);

          try {
            const chunk = JSON.parse(data);
            const delta = chunk.choices?.[0]?.delta;
            if (!delta) continue;

            const thinkingDelta = extractThinkingDelta(delta);
            if (thinkingDelta) {
              sawThinking = true;
              if (configRef.current.thinkingEnabled && modeAtStart !== THINKING.NONE) {
                fullThinking += thinkingDelta;
              }
            }
            if (typeof delta.content === 'string' && delta.content) {
              fullContent += delta.content;
            }
            if (Array.isArray(delta.tool_calls)) {
              for (const toolCallDelta of delta.tool_calls) {
                const index = resolveToolCallIndex(toolCallDelta, accumulatedToolCalls);
                if (!accumulatedToolCalls[index]) {
                  accumulatedToolCalls[index] = {
                    id: toolCallDelta.id || '',
                    type: toolCallDelta.type || 'function',
                    function: { name: '', arguments: '' },
                  };
                }
                if (toolCallDelta.function?.name) {
                  accumulatedToolCalls[index].function!.name = toolCallDelta.function.name;
                }
                if (toolCallDelta.function?.arguments) {
                  accumulatedToolCalls[index].function!.arguments += toolCallDelta.function.arguments;
                }
                if (toolCallDelta.id) {
                  accumulatedToolCalls[index].id = toolCallDelta.id;
                }
              }
            }

            updateDisplayMessage(assistantMessageId, (message) => ({
              ...message,
              content: withServerTools(assistantDisplayMessage(fullContent, fullThinking, fullContent ? THINKING.SMART : modeAtStart, 'streaming').content),
            }));
          } catch (error) {
            console.error('[widget.js] Failed to parse chunk:', error);
            reportClientError({ kind: 'chat', message: 'Failed to parse stream chunk' });
          }
        }
      }

      if (streamError) throw new ChatStreamError(streamError);

      const hasToolCalls = accumulatedToolCalls.some((tc) => tc?.function?.name);
      const parsedResult = !hasToolCalls && fullContent.trim()
        ? parseToolCallsFromContent(fullContent)
        : null;

      if (hasToolCalls || parsedResult) {
        const toolCalls = hasToolCalls ? accumulatedToolCalls : parsedResult!.toolCalls;
        const shouldHideContent = parsedResult?.shouldHideContent || hasToolCalls || false;
        const hasVisibleThinking = Boolean(
          fullThinking.trim() && configRef.current.thinkingEnabled && modeAtStart !== THINKING.NONE
        );
        appendHistory({
          role: 'assistant',
          content: fullContent || '',
          tool_calls: toolCalls,
        });
        if (shouldHideContent && !hasVisibleThinking) {
          dropAssistantBubble();
        } else {
          updateDisplayMessage(assistantMessageId, (message) => ({
            ...message,
            content: withServerTools(shouldHideContent
              ? assistantDisplayMessage('', fullThinking, modeAtStart).content
              : assistantDisplayMessage(fullContent, fullThinking, modeAtStart).content),
            status: 'complete',
          }));
        }
        executeToolCalls(toolCalls);
      } else {
        const trimmedContent = fullContent.trim();
        const trimmedThinking = fullThinking.trim();

        if (!trimmedContent && (trimmedThinking || sawThinking)) {
          const MAX_THINKING_RETRIES = 3;
          if (thinkingRetryCount < MAX_THINKING_RETRIES) {
            needsThinkingRetry = true;
            dropAssistantBubble();
          } else {
            const fallback = 'The model is not responding right now. Please try again or refresh the page.';
            updateDisplayMessage(assistantMessageId, () => assistantDisplayMessage(fallback));
          }
        } else if (!trimmedContent) {
          // Never leave the user with no outcome; keep any MCP tool cards above the notice.
          updateDisplayMessage(assistantMessageId, (message) => ({
            ...message,
            content: withServerTools(assistantDisplayMessage('The assistant returned an empty response. Please try again.').content),
            status: 'complete',
          }));
          reportClientError({ kind: 'chat', message: 'Empty assistant turn (no content, thinking, or tool_calls)' });
          if (configRef.current.debug) {
            console.debug('[Ozwell] Empty assistant turn (no content, thinking, or tool_calls). Raw chunks:', rawChunks);
          }
        } else {
          appendHistory({
            role: 'assistant',
            content: fullContent,
            ...(trimmedThinking ? { thinking: fullThinking } : {}),
          });
          updateDisplayMessage(assistantMessageId, (message) => ({
            ...message,
            content: withServerTools(assistantDisplayMessage(fullContent, fullThinking, modeAtStart).content),
            status: 'complete',
          }));
        }

        if (!needsThinkingRetry) {
          postToParent({
            source: 'ozwell-chat-widget',
            type: 'assistant_response',
            hadToolCalls: false,
          });
          if (queuedRef.current) {
            window.setTimeout(() => sendQueuedMessage(), 100);
          }
        }
      }
    } catch (error) {
      const message = error instanceof DOMException && error.name === 'TimeoutError'
        ? 'The assistant took too long to respond. Please try again.'
        : error instanceof Error ? error.message : `Chat request failed: ${String(error)}`;
      reportClientError({ kind: 'chat', message: `Chat request failed: ${chatFailureCategory(error)}` });
      if (assistantMessageId) {
        // Server-side tools may have already run; keep their cards and drop only the partial text.
        const id = assistantMessageId;
        setDisplayMessages((current) => current.flatMap((item) => {
          if (item.id !== id) return [item];
          const toolBlocks = (item.content ?? []).filter((block) => block.type === 'tool_use');
          return toolBlocks.length ? [{ ...item, content: toolBlocks, status: 'complete' as const }] : [];
        }));
      }
      appendDisplay(error instanceof AssistantUnavailableError
        ? assistantDisplayMessage(message)
        : systemDisplayMessage(`Error: ${message}`));
    } finally {
      setSending(false);
      sendingRef.current = false;
    }

    if (needsThinkingRetry) {
      return sendMessageStreaming('', tools, thinkingRetryCount + 1);
    }
    if (followUpPendingRef.current) {
      followUpPendingRef.current = false;
      return sendMessageStreaming('', toolsForRequest());
    }
  }

  function recordToolResult(toolCallId: string | number, result: unknown) {
    delete pendingToolCallsRef.current[String(toolCallId)];
    const wasAwaiting = awaitingToolResultsRef.current.has(String(toolCallId));
    updateToolExecutionResult(toolCallId, result);
    appendHistory(createToolResultMessage(toolCallId, result));
    awaitingToolResultsRef.current.delete(String(toolCallId));
    // Only continue the turn once every parallel tool call has a result.
    if (wasAwaiting && awaitingToolResultsRef.current.size === 0) {
      void sendMessageStreaming('', toolsForRequest());
    }
  }

  recordToolResultRef.current = recordToolResult;

  async function sendMessage(text: string) {
    // Outstanding tool results must land before any new user turn, otherwise a
    // user/assistant turn would sit between an assistant `tool_calls` message
    // and its required tool results. Queue until the follow-up completes.
    if (sendingRef.current || awaitingToolResultsRef.current.size > 0) {
      queuedIsDraftRef.current = false;
      setQueuedMessage(text);
      return;
    }

    const trimmed = text.trim();
    if (!trimmed) return;

    const userMessage = { role: 'user' as const, content: trimmed };
    appendHistory(userMessage);
    appendDisplay(userDisplayMessage(trimmed));

    if (!getAuthKey(requestConfig())) {
      appendDisplay(systemDisplayMessage('Error: No API key configured. Please provide an agent key (agnt_key-...) or parent API key (ozw_...) in your OzwellChatConfig.'));
      return;
    }

    turnRef.current = { agentId: activeAgentIdRef.current, model: activeModelRef.current };
    await sendMessageStreaming(trimmed, toolsForRequest());
  }

  const applyConfig = useCallback((nextConfig: OzwellConfig) => {
    setInitialConfigReady(true);
    // A key arriving from the embedding page owns the session: the sign-in
    // gate must never prompt over a host-configured credential.
    if (getAuthKey({ ...configRef.current, ...nextConfig }) && (nextConfig.apiKey || nextConfig.openaiApiKey)) {
      setCredentialSource('host');
      userCredentialRef.current = null;
      setUserCredential(null);
    }
    setConfig((current) => {
      const merged = { ...current, ...nextConfig };
      configRef.current = merged;
      return merged;
    });
    if (nextConfig.thinkingDefaultMode !== undefined) {
      setThinkingMode(nextConfig.thinkingDefaultMode);
    }
    if (nextConfig.welcomeMessage && historyRef.current.length === 0) {
      setDisplayMessages((current) => current.length === 0
        ? [{ ...assistantDisplayMessage(nextConfig.welcomeMessage || ''), metadata: { source: 'welcome' } }]
        : current);
    }
  }, []);

  const updateToolExecutionResult = useCallback((toolCallId: string | number, result: unknown) => {
    const execution = toolExecutionsRef.current.find((item) => item.toolCallId === toolCallId);
    if (execution) {
      execution.result = result;
      execution.completedAt = Date.now();
    }
    const error = (result as { error?: unknown } | null)?.error;
    const errorText = error ? String(typeof error === 'string' ? error : JSON.stringify(error)) : undefined;
    setDisplayMessages((current) => current.map((message) => {
      if (message.metadata?.toolCallId !== toolCallId) return message;
      const content = message.content[0];
      if (content?.type !== 'tool_use' || !content.toolCall) return message;
      const startedAt = new Date(content.toolCall.startedAt).getTime();
      const rawName = execution?.toolName;
      return {
        ...message,
        content: [{
          type: 'tool_use',
          toolCall: compactFinishedTool({
            ...content.toolCall,
            ...(errorText && rawName && { toolName: toolLabel(rawName, undefined, errorText) }),
            status: errorText ? 'error' : 'success',
            completedAt: new Date(),
            duration: Date.now() - startedAt,
            ...(errorText && { error: errorText }),
            ...(configRef.current.debug && {
              result: {
                type: errorText ? 'error' : 'json',
                data: result,
                summary: errorText || 'Tool completed',
              },
            }),
          }, configRef.current.debug),
        }],
      };
    }));
  }, []);

  const hasRunningTool = displayMessages.some((message) => message.content.some(
    (block) => block.type === 'tool_use' && block.toolCall?.status === 'running',
  ));
  useEffect(() => {
    if (!hasRunningTool) return;
    const timer = window.setInterval(() => {
      setDisplayMessages((current) => current.map((message) => (
        message.content.some((block) => block.type === 'tool_use' && block.toolCall?.status === 'running')
          ? {
            ...message,
            content: message.content.map((block) => (
              block.type === 'tool_use' && block.toolCall ? { ...block, toolCall: withLiveDuration(block.toolCall) } : block
            )),
          }
          : message
      )));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasRunningTool]);

  useEffect(() => {
    window.OzwellDebug = {
      disableTools: false,
      verbose: false,
      log(message: string, ...args: unknown[]) {
        if (this.verbose) console.log(`[OzwellDebug] ${message}`, ...args);
      },
      help() {
        console.log('OzwellDebug.disableTools, verbose, getState(), getMessages(), getTools(), clearMessages(), reset()');
      },
      getState: () => ({
        config: { ...configRef.current, apiKey: undefined, openaiApiKey: undefined, headers: undefined },
        messages: historyRef.current,
        displayMessages,
        sending: sendingRef.current,
        activeToolCalls: activeToolCallsRef.current,
        toolExecutions: toolExecutionsRef.current,
        queuedMessage: queuedRef.current,
        parentOrigin: parentOriginRef.current,
      }),
      getMessages: () => historyRef.current,
      getTools: () => configRef.current.tools || [],
      clearMessages: () => {
        clearHistory();
        setDisplayMessages(configRef.current.welcomeMessage ? [assistantDisplayMessage(configRef.current.welcomeMessage)] : []);
        setConversationEpoch((epoch) => epoch + 1);
        fallbackToastShownRef.current = false;
      },
      reset: () => {
        window.OzwellDebug!.clearMessages();
        window.OzwellDebug!.disableTools = false;
        window.OzwellDebug!.verbose = false;
      },
    };
  }, [clearHistory, displayMessages]);

  useEffect(() => {
    // Every MCP listener shares the same parent identity checks. Once the
    // handshake pins an origin, navigation must not silently change that peer.
    function isParentMessage(event: MessageEvent) {
      return event.source === window.parent
        && event.origin !== 'null'
        && !!event.origin
        && (!parentOriginRef.current || event.origin === parentOriginRef.current)
        && (!event.data?.ozwellDocumentId || event.data.ozwellDocumentId === widgetDocumentId);
    }

    let onToolsResponse: ((event: MessageEvent) => void) | undefined;

    function handleParentMessage(event: MessageEvent) {
      if (!isParentMessage(event)) return;
      const data = event.data;
      if (!data || typeof data !== 'object') return;

      if (data.jsonrpc === '2.0' && data.id != null && pendingToolCallsRef.current[String(data.id)]) {
        const result = data.error ? { error: data.error.message } : data.result;
        const toolCallId = data.id;

        if (toolCallId == null) {
          appendDisplay(systemDisplayMessage('Error: Tool result missing ID'));
          return;
        }

        recordToolResultRef.current(toolCallId, result);
        return;
      }

      if (data.jsonrpc === '2.0' && data.method === 'send-message' && data.params?.content) {
        void sendMessage(data.params.content);
        return;
      }
      if (data.source === 'ozwell-chat-parent' && data.type === 'ozwell:send-message' && data.payload?.content) {
        void sendMessage(data.payload.content);
        return;
      }
      // Host pushes selected page content into the composer as an editable
      // draft. Privacy-preserving: nothing is sent until the user confirms.
      if (data.source === 'ozwell-chat-parent' && data.type === 'ozwell:compose' && typeof data.payload?.content === 'string') {
        insertIntoComposer(data.payload.content, data.payload.replace === true);
        return;
      }

      if (data.source !== 'ozwell-chat-parent') return;

      if (data.type === 'config' && data.payload?.config) {
        if (!parentOriginRef.current && event.origin) {
          parentOriginRef.current = event.origin;
        }
        applyConfig(data.payload.config);
      }

      if (data.type === 'open') setWidgetOpen(true);

      if (data.type === 'focus') focusInput();

      if (data.type === 'close') {
        setWidgetOpen(false);
        postToParent({
          source: 'ozwell-chat-widget',
          type: 'closed',
        });
      }
    }

    window.addEventListener('message', handleParentMessage);
    const endDocument = () => postToParent({ source: 'ozwell-chat-widget', type: 'pagehide' });
    window.addEventListener('pagehide', endDocument);
    let initReqId: string | number;
    function initializeParent() {
      if (onToolsResponse) window.removeEventListener('message', onToolsResponse);
      window.removeEventListener('message', onInitResponse);
      postToParent({ source: 'ozwell-chat-widget', type: 'ready' });
      initReqId = mcpSend('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'ozwell-chat-widget', version: '1.0.0' },
      });
      window.addEventListener('message', onInitResponse);
    }

    function onInitResponse(event: MessageEvent) {
      if (!isParentMessage(event)) return;
      const data = event.data;
      if (!data || data.jsonrpc !== '2.0' || data.id !== initReqId || !data.result) return;
      parentOriginRef.current = event.origin;
      mcpNotify('notifications/initialized');
      const toolsReqId = mcpSend('tools/list');

      onToolsResponse = (event2: MessageEvent) => {
        if (!isParentMessage(event2)) return;
        const d = event2.data;
        if (!d || d.jsonrpc !== '2.0' || d.id !== toolsReqId) return;
        window.removeEventListener('message', onToolsResponse!);
        const mcpTools = (d.result && d.result.tools) || [];
        setConfig((current) => ({
          ...current,
          tools: mcpTools.map((t: any) => ({
            type: 'function',
            function: {
              name: t.name,
              description: t.description || '',
              parameters: t.inputSchema || { type: 'object', properties: {} },
            },
          })),
        }));
      };

      window.addEventListener('message', onToolsResponse);
      window.removeEventListener('message', onInitResponse);
    }

    // BFCache restores the same JavaScript document without rerunning effects.
    // Its old identity was retired by pagehide, so start a fresh tool session.
    const restoreDocument = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      widgetDocumentId = newWidgetDocumentId();
      initializeParent();
    };
    window.addEventListener('pageshow', restoreDocument);
    initializeParent();

    return () => {
      window.removeEventListener('message', handleParentMessage);
      window.removeEventListener('pagehide', endDocument);
      window.removeEventListener('pageshow', restoreDocument);
      window.removeEventListener('message', onInitResponse);
      if (onToolsResponse) window.removeEventListener('message', onToolsResponse);
    };
  }, [appendDisplay, appendHistory, applyConfig, insertIntoComposer, mcpNotify, mcpSend, postToParent, toolsForRequest, updateToolExecutionResult]);

  const selectAgent = useCallback((agentId: string) => {
    activeAgentIdRef.current = agentId;
    setActiveAgentId(agentId);
    // Drop the old agent's model so a send before rediscovery can't pair it with the new agent.
    activeModelRef.current = null;
    setActiveModel(null);
    setEffectiveModels([]);
  }, []);

  const handleAuthenticated = useCallback((credential: WidgetCredential) => {
    setCredentialSource(credential.source);
    userCredentialRef.current = credential;
    setUserCredential(credential);
  }, []);

  const signOut = useCallback(() => {
    const key = userCredentialRef.current?.key || '';
    if (key.startsWith('sess_')) {
      void fetch(`${apiOriginFor(configRef.current.endpoint)}/auth/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}` },
      }).catch(() => { /* best effort */ });
    }
    resetUserCredential(key);
  }, [resetUserCredential]);

  const renderTextContent = useCallback((text: string, ctx: { messageId: string; streaming: boolean }) => (
    <MarkdownContent text={text} cacheKey={ctx.messageId} streaming={ctx.streaming} />
  ), []);

  // Server-side transcription keeps the widget bundle small (no on-device Whisper download).
  const transcribe = useCallback(async (audio: Blob, signal: AbortSignal) => {
    const headers = new Headers(requestHeaders(requestConfig()));
    // Let fetch set the multipart boundary.
    headers.delete('content-type');
    const type = audio.type.split(';')[0] || 'audio/webm';
    const form = new FormData();
    form.append('file', new File([audio], `dictation.${type.split('/')[1] || 'webm'}`, { type }));
    form.append('model', 'whisper-1');
    const response = await fetch(`${apiOriginFor(configRef.current.endpoint)}/v1/audio/transcriptions`, {
      method: 'POST',
      headers,
      body: form,
      signal,
    });
    if (response.status === 503) throw new Error('Voice input is not available on this server.');
    if (!response.ok) throw new Error(`Transcription failed (${response.status})`);
    const payload = await response.json() as { text?: string };
    return payload.text ?? '';
  }, [requestConfig]);
  // The button's own caption is generic; explain cases a retry cannot fix.
  const onDictationError = useCallback((error: Error) => {
    const message = error.name === 'NotFoundError'
      ? 'No microphone was found. Connect one, or type your message instead.'
      : /not available/i.test(error.message) || error.name === 'NotSupportedError'
        ? 'Voice input is not available here. You can still type your message.'
        : null;
    if (message) setToast(message);
  }, []);
  const dictation = useMemo(
    () => ({ transcribe, onError: onDictationError, disabled: !widgetOpen }),
    [transcribe, onDictationError, widgetOpen],
  );

  const conversation = useMemo<SuperChatConversation>(() => {
    const assistantName = config.title || DEFAULT_CONFIG.title;
    const participants: Participant[] = [
      { id: USER_PARTICIPANT, kind: 'human', name: 'You' },
      { id: ASSISTANT_PARTICIPANT, kind: 'agent', name: assistantName, color: '#0f7495' },
      { id: SYSTEM_PARTICIPANT, kind: 'system', name: 'System' },
      ...agents.map((agent): Participant => ({
        id: `agent:${agent.id}`,
        kind: 'agent',
        name: agent.label,
        color: '#2563eb',
      })),
    ];
    const thread = displayMessages
      .filter((message) => (
        message.status === 'streaming'
        || message.content.length > 0
        || message.role === 'tool'
      ))
      .map((message) => {
        const agentId = typeof message.metadata?.agentId === 'string' ? message.metadata.agentId : null;
        const participantId = message.role === 'user'
          ? USER_PARTICIPANT
          : message.role === 'system'
            ? SYSTEM_PARTICIPANT
            : agentId && agents.some((agent) => agent.id === agentId) ? `agent:${agentId}` : ASSISTANT_PARTICIPANT;
        return {
          id: message.id,
          participantId,
          content: applyThinkingMode(message.content, thinkingMode, message.status),
          time: message.timestamp,
          status: message.status,
        };
      });
    return { id: `ozwell-widget-${conversationEpoch}`, title: assistantName, participants, thread };
  }, [agents, config.title, conversationEpoch, displayMessages, thinkingMode]);

  if (!initialConfigReady) return null;

  if (needsAuthentication) {
    return (
      <AuthGate
        apiOrigin={apiOriginFor(config.endpoint)}
        autoFocus={config.autoFocus}
        onAuthenticated={handleAuthenticated}
      />
    );
  }

  return (
    <div className="ozwell-session-layout">
    {(credentialSource === 'session' || credentialSource === 'user-key') && (
      <div className="ozwell-auth-bar">
        <span className="ozwell-account-status">
          {credentialSource === 'session' ? 'Signed in' : 'Personal key'}
        </span>
        <button type="button" className="ozwell-account-action" onClick={signOut}>
          {credentialSource === 'session' ? 'Sign out' : 'Forget key'}
        </button>
      </div>
    )}
    {toast && (
      <div className="ozwell-warning" role="status">
        <span>{toast}</span>
        <button type="button" aria-label="Dismiss warning" onClick={() => setToast(null)}>×</button>
      </div>
    )}
    {queuedMessage !== null && (
      <div className="ozwell-queued" role="group" aria-label="Queued message">
        <textarea
          className="ozwell-queued-text"
          aria-label="Edit queued message"
          rows={2}
          value={queuedMessage}
          onChange={(event) => setQueuedMessage(event.target.value)}
        />
        {queuedIsDraftRef.current && !sending && (
          <button type="button" disabled={!queuedMessage.trim()} onClick={() => { const text = queuedMessage; queuedIsDraftRef.current = false; setQueuedMessage(null); void sendMessage(text); }}>
            Send
          </button>
        )}
        <button type="button" onClick={() => { queuedIsDraftRef.current = false; setQueuedMessage(null); }}>
          Cancel
        </button>
      </div>
    )}
    <SuperChat
      conversation={conversation}
      currentParticipantId={USER_PARTICIPANT}
      showHeader={false}
      allowAttachments={false}
      placeholder={config.placeholder || DEFAULT_CONFIG.placeholder}
      renderTextContent={renderTextContent}
      onMessageSent={(message) => { void sendMessage(message); }}
      dictation={dictation}
      composerSelectorsEndSlot={(config.thinkingEnabled ?? DEFAULT_CONFIG.thinkingEnabled) ? (
        <div className="ozwell-thinking-control">
          <span aria-hidden="true">Thinking: {THINKING_LABELS[thinkingMode]}</span>
          <svg aria-hidden="true" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m18 15-6-6-6 6" /></svg>
          {/* Invisible native select covers the whole control so any click opens it. */}
          <select
            aria-label="Show thinking"
            value={thinkingMode}
            onChange={(event) => {
              const mode = Number(event.target.value) as ThinkingMode;
              setThinkingMode(mode);
              setConfig((current) => ({ ...current, thinkingDefaultMode: mode }));
            }}
          >
            {THINKING_OPTIONS.map((mode) => (
              <option key={mode} value={mode}>{THINKING_LABELS[mode]}</option>
            ))}
          </select>
        </div>
      ) : undefined}
      agents={agents.map((agent) => ({ id: agent.id, label: agent.label }))}
      selectedAgent={activeAgentId}
      onAgentChange={selectAgent}
      modelSelectorProps={effectiveModels.length > 1 || (activeAgentId && !activeModel && effectiveModels.length === 1) ? {
        models: effectiveModels,
        value: activeModel,
        onChange: setActiveModel,
        providerFilter,
        onProviderFilterChange: setProviderFilter,
        placeholder: 'Agent default',
        variant: 'ghost',
      } : undefined}
    />
    </div>
  );
}
