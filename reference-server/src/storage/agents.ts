import Database from 'better-sqlite3';
import path from 'path';
import * as yaml from 'yaml';
import { generateId, getKeyHint, KEY_PREFIX } from '../util';

interface DbAgentRow {
    id: string;
    agent_key: string;
    parent_key: string;
    yaml: string;
    created_at: number;
    updated_at: number | null;
    created_by: string | null;
    revision: number | null;
    enabled: number | null;
    archived: number | null;
}

interface DbManagerUserRow {
    id: string;
    external_user_id: string;
    username: string | null;
    first_name: string | null;
    last_name: string | null;
    email: string | null;
    groups: string | null;
    status: string;
    is_admin: number;
    created_at: string;
    last_seen_at: string;
}

interface DbAgentWithParentRow extends DbAgentRow {
    api_key_id: string;
    api_key_name: string;
}

const DB_PATH = process.env.DB_PATH
    ?? path.join(process.cwd(), 'data', 'ozwell.db');

// Demo parent API key
export const DEMO_API_KEY = 'ozw_demo_localhost_key_for_testing';

// Fixed mock agent — deterministic responses for testing the API pipeline without an LLM.
export const MOCK_AGENT_ID = 'mock-agent';
export const MOCK_AGENT_KEY = 'agnt_key-mock-test';
export const MOCK_AGENT_YAML = `name: Mock Test Agent
type: mock
instructions: Deterministic mock agent for API testing. No LLM is called.
`;

// ── Database singleton ──────────────────────────────────────────────

let _db: Database.Database | null = null;

export function getDatabase(): Database.Database {
    if (!_db) _db = new Database(DB_PATH);
    return _db;
}

// ── Auth tables (api_keys) ──────────────────────────────────────────

