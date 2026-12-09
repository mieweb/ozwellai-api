import { FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify';
import { createError, generateId, getKeyHint, isValidApiKey, extractToken, isAgentKey, AGENT_KEY_PREFIX, formatAgentKeyHint, envFallbackModel, isLLMBackendConfigured, isOllamaAvailable } from '../util';
import * as yaml from 'yaml';
import { agentStore, selectionAllows, findProviderModel, modelRecordMatches, modelCapabilities, yamlHasMcpServers, Agent, ManagerIdentity, ManagerUser, QuotaPolicyInput, QuotaScopeType } from '../storage/agents';
import { getCachedModelsList, getModelsList } from './models';
import { assertNoLiteralCredentials, discoverMcpTools, McpConfigError, McpError, parseMcpServer, parseMcpServers, referencedSecrets, SECRET_NAME_RE } from '../mcp/remote';

// Extend FastifyRequest to include auth data
declare module 'fastify' {
    interface FastifyRequest {
        apiKey?: {
            id: string;
            name: string;
        };
        managerUser?: ManagerUser;
    }
}

/**
 * API Key authentication preHandler
 * Validates parent keys (ozw_ prefix) via plaintext lookup.
 */
async function apiKeyAuth(
    request: FastifyRequest,
    reply: FastifyReply
): Promise<void> {
    const authorization = request.headers.authorization;
    if (!authorization || !/^bearer\s+/i.test(authorization)) {
        reply.code(401).send(createError('Authorization header must use Bearer scheme', 'authentication_error', null, 'missing_api_key'));
        return;
    }

    const token = extractToken(authorization);

    if (!token) {
        reply.code(401).send(createError('Missing API key', 'authentication_error', null, 'missing_api_key'));
        return;
    }

    if (!isValidApiKey(token)) {
        reply.code(401).send(createError('Invalid API key format', 'authentication_error', null, 'invalid_api_key'));
        return;
    }

    const apiKey = agentStore.lookupApiKey(token);

    if (!apiKey) {
        reply.code(401).send(createError('Invalid API key', 'authentication_error', null, 'invalid_api_key'));
        return;
    }

    request.apiKey = apiKey;
}

function trustedForwardAuthHeadersEnabled(): boolean {
    return process.env.TRUST_FORWARD_AUTH_HEADERS === 'true';
}

function readHeader(request: FastifyRequest, name: string): string | undefined {
    const value = request.headers[name];
    if (Array.isArray(value)) return value[0];
    return value;
}

// Header names are env-configurable so a future SSO/proxy change is a config
// change, not a code change (per MIE infra guidance). Defaults match the
// current authentik / oauth2-proxy scheme.
function readForwardedIdentity(request: FastifyRequest): ManagerIdentity | null {
    const externalUserId = readHeader(request, process.env.MANAGER_USER_HEADER || 'x-user');
    const email = readHeader(request, process.env.MANAGER_EMAIL_HEADER || 'x-email');
    // Email is the primary identity key (stable across IdP/header changes), so
    // it is required. Both the old and new proxy schemes forward it.
    if (!email) return null;
    return {
        external_user_id: externalUserId || email,
        username: readHeader(request, process.env.MANAGER_USERNAME_HEADER || 'x-preferred-username'),
        first_name: readHeader(request, process.env.MANAGER_FIRSTNAME_HEADER || 'x-user-first-name'),
        last_name: readHeader(request, process.env.MANAGER_LASTNAME_HEADER || 'x-user-last-name'),
        email,
        groups: readHeader(request, process.env.MANAGER_GROUPS_HEADER || 'x-groups'),
    };
}

async function managerHeaderAuth(
    request: FastifyRequest,
    reply: FastifyReply
): Promise<void> {
    if (!trustedForwardAuthHeadersEnabled()) {
        reply.code(401).send(createError('Trusted forwarded auth headers are disabled', 'authentication_error', null, 'trusted_headers_disabled'));
        return;
    }

    const identity = readForwardedIdentity(request);
    if (!identity) {
        reply.code(401).send(createError('Missing trusted forwarded identity', 'authentication_error', null, 'missing_trusted_identity'));
        return;
    }

    const { user, parentKey } = agentStore.ensureManagerUserProvisioned(identity);
    request.managerUser = user;
    request.apiKey = parentKey;
}

async function requireManagerAdmin(
    request: FastifyRequest,
    reply: FastifyReply
): Promise<void> {
    await managerHeaderAuth(request, reply);
    if ((reply as FastifyReply & { sent?: boolean }).sent) return;
    if (!request.managerUser?.is_admin) {
        reply.code(403).send(createError('Admin access required', 'authentication_error', null, 'admin_required'));
    }
}

// Generate agent key
function generateAgentKey(): string {
    return `${AGENT_KEY_PREFIX}${generateId('key')}`;
}

function formatParentKeyHint(key: string): string {
    return `ozw_...${getKeyHint(key)}`;
}

/** Normalize tools: plain strings become { name } objects */
function normalizeTools(tools: unknown): { name: string; [k: string]: unknown }[] {
    if (!Array.isArray(tools)) return [];
    return tools.map(t => typeof t === 'string' ? { name: t } : t as { name: string });
}

/** Extract YAML string from request body (string or {yaml} wrapper). Returns null if empty. */
function extractYamlInput(body: string | { yaml?: string }): string | null {
    const raw = typeof body === 'string' ? body : body?.yaml;
    if (typeof raw !== 'string' || !raw.trim()) return null;
    return raw;
}

/** Read optional enabled/archived flags from a JSON body. Returns an error message on bad types. */
function extractAgentState(body: unknown): { state: { enabled?: boolean; archived?: boolean }; error: null } | { state: null; error: string } {
    if (!body || typeof body !== 'object') return { state: {}, error: null };
    const state: { enabled?: boolean; archived?: boolean } = {};
    for (const field of ['enabled', 'archived'] as const) {
        const value = (body as Record<string, unknown>)[field];
        if (value === undefined) continue;
        if (typeof value !== 'boolean') return { state: null, error: `'${field}' must be a boolean` };
        state[field] = value;
    }
    return { state, error: null };
}

/** Parse an If-Match header into a revision number. undefined = no precondition, null = unparseable. */
export function parseIfMatchRevision(header: string | string[] | undefined): number | null | undefined {
    const raw = Array.isArray(header) ? header[0] : header;
    if (raw === undefined || raw.trim() === '' || raw.trim() === '*') return undefined;
    const value = raw.trim().replace(/^W\//, '').replace(/^"|"$/g, '');
    return /^\d+$/.test(value) ? Number(value) : null;
}

function agentDescription(parsed: ParsedAgentFields): string | null {
    return typeof parsed.description === 'string' ? parsed.description : null;
}

/** Tenant identity: each parent key is its own catalog, so agents never mix across keys. */
function agentOwner(agent: Agent) {
    return { type: 'parent_key' as const, id: agent.parent_key };
}

function agentSkills(parsed: ParsedAgentFields): string[] {
    return Array.isArray(parsed.skills) ? parsed.skills.filter((s): s is string => typeof s === 'string') : [];
}

const MAX_SECRET_LENGTH = 8192;

/**
 * Validate the optional `secrets` map sent alongside the YAML. Values are
 * write-only; a null value deletes the secret. Returns an error message on failure.
 */
function extractSecrets(body: unknown, secretsFromRaw?: unknown): { secrets: Record<string, string | null>; error: null } | { secrets: null; error: string } {
    const raw = secretsFromRaw ?? (body && typeof body === 'object' ? (body as { secrets?: unknown }).secrets : undefined);
    if (raw === undefined || raw === null) return { secrets: {}, error: null };
    if (typeof raw !== 'object' || Array.isArray(raw)) return { secrets: null, error: "'secrets' must be an object of NAME: value" };
    const out: Record<string, string | null> = {};
    for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
        if (!SECRET_NAME_RE.test(name)) return { secrets: null, error: `Invalid secret name '${name}'` };
        if (value !== null && (typeof value !== 'string' || !value || value.length > MAX_SECRET_LENGTH)) {
            return { secrets: null, error: `Secret '${name}' must be a non-empty string or null` };
        }
        out[name] = value as string | null;
    }
    return { secrets: out, error: null };
}

/** Every ${{ secrets.NAME }} the YAML references must be set after applying this request. */
function missingSecrets(parsed: ParsedAgentFields, existing: string[], incoming: Record<string, string | null>): string[] {
    const available = new Set(existing);
    for (const [name, value] of Object.entries(incoming)) {
        if (value === null) available.delete(name);
        else available.add(name);
    }
    return referencedSecrets(parseMcpServers(parsed.mcp_servers)).filter(name => !available.has(name));
}

interface ParsedAgentFields {
    name?: string;
    instructions?: string;
    model?: string;
    temperature?: number;
    tools?: unknown;
    behavior?: Record<string, unknown>;
    [k: string]: unknown;
}

type AdminMetricRow = {
    request_count?: number;
    error_count?: number;
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    last_used_at?: string | null;
};

type AdminParentKeyRow = AdminMetricRow & {
    id: string;
    name: string;
    key_hint: string | null;
    user_id: string | null;
    external_user_id?: string | null;
    username?: string | null;
    email?: string | null;
    status?: string | null;
    source?: string | null;
    revoked_at?: string | null;
    revoked_reason?: string | null;
    replaced_by_key_id?: string | null;
    created_at?: string | null;
    agent_count?: number;
};

type AdminAgentRow = AdminMetricRow & {
    id: string;
    agent_key: string;
    parent_key: string;
    yaml: string;
    created_at: number;
    parent_key_name?: string | null;
    parent_key_hint?: string | null;
    user_id?: string | null;
    external_user_id?: string | null;
    username?: string | null;
    email?: string | null;
};

type AdminUserRow = AdminMetricRow & {
    id: string;
    is_admin: number | boolean;
};

type ProviderModelSelectionBody = {
    provider?: unknown;
    model?: unknown;
};

type QuotaBody = {
    hourly_token_limit?: unknown;
    daily_token_limit?: unknown;
    monthly_token_limit?: unknown;
    status?: unknown;
};

const QUOTA_LIMIT_FIELDS = ['hourly_token_limit', 'daily_token_limit', 'monthly_token_limit'] as const;

const QUOTA_BODY_SCHEMA = {
    type: 'object',
    properties: {
        hourly_token_limit: { type: ['number', 'null'] },
        daily_token_limit: { type: ['number', 'null'] },
        monthly_token_limit: { type: ['number', 'null'] },
        status: { type: 'string', enum: ['active', 'disabled'] },
    },
};

function normalizeQuotaBody(body: QuotaBody | undefined): { policy: QuotaPolicyInput } | { error: string; param: string } {
    const status = body?.status === 'disabled' ? 'disabled' : 'active';
    const limits = {} as Record<typeof QUOTA_LIMIT_FIELDS[number], number | null>;
    for (const field of QUOTA_LIMIT_FIELDS) {
        const value = body?.[field];
        if (value === undefined || value === null) {
            limits[field] = null;
        } else if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
            limits[field] = value;
        } else if (status === 'disabled') {
            limits[field] = null;
        } else {
            return { error: `'${field}' must be a positive integer or null`, param: field };
        }
    }
    if (status === 'active' && QUOTA_LIMIT_FIELDS.every(field => limits[field] === null)) {
        return { error: 'An active quota needs at least one of hourly_token_limit, daily_token_limit or monthly_token_limit', param: 'monthly_token_limit' };
    }
    return { policy: { ...limits, status } };
}

