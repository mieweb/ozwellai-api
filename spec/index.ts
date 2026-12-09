import { z } from 'zod';

// Multimodal content parts (OpenAI-compatible).
// A message's `content` may be a plain string, or an array of typed parts
// to support vision (image) inputs alongside text.
export const TextContentPartSchema = z.object({
  type: z.literal('text'),
  text: z.string(),
});

export const ImageContentPartSchema = z.object({
  type: z.literal('image_url'),
  image_url: z.object({
    url: z.string(),
    detail: z.enum(['auto', 'low', 'high']).optional(),
  }),
});

export const FileContentPartSchema = z.object({
  type: z.literal('file'),
  file: z.object({
    file_data: z.string(),
    filename: z.string().optional(),
  }),
});

export const ContentPartSchema = z.union([TextContentPartSchema, ImageContentPartSchema, FileContentPartSchema]);

// Message content: a string, or an array of content parts (text + images + files).
export const MessageContentSchema = z.union([z.string(), z.array(ContentPartSchema)]);

// Common schemas
export const MessageSchema = z.object({
  role: z.enum(['system', 'user', 'assistant', 'function', 'tool']),
  content: MessageContentSchema.nullable(),
  name: z.string().optional(),
  function_call: z.object({
    name: z.string(),
    arguments: z.string(),
  }).optional(),
  tool_calls: z.array(z.object({
    id: z.string(),
    type: z.literal('function'),
    function: z.object({
      name: z.string(),
      arguments: z.string(),
    }),
  })).optional(),
  tool_call_id: z.string().optional(),
});

export const ModelSchema = z.object({
  id: z.string(),
  object: z.literal('model'),
  created: z.number(),
  owned_by: z.string(),
  // Ozwell extensions: agents with MCP servers only offer tool-capable models.
  supports_tool_calls: z.boolean().optional(),
  recommended_for_mcp: z.boolean().optional(),
});

export const ErrorSchema = z.object({
  error: z.object({
    message: z.string(),
    type: z.string(),
    param: z.string().nullable(),
    code: z.string().nullable(),
  }),
});

// Response format for chat completions (OpenAI-compatible).
// `json_schema` lets callers request structured output validated against a
// JSON Schema — used by ozwell-workspace to replace OpenAI's zodTextFormat().
export const ResponseFormatSchema = z.union([
  z.object({ type: z.literal('text') }),
  z.object({ type: z.literal('json_object') }),
  z.object({
    type: z.literal('json_schema'),
    json_schema: z.object({
      name: z.string(),
      strict: z.boolean().optional(),
      schema: z.record(z.unknown()),
    }),
  }),
]);

// Chat completions schemas
export const ChatCompletionRequestSchema = z.object({
  model: z.string(),
  messages: z.array(MessageSchema),
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  n: z.number().min(1).max(128).optional(),
  stream: z.boolean().optional(),
  stop: z.union([z.string(), z.array(z.string())]).optional(),
  max_tokens: z.number().min(1).optional(),
  presence_penalty: z.number().min(-2).max(2).optional(),
  frequency_penalty: z.number().min(-2).max(2).optional(),
  logit_bias: z.record(z.string(), z.number()).optional(),
  response_format: ResponseFormatSchema.optional(),
  user: z.string().optional(),
  // Ozwell extensions for agent-key calls: restrict or disable server-side (MCP) tools.
  allowed_remote_tools: z.array(z.string()).optional(),
  remote_tools: z.enum(['auto', 'none']).optional(),
});

export const ChatCompletionChoiceSchema = z.object({
  index: z.number(),
  message: MessageSchema,
  finish_reason: z.enum(['stop', 'length', 'function_call', 'tool_calls', 'content_filter']).nullable(),
});

export const ChatCompletionResponseSchema = z.object({
  id: z.string(),
  object: z.literal('chat.completion'),
  created: z.number(),
  model: z.string(),
  choices: z.array(ChatCompletionChoiceSchema),
  usage: z.object({
    prompt_tokens: z.number(),
    completion_tokens: z.number(),
    total_tokens: z.number(),
  }),
});

// Responses endpoint schemas (new primitive)
export const ResponseRequestSchema = z.object({
  model: z.string(),
  input: z.string(),
  stream: z.boolean().optional(),
  max_tokens: z.number().min(1).optional(),
  temperature: z.number().min(0).max(2).optional(),
});

export const ResponseSchema = z.object({
  id: z.string(),
  object: z.literal('response'),
  created: z.number(),
  model: z.string(),
  output: z.string(),
  usage: z.object({
    input_tokens: z.number(),
    output_tokens: z.number(),
    total_tokens: z.number(),
  }),
});