function ensureColumn(db: Database.Database, table: string, column: string, definition: string): void {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (columns.some(c => c.name === column)) return;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

export function initializeAuthTables(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        key TEXT NOT NULL UNIQUE,
        key_hint TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_api_keys_key ON api_keys(key);

      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        external_user_id TEXT NOT NULL UNIQUE,
        username TEXT,
        first_name TEXT,
        last_name TEXT,
        email TEXT,
        groups TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        is_admin INTEGER NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')),
        last_seen_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_users_external_user_id ON users(external_user_id);
      CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);

      CREATE TABLE IF NOT EXISTS usage_events (
        id TEXT PRIMARY KEY,
        parent_key_id TEXT,
        agent_id TEXT,
        auth_type TEXT NOT NULL,
        route TEXT NOT NULL,
        provider TEXT,
        model TEXT,
        status_code INTEGER NOT NULL,
        prompt_tokens INTEGER,
        completion_tokens INTEGER,
        total_tokens INTEGER,
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_usage_events_parent_key_id ON usage_events(parent_key_id);
      CREATE INDEX IF NOT EXISTS idx_usage_events_agent_id ON usage_events(agent_id);
      CREATE INDEX IF NOT EXISTS idx_usage_events_created_at ON usage_events(created_at);
    `);
    ensureColumn(db, 'api_keys', 'user_id', 'TEXT');
    ensureColumn(db, 'api_keys', 'status', "TEXT DEFAULT 'active'");
    ensureColumn(db, 'api_keys', 'revoked_at', 'TEXT');
    ensureColumn(db, 'api_keys', 'source', 'TEXT');
    ensureColumn(db, 'api_keys', 'revoked_reason', 'TEXT');
    ensureColumn(db, 'api_keys', 'replaced_by_key_id', 'TEXT');
    ensureColumn(db, 'usage_events', 'provider', 'TEXT');
    ensureColumn(db, 'usage_events', 'run_id', 'TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS idx_api_keys_user_id ON api_keys(user_id)');
    console.log('[auth] Auth tables initialized');
}

export function seedDemoData(db: Database.Database): void {
    const demoKeyId = 'demo-key';
    const existing = db.prepare('SELECT id FROM api_keys WHERE id = ?').get(demoKeyId);
    if (existing) {
        console.log('[auth] Demo data already exists');
        return;
    }

    const now = new Date().toISOString();
    const keyHint = getKeyHint(DEMO_API_KEY);

    db.prepare(`
      INSERT INTO api_keys (id, name, key, key_hint, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(demoKeyId, 'Demo Key', DEMO_API_KEY, keyHint, now);

    console.log('[auth] Demo API key seeded');
}

/**
 * Seed the fixed mock agent. Idempotent — skips if already present.
 * Anyone can use MOCK_AGENT_KEY to exercise the chat pipeline without an LLM.
 */
export function seedMockAgent(): void {
    const existing = agentStore.getById(MOCK_AGENT_ID);
    if (existing) {
        if (existing.parent_key === DEMO_API_KEY) {
            getDatabase().prepare('UPDATE agents SET parent_key = ? WHERE id = ?').run('demo-key', MOCK_AGENT_ID);
        }
        return;
    }
    if (agentStore.getByKey(MOCK_AGENT_KEY)) return;
    agentStore.createAgent({
        id: MOCK_AGENT_ID,
        agent_key: MOCK_AGENT_KEY,
        parent_key: 'demo-key',
        yaml: MOCK_AGENT_YAML,
    });
    console.log('[mock] Mock agent seeded');
}

// ── Agent model ─────────────────────────────────────────────────────

/**
 * pageTools policy gates the postMessage_-prefixed tools an agent may call.
 * Stored inside the agent YAML blob; chat.ts reads it after parsing.
 */
export type PageToolsPolicy =
    | 'all'                           // allow all page tools (default)
    | { restricted: string[] }        // only these page tools
    | { blocked: string[] };          // all page tools except these

export interface Agent {
    id: string;
    agent_key: string;
    parent_key: string;
    yaml: string;
    created_at: number;
    updated_at: number;
    created_by: string | null;
    revision: number;
    enabled: boolean;
    archived: boolean;
}

export interface AgentStateUpdate {
    yaml?: string;
    enabled?: boolean;
    archived?: boolean;
}

function toAgent(row: DbAgentRow): Agent {
    return {
        id: row.id,
        agent_key: row.agent_key,
        parent_key: row.parent_key,
        yaml: row.yaml,
        created_at: row.created_at,
        updated_at: row.updated_at ?? row.created_at,
        created_by: row.created_by ?? null,
        revision: row.revision ?? 1,
        enabled: row.enabled === null || row.enabled === undefined ? true : Boolean(row.enabled),
        archived: Boolean(row.archived),
    };
}

export interface ManagerIdentity {
    external_user_id: string;
    username?: string;
    first_name?: string;
    last_name?: string;
    email?: string;
    groups?: string;
}

export interface ManagerUser {
    id: string;
    external_user_id: string;
    username: string | null;
    first_name: string | null;
    last_name: string | null;
    email: string | null;
    groups: string | null;
    status: string;
    is_admin: boolean;
    created_at: string;
    last_seen_at: string;
}

export interface ParentApiKey {
    id: string;
    name: string;
    key: string;
    key_hint: string;
    user_id: string | null;
    status: string;
    source: string | null;
    revoked_at: string | null;
    revoked_reason?: string | null;
    replaced_by_key_id?: string | null;
}

export interface ClaimParentKeyResult {
    parentKey: ParentApiKey;
    migratedAgents: number;
    revokedParentKeyId: string | null;
}

export interface TransferAgentOwnershipResult {
    agent_id: string;
    source_user_id: string | null;
    source_parent_key_id: string;
    destination_user_id: string;
    destination_parent_key_id: string;
    transferred_at: string;
}

export interface UsageEventInput {
    parent_key_id: string | null;
    agent_id: string | null;
    auth_type: 'parent' | 'agent';
    route: string;
    provider?: string | null;
    model: string | null;
    status_code: number;
    prompt_tokens?: number | null;
    completion_tokens?: number | null;
    total_tokens?: number | null;
    run_id?: string | null;
}

export type QuotaScopeType = 'user' | 'agent';
export type QuotaPeriod = 'hourly' | 'daily' | 'monthly';
export const QUOTA_PERIODS: QuotaPeriod[] = ['hourly', 'daily', 'monthly'];

export interface QuotaPolicyInput {
    hourly_token_limit: number | null;
    daily_token_limit: number | null;
    monthly_token_limit: number | null;
    status: 'active' | 'disabled';
}

export interface QuotaWindowStatus {
    period: QuotaPeriod;
    limit: number;
    used_tokens: number;
    remaining_tokens: number;
    requested_tokens: number;
    window_start: string;
    window_end: string;
    allowed: boolean;
}

export interface QuotaStatus {
    scope_type: QuotaScopeType;
    scope_id: string;
    status: 'active' | 'disabled';
    hourly_token_limit: number | null;
    daily_token_limit: number | null;
    monthly_token_limit: number | null;
    // Monthly-window fields, kept for clients written against the monthly-only API.
    used_tokens: number;
    remaining_tokens: number | null;
    requested_tokens: number;
    window_start: string;
    window_end: string;
    windows: QuotaWindowStatus[];
    allowed: boolean;
}

export interface QuotaNotification {
    scope_type: QuotaScopeType;
    scope_id: string;
    scope_name: string;
    owner_email: string | null;
    window: QuotaWindowStatus;
}

export interface ProviderModelRecord {
    id: string;
    provider: string;
    model: string;
    label: string;
    source: string;
    enabled: boolean;
    last_discovered_at: string | null;
    // Derived from the model name on read; never stored.
    supports_tool_calls?: boolean;
    recommended_for_mcp?: boolean;
}

export interface ProviderModelSelection {
    provider: string;
    model?: string | null;
}

// The server-wide fallback. Unlike a restriction selection, both halves are required — a provider
// with no model cannot answer "which model do we use when the caller named none?".
export interface ProviderModelDefault {
    provider: string;
    model: string;
}

export interface AgentModelPolicy {
    default_provider: string | null;
    default_model: string | null;
    updated_at: string | null;
    allowed_models: ProviderModelSelection[];
    source: 'db' | 'legacy_yaml' | 'none';
}

export interface ManagerNotification {
    id: string;
    user_id: string;
    type: string;
    message: string;
    metadata: Record<string, unknown> | null;
    read_at: string | null;
    created_at: string;
}

export interface AdminSummary {
    users_total: number;
    users_active: number;
    admins_total: number;
    parent_keys_total: number;
    parent_keys_active: number;
    parent_keys_revoked: number;
    agents_total: number;
    usage: {
        requests_total: number;
        errors_total: number;
        prompt_tokens: number;
        completion_tokens: number;
        total_tokens: number;
    };
}

function toManagerUser(row: DbManagerUserRow): ManagerUser {
    return {
        ...row,
        is_admin: Boolean(row.is_admin),
    };
}

function managerUserId(externalUserId: string): string {
    return `mgr_${externalUserId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
}

function adminExternalUserIds(): Set<string> {
    return new Set(
        (process.env.ADMIN_EXTERNAL_USER_IDS || '')
            .split(',')
            .map(value => value.trim())
            .filter(Boolean),
    );
}

function adminEmails(): Set<string> {
    return new Set(
        (process.env.ADMIN_EMAILS || '')
            .split(',')
            .map(value => value.trim().toLowerCase())
            .filter(Boolean),
    );
}

export class AgentStore {
    private db: Database.Database;
    private stmtInsert: Database.Statement;
    private stmtGetByKey: Database.Statement;
    private stmtGetById: Database.Statement;
    private stmtListByParent: Database.Statement;
    private stmtUpdate: Database.Statement;
    private stmtRotateKey: Database.Statement;
    private stmtDeleteOwned: Database.Statement;
    private stmtGetOwned: Database.Statement;
    private stmtUpsertProviderModel: Database.Statement;
    // Lazy-prepared: api_keys table is created after import by initializeAuthTables()
    private _stmtLookupApiKey: Database.Statement | null = null;
    private _stmtValidateKey: Database.Statement | null = null;
    private _stmtKeyIdentity: Database.Statement | null = null;

    constructor() {
        this.db = getDatabase();
        this.initTable();

        this.stmtInsert = this.db.prepare(`
          INSERT INTO agents (id, agent_key, parent_key, yaml, created_at, updated_at, created_by, revision, enabled, archived)
          VALUES (@id, @agent_key, @parent_key, @yaml, @created_at, @created_at, @created_by, 1, 1, 0)
        `);
        this.stmtGetByKey = this.db.prepare('SELECT * FROM agents WHERE agent_key = ?');
        this.stmtGetById = this.db.prepare('SELECT * FROM agents WHERE id = ?');
        this.stmtListByParent = this.db.prepare('SELECT * FROM agents WHERE parent_key = ?');
        this.stmtUpdate = this.db.prepare(`
          UPDATE agents SET yaml = @yaml, enabled = @enabled, archived = @archived,
            updated_at = @updated_at, revision = COALESCE(revision, 1) + 1
          WHERE id = @id AND parent_key = @parent_key AND COALESCE(revision, 1) = @expected_revision
        `);
        this.stmtRotateKey = this.db.prepare(`
          UPDATE agents SET agent_key = @new_key
          WHERE id = @id AND parent_key = @parent_key
        `);
        this.stmtDeleteOwned = this.db.prepare('DELETE FROM agents WHERE id = ? AND parent_key = ?');
        this.stmtGetOwned = this.db.prepare('SELECT * FROM agents WHERE id = ? AND parent_key = ?');
        this.stmtUpsertProviderModel = this.db.prepare(`
          INSERT INTO provider_models (provider, model, id, label, source, enabled, last_discovered_at, created_at)
          VALUES (@provider, @model, @id, @label, @source, @enabled, @last_discovered_at, @created_at)
          ON CONFLICT(provider, model) DO UPDATE SET
            id = excluded.id,
            label = excluded.label,
            source = excluded.source,
            enabled = excluded.enabled,
            last_discovered_at = excluded.last_discovered_at
        `);
        this.migrateAgentModelPoliciesFromYaml();
    }

    private initTable() {
        initializeAuthTables(this.db);
        this.db.exec(`
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        agent_key TEXT UNIQUE NOT NULL,
        parent_key TEXT NOT NULL,
        yaml TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agents_agent_key ON agents(agent_key);
      CREATE INDEX IF NOT EXISTS idx_agents_parent_key ON agents(parent_key);

      -- Write-only credentials referenced from agent YAML as secrets.NAME. Never returned by the API.
      CREATE TABLE IF NOT EXISTS agent_secrets (
        agent_id TEXT NOT NULL,
        name TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (agent_id, name)
      );

      CREATE TABLE IF NOT EXISTS provider_models (
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        id TEXT NOT NULL,
        label TEXT NOT NULL,
        source TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_discovered_at TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (provider, model)
      );
      CREATE INDEX IF NOT EXISTS idx_provider_models_enabled ON provider_models(enabled);

      CREATE TABLE IF NOT EXISTS parent_key_model_restrictions (
        id TEXT PRIMARY KEY,
        parent_key_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_parent_key_model_restrictions_parent_key ON parent_key_model_restrictions(parent_key_id);

      -- Server-wide allow-list. Empty table means unrestricted. Kept off provider_models.enabled,
      -- which discovery refresh owns and would overwrite.
      -- Deliberately its own table, matching the per-key and per-agent restriction tables rather
      -- than sharing one. Worth collapsing all three behind a scope_type/scope_id table, the way
      -- quota_policies does it, only if a fourth scope is ever added.
      CREATE TABLE IF NOT EXISTS server_model_restrictions (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        model TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      );

      -- Admin-set server settings, one row per setting. Generic on purpose: the only key today is
      -- 'default_model', and a second setting should add a row here rather than another table.
      CREATE TABLE IF NOT EXISTS server_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS agent_model_settings (
        agent_id TEXT PRIMARY KEY,
        default_provider TEXT,
        default_model TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS agent_model_restrictions (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_agent_model_restrictions_agent_id ON agent_model_restrictions(agent_id);

      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        type TEXT NOT NULL,
        message TEXT NOT NULL,
        metadata TEXT,
        read_at TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_notifications_user_id ON notifications(user_id);

      CREATE TABLE IF NOT EXISTS notification_events (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        parent_key_id TEXT,
        type TEXT NOT NULL,
        metadata TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_notification_events_parent_key_id ON notification_events(parent_key_id);

      CREATE TABLE IF NOT EXISTS quota_policies (
        id TEXT PRIMARY KEY,
        scope_type TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        monthly_token_limit INTEGER,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        UNIQUE(scope_type, scope_id)
      );
      CREATE INDEX IF NOT EXISTS idx_quota_policies_scope ON quota_policies(scope_type, scope_id);

      -- One row per (scope, period, window); the UNIQUE constraint is what de-duplicates emails.
      -- kind is always 'limit'.
      CREATE TABLE IF NOT EXISTS quota_notifications (
        id TEXT PRIMARY KEY,
        scope_type TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        period TEXT NOT NULL,
        kind TEXT NOT NULL,
        window_start TEXT NOT NULL,
        used_tokens INTEGER NOT NULL,
        token_limit INTEGER NOT NULL,
        recipient TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        UNIQUE(scope_type, scope_id, period, kind, window_start)
      );
    `);
        ensureColumn(this.db, 'agents', 'updated_at', 'INTEGER');
        ensureColumn(this.db, 'agents', 'created_by', 'TEXT');
        ensureColumn(this.db, 'agents', 'revision', 'INTEGER NOT NULL DEFAULT 1');
        ensureColumn(this.db, 'agents', 'enabled', 'INTEGER NOT NULL DEFAULT 1');
        ensureColumn(this.db, 'agents', 'archived', 'INTEGER NOT NULL DEFAULT 0');
        ensureColumn(this.db, 'quota_policies', 'hourly_token_limit', 'INTEGER');
        ensureColumn(this.db, 'quota_policies', 'daily_token_limit', 'INTEGER');
    }

    /** Check if a token is a valid parent or agent key (single query) */
    validateKey(token: string): boolean {
        if (!this._stmtValidateKey) {
            this._stmtValidateKey = this.db.prepare(`
              SELECT 1 FROM api_keys
              WHERE key = ?
                AND COALESCE(status, 'active') = 'active'
                AND revoked_at IS NULL
              UNION ALL
              SELECT 1
              FROM agents a
              JOIN api_keys k ON k.id = a.parent_key
              WHERE a.agent_key = ?
                AND COALESCE(k.status, 'active') = 'active'
                AND k.revoked_at IS NULL
              LIMIT 1
            `);
        }
        return !!this._stmtValidateKey.get(token, token);
    }

    /** Look up a parent API key — returns { id, name } or undefined */
    lookupApiKey(key: string): { id: string; name: string } | undefined {
        if (!this._stmtLookupApiKey) {
            this._stmtLookupApiKey = this.db.prepare(`
              SELECT id, name
              FROM api_keys
              WHERE key = ?
                AND COALESCE(status, 'active') = 'active'
                AND revoked_at IS NULL
            `);
        }
        return this._stmtLookupApiKey.get(key) as { id: string; name: string } | undefined;
    }

    /** Resolve existing ownership without claiming a key or granting a parent-key session. */
    lookupKeyIdentity(token: string): { email: string; user_id: string } | undefined {
        if (!this._stmtKeyIdentity) {
            this._stmtKeyIdentity = this.db.prepare(`
              SELECT u.email, u.id AS user_id
              FROM api_keys k
              JOIN users u ON u.id = k.user_id
              WHERE k.key = ?
                AND COALESCE(k.status, 'active') = 'active'
                AND k.revoked_at IS NULL
                AND u.status = 'active'
                AND u.email IS NOT NULL AND trim(u.email) <> ''
              UNION ALL
              SELECT u.email, u.id AS user_id
              FROM agents a
              JOIN api_keys k ON k.id = a.parent_key
              JOIN users u ON u.id = k.user_id
              WHERE a.agent_key = ?
                AND COALESCE(k.status, 'active') = 'active'
                AND k.revoked_at IS NULL
                AND u.status = 'active'
                AND u.email IS NOT NULL AND trim(u.email) <> ''
              LIMIT 1
            `);
        }
        return this._stmtKeyIdentity.get(token, token) as { email: string; user_id: string } | undefined;
    }

    upsertManagerUser(identity: ManagerIdentity): ManagerUser {
        // Match existing users by email — stable across IdP/proxy changes. When
        // the forwarded id value changes (e.g. old numeric id -> new OIDC sub),
        // re-link the existing row and migrate external_user_id in place so the
        // user keeps their id, parent key, agents, and admin status.
        const fields = {
            external_user_id: identity.external_user_id,
            username: identity.username ?? null,
            first_name: identity.first_name ?? null,
            last_name: identity.last_name ?? null,
            email: identity.email ?? null,
            groups: identity.groups ?? null,
        };

        const existing = identity.email ? this.getManagerUserByEmail(identity.email) : null;
        if (existing) {
            this.db.prepare(`
              UPDATE users SET
                external_user_id = @external_user_id,
                username = @username,
                first_name = @first_name,
                last_name = @last_name,
                email = @email,
                groups = @groups,
                last_seen_at = datetime('now')
              WHERE id = @id
            `).run({ id: existing.id, ...fields });
            return this.getManagerUserByEmail(identity.email!)!;
        }

        this.db.prepare(`
          INSERT INTO users (id, external_user_id, username, first_name, last_name, email, groups, last_seen_at)
          VALUES (@id, @external_user_id, @username, @first_name, @last_name, @email, @groups, datetime('now'))
          ON CONFLICT(external_user_id) DO UPDATE SET
            username = excluded.username,
            first_name = excluded.first_name,
            last_name = excluded.last_name,
            email = excluded.email,
            groups = excluded.groups,
            last_seen_at = datetime('now')
        `).run({ id: managerUserId(identity.external_user_id), ...fields });
        return this.getManagerUserByExternalId(identity.external_user_id)!;
    }

    getManagerUserByExternalId(externalUserId: string): ManagerUser | null {
        const row = this.db.prepare('SELECT * FROM users WHERE external_user_id = ?').get(externalUserId) as DbManagerUserRow | undefined;
        return row ? toManagerUser(row) : null;
    }

    getManagerUserByEmail(email: string): ManagerUser | null {
        const row = this.db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE').get(email) as DbManagerUserRow | undefined;
        return row ? toManagerUser(row) : null;
    }

    getManagerUserById(userId: string): ManagerUser | null {
        const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as DbManagerUserRow | undefined;
        return row ? toManagerUser(row) : null;
    }

    getActiveApiKeyForUser(userId: string): ParentApiKey | undefined {
        return this.db.prepare(`
          SELECT id, name, key, key_hint, user_id, COALESCE(status, 'active') AS status, source, revoked_at
          FROM api_keys
          WHERE user_id = ?
            AND COALESCE(status, 'active') = 'active'
            AND revoked_at IS NULL
          ORDER BY created_at ASC
          LIMIT 1
        `).get(userId) as ParentApiKey | undefined;
    }

    createParentApiKeyForUser(user: ManagerUser): ParentApiKey {
        const key = `${KEY_PREFIX}${generateId()}`;
        const parentKey: ParentApiKey = {
            id: generateId('api-key'),
            name: `${user.username || user.email || user.external_user_id} Manager Key`,
            key,
            key_hint: getKeyHint(key),
            user_id: user.id,
            status: 'active',
            source: 'auto',
            revoked_at: null,
        };
        this.db.prepare(`
          INSERT INTO api_keys (id, name, key, key_hint, user_id, status, source, created_at)
          VALUES (@id, @name, @key, @key_hint, @user_id, @status, @source, @created_at)
        `).run({
            ...parentKey,
            created_at: new Date().toISOString(),
        });
        return parentKey;
    }

    ensureManagerUserProvisioned(identity: ManagerIdentity): { user: ManagerUser; parentKey: ParentApiKey } {
        const provision = this.db.transaction((managerIdentity: ManagerIdentity) => {
            let user = this.upsertManagerUser(managerIdentity);
            const bootstrapAdmin = adminExternalUserIds().has(user.external_user_id)
                || (user.email ? adminEmails().has(user.email.toLowerCase()) : false);
            if (user.status !== 'active' || (bootstrapAdmin && !user.is_admin)) {
                this.db.prepare('UPDATE users SET status = ?, is_admin = CASE WHEN ? THEN 1 ELSE is_admin END WHERE id = ?')
                    .run('active', bootstrapAdmin ? 1 : 0, user.id);
                user = this.getManagerUserByExternalId(user.external_user_id)!;
            }

            let parentKey = this.getActiveApiKeyForUser(user.id);
            if (!parentKey) {
                parentKey = this.createParentApiKeyForUser(user);
            }
            return { user, parentKey };
        });
        return provision(identity);
    }

    getApiKeyByKey(key: string): ParentApiKey | undefined {
        return this.db.prepare(`
          SELECT id, name, key, key_hint, user_id, COALESCE(status, 'active') AS status, source, revoked_at
          FROM api_keys
          WHERE key = ?
        `).get(key) as ParentApiKey | undefined;
    }

    claimParentApiKey(userId: string, parentKey: string): ClaimParentKeyResult {
        const claim = this.db.transaction(() => {
            const target = this.getApiKeyByKey(parentKey);
            if (!target || target.status === 'revoked' || target.revoked_at) {
                throw new Error('parent_key_not_found');
            }
            if (target.user_id && target.user_id !== userId) {
                throw new Error('parent_key_already_claimed');
            }

            const current = this.getActiveApiKeyForUser(userId);
            let migratedAgents = 0;
            let revokedParentKeyId: string | null = null;

            if (current && current.id !== target.id) {
                const result = this.db.prepare(`
                  UPDATE agents SET parent_key = @to_parent_key
                  WHERE parent_key = @from_parent_key
                `).run({
                    from_parent_key: current.id,
                    to_parent_key: target.id,
                });
                migratedAgents = result.changes;

                if (current.source === 'auto') {
                    this.db.prepare(`
                      UPDATE api_keys
                      SET status = 'revoked',
                          revoked_at = @revoked_at,
                          revoked_reason = @revoked_reason,
                          replaced_by_key_id = @replaced_by_key_id
                      WHERE id = @id
                    `).run({
                        id: current.id,
                        revoked_at: new Date().toISOString(),
                        revoked_reason: 'replaced_by_claimed_key',
                        replaced_by_key_id: target.id,
                    });
                    revokedParentKeyId = current.id;
                }
            }

            this.db.prepare(`
              UPDATE api_keys
              SET user_id = @user_id, status = 'active', source = @source, revoked_at = NULL
              WHERE id = @id
            `).run({
                id: target.id,
                user_id: userId,
                source: target.source || 'claimed',
            });

            const claimed = this.db.prepare(`
              SELECT id, name, key, key_hint, user_id, COALESCE(status, 'active') AS status, source, revoked_at
              FROM api_keys WHERE id = ?
            `).get(target.id) as ParentApiKey;

            return { parentKey: claimed, migratedAgents, revokedParentKeyId };
        });

        return claim();
    }

    getByKeyWithActiveParent(agentKey: string): { agent: Agent; parentKey: { id: string; name: string } } | null {
        const row = this.db.prepare(`
          SELECT
            a.*,
            k.id AS api_key_id, k.name AS api_key_name
          FROM agents a
          JOIN api_keys k ON k.id = a.parent_key
          WHERE a.agent_key = ?
            AND COALESCE(k.status, 'active') = 'active'
            AND k.revoked_at IS NULL
        `).get(agentKey) as DbAgentWithParentRow | undefined;
        if (!row) return null;
        return {
            agent: toAgent(row),
            parentKey: {
                id: row.api_key_id,
                name: row.api_key_name,
            },
        };
    }

    recordUsageEvent(input: UsageEventInput): void {
        this.db.prepare(`
          INSERT INTO usage_events (
            id, parent_key_id, agent_id, auth_type, route, provider, model, status_code,
            prompt_tokens, completion_tokens, total_tokens, run_id, created_at
          )
          VALUES (
            @id, @parent_key_id, @agent_id, @auth_type, @route, @provider, @model, @status_code,
            @prompt_tokens, @completion_tokens, @total_tokens, @run_id, @created_at
          )
        `).run({
            id: generateId('usage'),
            parent_key_id: input.parent_key_id,
            agent_id: input.agent_id,
            auth_type: input.auth_type,
            route: input.route,
            provider: input.provider ?? null,
            model: input.model,
            status_code: input.status_code,
            prompt_tokens: input.prompt_tokens ?? null,
            completion_tokens: input.completion_tokens ?? null,
            total_tokens: input.total_tokens ?? null,
            run_id: input.run_id ?? null,
            created_at: new Date().toISOString(),
        });
    }

    /** UTC-aligned window containing `now`. */
    quotaWindow(period: QuotaPeriod, now = new Date()): { start: string; end: string } {
        const y = now.getUTCFullYear(), m = now.getUTCMonth(), d = now.getUTCDate(), h = now.getUTCHours();
        const [start, end] = period === 'hourly'
            ? [Date.UTC(y, m, d, h), Date.UTC(y, m, d, h + 1)]
            : period === 'daily'
                ? [Date.UTC(y, m, d), Date.UTC(y, m, d + 1)]
                : [Date.UTC(y, m, 1), Date.UTC(y, m + 1, 1)];
        return { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
    }

    monthWindow(now = new Date()): { start: string; end: string } {
        return this.quotaWindow('monthly', now);
    }

    upsertQuotaPolicy(scopeType: QuotaScopeType, scopeId: string, policy: QuotaPolicyInput): QuotaStatus {
        this.db.prepare(`
          INSERT INTO quota_policies (
            id, scope_type, scope_id, hourly_token_limit, daily_token_limit, monthly_token_limit,
            status, created_at, updated_at
          )
          VALUES (
            @id, @scope_type, @scope_id, @hourly_token_limit, @daily_token_limit, @monthly_token_limit,
            @status, @now, @now
          )
          ON CONFLICT(scope_type, scope_id) DO UPDATE SET
            hourly_token_limit = excluded.hourly_token_limit,
            daily_token_limit = excluded.daily_token_limit,
            monthly_token_limit = excluded.monthly_token_limit,
            status = excluded.status,
            updated_at = excluded.updated_at
        `).run({
            id: generateId('quota'),
            scope_type: scopeType,
            scope_id: scopeId,
            ...policy,
            now: new Date().toISOString(),
        });
        return this.getQuotaStatus(scopeType, scopeId);
    }

    getMonthlyTokenUsage(scopeType: QuotaScopeType, scopeId: string, now = new Date()): number {
        const { start, end } = this.monthWindow(now);
        return this.getTokenUsage(scopeType, scopeId, start, end);
    }

    getTokenUsage(scopeType: QuotaScopeType, scopeId: string, start: string, end: string): number {
        if (scopeType === 'agent') {
            const row = this.db.prepare(`
              SELECT COALESCE(SUM(total_tokens), 0) AS total
              FROM usage_events
              WHERE agent_id = ?
                AND created_at >= ?
                AND created_at < ?
            `).get(scopeId, start, end) as { total: number };
            return row.total;
        }
        const row = this.db.prepare(`
          SELECT COALESCE(SUM(e.total_tokens), 0) AS total
          FROM usage_events e
          JOIN api_keys k ON k.id = e.parent_key_id
          WHERE k.user_id = ?
            AND e.created_at >= ?
            AND e.created_at < ?
        `).get(scopeId, start, end) as { total: number };
        return row.total;
    }

    getQuotaStatus(scopeType: QuotaScopeType, scopeId: string, requestedTokens = 0, now = new Date()): QuotaStatus {
        const policy = this.db.prepare(`
          SELECT hourly_token_limit, daily_token_limit, monthly_token_limit, status
          FROM quota_policies
          WHERE scope_type = ? AND scope_id = ?
        `).get(scopeType, scopeId) as QuotaPolicyInput | undefined;
        const status = policy?.status ?? 'disabled';
        const limits: Record<QuotaPeriod, number | null> = {
            hourly: policy?.hourly_token_limit ?? null,
            daily: policy?.daily_token_limit ?? null,
            monthly: policy?.monthly_token_limit ?? null,
        };
        const windows: QuotaWindowStatus[] = [];
        if (status === 'active') {
            for (const period of QUOTA_PERIODS) {
                const limit = limits[period];
                if (typeof limit !== 'number') continue;
                const { start, end } = this.quotaWindow(period, now);
                const used = this.getTokenUsage(scopeType, scopeId, start, end);
                windows.push({
                    period,
                    limit,
                    used_tokens: used,
                    remaining_tokens: Math.max(limit - used, 0),
                    requested_tokens: requestedTokens,
                    window_start: start,
                    window_end: end,
                    allowed: used + requestedTokens <= limit,
                });
            }
        }
        const monthly = windows.find(w => w.period === 'monthly');
        const month = this.monthWindow(now);
        return {
            scope_type: scopeType,
            scope_id: scopeId,
            status,
            hourly_token_limit: limits.hourly,
            daily_token_limit: limits.daily,
            monthly_token_limit: limits.monthly,
            used_tokens: monthly?.used_tokens ?? this.getTokenUsage(scopeType, scopeId, month.start, month.end),
            remaining_tokens: monthly?.remaining_tokens ?? null,
            requested_tokens: requestedTokens,
            window_start: month.start,
            window_end: month.end,
            windows,
            allowed: windows.every(w => w.allowed),
        };
    }

    /** Quota scopes (user via parent key, and agent) that apply to a request. */
    private quotaScopes(parentKeyId: string | null, agentId: string | null): Array<{ scopeType: QuotaScopeType; scopeId: string }> {
        const scopes: Array<{ scopeType: QuotaScopeType; scopeId: string }> = [];
        if (parentKeyId) {
            const row = this.db.prepare('SELECT user_id FROM api_keys WHERE id = ?').get(parentKeyId) as { user_id: string | null } | undefined;
            if (row?.user_id) scopes.push({ scopeType: 'user', scopeId: row.user_id });
        }
        if (agentId) scopes.push({ scopeType: 'agent', scopeId: agentId });
        return scopes;
    }

    /** Claims quota notifications due from consumed usage that were not yet claimed for the current windows. */
    claimQuotaNotifications(parentKeyId: string | null, agentId: string | null, now = new Date()): QuotaNotification[] {
        const claimed: QuotaNotification[] = [];
        for (const { scopeType, scopeId } of this.quotaScopes(parentKeyId, agentId)) {
            const status = this.getQuotaStatus(scopeType, scopeId, 0, now);
            for (const window of status.windows) {
                if (window.used_tokens < window.limit) continue;

                const owner = this.quotaOwner(scopeType, scopeId);
                const result = this.db.prepare(`
                  INSERT OR IGNORE INTO quota_notifications (
                    id, scope_type, scope_id, period, kind, window_start, used_tokens, token_limit, recipient, created_at
                  ) VALUES (?, ?, ?, ?, 'limit', ?, ?, ?, ?, ?)
                `).run(
                    generateId('quotanotif'), scopeType, scopeId, window.period, window.window_start,
                    window.used_tokens, window.limit, owner.email, now.toISOString(),
                );
                if (result.changes === 0) continue;
                claimed.push({ scope_type: scopeType, scope_id: scopeId, scope_name: owner.name, owner_email: owner.email, window });
            }
        }
        return claimed;
    }

    /** Releases a claim so a later request can retry a failed delivery. */
    releaseQuotaNotification(n: QuotaNotification): void {
        this.db.prepare(`
          DELETE FROM quota_notifications
          WHERE scope_type = ? AND scope_id = ? AND period = ? AND kind = 'limit' AND window_start = ?
        `).run(n.scope_type, n.scope_id, n.window.period, n.window.window_start);
    }

    private quotaOwner(scopeType: QuotaScopeType, scopeId: string): { name: string; email: string | null } {
        if (scopeType === 'user') {
            const user = this.getManagerUserById(scopeId);
            return { name: user?.username || user?.email || scopeId, email: user?.email ?? null };
        }
        const agent = this.getById(scopeId);
        let name = scopeId;
        try {
            const parsed = agent ? yaml.parse(agent.yaml) : null;
            if (parsed && typeof parsed.name === 'string' && parsed.name.trim()) name = parsed.name.trim();
        } catch {
            // Unparseable YAML falls back to the agent id.
        }
        const row = agent ? this.db.prepare(`
          SELECT u.email FROM api_keys k JOIN users u ON u.id = k.user_id WHERE k.id = ?
        `).get(agent.parent_key) as { email: string | null } | undefined : undefined;
        return { name, email: row?.email ?? null };
    }

    getQuotaBlocks(parentKeyId: string | null, agentId: string | null, requestedTokens: number): QuotaStatus[] {
        return this.quotaScopes(parentKeyId, agentId)
            .map(({ scopeType, scopeId }) => this.getQuotaStatus(scopeType, scopeId, requestedTokens))
            .filter(check => !check.allowed);
    }

    upsertProviderModels(records: Array<Omit<ProviderModelRecord, 'enabled' | 'last_discovered_at'> & Partial<Pick<ProviderModelRecord, 'enabled' | 'last_discovered_at'>>>): ProviderModelRecord[] {
        const now = new Date().toISOString();
        const upsert = this.db.transaction((items: typeof records) => {
            for (const item of items) {
                this.stmtUpsertProviderModel.run({
                    provider: item.provider,
                    model: item.model,
                    id: item.id,
                    label: item.label,
                    source: item.source,
                    enabled: item.enabled === false ? 0 : 1,
                    last_discovered_at: item.last_discovered_at ?? now,
                    created_at: now,
                });
            }
        });
        upsert(records);
        return this.listProviderModels();
    }

    replaceProviderModels(records: Array<Omit<ProviderModelRecord, 'enabled' | 'last_discovered_at'> & Partial<Pick<ProviderModelRecord, 'enabled' | 'last_discovered_at'>>>): ProviderModelRecord[] {
        const replace = this.db.transaction((items: typeof records) => {
            this.db.prepare('UPDATE provider_models SET enabled = 0').run();
            this.upsertProviderModels(items);
        });
        replace(records);
        return this.listProviderModels();
    }

    listProviderModels(): ProviderModelRecord[] {
        const rows = this.db.prepare(`
          SELECT id, provider, model, label, source, enabled, last_discovered_at
          FROM provider_models
          WHERE enabled = 1
          ORDER BY rowid ASC
        `).all() as Array<Omit<ProviderModelRecord, 'enabled'> & { enabled: number }>;
        return rows.map(row => ({ ...row, enabled: Boolean(row.enabled), ...modelCapabilities(row.model) }));
    }

    hasProviderModelRegistry(): boolean {
        return Boolean(this.db.prepare('SELECT 1 FROM provider_models LIMIT 1').get());
    }

    // The fallback model an admin set, or null when none is set. Read per request, never hoisted —
    // an admin save has to take effect without a restart, which is the whole point of storing it.
    getServerDefaultModel(): ProviderModelDefault | null {
        const row = this.db.prepare(`
          SELECT value FROM server_settings WHERE key = 'default_model'
        `).get() as { value: string } | undefined;
        if (!row) return null;
        try {
            const parsed = JSON.parse(row.value) as ProviderModelDefault;
            return parsed.provider && parsed.model ? { provider: parsed.provider, model: parsed.model } : null;
        } catch {
            return null;
        }
    }

    // Passing null clears the setting, which drops the server back to the env chain. The route
    // trims and validates before calling; this stores exactly what it is given.
    setServerDefaultModel(selection: ProviderModelDefault | null): void {
        if (!selection) {
            this.db.prepare(`DELETE FROM server_settings WHERE key = 'default_model'`).run();
            return;
        }
        this.db.prepare(`
          INSERT INTO server_settings (key, value, updated_at)
          VALUES ('default_model', @value, @updated_at)
          ON CONFLICT(key) DO UPDATE SET value = @value, updated_at = @updated_at
        `).run({ value: JSON.stringify(selection), updated_at: new Date().toISOString() });
    }

    getServerModelRestrictions(): ProviderModelSelection[] {
        return this.db.prepare(`
          SELECT provider, model
          FROM server_model_restrictions
          ORDER BY rowid ASC
        `).all() as ProviderModelSelection[];
    }

    // Notifies each key that loses a model, same as a per-key change. recordParentPolicyChange
    // no-ops when a key lost nothing. Admin-initiated and rare, so the per-key loop is fine.
    setServerModelRestrictions(selections: ProviderModelSelection[]): ProviderModelSelection[] {
        const normalized = normalizeProviderModelSelections(selections);
        const affectedKeyIds = this.listActiveParentKeyIds();
        const before = new Map(affectedKeyIds.map(id => [id, this.listEffectiveProviderModels(id)]));
        const save = this.db.transaction(() => {
            this.db.prepare('DELETE FROM server_model_restrictions').run();
            const insert = this.db.prepare(`
              INSERT INTO server_model_restrictions (id, provider, model, created_at)
              VALUES (@id, @provider, @model, @created_at)
            `);
            const created_at = new Date().toISOString();
            for (const item of normalized) {
                insert.run({
                    id: `${item.provider}:${item.model || '*'}`,
                    provider: item.provider,
                    model: item.model ?? null,
                    created_at,
                });
            }
            // Inside the transaction: the policy and the notices about it commit together, so a
            // failure cannot leave some keys told and others silently cut off.
            for (const keyId of affectedKeyIds) {
                this.recordParentPolicyChange(keyId, before.get(keyId) || [], this.listEffectiveProviderModels(keyId));
            }
        });
        save();
        return this.getServerModelRestrictions();
    }

    private listActiveParentKeyIds(): string[] {
        const rows = this.db.prepare(`
          SELECT id
          FROM api_keys
          WHERE COALESCE(status, 'active') = 'active' AND revoked_at IS NULL
        `).all() as Array<{ id: string }>;
        return rows.map(row => row.id);
    }

    getParentKeyModelRestrictions(parentKeyId: string): ProviderModelSelection[] {
        return this.db.prepare(`
          SELECT provider, model
          FROM parent_key_model_restrictions
          WHERE parent_key_id = ?
          ORDER BY rowid ASC
        `).all(parentKeyId) as ProviderModelSelection[];
    }

    setParentKeyModelRestrictions(parentKeyId: string, selections: ProviderModelSelection[]): ProviderModelSelection[] {
        const before = this.listEffectiveProviderModels(parentKeyId);
        const normalized = normalizeProviderModelSelections(selections);
        const save = this.db.transaction(() => {
            this.db.prepare('DELETE FROM parent_key_model_restrictions WHERE parent_key_id = ?').run(parentKeyId);
            const insert = this.db.prepare(`
              INSERT INTO parent_key_model_restrictions (id, parent_key_id, provider, model, created_at)
              VALUES (@id, @parent_key_id, @provider, @model, @created_at)
            `);
            const created_at = new Date().toISOString();
            for (const item of normalized) {
                insert.run({
                    id: `${parentKeyId}:${item.provider}:${item.model || '*'}`,
                    parent_key_id: parentKeyId,
                    provider: item.provider,
                    model: item.model ?? null,
                    created_at,
                });
            }
        });
        save();
        this.recordParentPolicyChange(parentKeyId, before, this.listEffectiveProviderModels(parentKeyId));
        return this.getParentKeyModelRestrictions(parentKeyId);
    }

    getAgentModelPolicy(agentId: string, fallbackYaml?: string | null): AgentModelPolicy {
        const setting = this.db.prepare(`
          SELECT default_provider, default_model, updated_at
          FROM agent_model_settings
          WHERE agent_id = ?
        `).get(agentId) as { default_provider: string | null; default_model: string | null; updated_at: string | null } | undefined;
        const restrictions = this.getAgentModelRestrictions(agentId);
        if (setting || restrictions.length) {
            return {
                default_provider: setting?.default_provider ?? null,
                default_model: setting?.default_model ?? null,
                updated_at: setting?.updated_at ?? null,
                allowed_models: restrictions,
                source: 'db',
            };
        }
        if (fallbackYaml) {
            const fallback = modelPolicyFromYaml(fallbackYaml);
            if (fallback.default_provider || fallback.default_model || fallback.allowed_models.length) {
                return { ...fallback, source: 'legacy_yaml' };
            }
        }
        return {
            default_provider: null,
            default_model: null,
            updated_at: null,
            allowed_models: [],
            source: 'none',
        };
    }

    getAgentModelRestrictions(agentId: string): ProviderModelSelection[] {
        return this.db.prepare(`
          SELECT provider, model
          FROM agent_model_restrictions
          WHERE agent_id = ?
          ORDER BY rowid ASC
        `).all(agentId) as ProviderModelSelection[];
    }

    setAgentModelPolicy(
        agentId: string,
        parentKey: string,
        defaultSelection: ProviderModelSelection | null,
        restrictions: ProviderModelSelection[],
    ): AgentModelPolicy | null {
        if (!this.getOwned(agentId, parentKey)) return null;
        const normalizedDefault = defaultSelection?.provider && defaultSelection.model
            ? { provider: defaultSelection.provider.trim(), model: defaultSelection.model.trim() }
            : null;
        const normalizedRestrictions = normalizeProviderModelSelections(restrictions);
        const save = this.db.transaction(() => {
            const now = new Date().toISOString();
            this.db.prepare(`
              INSERT INTO agent_model_settings (agent_id, default_provider, default_model, created_at, updated_at)
              VALUES (@agent_id, @default_provider, @default_model, @created_at, @updated_at)
              ON CONFLICT(agent_id) DO UPDATE SET
                default_provider = excluded.default_provider,
                default_model = excluded.default_model,
                updated_at = excluded.updated_at
            `).run({
                agent_id: agentId,
                default_provider: normalizedDefault?.provider ?? null,
                default_model: normalizedDefault?.model ?? null,
                created_at: now,
                updated_at: now,
            });
            this.db.prepare('DELETE FROM agent_model_restrictions WHERE agent_id = ?').run(agentId);
            const insert = this.db.prepare(`
              INSERT INTO agent_model_restrictions (id, agent_id, provider, model, created_at)
              VALUES (@id, @agent_id, @provider, @model, @created_at)
            `);
            for (const item of normalizedRestrictions) {
                insert.run({
                    id: `${agentId}:${item.provider}:${item.model || '*'}`,
                    agent_id: agentId,
                    provider: item.provider,
                    model: item.model ?? null,
                    created_at: now,
                });
            }
            this.db.prepare(`
              UPDATE agents SET revision = COALESCE(revision, 1) + 1, updated_at = ?
              WHERE id = ? AND parent_key = ?
            `).run(Math.floor(Date.now() / 1000), agentId, parentKey);
        });
        save();
        return this.getAgentModelPolicy(agentId);
    }

    listEffectiveProviderModelsForAgent(parentKeyId: string, agentId: string, fallbackYaml?: string | null): ProviderModelRecord[] {
        const policy = this.getAgentModelPolicy(agentId, fallbackYaml);
        const models = this.listEffectiveProviderModels(parentKeyId, policy.allowed_models);
        return this.agentHasMcpServers(agentId, fallbackYaml)
            ? models.filter(model => model.supports_tool_calls)
            : models;
    }

    agentHasMcpServers(agentId: string, fallbackYaml?: string | null): boolean {
        return yamlHasMcpServers(fallbackYaml ?? this.getById(agentId)?.yaml ?? '');
    }

    // Levels below run in order and can only remove. The server level applies even when parentKeyId
    // is null, so unkeyed and direct callers cannot escape it.
    listEffectiveProviderModels(parentKeyId: string | null, agentAllowedModels?: ProviderModelSelection[] | null): ProviderModelRecord[] {
        const levels: ProviderModelSelection[][] = [
            this.getServerModelRestrictions(),
            parentKeyId ? this.getParentKeyModelRestrictions(parentKeyId) : [],
            normalizeProviderModelSelections(agentAllowedModels || []),
        ];
        return levels.reduce<ProviderModelRecord[]>(
            (models, selections) => selections.length
                ? models.filter(model => selectionAllows(selections, model.provider, model.model))
                : models,
            this.listProviderModels(),
        );
    }

    listNotificationsForUser(userId: string): ManagerNotification[] {
        const rows = this.db.prepare(`
          SELECT id, user_id, type, message, metadata, read_at, created_at
          FROM notifications
          WHERE user_id = ?
          ORDER BY created_at DESC, rowid DESC
        `).all(userId) as Array<Omit<ManagerNotification, 'metadata'> & { metadata: string | null }>;
        return rows.map(row => ({
            ...row,
            metadata: row.metadata ? JSON.parse(row.metadata) as Record<string, unknown> : null,
        }));
    }

    markNotificationRead(userId: string, notificationId: string): ManagerNotification | null {
        const now = new Date().toISOString();
        const result = this.db.prepare(`
          UPDATE notifications
          SET read_at = COALESCE(read_at, ?)
          WHERE id = ? AND user_id = ?
        `).run(now, notificationId, userId);
        if (result.changes === 0) return null;
        return this.listNotificationsForUser(userId).find(item => item.id === notificationId) ?? null;
    }

    markAllNotificationsRead(userId: string): number {
        const result = this.db.prepare(`
          UPDATE notifications
          SET read_at = COALESCE(read_at, ?)
          WHERE user_id = ? AND read_at IS NULL
        `).run(new Date().toISOString(), userId);
        return result.changes;
    }

    getAdminSummary(): AdminSummary {
        const row = this.db.prepare(`
          SELECT
            (SELECT COUNT(*) FROM users) AS users_total,
            (SELECT COUNT(*) FROM users WHERE status = 'active') AS users_active,
            (SELECT COUNT(*) FROM users WHERE is_admin = 1) AS admins_total,
            (SELECT COUNT(*) FROM api_keys) AS parent_keys_total,
            (SELECT COUNT(*) FROM api_keys WHERE COALESCE(status, 'active') = 'active' AND revoked_at IS NULL) AS parent_keys_active,
            (SELECT COUNT(*) FROM api_keys WHERE COALESCE(status, 'active') = 'revoked' OR revoked_at IS NOT NULL) AS parent_keys_revoked,
            (SELECT COUNT(*) FROM agents) AS agents_total,
            (SELECT COUNT(*) FROM usage_events) AS requests_total,
            (SELECT COUNT(*) FROM usage_events WHERE status_code >= 400) AS errors_total,
            COALESCE((SELECT SUM(prompt_tokens) FROM usage_events), 0) AS prompt_tokens,
            COALESCE((SELECT SUM(completion_tokens) FROM usage_events), 0) AS completion_tokens,
            COALESCE((SELECT SUM(total_tokens) FROM usage_events), 0) AS total_tokens
        `).get() as Record<string, number>;
        return {
            users_total: row.users_total,
            users_active: row.users_active,
            admins_total: row.admins_total,
            parent_keys_total: row.parent_keys_total,
            parent_keys_active: row.parent_keys_active,
            parent_keys_revoked: row.parent_keys_revoked,
            agents_total: row.agents_total,
            usage: {
                requests_total: row.requests_total,
                errors_total: row.errors_total,
                prompt_tokens: row.prompt_tokens,
                completion_tokens: row.completion_tokens,
                total_tokens: row.total_tokens,
            },
        };
    }

    getAgentMetrics(agentId: string) {
        return this.db.prepare(`
          SELECT
            COUNT(*) AS request_count,
            COUNT(CASE WHEN status_code >= 400 THEN 1 END) AS error_count,
            COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
            COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
            COALESCE(SUM(total_tokens), 0) AS total_tokens,
            MAX(created_at) AS last_used_at
          FROM usage_events
          WHERE agent_id = ?
        `).get(agentId) as {
            request_count: number;
            error_count: number;
            prompt_tokens: number;
            completion_tokens: number;
            total_tokens: number;
            last_used_at: string | null;
        };
    }

    listAdminUsers() {
        return this.db.prepare(`
          SELECT
            u.id, u.external_user_id, u.username, u.first_name, u.last_name, u.email,
            u.status, u.is_admin, u.created_at, u.last_seen_at,
            (SELECT COUNT(*) FROM api_keys k WHERE k.user_id = u.id) AS parent_key_count,
            (
              SELECT COUNT(*) FROM api_keys k
              WHERE k.user_id = u.id
                AND COALESCE(k.status, 'active') = 'active'
                AND k.revoked_at IS NULL
            ) AS active_parent_key_count,
            (
              SELECT COUNT(*)
              FROM agents a
              JOIN api_keys k ON k.id = a.parent_key
              WHERE k.user_id = u.id
            ) AS agent_count,
            (
              SELECT COUNT(*)
              FROM usage_events e
              JOIN api_keys k ON k.id = e.parent_key_id
              WHERE k.user_id = u.id
            ) AS request_count,
            COALESCE((
              SELECT SUM(e.total_tokens)
              FROM usage_events e
              JOIN api_keys k ON k.id = e.parent_key_id
              WHERE k.user_id = u.id
            ), 0) AS total_tokens,
            (
              SELECT MAX(e.created_at)
              FROM usage_events e
              JOIN api_keys k ON k.id = e.parent_key_id
              WHERE k.user_id = u.id
            ) AS last_used_at
          FROM users u
          ORDER BY u.last_seen_at DESC
        `).all();
    }

    getAdminUserDetail(userId: string) {
        const user = this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
        if (!user) return null;
        const parentKeys = (this.listAdminParentKeys() as Array<{ user_id: string | null }>).filter(key => key.user_id === userId);
        const agents = (this.listAdminAgents() as Array<{ user_id: string | null }>).filter(agent => agent.user_id === userId);
        return { user, parent_keys: parentKeys, agents };
    }

    listAdminParentKeys() {
        return this.db.prepare(`
          SELECT
            k.id, k.name, k.key_hint, k.user_id, k.status, k.source, k.revoked_at,
            k.revoked_reason, k.replaced_by_key_id, k.created_at,
            u.external_user_id, u.username, u.email,
            (SELECT COUNT(*) FROM agents a WHERE a.parent_key = k.id) AS agent_count,
            (SELECT COUNT(*) FROM usage_events e WHERE e.parent_key_id = k.id) AS request_count,
            (SELECT COUNT(*) FROM usage_events e WHERE e.parent_key_id = k.id AND e.status_code >= 400) AS error_count,
            COALESCE((SELECT SUM(e.prompt_tokens) FROM usage_events e WHERE e.parent_key_id = k.id), 0) AS prompt_tokens,
            COALESCE((SELECT SUM(e.completion_tokens) FROM usage_events e WHERE e.parent_key_id = k.id), 0) AS completion_tokens,
            COALESCE((SELECT SUM(e.total_tokens) FROM usage_events e WHERE e.parent_key_id = k.id), 0) AS total_tokens,
            (SELECT MAX(e.created_at) FROM usage_events e WHERE e.parent_key_id = k.id) AS last_used_at
          FROM api_keys k
          LEFT JOIN users u ON u.id = k.user_id
          ORDER BY k.created_at DESC
        `).all();
    }

    listAdminAgents() {
        return this.db.prepare(`
          SELECT
            a.id, a.agent_key, a.parent_key, a.yaml, a.created_at,
            k.user_id, k.name AS parent_key_name, k.key_hint AS parent_key_hint,
            u.external_user_id, u.username, u.email,
            COUNT(e.id) AS request_count,
            COUNT(CASE WHEN e.status_code >= 400 THEN e.id END) AS error_count,
            COALESCE(SUM(e.prompt_tokens), 0) AS prompt_tokens,
            COALESCE(SUM(e.completion_tokens), 0) AS completion_tokens,
            COALESCE(SUM(e.total_tokens), 0) AS total_tokens,
            MAX(e.created_at) AS last_used_at
          FROM agents a
          LEFT JOIN api_keys k ON k.id = a.parent_key
          LEFT JOIN users u ON u.id = k.user_id
          LEFT JOIN usage_events e ON e.agent_id = a.id
          GROUP BY a.id
          ORDER BY a.created_at DESC
        `).all();
    }

    promoteManagerUser(userId: string): ManagerUser | null {
        const result = this.db.prepare('UPDATE users SET is_admin = 1, status = ? WHERE id = ?').run('active', userId);
        if (result.changes === 0) return null;
        const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as DbManagerUserRow;
        return toManagerUser(row);
    }

    demoteManagerUser(actorUserId: string, targetUserId: string): ManagerUser | null {
        if (actorUserId === targetUserId) {
            throw new Error('cannot_demote_self');
        }
        const demote = this.db.transaction(() => {
            const target = this.db.prepare('SELECT * FROM users WHERE id = ?').get(targetUserId) as DbManagerUserRow | undefined;
            if (!target) return null;
            const adminCount = (this.db.prepare('SELECT COUNT(*) AS count FROM users WHERE is_admin = 1').get() as { count: number }).count;
            if (target.is_admin && adminCount <= 1) {
                throw new Error('cannot_remove_last_admin');
            }
            this.db.prepare('UPDATE users SET is_admin = 0 WHERE id = ?').run(targetUserId);
            const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(targetUserId) as DbManagerUserRow;
            return toManagerUser(row);
        });
        return demote();
    }

    revokeParentApiKey(keyId: string, reason = 'admin_revoked'): ParentApiKey | null {
        const revoke = this.db.transaction(() => {
            const existing = this.db.prepare(`
              SELECT id, name, key, key_hint, user_id, COALESCE(status, 'active') AS status, source, revoked_at, revoked_reason, replaced_by_key_id
              FROM api_keys
              WHERE id = ?
            `).get(keyId) as ParentApiKey | undefined;
            if (!existing) return null;
            this.db.prepare(`
              UPDATE api_keys
              SET status = 'revoked',
                  revoked_at = @revoked_at,
                  revoked_reason = @revoked_reason,
                  replaced_by_key_id = NULL
              WHERE id = @id
            `).run({
                id: keyId,
                revoked_at: new Date().toISOString(),
                revoked_reason: reason,
            });
            return this.db.prepare(`
              SELECT id, name, key, key_hint, user_id, COALESCE(status, 'active') AS status, source, revoked_at, revoked_reason, replaced_by_key_id
              FROM api_keys
              WHERE id = ?
            `).get(keyId) as ParentApiKey;
        });
        return revoke();
    }

    transferAgentToUser(agentId: string, destinationUserId: string, actorUserId: string, reason?: string): TransferAgentOwnershipResult {
        const transfer = this.db.transaction(() => {
            const agent = this.db.prepare(`
              SELECT a.id, a.parent_key, k.user_id AS source_user_id
              FROM agents a
              LEFT JOIN api_keys k ON k.id = a.parent_key
              WHERE a.id = ?
            `).get(agentId) as { id: string; parent_key: string; source_user_id: string | null } | undefined;
            if (!agent) throw new Error('agent_not_found');

            const destinationUser = this.db.prepare('SELECT id FROM users WHERE id = ?').get(destinationUserId) as { id: string } | undefined;
            if (!destinationUser) throw new Error('destination_user_not_found');

            const destinationParentKey = this.getActiveApiKeyForUser(destinationUserId);
            if (!destinationParentKey) throw new Error('destination_parent_key_not_found');
            if (agent.parent_key === destinationParentKey.id) throw new Error('agent_already_owned_by_destination');

            this.db.prepare('UPDATE agents SET parent_key = ? WHERE id = ?').run(destinationParentKey.id, agentId);

            const transferredAt = new Date().toISOString();
            const result: TransferAgentOwnershipResult = {
                agent_id: agentId,
                source_user_id: agent.source_user_id,
                source_parent_key_id: agent.parent_key,
                destination_user_id: destinationUserId,
                destination_parent_key_id: destinationParentKey.id,
                transferred_at: transferredAt,
            };
            this.db.prepare(`
              INSERT INTO notification_events (id, user_id, parent_key_id, type, metadata, created_at)
              VALUES (@id, @user_id, @parent_key_id, @type, @metadata, @created_at)
            `).run({
                id: generateId('notification-event'),
                user_id: destinationUserId,
                parent_key_id: destinationParentKey.id,
                type: 'agent_ownership_transferred',
                metadata: JSON.stringify({
                    agent_id: result.agent_id,
                    actor_user_id: actorUserId,
                    source_user_id: result.source_user_id,
                    source_parent_key_id: result.source_parent_key_id,
                    destination_user_id: result.destination_user_id,
                    destination_parent_key_id: result.destination_parent_key_id,
                    reason: reason || null,
                }),
                created_at: transferredAt,
            });
            return result;
        });
        return transfer();
    }

    private migrateAgentModelPoliciesFromYaml(): void {
        const agents = this.db.prepare('SELECT id, yaml FROM agents').all() as Array<{ id: string; yaml: string }>;
        const migrate = this.db.transaction((rows: typeof agents) => {
            for (const agent of rows) {
                this.migrateAgentModelPolicyFromYaml(agent.id, agent.yaml);
            }
        });
        migrate(agents);
    }

    private migrateAgentModelPolicyFromYaml(agentId: string, agentYaml: string): void {
        const hasSetting = this.db.prepare('SELECT 1 FROM agent_model_settings WHERE agent_id = ?').get(agentId);
        const hasRestriction = this.db.prepare('SELECT 1 FROM agent_model_restrictions WHERE agent_id = ? LIMIT 1').get(agentId);
        if (hasSetting || hasRestriction) return;
        const policy = modelPolicyFromYaml(agentYaml);
        if (!policy.default_provider && !policy.default_model && policy.allowed_models.length === 0) return;

        const resolvedProvider = policy.default_provider
            ?? this.resolveUniqueProviderForModel(policy.default_model);
        const now = new Date().toISOString();

        if (resolvedProvider && policy.default_model) {
            this.db.prepare(`
              INSERT INTO agent_model_settings (agent_id, default_provider, default_model, created_at, updated_at)
              VALUES (@agent_id, @default_provider, @default_model, @created_at, @updated_at)
            `).run({
                agent_id: agentId,
                default_provider: resolvedProvider,
                default_model: policy.default_model,
                created_at: now,
                updated_at: now,
            });
        }
        if (policy.allowed_models.length) {
            const insert = this.db.prepare(`
              INSERT INTO agent_model_restrictions (id, agent_id, provider, model, created_at)
              VALUES (@id, @agent_id, @provider, @model, @created_at)
            `);
            for (const item of policy.allowed_models) {
                insert.run({
                    id: `${agentId}:${item.provider}:${item.model || '*'}`,
                    agent_id: agentId,
                    provider: item.provider,
                    model: item.model ?? null,
                    created_at: now,
                });
            }
        }
    }

    private resolveUniqueProviderForModel(model: string | null): string | null {
        if (!model) return null;
        const rows = this.db.prepare(`
          SELECT DISTINCT provider
          FROM provider_models
          WHERE enabled = 1 AND model = ?
        `).all(model) as Array<{ provider: string }>;
        return rows.length === 1 ? rows[0].provider : null;
    }

    private recordParentPolicyChange(parentKeyId: string, before: ProviderModelRecord[], after: ProviderModelRecord[]): void {
        const afterKeys = new Set(after.map(model => `${model.provider}:${model.model}`));
        const removed = before.filter(model => !afterKeys.has(`${model.provider}:${model.model}`));
        if (removed.length === 0) return;

        const parentKey = this.db.prepare('SELECT user_id FROM api_keys WHERE id = ?').get(parentKeyId) as { user_id: string | null } | undefined;
        const metadata = JSON.stringify({
            parent_key_id: parentKeyId,
            removed_models: removed.map(model => ({ provider: model.provider, model: model.model })),
        });
        const now = new Date().toISOString();
        this.db.prepare(`
          INSERT INTO notification_events (id, user_id, parent_key_id, type, metadata, created_at)
          VALUES (@id, @user_id, @parent_key_id, @type, @metadata, @created_at)
        `).run({
            id: generateId('notification-event'),
            user_id: parentKey?.user_id ?? null,
            parent_key_id: parentKeyId,
            type: 'model_policy_changed',
            metadata,
            created_at: now,
        });

        if (!parentKey?.user_id) return;
        const existingUnread = this.db.prepare(`
          SELECT id
          FROM notifications
          WHERE user_id = ?
            AND type = ?
            AND metadata = ?
            AND read_at IS NULL
          LIMIT 1
        `).get(parentKey.user_id, 'model_policy_changed', metadata);
        if (existingUnread) return;
        this.db.prepare(`
          INSERT INTO notifications (id, user_id, type, message, metadata, created_at)
          VALUES (@id, @user_id, @type, @message, @metadata, @created_at)
        `).run({
            id: generateId('notification'),
            user_id: parentKey.user_id,
            type: 'model_policy_changed',
            message: `${removed.length} model option${removed.length === 1 ? '' : 's'} removed by admin policy.`,
            metadata,
            created_at: now,
        });
    }

    createAgent(params: { id: string; agent_key: string; parent_key: string; yaml: string; created_by?: string | null }): Agent {
        const created_at = Math.floor(Date.now() / 1000);
        this.stmtInsert.run({ ...params, created_by: params.created_by ?? null, created_at });
        this.migrateAgentModelPolicyFromYaml(params.id, params.yaml);
        return this.getById(params.id)!;
    }

    getByKey(agentKey: string): Agent | null {
        const row = this.stmtGetByKey.get(agentKey) as DbAgentRow | undefined;
        return row ? toAgent(row) : null;
    }

    getById(agentId: string): Agent | null {
        const row = this.stmtGetById.get(agentId) as DbAgentRow | undefined;
        return row ? toAgent(row) : null;
    }

    /** Get agent only if owned by parentKey */
    getOwned(agentId: string, parentKey: string): Agent | null {
        const row = this.stmtGetOwned.get(agentId, parentKey) as DbAgentRow | undefined;
        return row ? toAgent(row) : null;
    }

    listByParent(parentKey: string): Agent[] {
        return (this.stmtListByParent.all(parentKey) as DbAgentRow[]).map(toAgent);
    }

    /**
     * Update an owned agent and bump its revision. Returns 'conflict' when expectedRevision
     * is given and no longer current.
     */
    updateAgent(
        agentId: string,
        parentKey: string,
        changes: AgentStateUpdate,
        expectedRevision?: number,
    ): Agent | 'conflict' | null {
        const existing = this.getOwned(agentId, parentKey);
        if (!existing) return null;
        if (expectedRevision !== undefined && expectedRevision !== existing.revision) return 'conflict';
        const result = this.stmtUpdate.run({
            id: agentId,
            parent_key: parentKey,
            yaml: changes.yaml ?? existing.yaml,
            enabled: (changes.enabled ?? existing.enabled) ? 1 : 0,
            archived: (changes.archived ?? existing.archived) ? 1 : 0,
            updated_at: Math.floor(Date.now() / 1000),
            expected_revision: existing.revision,
        });
        if (result.changes === 0) return 'conflict';
        return this.getOwned(agentId, parentKey);
    }

    /** Replace the agent_key of an owned agent. Returns updated row or null. */
    rotateKey(agentId: string, parentKey: string, newKey: string): Agent | null {
        const existing = this.getOwned(agentId, parentKey);
        if (!existing) return null;
        this.stmtRotateKey.run({ id: agentId, parent_key: parentKey, new_key: newKey });
        return { ...existing, agent_key: newKey };
    }

    /** Delete agent only if owned by parentKey. Returns true if deleted. */
    deleteAgent(agentId: string, parentKey: string): boolean {
        return this.db.transaction(() => {
            const result = this.stmtDeleteOwned.run(agentId, parentKey);
            if (result.changes === 0) return false;
            this.db.prepare('DELETE FROM agent_secrets WHERE agent_id = ?').run(agentId);
            return true;
        })();
    }

    /** Upsert secrets for an agent; a null value deletes that secret. */
    setAgentSecrets(agentId: string, secrets: Record<string, string | null>): void {
        const upsert = this.db.prepare(`
          INSERT INTO agent_secrets (agent_id, name, value, updated_at)
          VALUES (?, ?, ?, datetime('now'))
          ON CONFLICT(agent_id, name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `);
        const remove = this.db.prepare('DELETE FROM agent_secrets WHERE agent_id = ? AND name = ?');
        this.db.transaction(() => {
            for (const [name, value] of Object.entries(secrets)) {
                if (value === null) remove.run(agentId, name);
                else upsert.run(agentId, name, value);
            }
        })();
    }

    getAgentSecrets(agentId: string): Record<string, string> {
        const rows = this.db.prepare('SELECT name, value FROM agent_secrets WHERE agent_id = ?').all(agentId) as { name: string; value: string }[];
        return Object.fromEntries(rows.map(r => [r.name, r.value]));
    }

    listAgentSecretNames(agentId: string): string[] {
        const rows = this.db.prepare('SELECT name FROM agent_secrets WHERE agent_id = ? ORDER BY name').all(agentId) as { name: string }[];
        return rows.map(r => r.name);
    }
}

// Singleton instance
export const agentStore = new AgentStore();

export function normalizeProviderModelSelections(selections: ProviderModelSelection[]): ProviderModelSelection[] {
    const seen = new Set<string>();
    const normalized: ProviderModelSelection[] = [];
    for (const selection of selections) {
        if (!selection || typeof selection.provider !== 'string') continue;
        const provider = selection.provider.trim();
        const rawModel = typeof selection.model === 'string' ? selection.model.trim() : null;
        if (!provider) continue;
        const key = `${provider}:${rawModel || '*'}`;
        if (seen.has(key)) continue;
        seen.add(key);
        normalized.push({ provider, model: rawModel || null });
    }
    return normalized;
}

// Registry ids can be provider-prefixed (`openai/gpt-4o`) while a caller usually names the bare
// model, so both forms have to count. Kept next to selectionAllows because the two are easy to
// confuse: this matches a discovered record, that matches a policy selection, and only this one has
// the id fallback.
export function modelRecordMatches(record: ProviderModelRecord, model: string): boolean {
    return record.model === model || record.id === model;
}

export function findProviderModel(records: ProviderModelRecord[], provider: string, model: string): ProviderModelRecord | undefined {
    return records.find(record => record.provider === provider && modelRecordMatches(record, model));
}

// Exported so the routes ask "is this pair allowed?" the same way the filter does. A second copy of
// this rule is how a policy check and the filter it guards drift apart.
export function selectionAllows(selections: ProviderModelSelection[], provider: string, model: string): boolean {
    return selections.some(selection => (
        selection.provider === provider && (!selection.model || selection.model === model)
    ));
}

// Name-based allowlists: a model is only treated as tool-capable when it is known to call tools
// reliably, because an MCP agent on an unreliable model silently skips required tool calls.
const TOOL_CAPABLE_MODEL_PATTERNS: RegExp[] = [
    /^gpt-4(o|\.1)?(-|$)/,
    /^gpt-5/,
    /^o[34](-|$)/,
    /^o1(-\d{4}|$)/,
    /^claude-(3|sonnet|opus|haiku)/,
    // Ollama: exact vetted families only, so variants like `llama3.2-vision` stay excluded.
    /^(llama3\.[123]|llama4|qwen2\.5|qwen2\.5-coder|qwen3|mistral-nemo|mistral-small(3\.\d)?|mistral-large|command-r|command-r-plus|hermes3|granite3(\.\d)?-dense|gpt-oss|firefunction-v2)(:|$)/,
];
const NON_TOOL_MODEL_PATTERNS: RegExp[] = [
    /(realtime|audio|transcribe|tts|search|image|embedding|vision-preview)/,
    /[:-]base([-_.]|$)/,
];
const MCP_RECOMMENDED_MODEL_PATTERNS: RegExp[] = [
    /^gpt-4o(-\d|$)/,
    /^gpt-4\.1(-\d|$)/,
    /^gpt-5(?!.*nano)/,
    /^claude-(3-5-sonnet|3-7-sonnet|sonnet-4|opus-4)/,
];

export function modelCapabilities(model: string): { supports_tool_calls: boolean; recommended_for_mcp: boolean } {
    const name = model.trim().toLowerCase().split('/').pop() ?? '';
    const supports = TOOL_CAPABLE_MODEL_PATTERNS.some(pattern => pattern.test(name))
        && !NON_TOOL_MODEL_PATTERNS.some(pattern => pattern.test(name));
    return {
        supports_tool_calls: supports,
        recommended_for_mcp: supports && MCP_RECOMMENDED_MODEL_PATTERNS.some(pattern => pattern.test(name)),
    };
}

export function yamlHasMcpServers(agentYaml: string): boolean {
    try {
        const value = yaml.parse(agentYaml) as { mcp_servers?: unknown } | null;
        return Array.isArray(value?.mcp_servers) && value.mcp_servers.length > 0;
    } catch {
        return false;
    }
}

function modelPolicyFromYaml(agentYaml: string): AgentModelPolicy {
    let parsed: Record<string, unknown> = {};
    try {
        const value = yaml.parse(agentYaml);
        if (value && typeof value === 'object') parsed = value as Record<string, unknown>;
    } catch {
        return { default_provider: null, default_model: null, updated_at: null, allowed_models: [], source: 'none' };
    }

    let defaultProvider = typeof parsed.provider === 'string' && parsed.provider.trim()
        ? parsed.provider.trim()
        : null;
    let defaultModel = typeof parsed.model === 'string' && parsed.model.trim()
        ? parsed.model.trim()
        : null;
    if (defaultModel?.includes('/') && !defaultProvider) {
        const [provider, ...modelParts] = defaultModel.split('/');
        defaultProvider = provider || null;
        defaultModel = modelParts.join('/') || defaultModel;
    }
    const allowedModels = Array.isArray(parsed.allowedModels)
        ? normalizeProviderModelSelections(parsed.allowedModels.map(item => {
            if (!item || typeof item !== 'object') return { provider: '' };
            const record = item as Record<string, unknown>;
            return {
                provider: typeof record.provider === 'string' ? record.provider : '',
                model: typeof record.model === 'string' ? record.model : null,
            };
        }))
        : [];

    return {
        default_provider: defaultProvider,
        default_model: defaultModel,
        updated_at: null,
        allowed_models: allowedModels,
        source: 'legacy_yaml',
    };
}