// Shared by the server-wide and per-parent-key restriction endpoints, which take the same body.
const RESTRICTION_BODY_SCHEMA = {
    type: 'object',
    properties: {
        allowed_models: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    provider: { type: 'string' },
                    model: { type: 'string' },
                },
                required: ['provider'],
            },
        },
    },
} as const;

function normalizeRestrictionBody(body: { allowed_models?: ProviderModelSelectionBody[] } | undefined) {
    return (body?.allowed_models || [])
        .filter(item => item && typeof item.provider === 'string')
        .map(item => ({
            provider: item.provider as string,
            // Empty means "the whole provider", the same as omitting it — matching
            // normalizeProviderModelSelections, which every stored selection already passes through.
            model: typeof item.model === 'string' ? (item.model.trim() || null) : null,
        }));
}

function normalizeDefaultModel(value: unknown) {
    if (!value || typeof value !== 'object') return null;
    const record = value as Record<string, unknown>;
    if (typeof record.provider !== 'string' || typeof record.model !== 'string') return null;
    return { provider: record.provider, model: record.model };
}

/** Parse YAML into a loose object. Throws on invalid YAML. */
function parseAgentYaml(yamlInput: string): ParsedAgentFields {
    const parsed = yaml.parse(yamlInput);
    if (!parsed || typeof parsed !== 'object') {
        throw new Error('YAML must parse to an object');
    }
    return parsed as ParsedAgentFields;
}

/**
 * Parse YAML and enforce required fields. On failure, set reply.code and
 * return an error payload. On success, return the parsed fields.
 */
function parseAndValidate(
    yamlInput: string,
    reply: FastifyReply
): { parsed: ParsedAgentFields; error: null } | { parsed: null; error: ReturnType<typeof createError> } {
    let parsed: ParsedAgentFields;
    try {
        parsed = parseAgentYaml(yamlInput);
    } catch {
        reply.code(400);
        return { parsed: null, error: createError('Invalid YAML format', 'invalid_request_error') };
    }
    if (!parsed.name || typeof parsed.name !== 'string' || !parsed.name.trim()) {
        reply.code(400);
        return { parsed: null, error: createError("'name' is required", 'invalid_request_error') };
    }
    if (!parsed.instructions || typeof parsed.instructions !== 'string' || !parsed.instructions.trim()) {
        reply.code(400);
        return { parsed: null, error: createError("'instructions' is required", 'invalid_request_error') };
    }
    if (parsed.description !== undefined && parsed.description !== null && typeof parsed.description !== 'string') {
        reply.code(400);
        return { parsed: null, error: createError("'description' must be a string", 'invalid_request_error', 'description') };
    }
    if (parsed.skills !== undefined && parsed.skills !== null
        && (!Array.isArray(parsed.skills) || !parsed.skills.every(s => typeof s === 'string'))) {
        reply.code(400);
        return { parsed: null, error: createError("'skills' must be an array of strings", 'invalid_request_error', 'skills') };
    }
    try {
        assertNoLiteralCredentials(parseMcpServers(parsed.mcp_servers));
    } catch (err) {
        if (!(err instanceof McpConfigError)) throw err;
        reply.code(400);
        return { parsed: null, error: createError(err.message, 'invalid_request_error', 'mcp_servers') };
    }
    return { parsed, error: null };
}

// Checks the policy the agent will actually run with: the DB policy when one exists, else the YAML's.
function mcpPolicyError(agentId: string, yamlInput: string) {
    if (!yamlHasMcpServers(yamlInput)) return null;
    const policy = agentStore.getAgentModelPolicy(agentId, yamlInput);
    if (policy.default_model && !modelCapabilities(policy.default_model).supports_tool_calls) {
        return mcpModelError(policy.default_model, policy.source === 'db' ? 'default_model' : 'model');
    }
    const restricted = policy.allowed_models.find(item => item.model && !modelCapabilities(item.model).supports_tool_calls);
    return restricted?.model
        ? mcpModelError(restricted.model, policy.source === 'db' ? 'allowed_models' : 'allowedModels')
        : null;
}

function mcpModelError(model: string, param: string) {
    return createError(
        `${model} does not reliably support tool calls, so it cannot be used by an agent with MCP servers connected. Choose a tool-capable model.`,
        'invalid_request_error',
        param,
        'model_not_tool_capable',
    );
}

/**
 * Build a JSON-friendly view of an agent row (parses YAML for convenience fields).
 * Throws on malformed stored YAML — callers wrap in try/catch returning 500.
 * Should not happen in practice: writes validate via parseAndValidate before insert.
 */
function toAgentView(agent: Agent) {
    const parsed = parseAgentYaml(agent.yaml);
    const policy = agentStore.getAgentModelPolicy(agent.id, agent.yaml);
    const defaultModel = policy.default_provider && policy.default_model
        ? { provider: policy.default_provider, model: policy.default_model }
        : null;
    return {
        agent_id: agent.id,
        key_hint: formatAgentKeyHint(agent.agent_key),
        created_at: agent.created_at,
        updated_at: agent.updated_at,
        created_by: agent.created_by,
        owner: agentOwner(agent),
        revision: agent.revision,
        enabled: agent.enabled,
        archived: agent.archived,
        yaml: agent.yaml,
        name: parsed.name,
        description: agentDescription(parsed),
        skills: agentSkills(parsed),
        instructions: parsed.instructions,
        provider: policy.default_provider,
        model: policy.default_model ?? parsed.model,
        default_model: defaultModel,
        model_policy_updated_at: policy.updated_at,
        model_policy_source: policy.source,
        temperature: parsed.temperature,
        tools: parsed.tools,
        behavior: parsed.behavior,
        mcp_servers: parsed.mcp_servers,
        secret_names: agentStore.listAgentSecretNames(agent.id),
        metrics: agentStore.getAgentMetrics(agent.id),
    };
}