// Embeddings schemas
export const EmbeddingRequestSchema = z.object({
  model: z.string(),
  input: z.union([z.string(), z.array(z.string())]),
  encoding_format: z.enum(['float', 'base64']).optional(),
  dimensions: z.number().optional(),
  user: z.string().optional(),
});

export const EmbeddingSchema = z.object({
  object: z.literal('embedding'),
  embedding: z.array(z.number()),
  index: z.number(),
});

export const EmbeddingResponseSchema = z.object({
  object: z.literal('list'),
  data: z.array(EmbeddingSchema),
  model: z.string(),
  usage: z.object({
    prompt_tokens: z.number(),
    total_tokens: z.number(),
  }),
});

// Files schemas
export const FileObjectSchema = z.object({
  id: z.string(),
  object: z.literal('file'),
  bytes: z.number(),
  created_at: z.number(),
  filename: z.string(),
  purpose: z.string(),
});

export const FileListResponseSchema = z.object({
  object: z.literal('list'),
  data: z.array(FileObjectSchema),
});

// Models list schema
export const ModelsListResponseSchema = z.object({
  object: z.literal('list'),
  data: z.array(ModelSchema),
});

// Streaming schemas
export const ChatCompletionChunkSchema = z.object({
  id: z.string(),
  object: z.literal('chat.completion.chunk'),
  created: z.number(),
  model: z.string(),
  choices: z.array(z.object({
    index: z.number(),
    delta: z.object({
      role: z.string().optional(),
      content: z.string().optional(),
      function_call: z.object({
        name: z.string().optional(),
        arguments: z.string().optional(),
      }).optional(),
      tool_calls: z.array(z.object({
        index: z.number(),
        id: z.string().optional(),
        type: z.literal('function').optional(),
        function: z.object({
          name: z.string().optional(),
          arguments: z.string().optional(),
        }).optional(),
      })).optional(),
    }),
    finish_reason: z.enum(['stop', 'length', 'function_call', 'tool_calls', 'content_filter']).nullable(),
  })),
});

export type TextContentPart = z.infer<typeof TextContentPartSchema>;
export type ImageContentPart = z.infer<typeof ImageContentPartSchema>;
export type FileContentPart = z.infer<typeof FileContentPartSchema>;
export type ContentPart = z.infer<typeof ContentPartSchema>;
export type MessageContent = z.infer<typeof MessageContentSchema>;
export type Message = z.infer<typeof MessageSchema>;
export type Model = z.infer<typeof ModelSchema>;
export type ChatCompletionRequest = z.infer<typeof ChatCompletionRequestSchema>;
export type ChatCompletionResponse = z.infer<typeof ChatCompletionResponseSchema>;

export type ResponseRequest = z.infer<typeof ResponseRequestSchema>;
export type Response = z.infer<typeof ResponseSchema>;
export type EmbeddingRequest = z.infer<typeof EmbeddingRequestSchema>;
export type EmbeddingResponse = z.infer<typeof EmbeddingResponseSchema>;
export type FileObject = z.infer<typeof FileObjectSchema>;
export type FileListResponse = z.infer<typeof FileListResponseSchema>;
export type ModelsListResponse = z.infer<typeof ModelsListResponseSchema>;
export type ChatCompletionChunk = z.infer<typeof ChatCompletionChunkSchema>;

// Audio transcription schemas
export const AudioTranscriptionRequestSchema = z.object({
  file: z.any().describe('Audio file (mp3, mp4, mpeg, mpga, m4a, wav, webm)'),
  model: z.string(),
  response_format: z.enum(['json', 'text', 'srt', 'verbose_json', 'vtt']).optional(),
  language: z.string().optional(),
  temperature: z.number().min(0).max(1).optional(),
  timestamp_granularities: z.array(z.enum(['word', 'segment'])).optional(),
});

export const TranscriptionWordSchema = z.object({
  word: z.string(),
  start: z.number(),
  end: z.number(),
});

export const TranscriptionSegmentSchema = z.object({
  id: z.number(),
  seek: z.number().optional(),
  start: z.number(),
  end: z.number(),
  text: z.string(),
  tokens: z.array(z.number()).optional(),
  temperature: z.number().optional(),
  avg_logprob: z.number().optional(),
  compression_ratio: z.number().optional(),
  no_speech_prob: z.number().optional(),
});

export const AudioTranscriptionResponseSchema = z.object({
  task: z.literal('transcribe'),
  language: z.string(),
  duration: z.number(),
  text: z.string(),
  words: z.array(TranscriptionWordSchema).optional(),
  segments: z.array(TranscriptionSegmentSchema).optional(),
});