function toMetrics(row: AdminMetricRow) {
    return {
        request_count: row.request_count ?? 0,
        error_count: row.error_count ?? 0,
        prompt_tokens: row.prompt_tokens ?? 0,
        completion_tokens: row.completion_tokens ?? 0,
        total_tokens: row.total_tokens ?? 0,
        last_used_at: row.last_used_at ?? null,
    };
}

function metricDifference(totalRows: Array<{ metrics: ReturnType<typeof toMetrics> }>, attributedRows: Array<{ metrics: ReturnType<typeof toMetrics> }>) {
    const sum = (rows: Array<{ metrics: ReturnType<typeof toMetrics> }>) => rows.reduce((total, row) => ({
        request_count: total.request_count + row.metrics.request_count,
        error_count: total.error_count + row.metrics.error_count,
        prompt_tokens: total.prompt_tokens + row.metrics.prompt_tokens,
        completion_tokens: total.completion_tokens + row.metrics.completion_tokens,
        total_tokens: total.total_tokens + row.metrics.total_tokens,
    }), { request_count: 0, error_count: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
    const total = sum(totalRows);
    const attributed = sum(attributedRows);
    return {
        request_count: Math.max(total.request_count - attributed.request_count, 0),
        error_count: Math.max(total.error_count - attributed.error_count, 0),
        prompt_tokens: Math.max(total.prompt_tokens - attributed.prompt_tokens, 0),
        completion_tokens: Math.max(total.completion_tokens - attributed.completion_tokens, 0),
        total_tokens: Math.max(total.total_tokens - attributed.total_tokens, 0),
        last_used_at: null,
    };
}

function toAdminAgentView(agent: AdminAgentRow) {
    let parsed: ParsedAgentFields = {};
    try {
        parsed = parseAgentYaml(agent.yaml);
    } catch {
        parsed = {};
    }
    const policy = agentStore.getAgentModelPolicy(agent.id, agent.yaml);
    const defaultModel = policy.default_provider && policy.default_model
        ? { provider: policy.default_provider, model: policy.default_model }
        : null;
    return {
        id: agent.id,
        key_hint: formatAgentKeyHint(agent.agent_key),
        parent_key_id: agent.parent_key,
        parent_key_name: agent.parent_key_name ?? null,
        parent_key_hint: agent.parent_key_hint ? `ozw_...${agent.parent_key_hint}` : null,
        user_id: agent.user_id ?? null,
        external_user_id: agent.external_user_id ?? null,
        username: agent.username ?? null,
        email: agent.email ?? null,
        name: parsed.name ?? null,
        provider: policy.default_provider,
        model: policy.default_model ?? parsed.model ?? null,
        default_model: defaultModel,
        model_policy_updated_at: policy.updated_at,
        model_policy_source: policy.source,
        created_at: agent.created_at,
        metrics: toMetrics(agent),
    };
}

function toAdminParentKeyView(key: AdminParentKeyRow) {
    return {
        id: key.id,
        name: key.name,
        key_hint: key.key_hint ? `ozw_...${key.key_hint}` : null,
        user_id: key.user_id ?? null,
        external_user_id: key.external_user_id ?? null,
        username: key.username ?? null,
        email: key.email ?? null,
        status: key.status ?? 'active',
        source: key.source ?? null,
        revoked_at: key.revoked_at ?? null,
        revoked_reason: key.revoked_reason ?? null,
        replaced_by_key_id: key.replaced_by_key_id ?? null,
        created_at: key.created_at,
        agent_count: key.agent_count ?? 0,
        metrics: toMetrics(key),
    };
}

function toAdminUserView(user: AdminUserRow, parentKeys: AdminParentKeyRow[]) {
    const formattedParentKeys = parentKeys
        .filter(key => key.user_id === user.id)
        .map(toAdminParentKeyView);
    const currentParentKey = formattedParentKeys.find(key => key.status === 'active' && !key.revoked_at) ?? null;
    return {
        ...user,
        is_admin: Boolean(user.is_admin),
        current_parent_key: currentParentKey,
        metrics: {
            request_count: user.request_count ?? 0,
            total_tokens: user.total_tokens ?? 0,
            last_used_at: user.last_used_at ?? null,
        },
    };
}

async function getManagerMe(request: FastifyRequest, reply: FastifyReply) {
    if (!trustedForwardAuthHeadersEnabled()) {
        reply.code(401);
        return createError('Trusted forwarded auth headers are disabled', 'authentication_error', null, 'trusted_headers_disabled');
    }

    const identity = readForwardedIdentity(request);
    if (!identity) {
        reply.code(401);
        return createError('Missing trusted forwarded identity', 'authentication_error', null, 'missing_trusted_identity');
    }

    const { user, parentKey } = agentStore.ensureManagerUserProvisioned(identity);

    reply.header('Cache-Control', 'no-store');
    return {
        identity: {
            id: user.id,
            external_user_id: user.external_user_id,
            username: user.username,
            first_name: user.first_name,
            last_name: user.last_name,
            email: user.email,
        },
        status: user.status,
        is_admin: user.is_admin,
        has_parent_key: true,
        parent_key_id: parentKey.id,
        parent_key_hint: formatParentKeyHint(parentKey.key),
        provisioned: true,
    };
}

const agentsRoute: FastifyPluginAsync = async (fastify) => {
    // Accept raw YAML bodies (application/yaml, text/yaml)
    fastify.addContentTypeParser(['application/yaml', 'text/yaml'], { parseAs: 'string' }, (_req, body, done) => {
        done(null, body);
    });

    const authHeaders = {
        type: 'object',
        properties: { authorization: { type: 'string' } },
        required: ['authorization']
    };

    const agentIdParam = {
        type: 'object',
        properties: { agent_id: { type: 'string' } },
        required: ['agent_id']
    };

    type AgentParams = { agent_id: string };
    type AgentBody = string | { yaml?: string; enabled?: boolean; archived?: boolean };

    async function listAgentsForCurrentKey(request: FastifyRequest, reply: FastifyReply) {
        const parentKey = request.apiKey!.id;

        try {
            const agents = agentStore.listByParent(parentKey);
            return {
                object: 'list',
                data: agents.map(a => {
                    const view = toAgentView(a);
                    return {
                        id: view.agent_id,
                        key_hint: view.key_hint,
                        name: view.name,
                        description: view.description,
                        skills: view.skills,
                        enabled: view.enabled,
                        archived: view.archived,
                        revision: view.revision,
                        owner: view.owner,
                        created_by: view.created_by,
                        provider: view.provider,
                        model: view.model,
                        default_model: view.default_model,
                        model_policy_updated_at: view.model_policy_updated_at,
                        model_policy_source: view.model_policy_source,
                        tools: view.tools,
                        behavior: view.behavior,
                        mcp_servers: view.mcp_servers,
                        created_at: view.created_at,
                        updated_at: view.updated_at,
                        metrics: view.metrics,
                    };
                }),
            };
        } catch (error) {
            request.log.error({ err: error }, 'Failed to list agents');
            reply.code(500);
            return createError('Failed to list agents', 'server_error');
        }
    }

    async function createAgentForCurrentKey(request: FastifyRequest<{ Body: AgentBody }>, reply: FastifyReply) {
        const parentKey = request.apiKey!.id;

        try {
            const yamlInput = extractYamlInput(request.body);
            if (!yamlInput) {
                reply.code(400);
                return createError("'yaml' field is required", 'invalid_request_error');
            }

            const validation = parseAndValidate(yamlInput, reply);
            if (validation.error) return validation.error;
            const agentId = generateId('agent');
            const policyError = mcpPolicyError(agentId, yamlInput);
            if (policyError) {
                reply.code(400);
                return policyError;
            }

            const secretsInput = extractSecrets(request.body);
            if (secretsInput.error !== null) {
                reply.code(400);
                return createError(secretsInput.error, 'invalid_request_error', 'secrets');
            }
            const missing = missingSecrets(validation.parsed, [], secretsInput.secrets);
            if (missing.length) {
                reply.code(400);
                return createError(`Missing secrets referenced by mcp_servers: ${missing.join(', ')}`, 'invalid_request_error', 'secrets', 'missing_secrets');
            }

            const agent = agentStore.createAgent({
                id: agentId,
                agent_key: generateAgentKey(),
                parent_key: parentKey,
                yaml: yamlInput,
                created_by: request.managerUser?.id ?? parentKey,
            });
            agentStore.setAgentSecrets(agent.id, secretsInput.secrets);

            reply.code(201);
            reply.header('Cache-Control', 'no-store');
            reply.header('ETag', `"${agent.revision}"`);
            return {
                agent_id: agent.id,
                agent_key: agent.agent_key,
                key_hint: formatAgentKeyHint(agent.agent_key),
                created_at: agent.created_at,
                revision: agent.revision,
            };
        } catch (error) {
            request.log.error({ err: error }, 'Agent registration failed');
            reply.code(500);
            return createError('Agent registration failed', 'server_error');
        }
    }

    async function getAgentForCurrentKey(request: FastifyRequest<{ Params: AgentParams }>, reply: FastifyReply) {
        const parentKey = request.apiKey!.id;
        const { agent_id } = request.params;

        try {
            const agent = agentStore.getOwned(agent_id, parentKey);
            if (!agent) {
                reply.code(404);
                return createError('Agent not found', 'invalid_request_error');
            }
            reply.header('ETag', `"${agent.revision}"`);
            return toAgentView(agent);
        } catch (error) {
            request.log.error({ err: error, agentId: agent_id }, 'Failed to retrieve agent');
            reply.code(500);
            return createError('Failed to retrieve agent', 'server_error');
        }
    }

    async function updateAgentForCurrentKey(request: FastifyRequest<{ Params: AgentParams; Body: AgentBody }>, reply: FastifyReply) {
        const parentKey = request.apiKey!.id;
        const { agent_id } = request.params;

        try {
            const expectedRevision = parseIfMatchRevision(request.headers['if-match']);
            if (expectedRevision === null) {
                reply.code(412);
                return createError('If-Match must be a quoted agent revision, e.g. "3"', 'invalid_request_error', 'If-Match', 'revision_mismatch');
            }

            const stateInput = extractAgentState(request.body);
            if (stateInput.error !== null) {
                reply.code(400);
                return createError(stateInput.error, 'invalid_request_error');
            }

            const yamlInput = extractYamlInput(request.body);
            const hasStateChange = Object.keys(stateInput.state).length > 0;
            if (!yamlInput && !hasStateChange) {
                reply.code(400);
                return createError("'yaml' field is required", 'invalid_request_error');
            }

            let parsedYaml: ParsedAgentFields | null = null;
            if (yamlInput) {
                const validation = parseAndValidate(yamlInput, reply);
                if (validation.error) return validation.error;
                parsedYaml = validation.parsed;
            }

            const secretsInput = extractSecrets(request.body);
            if (secretsInput.error !== null) {
                reply.code(400);
                return createError(secretsInput.error, 'invalid_request_error', 'secrets');
            }
            const existing = agentStore.getOwned(agent_id, parentKey);
            if (!existing) {
                reply.code(404);
                return createError('Agent not found', 'invalid_request_error');
            }
            const policyError = yamlInput ? mcpPolicyError(agent_id, yamlInput) : null;
            if (policyError) {
                reply.code(400);
                return policyError;
            }
            const missing = missingSecrets(parsedYaml ?? parseAgentYaml(existing.yaml), agentStore.listAgentSecretNames(agent_id), secretsInput.secrets);
            if (missing.length) {
                reply.code(400);
                return createError(`Missing secrets referenced by mcp_servers: ${missing.join(', ')}`, 'invalid_request_error', 'secrets', 'missing_secrets');
            }

            const updated = agentStore.updateAgent(
                agent_id,
                parentKey,
                { yaml: yamlInput ?? undefined, ...stateInput.state },
                expectedRevision,
            );
            if (updated === 'conflict') {
                const current = agentStore.getOwned(agent_id, parentKey);
                reply.code(412);
                if (current) reply.header('ETag', `"${current.revision}"`);
                return createError(
                    `Agent revision ${expectedRevision} is not current (current: ${current?.revision ?? 'unknown'})`,
                    'invalid_request_error',
                    'If-Match',
                    'revision_mismatch',
                );
            }
            if (!updated) {
                reply.code(404);
                return createError('Agent not found', 'invalid_request_error');
            }
            agentStore.setAgentSecrets(agent_id, secretsInput.secrets);

            reply.header('ETag', `"${updated.revision}"`);
            return { ...toAgentView(updated), updated: true };
        } catch (error) {
            request.log.error({ err: error, agentId: agent_id }, 'Agent update failed');
            reply.code(500);
            return createError('Agent update failed', 'server_error');
        }
    }

    async function revealAgentKeyForCurrentKey(request: FastifyRequest<{ Params: AgentParams }>, reply: FastifyReply) {
        const parentKey = request.apiKey!.id;
        const { agent_id } = request.params;

        const agent = agentStore.getOwned(agent_id, parentKey);
        if (!agent) {
            reply.code(404);
            return createError('Agent not found', 'invalid_request_error');
        }

        reply.header('Cache-Control', 'no-store');
        request.log.info({ agentId: agent_id, parentKeyId: parentKey }, 'Agent key revealed');
        return {
            agent_id: agent.id,
            agent_key: agent.agent_key,
            key_hint: formatAgentKeyHint(agent.agent_key),
        };
    }

    async function rotateAgentKeyForCurrentKey(request: FastifyRequest<{ Params: AgentParams }>, reply: FastifyReply) {
        const parentKey = request.apiKey!.id;
        const { agent_id } = request.params;

        const newKey = generateAgentKey();
        const updated = agentStore.rotateKey(agent_id, parentKey, newKey);
        if (!updated) {
            reply.code(404);
            return createError('Agent not found', 'invalid_request_error');
        }

        reply.header('Cache-Control', 'no-store');
        request.log.info({ agentId: agent_id, parentKeyId: parentKey }, 'Agent key rotated');
        return {
            agent_id: updated.id,
            agent_key: newKey,
            key_hint: formatAgentKeyHint(newKey),
            rotated_at: Math.floor(Date.now() / 1000),
        };
    }

    async function deleteAgentForCurrentKey(request: FastifyRequest<{ Params: AgentParams }>, reply: FastifyReply) {
        const parentKey = request.apiKey!.id;
        const { agent_id } = request.params;

        try {
            const deleted = agentStore.deleteAgent(agent_id, parentKey);
            if (!deleted) {
                reply.code(404);
                return createError('Agent not found', 'invalid_request_error');
            }

            reply.code(200);
            return { id: agent_id, deleted: true };
        } catch (error) {
            request.log.error({ err: error, agentId: agent_id }, 'Agent deletion failed');
            reply.code(500);
            return createError('Agent deletion failed', 'server_error');
        }
    }

    // GET /v1/manager/me — trusted manager-console identity bridge.
    fastify.get('/v1/manager/me', {
        schema: { tags: ['Manager Auth'], summary: 'Get manager-console authenticated user status' },
    }, getManagerMe);

    // GET /v1/manager/models — model list through manager-console auth.
    fastify.get('/v1/manager/models', {
        schema: { tags: ['Manager Auth'], summary: 'List models for manager-console authenticated UI' },
        preHandler: managerHeaderAuth,
    }, async () => {
        return getModelsList();
    });

    // Basic admin console endpoints. Admin status comes from Ozwell DB, not x-groups.
    fastify.get('/v1/manager/admin/summary', {
        schema: { tags: ['Manager Admin'], summary: 'Get admin console summary metrics' },
        preHandler: requireManagerAdmin,
    }, async () => {
        return agentStore.getAdminSummary();
    });

    fastify.get('/v1/manager/admin/users', {
        schema: { tags: ['Manager Admin'], summary: 'List manager users' },
        preHandler: requireManagerAdmin,
    }, async () => {
        const users = agentStore.listAdminUsers() as AdminUserRow[];
        const parentKeys = agentStore.listAdminParentKeys() as AdminParentKeyRow[];
        return {
            object: 'list',
            data: users.map(user => toAdminUserView(user, parentKeys)),
        };
    });

    fastify.get<{ Params: { user_id: string } }>('/v1/manager/admin/users/:user_id', {
        schema: {
            tags: ['Manager Admin'],
            summary: 'Get manager user detail',
            params: {
                type: 'object',
                properties: { user_id: { type: 'string' } },
                required: ['user_id'],
            },
        },
        preHandler: requireManagerAdmin,
    }, async (request, reply) => {
        const detail = agentStore.getAdminUserDetail(request.params.user_id);
        if (!detail) {
            reply.code(404);
            return createError('User not found', 'invalid_request_error', 'user_id', 'not_found');
        }
        const parentKeys = (detail.parent_keys as AdminParentKeyRow[]).map(toAdminParentKeyView);
        const agents = (detail.agents as unknown as AdminAgentRow[]).map(toAdminAgentView);
        return {
            user: {
                ...(detail.user as Record<string, unknown>),
                is_admin: Boolean((detail.user as { is_admin?: number }).is_admin),
            },
            parent_keys: parentKeys,
            agents,
            unattributed_usage: metricDifference(parentKeys, agents),
        };
    });

    function quotaTargetExists(scopeType: QuotaScopeType, scopeId: string): boolean {
        return scopeType === 'user'
            ? Boolean(agentStore.getManagerUserById(scopeId))
            : Boolean(agentStore.getById(scopeId));
    }

    async function getQuota(scopeType: QuotaScopeType, scopeId: string, reply: FastifyReply) {
        if (!quotaTargetExists(scopeType, scopeId)) {
            reply.code(404);
            return createError(`${scopeType === 'user' ? 'User' : 'Agent'} not found`, 'invalid_request_error', 'scope_id', 'not_found');
        }
        return agentStore.getQuotaStatus(scopeType, scopeId);
    }

    async function putQuota(scopeType: QuotaScopeType, scopeId: string, body: QuotaBody | undefined, reply: FastifyReply) {
        if (!quotaTargetExists(scopeType, scopeId)) {
            reply.code(404);
            return createError(`${scopeType === 'user' ? 'User' : 'Agent'} not found`, 'invalid_request_error', 'scope_id', 'not_found');
        }
        const normalized = normalizeQuotaBody(body);
        if ('error' in normalized) {
            reply.code(400);
            return createError(normalized.error, 'invalid_request_error', normalized.param, 'invalid_quota');
        }
        return agentStore.upsertQuotaPolicy(scopeType, scopeId, normalized.policy);
    }

    fastify.get<{ Params: { user_id: string } }>('/v1/manager/admin/quotas/users/:user_id', {
        schema: {
            tags: ['Manager Admin'],
            summary: 'Get user token quota status',
            params: {
                type: 'object',
                properties: { user_id: { type: 'string' } },
                required: ['user_id'],
            },
        },
        preHandler: requireManagerAdmin,
    }, async (request, reply) => getQuota('user', request.params.user_id, reply));

    fastify.put<{ Params: { user_id: string }; Body: QuotaBody }>('/v1/manager/admin/quotas/users/:user_id', {
        schema: {
            tags: ['Manager Admin'],
            summary: 'Set user token quota (hourly, daily, monthly)',
            params: {
                type: 'object',
                properties: { user_id: { type: 'string' } },
                required: ['user_id'],
            },
            body: QUOTA_BODY_SCHEMA,
        },
        preHandler: requireManagerAdmin,
    }, async (request, reply) => putQuota('user', request.params.user_id, request.body, reply));

    fastify.get<{ Params: { agent_id: string } }>('/v1/manager/admin/quotas/agents/:agent_id', {
        schema: {
            tags: ['Manager Admin'],
            summary: 'Get agent token quota status',
            params: {
                type: 'object',
                properties: { agent_id: { type: 'string' } },
                required: ['agent_id'],
            },
        },
        preHandler: requireManagerAdmin,
    }, async (request, reply) => getQuota('agent', request.params.agent_id, reply));

    fastify.put<{ Params: { agent_id: string }; Body: QuotaBody }>('/v1/manager/admin/quotas/agents/:agent_id', {
        schema: {
            tags: ['Manager Admin'],
            summary: 'Set agent token quota (hourly, daily, monthly)',
            params: {
                type: 'object',
                properties: { agent_id: { type: 'string' } },
                required: ['agent_id'],
            },
            body: QUOTA_BODY_SCHEMA,
        },
        preHandler: requireManagerAdmin,
    }, async (request, reply) => putQuota('agent', request.params.agent_id, request.body, reply));

    fastify.post<{ Params: { user_id: string } }>('/v1/manager/admin/users/:user_id/promote', {
        schema: {
            tags: ['Manager Admin'],
            summary: 'Promote user to manager admin',
            params: {
                type: 'object',
                properties: { user_id: { type: 'string' } },
                required: ['user_id'],
            },
        },
        preHandler: requireManagerAdmin,
    }, async (request, reply) => {
        const user = agentStore.promoteManagerUser(request.params.user_id);
        if (!user) {
            reply.code(404);
            return createError('User not found', 'invalid_request_error', 'user_id', 'not_found');
        }
        return user;
    });

    fastify.post<{ Params: { user_id: string } }>('/v1/manager/admin/users/:user_id/demote', {
        schema: {
            tags: ['Manager Admin'],
            summary: 'Demote manager admin user',
            params: {
                type: 'object',
                properties: { user_id: { type: 'string' } },
                required: ['user_id'],
            },
        },
        preHandler: requireManagerAdmin,
    }, async (request, reply) => {
        try {
            const user = agentStore.demoteManagerUser(request.managerUser!.id, request.params.user_id);
            if (!user) {
                reply.code(404);
                return createError('User not found', 'invalid_request_error', 'user_id', 'not_found');
            }
            return user;
        } catch (error) {
            const code = error instanceof Error ? error.message : 'demote_failed';
            reply.code(code === 'cannot_remove_last_admin' ? 409 : 400);
            return createError('User cannot be demoted', 'invalid_request_error', 'user_id', code);
        }
    });

    fastify.post<{ Params: { key_id: string }; Body: { reason?: string } }>('/v1/manager/admin/parent-keys/:key_id/revoke', {
        schema: {
            tags: ['Manager Admin'],
            summary: 'Revoke a parent key',
            params: {
                type: 'object',
                properties: { key_id: { type: 'string' } },
                required: ['key_id'],
            },
            body: {
                type: 'object',
                properties: { reason: { type: 'string' } },
            },
        },
        preHandler: requireManagerAdmin,
    }, async (request, reply) => {
        const key = agentStore.revokeParentApiKey(request.params.key_id, request.body?.reason || 'admin_revoked');
        if (!key) {
            reply.code(404);
            return createError('Parent key not found', 'invalid_request_error', 'key_id', 'not_found');
        }
        return {
            id: key.id,
            status: key.status,
            revoked_at: key.revoked_at,
            revoked_reason: key.revoked_reason,
        };
    });

    fastify.post<{ Params: { agent_id: string }; Body: { destination_user_id?: string; reason?: string } }>('/v1/manager/admin/agents/:agent_id/transfer', {
        schema: {
            tags: ['Manager Admin'],
            summary: 'Transfer an agent to another manager user',
            params: {
                type: 'object',
                properties: { agent_id: { type: 'string' } },
                required: ['agent_id'],
            },
            body: {
                type: 'object',
                properties: {
                    destination_user_id: { type: 'string' },
                    reason: { type: 'string' },
                },
                required: ['destination_user_id'],
            },
        },
        preHandler: requireManagerAdmin,
    }, async (request, reply) => {
        const destinationUserId = request.body?.destination_user_id;
        if (!destinationUserId) {
            reply.code(400);
            return createError('Destination user is required', 'invalid_request_error', 'destination_user_id', 'destination_user_required');
        }
        try {
            const result = agentStore.transferAgentToUser(
                request.params.agent_id,
                destinationUserId,
                request.managerUser!.id,
                request.body?.reason,
            );
            fastify.log.info({
                agentId: result.agent_id,
                actorUserId: request.managerUser!.id,
                sourceParentKeyId: result.source_parent_key_id,
                destinationParentKeyId: result.destination_parent_key_id,
            }, 'agent ownership transferred');
            return result;
        } catch (error) {
            const code = error instanceof Error ? error.message : 'agent_transfer_failed';
            if (code === 'agent_not_found') {
                reply.code(404);
                return createError('Agent not found', 'invalid_request_error', 'agent_id', code);
            }
            if (code === 'destination_user_not_found') {
                reply.code(404);
                return createError('Destination user not found', 'invalid_request_error', 'destination_user_id', code);
            }
            if (code === 'destination_parent_key_not_found') {
                reply.code(409);
                return createError('Destination user has no active parent key', 'invalid_request_error', 'destination_user_id', code);
            }
            if (code === 'agent_already_owned_by_destination') {
                reply.code(400);
                return createError('Agent is already owned by destination user', 'invalid_request_error', 'destination_user_id', code);
            }
            request.log.error({ err: error }, 'Agent transfer failed');
            reply.code(500);
            return createError('Agent transfer failed', 'server_error');
        }
    });

    // Server-wide policy. Narrows every key and agent, so it sits outside the per-user endpoints
    // below. discovered_models is unfiltered: the admin picker needs it, since effective_models is
    // already narrowed by this same policy and could never offer an excluded model back.
    const serverPolicyResponse = () => ({
        allowed_models: agentStore.getServerModelRestrictions(),
        discovered_models: agentStore.listProviderModels(),
        effective_models: agentStore.listEffectiveProviderModels(null),
    });

    fastify.get('/v1/manager/admin/model-restrictions', {
        schema: {
            tags: ['Manager Admin'],
            summary: 'Get server-wide provider/model restrictions',
        },
        preHandler: requireManagerAdmin,
    }, async () => {
        getCachedModelsList();
        return serverPolicyResponse();
    });

    fastify.put<{ Body: { allowed_models?: ProviderModelSelectionBody[] } }>('/v1/manager/admin/model-restrictions', {
        schema: {
            tags: ['Manager Admin'],
            summary: 'Update server-wide provider/model restrictions',
            body: RESTRICTION_BODY_SCHEMA,
        },
        preHandler: requireManagerAdmin,
    }, async (request, reply) => {
        getCachedModelsList();
        const allowedModels = normalizeRestrictionBody(request.body);

        // The stored fallback has to stay usable. Without this, narrowing the allow-list past the
        // fallback silently 403s every request that names no model — the same contradiction the
        // default-model endpoint rejects, arriving from the other side.
        const currentDefault = agentStore.getServerDefaultModel();
        if (currentDefault && allowedModels.length) {
            const stillAllowed = selectionAllows(allowedModels, currentDefault.provider, currentDefault.model);
            if (!stillAllowed) {
                reply.code(400);
                return createError(
                    // Named with its provider: the stored default is a pair, and the same model id
                    // can sit under two providers.
                    `${currentDefault.model} on ${currentDefault.provider} is the default model — it answers every request that does not name one. Unapproving it would make those requests fail. Change the default model first, or keep it approved.`,
                    'invalid_request_error',
                    'allowed_models',
                    'default_model_not_allowed',
                );
            }
        }

        agentStore.setServerModelRestrictions(allowedModels);
        return serverPolicyResponse();
    });

    // Server-wide fallback model: the one used when a caller names none. Sibling of the allow-list
    // above rather than a field on it — that decides which models are allowed, this decides which
    // one is picked. effective_models is the list the admin picker should offer, so the fallback
    // cannot be set to something the allow-list on this same screen blocks.
    // environment_model is what the server falls back to with nothing stored. Reported so the admin
    // console can show the model actually in use instead of an empty control, which reads as "no
    // fallback at all" when there always is one.
    const serverDefaultModelResponse = async () => {
        const llmConfigured = isLLMBackendConfigured();
        return {
            default_model: agentStore.getServerDefaultModel(),
            environment_model: envFallbackModel(llmConfigured, llmConfigured ? false : await isOllamaAvailable()),
            effective_models: agentStore.listEffectiveProviderModels(null),
        };
    };

    fastify.get('/v1/manager/admin/default-model', {
        schema: {
            tags: ['Manager Admin'],
            summary: 'Get the server-wide fallback model',
        },
        preHandler: requireManagerAdmin,
    }, async () => {
        getCachedModelsList();
        return serverDefaultModelResponse();
    });

    fastify.put<{ Body: { provider?: string | null; model?: string | null } }>('/v1/manager/admin/default-model', {
        schema: {
            tags: ['Manager Admin'],
            summary: 'Set or clear the server-wide fallback model',
            body: {
                type: 'object',
                properties: {
                    provider: { type: ['string', 'null'] },
                    model: { type: ['string', 'null'] },
                },
            },
        },
        preHandler: requireManagerAdmin,
    }, async (request, reply) => {
        getCachedModelsList();
        const provider = typeof request.body?.provider === 'string' ? request.body.provider.trim() : '';
        const model = typeof request.body?.model === 'string' ? request.body.model.trim() : '';

        // Both empty clears the setting and drops the server back to its env chain.
        if (!provider && !model) {
            agentStore.setServerDefaultModel(null);
            return serverDefaultModelResponse();
        }
        if (!provider || !model) {
            reply.code(400);
            return createError(
                'Choose both a provider and a model, or clear both to go back to the model set in the server environment.',
                'invalid_request_error',
                'model',
                'invalid_default_model',
            );
        }

        // Checked against the registry whenever there is one, not just when an allow-list exists.
        // Accepting a model the server cannot serve makes this endpoint report success and then
        // 403 model_not_allowed on the next request that names no model — chat resolves the
        // fallback through the same effective list, so anything missing here fails there.
        // The empty-registry case is skipped deliberately: a fresh server has nothing to check
        // against, and seedFallbackModel() puts the stored pair into the registry itself.
        if (agentStore.hasProviderModelRegistry()) {
            const available = agentStore.listEffectiveProviderModels(null);
            const allowed = Boolean(findProviderModel(available, provider, model));
            if (!allowed) {
                // The check is on the pair, so a model that exists under a different provider fails
                // here too. Saying only "not available" would then be untrue and send an admin
                // looking for a model that is sitting in the list.
                const elsewhere = [...new Set(available.filter(item => modelRecordMatches(item, model)).map(item => item.provider))];
                reply.code(400);
                return createError(
                    elsewhere.length
                        ? `${model} is not available on ${provider}, so it cannot be the default model. It is available on ${elsewhere.join(' and ')} — choose it there instead.`
                        : `${model} is not available on this server, so it cannot be the default model. Choose one of the models listed as available, or approve it first if it is restricted.`,
                    'invalid_request_error',
                    'model',
                    'default_model_not_allowed',
                );
            }
        }

        agentStore.setServerDefaultModel({ provider, model });
        return serverDefaultModelResponse();
    });

    fastify.get<{ Params: { key_id: string } }>('/v1/manager/admin/parent-keys/:key_id/model-restrictions', {
        schema: {
            tags: ['Manager Admin'],
            summary: 'Get parent-key provider/model restrictions',
            params: {
                type: 'object',
                properties: { key_id: { type: 'string' } },
                required: ['key_id'],
            },
        },
        preHandler: requireManagerAdmin,
    }, async (request) => {
        getCachedModelsList();
        return {
            parent_key_id: request.params.key_id,
            allowed_models: agentStore.getParentKeyModelRestrictions(request.params.key_id),
            effective_models: agentStore.listEffectiveProviderModels(request.params.key_id),
        };
    });

    fastify.put<{ Params: { key_id: string }; Body: { allowed_models?: ProviderModelSelectionBody[] } }>('/v1/manager/admin/parent-keys/:key_id/model-restrictions', {
        schema: {
            tags: ['Manager Admin'],
            summary: 'Update parent-key provider/model restrictions',
            params: {
                type: 'object',
                properties: { key_id: { type: 'string' } },
                required: ['key_id'],
            },
            body: RESTRICTION_BODY_SCHEMA,
        },
        preHandler: requireManagerAdmin,
    }, async (request) => {
        getCachedModelsList();
        const allowedModels = agentStore.setParentKeyModelRestrictions(
            request.params.key_id,
            normalizeRestrictionBody(request.body),
        );
        return {
            parent_key_id: request.params.key_id,
            allowed_models: allowedModels,
            effective_models: agentStore.listEffectiveProviderModels(request.params.key_id),
        };
    });

    // POST /v1/manager/parent-key/reveal — explicit reveal for the user's parent key.
    fastify.post('/v1/manager/parent-key/reveal', {
        schema: { tags: ['Manager Auth'], summary: 'Reveal active manager parent key' },
        preHandler: managerHeaderAuth,
    }, async (request, reply) => {
        const parentKey = agentStore.getActiveApiKeyForUser(request.managerUser!.id)!;
        reply.header('Cache-Control', 'no-store');
        return {
            parent_key_id: parentKey.id,
            parent_key: parentKey.key,
            parent_key_hint: formatParentKeyHint(parentKey.key),
        };
    });

    // POST /v1/manager/claim-key — claim an existing parent key and migrate temporary agents.
    fastify.post<{ Body: { parent_key?: string } }>('/v1/manager/claim-key', {
        schema: {
            tags: ['Manager Auth'],
            summary: 'Claim an existing parent key for the manager-console user',
            body: {
                type: 'object',
                properties: { parent_key: { type: 'string' } },
                required: ['parent_key'],
            },
        },
        preHandler: managerHeaderAuth,
    }, async (request, reply) => {
        const parentKey = request.body?.parent_key;
        if (!parentKey || !isValidApiKey(parentKey)) {
            reply.code(400);
            return createError('A valid parent key is required', 'invalid_request_error', 'parent_key', 'invalid_parent_key');
        }

        try {
            const result = agentStore.claimParentApiKey(request.managerUser!.id, parentKey);
            reply.header('Cache-Control', 'no-store');
            return {
                parent_key_id: result.parentKey.id,
                parent_key_hint: formatParentKeyHint(result.parentKey.key),
                migrated_agents: result.migratedAgents,
                revoked_parent_key_id: result.revokedParentKeyId,
            };
        } catch (error) {
            const code = error instanceof Error ? error.message : 'claim_failed';
            if (code === 'parent_key_already_claimed') {
                reply.code(409);
                return createError('Parent key is already claimed by another user', 'invalid_request_error', 'parent_key', code);
            }
            if (code === 'parent_key_not_found') {
                reply.code(404);
                return createError('Parent key not found', 'invalid_request_error', 'parent_key', code);
            }
            request.log.error({ err: error }, 'Parent key claim failed');
            reply.code(500);
            return createError('Parent key claim failed', 'server_error');
        }
    });

    fastify.get('/v1/manager/notifications', {
        schema: { tags: ['Manager Auth'], summary: 'List manager-console notifications' },
        preHandler: managerHeaderAuth,
    }, async (request) => {
        const notifications = agentStore.listNotificationsForUser(request.managerUser!.id);
        return {
            object: 'list',
            unread_count: notifications.filter(item => !item.read_at).length,
            data: notifications,
        };
    });

    fastify.post('/v1/manager/notifications/read-all', {
        schema: { tags: ['Manager Auth'], summary: 'Mark manager-console notifications read' },
        preHandler: managerHeaderAuth,
    }, async (request) => {
        return { updated: agentStore.markAllNotificationsRead(request.managerUser!.id) };
    });

    fastify.post<{ Params: { notification_id: string } }>('/v1/manager/notifications/:notification_id/read', {
        schema: {
            tags: ['Manager Auth'],
            summary: 'Mark one manager-console notification read',
            params: {
                type: 'object',
                properties: { notification_id: { type: 'string' } },
                required: ['notification_id'],
            },
        },
        preHandler: managerHeaderAuth,
    }, async (request, reply) => {
        const notification = agentStore.markNotificationRead(request.managerUser!.id, request.params.notification_id);
        if (!notification) {
            reply.code(404);
            return createError('Notification not found', 'invalid_request_error', 'notification_id', 'not_found');
        }
        return notification;
    });

    // GET /v1/keys/validate — lightweight auth check, accepts both ozw_ and agnt_key-
    fastify.get('/v1/keys/validate', {
        schema: {
            headers: authHeaders,
            tags: ['Keys'],
            summary: 'Validate an API key (parent or agent)',
            response: {
                200: {
                    type: 'object',
                    properties: { valid: { type: 'boolean' } },
                    required: ['valid']
                }
            }
        },
    }, async (request, reply) => {
        const authorization = request.headers.authorization;
        if (!authorization || !/^bearer\s+/i.test(authorization)) {
            reply.code(401);
            return createError('Authorization header must use Bearer scheme', 'authentication_error', null, 'missing_api_key');
        }

        const token = extractToken(authorization);
        if (!token || !agentStore.validateKey(token)) {
            reply.code(401);
            return createError('Invalid API key', 'authentication_error', null, 'invalid_api_key');
        }

        return { valid: true };
    });

    // POST /v1/agents (register agent)
    fastify.post<{ Body: string | { yaml: string } }>('/v1/agents', {
        schema: {
            headers: authHeaders,
            tags: ['Agents'],
            summary: 'Create a new agent',
            consumes: ['application/yaml', 'application/json'],
            body: {
                oneOf: [
                    { type: 'string', description: 'Raw YAML agent definition (application/yaml)' },
                    {
                        type: 'object',
                        description: 'JSON wrapper with yaml field (application/json)',
                        properties: {
                            yaml: { type: 'string', description: 'YAML agent definition string' },
                            secrets: {
                                type: 'object',
                                description: 'Write-only secret values referenced from YAML as ${{ secrets.NAME }}',
                                additionalProperties: { type: ['string', 'null'] },
                            },
                        },
                        required: ['yaml']
                    }
                ]
            }
        },
        preHandler: apiKeyAuth
    }, createAgentForCurrentKey);

    // GET /v1/agents/me — agent key self-lookup (used by embed loader to discover tools)
    fastify.get('/v1/agents/me', {
        schema: { tags: ['Agents'], summary: 'Get own agent config (agent key auth)' },
    }, async (request, reply) => {
        if (!isAgentKey(request.headers.authorization)) {
            reply.code(401);
            return createError('Requires an agent key (agnt_key-...)', 'authentication_error', null, 'invalid_api_key');
        }

        const agentKey = extractToken(request.headers.authorization);
        const agent = agentStore.getByKey(agentKey);
        if (!agent) {
            reply.code(404);
            return createError('Agent not found', 'invalid_request_error', null, 'not_found');
        }

        try {
            const parsed = parseAgentYaml(agent.yaml);
            const policy = agentStore.getAgentModelPolicy(agent.id, agent.yaml);
            return {
                id: agent.id,
                name: parsed.name,
                description: agentDescription(parsed),
                skills: agentSkills(parsed),
                enabled: agent.enabled,
                archived: agent.archived,
                revision: agent.revision,
                model: parsed.model,
                default_model: policy.default_provider && policy.default_model
                    ? { provider: policy.default_provider, model: policy.default_model }
                    : null,
                tools: normalizeTools(parsed.tools),
            };
        } catch (error) {
            request.log.error({ err: error, agentId: agent.id }, 'Failed to parse stored agent YAML');
            reply.code(500);
            return createError('Failed to parse agent', 'server_error');
        }
    });

    // GET /v1/agents (list agents)
    fastify.get('/v1/agents', {
        schema: { headers: authHeaders, tags: ['Agents'], summary: 'List all agents' },
        preHandler: apiKeyAuth
    }, listAgentsForCurrentKey);

    // GET /v1/manager/agents (list agents using trusted manager-console auth)
    fastify.get('/v1/manager/agents', {
        schema: { tags: ['Manager Agents'], summary: 'List manager-authenticated user agents' },
        preHandler: managerHeaderAuth,
    }, listAgentsForCurrentKey);

    // POST /v1/manager/agents (create agent using trusted manager-console auth)
    fastify.post<{ Body: string | { yaml: string } }>('/v1/manager/agents', {
        schema: {
            tags: ['Manager Agents'],
            summary: 'Create manager-authenticated user agent',
            consumes: ['application/yaml', 'application/json'],
        },
        preHandler: managerHeaderAuth,
    }, createAgentForCurrentKey);

    fastify.get<{ Params: { agent_id: string } }>('/v1/manager/agents/:agent_id/model-policy', {
        schema: { params: agentIdParam, tags: ['Manager Agents'], summary: 'Get agent provider/model policy' },
        preHandler: managerHeaderAuth,
    }, async (request, reply) => {
        const parentKey = request.apiKey!.id;
        const agent = agentStore.getOwned(request.params.agent_id, parentKey);
        if (!agent) {
            reply.code(404);
            return createError('Agent not found', 'invalid_request_error');
        }
        getCachedModelsList();
        const policy = agentStore.getAgentModelPolicy(agent.id, agent.yaml);
        return {
            agent_id: agent.id,
            default_model: policy.default_provider && policy.default_model
                ? { provider: policy.default_provider, model: policy.default_model }
                : null,
            allowed_models: policy.allowed_models,
            model_policy_updated_at: policy.updated_at,
            source: policy.source,
            effective_models: agentStore.listEffectiveProviderModelsForAgent(parentKey, agent.id, agent.yaml),
        };
    });

    fastify.put<{
        Params: { agent_id: string };
        Body: { default_model?: unknown; allowed_models?: ProviderModelSelectionBody[] };
    }>('/v1/manager/agents/:agent_id/model-policy', {
        schema: { params: agentIdParam, tags: ['Manager Agents'], summary: 'Update agent provider/model policy' },
        preHandler: managerHeaderAuth,
    }, async (request, reply) => {
        const parentKey = request.apiKey!.id;
        getCachedModelsList();
        const defaultModel = normalizeDefaultModel(request.body?.default_model);
        const allowedModels = normalizeRestrictionBody(request.body);
        // Narrowed inside the branch rather than checked alongside it, so the message can read
        // defaultModel without an assertion. selectionAllows is the same rule the effective-model
        // filter uses, so this check and that filter cannot disagree about whether a pair is allowed.
        if (defaultModel && allowedModels.length && !selectionAllows(allowedModels, defaultModel.provider, defaultModel.model)) {
            reply.code(400);
            return createError(
                `${defaultModel.model} on ${defaultModel.provider} is this agent's default model, so it has to stay on its list of allowed models. Add it back, or choose a default from the models you allowed.`,
                'invalid_request_error',
                'default_model',
                'default_model_not_allowed'
            );
        }
        const owned = agentStore.getOwned(request.params.agent_id, parentKey);
        if (!owned) {
            reply.code(404);
            return createError('Agent not found', 'invalid_request_error');
        }
        if (agentStore.agentHasMcpServers(owned.id, owned.yaml)) {
            const incompatible = [defaultModel?.model, ...allowedModels.map(item => item.model)]
                .find((model): model is string => Boolean(model) && !modelCapabilities(model as string).supports_tool_calls);
            if (incompatible) {
                reply.code(400);
                return mcpModelError(incompatible, incompatible === defaultModel?.model ? 'default_model' : 'allowed_models');
            }
        }
        const policy = agentStore.setAgentModelPolicy(
            request.params.agent_id,
            parentKey,
            defaultModel,
            allowedModels,
        );
        if (!policy) {
            reply.code(404);
            return createError('Agent not found', 'invalid_request_error');
        }
        return {
            agent_id: request.params.agent_id,
            default_model: policy.default_provider && policy.default_model
                ? { provider: policy.default_provider, model: policy.default_model }
                : null,
            allowed_models: policy.allowed_models,
            model_policy_updated_at: policy.updated_at,
            source: policy.source,
            effective_models: agentStore.listEffectiveProviderModelsForAgent(parentKey, request.params.agent_id),
        };
    });

    // GET /v1/manager/agents/:agent_id (get specific manager-authenticated user agent)
    fastify.get<{ Params: { agent_id: string } }>('/v1/manager/agents/:agent_id', {
        schema: { params: agentIdParam, tags: ['Manager Agents'], summary: 'Get manager-authenticated user agent details' },
        preHandler: managerHeaderAuth,
    }, getAgentForCurrentKey);

    // PUT /v1/manager/agents/:agent_id (update manager-authenticated user agent)
    fastify.put<{ Params: { agent_id: string }; Body: AgentBody }>('/v1/manager/agents/:agent_id', {
        schema: { params: agentIdParam, tags: ['Manager Agents'], summary: 'Update manager-authenticated user agent' },
        preHandler: managerHeaderAuth,
    }, updateAgentForCurrentKey);

    // POST /v1/manager/agents/:agent_id/reveal-key (return full agent_key)
    fastify.post<{ Params: { agent_id: string } }>('/v1/manager/agents/:agent_id/reveal-key', {
        schema: { params: agentIdParam, tags: ['Manager Agents'], summary: 'Reveal manager-authenticated user agent key' },
        preHandler: managerHeaderAuth,
    }, revealAgentKeyForCurrentKey);

    // POST /v1/manager/agents/:agent_id/rotate-key (generate new key)
    fastify.post<{ Params: { agent_id: string } }>('/v1/manager/agents/:agent_id/rotate-key', {
        schema: { params: agentIdParam, tags: ['Manager Agents'], summary: 'Rotate manager-authenticated user agent key' },
        preHandler: managerHeaderAuth,
    }, rotateAgentKeyForCurrentKey);

    // DELETE /v1/manager/agents/:agent_id (delete manager-authenticated user agent)
    fastify.delete<{ Params: { agent_id: string } }>('/v1/manager/agents/:agent_id', {
        schema: { params: agentIdParam, tags: ['Manager Agents'], summary: 'Delete manager-authenticated user agent' },
        preHandler: managerHeaderAuth,
    }, deleteAgentForCurrentKey);

    // GET /v1/agents/:agent_id (get specific agent)
    fastify.get<{ Params: { agent_id: string } }>('/v1/agents/:agent_id', {
        schema: { headers: authHeaders, params: agentIdParam, tags: ['Agents'], summary: 'Get agent details' },
        preHandler: apiKeyAuth,
    }, getAgentForCurrentKey);

    // PUT /v1/agents/:agent_id (update agent)
    fastify.put<{ Params: { agent_id: string }; Body: AgentBody }>('/v1/agents/:agent_id', {
        schema: {
            headers: authHeaders,
            params: agentIdParam,
            tags: ['Agents'],
            summary: 'Update an agent',
            description: 'Send If-Match: "<revision>" for optimistic concurrency; a stale revision returns 412 revision_mismatch. Every update bumps revision.',
            body: {
                oneOf: [
                    { type: 'string', description: 'Raw YAML agent definition (application/yaml)' },
                    {
                        type: 'object',
                        properties: {
                            yaml: { type: 'string', description: 'YAML agent definition string (optional when only enabled/archived change)' },
                            enabled: { type: 'boolean' },
                            archived: { type: 'boolean' },
                            secrets: { type: 'object', additionalProperties: { type: ['string', 'null'] } },
                        },
                    },
                ],
            },
        },
        preHandler: apiKeyAuth
    }, updateAgentForCurrentKey);

    // POST /v1/agents/:agent_id/reveal-key (return full agent_key — explicit user action)
    fastify.post<{ Params: { agent_id: string } }>('/v1/agents/:agent_id/reveal-key', {
        schema: { headers: authHeaders, params: agentIdParam, tags: ['Agents'], summary: 'Reveal full agent key (parent key auth required)' },
        preHandler: apiKeyAuth
    }, revealAgentKeyForCurrentKey);

    // POST /v1/agents/:agent_id/rotate-key (generate new key, invalidate old)
    fastify.post<{ Params: { agent_id: string } }>('/v1/agents/:agent_id/rotate-key', {
        schema: { headers: authHeaders, params: agentIdParam, tags: ['Agents'], summary: 'Rotate agent key (invalidates old key)' },
        preHandler: apiKeyAuth
    }, rotateAgentKeyForCurrentKey);

    // DELETE /v1/agents/:agent_id (delete agent)
    fastify.delete<{ Params: { agent_id: string } }>('/v1/agents/:agent_id', {
        schema: { headers: authHeaders, params: agentIdParam, tags: ['Agents'], summary: 'Delete an agent' },
        preHandler: apiKeyAuth
    }, deleteAgentForCurrentKey);

    type DiscoverBody = { server?: unknown; secrets?: unknown; agent_id?: string };

    // Lists a remote MCP server's tools so the editor can build the allowlist.
    // Credentials may come from `secrets` in the body, a literal in auth, or the stored
    // secrets of an agent this key owns (so editors needn't re-enter tokens).
    async function discoverMcpForCurrentKey(request: FastifyRequest<{ Body: DiscoverBody }>, reply: FastifyReply) {
        const parentKey = request.apiKey!.id;
        let server;
        try {
            server = parseMcpServer(request.body?.server, 'server');
        } catch (err) {
            if (!(err instanceof McpConfigError)) throw err;
            reply.code(400);
            return createError(err.message, 'invalid_request_error', 'server');
        }
        const secretsInput = extractSecrets(null, request.body?.secrets);
        if (secretsInput.error !== null) {
            reply.code(400);
            return createError(secretsInput.error, 'invalid_request_error', 'secrets');
        }
        let secrets: Record<string, string> = {};
        if (request.body?.agent_id) {
            if (!agentStore.getOwned(request.body.agent_id, parentKey)) {
                reply.code(404);
                return createError('Agent not found', 'invalid_request_error', 'agent_id');
            }
            secrets = agentStore.getAgentSecrets(request.body.agent_id);
        }
        for (const [name, value] of Object.entries(secretsInput.secrets)) {
            if (value === null) delete secrets[name];
            else secrets[name] = value;
        }

        try {
            const tools = await discoverMcpTools(server, secrets);
            reply.header('Cache-Control', 'no-store');
            return { object: 'list', server: server.name, data: tools };
        } catch (err) {
            if (!(err instanceof McpError)) throw err;
            request.log.warn({ server: server.name, reason: err.message }, 'MCP tool discovery failed');
            reply.code(502);
            return createError(err.message, 'mcp_error', 'server', 'mcp_discovery_failed');
        }
    }

    const discoverSchema = {
        type: 'object',
        properties: {
            server: { type: 'object', additionalProperties: true },
            secrets: { type: 'object', additionalProperties: { type: ['string', 'null'] } },
            agent_id: { type: 'string' },
        },
        required: ['server'],
    };

    // POST /v1/mcp/discover (parent key auth)
    fastify.post<{ Body: DiscoverBody }>('/v1/mcp/discover', {
        schema: { headers: authHeaders, body: discoverSchema, tags: ['MCP'], summary: "List a remote MCP server's tools" },
        preHandler: apiKeyAuth,
    }, discoverMcpForCurrentKey);

    // POST /v1/manager/mcp/discover (manager-console auth)
    fastify.post<{ Body: DiscoverBody }>('/v1/manager/mcp/discover', {
        schema: { body: discoverSchema, tags: ['Manager Agents'], summary: "List a remote MCP server's tools" },
        preHandler: managerHeaderAuth,
    }, discoverMcpForCurrentKey);
};

export default agentsRoute;