export type AudioTranscriptionRequest = z.infer<typeof AudioTranscriptionRequestSchema>;
export type AudioTranscriptionResponse = z.infer<typeof AudioTranscriptionResponseSchema>;

// Token quotas (Agent Controls, manager admin)
export const QuotaPeriodSchema = z.enum(['hourly', 'daily', 'monthly']);

const TokenLimitSchema = z.number().int().positive().nullable().optional();

export const QuotaPolicyRequestSchema = z.object({
  status: z.enum(['active', 'disabled']).optional(),
  hourly_token_limit: TokenLimitSchema,
  daily_token_limit: TokenLimitSchema,
  monthly_token_limit: TokenLimitSchema,
});

export const QuotaWindowStatusSchema = z.object({
  period: QuotaPeriodSchema,
  limit: z.number().int().positive(),
  used_tokens: z.number().int().nonnegative(),
  remaining_tokens: z.number().int().nonnegative(),
  requested_tokens: z.number().int().nonnegative(),
  window_start: z.string(),
  window_end: z.string(),
  allowed: z.boolean(),
});

export const QuotaStatusSchema = z.object({
  scope_type: z.enum(['user', 'agent']),
  scope_id: z.string(),
  status: z.enum(['active', 'disabled']),
  hourly_token_limit: z.number().int().positive().nullable(),
  daily_token_limit: z.number().int().positive().nullable(),
  monthly_token_limit: z.number().int().positive().nullable(),
  /** Monthly-window fields kept for backward compatibility. */
  used_tokens: z.number().int().nonnegative(),
  remaining_tokens: z.number().int().nonnegative().nullable(),
  requested_tokens: z.number().int().nonnegative(),
  window_start: z.string(),
  window_end: z.string(),
  /** One entry per enabled period; empty when the policy is disabled. */
  windows: z.array(QuotaWindowStatusSchema),
  allowed: z.boolean(),
});

export type QuotaPeriod = z.infer<typeof QuotaPeriodSchema>;
export type QuotaPolicyRequest = z.infer<typeof QuotaPolicyRequestSchema>;
export type QuotaWindowStatus = z.infer<typeof QuotaWindowStatusSchema>;
export type QuotaStatus = z.infer<typeof QuotaStatusSchema>;

// Agents (remote agent catalog)
export const AgentOwnerSchema = z.object({
  type: z.literal('parent_key'),
  id: z.string(),
});

export const AgentSummarySchema = z.object({
  id: z.string(),
  key_hint: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  skills: z.array(z.string()),
  enabled: z.boolean(),
  archived: z.boolean(),
  // Bumped on every change; send as If-Match on PUT and X-Ozwell-Agent-Revision on chat.
  revision: z.number().int().min(1),
  owner: AgentOwnerSchema,
  created_by: z.string().nullable(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
});

export const AgentUpdateRequestSchema = z.object({
  yaml: z.string().optional(),
  enabled: z.boolean().optional(),
  archived: z.boolean().optional(),
  secrets: z.record(z.string(), z.string().nullable()).optional(),
});

// Chat completion runs
export const RunStatusSchema = z.enum(['running', 'cancelling', 'completed', 'failed', 'cancelled']);

export const RunSchema = z.object({
  id: z.string(),
  object: z.literal('run'),
  status: RunStatusSchema,
  agent_id: z.string().nullable(),
  agent_revision: z.number().int().nullable(),
  status_code: z.number().int().nullable(),
  usage: z.object({
    prompt_tokens: z.number().int(),
    completion_tokens: z.number().int(),
    total_tokens: z.number().int(),
  }),
  output: z.string().nullable(),
  remote_outcome_unknown: z.boolean(),
  created_at: z.number().int(),
  finished_at: z.number().int().nullable(),
});

export const RunCancelResponseSchema = z.object({
  id: z.string(),
  status: z.enum(['cancelled', 'cancelling', 'already_finished', 'unknown']),
  // True when a cancelled remote tool call may still have taken effect.
  remote_outcome_unknown: z.boolean().optional(),
});

// Stable SSE `error` event payload
export const StreamErrorEventSchema = z.object({
  code: z.string(),
  message: z.string(),
  usage: z.object({
    prompt_tokens: z.number().int().optional(),
    completion_tokens: z.number().int().optional(),
    total_tokens: z.number().int().optional(),
  }).optional(),
});

export type AgentSummary = z.infer<typeof AgentSummarySchema>;
export type AgentUpdateRequest = z.infer<typeof AgentUpdateRequestSchema>;
export type Run = z.infer<typeof RunSchema>;
export type RunCancelResponse = z.infer<typeof RunCancelResponseSchema>;
export type StreamErrorEvent = z.infer<typeof StreamErrorEventSchema>;
