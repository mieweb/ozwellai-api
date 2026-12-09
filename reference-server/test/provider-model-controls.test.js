import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { waitForServer } from './helpers/wait-for-server.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const PORT = 3342;
const BASE = `http://localhost:${PORT}`;
const HEADERS = {
    'x-user': 'admin-user',
    'x-preferred-username': 'testadmin',
    'x-user-first-name': 'Test',
    'x-user-last-name': 'Admin',
    'x-email': 'test-admin@example.test',
    'x-groups': 'ldapusers',
};
const H_JSON = { 'Content-Type': 'application/json', ...HEADERS };
const H_YAML = { 'Content-Type': 'application/yaml', ...HEADERS };

function startServer({ admin = false, extraEnv = {} } = {}) {
    const tmp = mkdtempSync(path.join(tmpdir(), 'ozwell-provider-model-test-'));
    const dbPath = path.join(tmp, 'ozwell.db');
    const server = spawn(process.execPath, ['dist/reference-server/src/server.js'], {
        cwd: process.cwd(),
        stdio: 'pipe',
        detached: true,
        env: {
            ...process.env,
            PORT: String(PORT),
            DB_PATH: dbPath,
            TRUST_FORWARD_AUTH_HEADERS: 'true',
            ADMIN_EXTERNAL_USER_IDS: admin ? 'admin-user' : '',
            ALLOW_MOCK: 'true',
            LLM_BASE_URL: '',
            LLM_API_KEY: '',
            LLM_PROVIDER: '',
            OPENAI_API_KEY: '',
            ANTHROPIC_API_KEY: '',
            OLLAMA_BASE_URL: '',
            MODEL_DISCOVERY_REFRESH_MS: '0',
            NODE_ENV: 'development',
            ...extraEnv,
        },
    });
    return { server, tmp, dbPath };
}

function stopServer(server, tmp) {
    try { if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F']); else process.kill(-server.pid, 'SIGKILL'); } catch { /* ignore */ }
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}

async function startGateway(modelsByProvider = { openai: ['gpt-4o-mini', 'gpt-4o'] }, { truncated = false } = {}) {
    let chatCount = 0;
    let modelCount = 0;
    let lastBody = null;
    let lastHeaders = null;
    const server = createServer((req, res) => {
        if (req.method === 'GET' && req.url === '/v1/models') {
            modelCount += 1;
            const provider = req.headers['x-portkey-provider'];
            const models = modelsByProvider[provider] || [];
            if (!models.length) {
                res.writeHead(404, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ error: { message: 'provider unavailable' } }));
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
                object: 'list',
                data: models.map(id => ({ id, object: 'model', owned_by: provider })),
            }));
            return;
        }

        if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
            res.writeHead(404).end();
            return;
        }

        let raw = '';
        req.on('data', chunk => { raw += chunk; });
        req.on('end', () => {
            chatCount += 1;
            lastHeaders = req.headers;
            lastBody = JSON.parse(raw);
            if (truncated && lastBody.stream) {
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                const chunk = (delta, finish_reason = null) => ({ id: 'chatcmpl_trunc', object: 'chat.completion.chunk', created: 1, model: lastBody.model, choices: [{ index: 0, delta, finish_reason }] });
                res.write(`data: ${JSON.stringify(chunk({ role: 'assistant' }))}\n\n`);
                if (truncated === 'toolCall') {
                    res.write(`data: ${JSON.stringify(chunk({ tool_calls: [{ index: 0, id: 'call_t', type: 'function', function: { name: 'set_form', arguments: '{"fields":[{"ty' } }] }))}\n\n`);
                }
                res.write(`data: ${JSON.stringify(chunk({}, 'length'))}\n\n`);
                res.end('data: [DONE]\n\n');
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
                id: 'chatcmpl_provider_test',
                object: 'chat.completion',
                created: 1,
                model: lastBody.model,
                choices: [truncated === 'toolCall'
                    ? { index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_t', type: 'function', function: { name: 'set_form', arguments: '{"fields":[{"ty' } }] }, finish_reason: 'length' }
                    : truncated
                    ? { index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'length' }
                    : { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            }));
        });
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    return {
        baseURL: `http://127.0.0.1:${server.address().port}`,
        getChatCount: () => chatCount,
        getModelCount: () => modelCount,
        getLastBody: () => lastBody,
        getLastHeaders: () => lastHeaders,
        close: () => new Promise(resolve => server.close(resolve)),
    };
}

function activeKey(dbPath) {
    const db = new Database(dbPath);
    try {
        const user = db.prepare('SELECT id FROM users WHERE external_user_id = ?').get('admin-user');
        return db.prepare(`
          SELECT id, key FROM api_keys
          WHERE user_id = ? AND COALESCE(status, 'active') = 'active' AND revoked_at IS NULL
        `).get(user.id);
    } finally {
        db.close();
    }
}

test('provider models — discovery populates provider-aware registry and effective uses cache', async () => {
    const gateway = await startGateway({
        openai: ['gpt-4o-mini', 'text-embedding-3-small'],
        anthropic: ['claude-sonnet-4-5'],
    });
    const { server, tmp, dbPath } = startServer({
        extraEnv: {
            LLM_BASE_URL: gateway.baseURL,
            LLM_API_KEY: 'test-key',
            LLM_PROVIDER: 'openai',
        },
    });
    try {
        await waitForServer(server, BASE);
        await fetch(`${BASE}/v1/manager/me`, { headers: HEADERS });

        const models = await fetch(`${BASE}/v1/manager/models`, { headers: HEADERS });
        assert.equal(models.status, 200);
        assert.deepEqual(
            (await models.json()).data.map(model => `${model.provider}/${model.model}`),
            ['openai/gpt-4o-mini', 'openai/text-embedding-3-small', 'anthropic/claude-sonnet-4-5'],
        );

        const key = activeKey(dbPath);
        const before = gateway.getModelCount();
        const effective = await fetch(`${BASE}/v1/models/effective`, {
            headers: { Authorization: `Bearer ${key.key}` },
        });
        assert.equal(effective.status, 200);
        assert.deepEqual(
            (await effective.json()).data.map(model => `${model.provider}/${model.model}`),
            ['openai/gpt-4o-mini', 'openai/text-embedding-3-small', 'anthropic/claude-sonnet-4-5'],
        );
        assert.equal(gateway.getModelCount(), before);
    } finally {
        stopServer(server, tmp);
        await gateway.close();
    }
});

test('provider models — agents with MCP servers only offer tool-capable models', async () => {
    const gateway = await startGateway({
        openai: ['gpt-4o-mini', 'gpt-4o', 'gpt-3.5-turbo-instruct'],
        ollama: ['llama2', 'llama3.1:8b-instruct-q4_K_M', 'qwen2.5-coder:3b-base-q8_0', 'llama3.2-vision:11b'],
    });
    const { server, tmp, dbPath } = startServer({
        extraEnv: { LLM_BASE_URL: gateway.baseURL, LLM_API_KEY: 'test-key', LLM_PROVIDER: 'openai' },
    });
    const mcpYaml = (model) => `name: MCP Agent
instructions: Use tools.
${model ? `model: ${model}\n` : ''}mcp_servers:
  - name: notes
    url: https://mcp.example.test/mcp
`;
    const effectiveFor = async (agentKey) => {
        const res = await fetch(`${BASE}/v1/models/effective`, { headers: { Authorization: `Bearer ${agentKey}` } });
        assert.equal(res.status, 200);
        return res.json();
    };
    try {
        await waitForServer(server, BASE);
        await fetch(`${BASE}/v1/manager/me`, { headers: HEADERS });
        assert.equal((await fetch(`${BASE}/v1/manager/models`, { headers: HEADERS })).status, 200);
        const key = activeKey(dbPath);

        const all = await (await fetch(`${BASE}/v1/models/effective`, { headers: { Authorization: `Bearer ${key.key}` } })).json();
        const caps = Object.fromEntries(all.data.map(m => [m.model, [m.supports_tool_calls, m.recommended_for_mcp]]));
        assert.deepEqual(caps, {
            'gpt-4o-mini': [true, false],
            'gpt-4o': [true, true],
            'gpt-3.5-turbo-instruct': [false, false],
            llama2: [false, false],
            'llama3.1:8b-instruct-q4_K_M': [true, false],
            'qwen2.5-coder:3b-base-q8_0': [false, false],
            'llama3.2-vision:11b': [false, false],
        });

        // Without MCP servers every model stays available.
        let res = await fetch(`${BASE}/v1/manager/agents`, { method: 'POST', headers: H_YAML, body: 'name: Plain\ninstructions: Hi\n' });
        assert.equal(res.status, 201);
        const plain = await effectiveFor((await res.json()).agent_key);
        assert.equal(plain.mcp_enabled, false);
        assert.equal(plain.data.length, 7);

        // Adding MCP servers is refused while the stored policy pins an incompatible model.
        const plainId = (await (await fetch(`${BASE}/v1/manager/agents`, { headers: HEADERS })).json()).data[0].id;
        res = await fetch(`${BASE}/v1/manager/agents/${plainId}/model-policy`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({ default_model: { provider: 'ollama', model: 'llama2' } }),
        });
        assert.equal(res.status, 200);
        const current = await fetch(`${BASE}/v1/manager/agents/${plainId}`, { headers: HEADERS });
        res = await fetch(`${BASE}/v1/manager/agents/${plainId}`, {
            method: 'PUT',
            headers: { ...H_YAML, 'If-Match': current.headers.get('etag') },
            body: mcpYaml(null).replace('MCP Agent', 'Plain'),
        });
        assert.equal(res.status, 400);
        assert.equal((await res.json()).error.code, 'model_not_tool_capable');

        // Policy checks hide other tenants' agents behind 404.
        res = await fetch(`${BASE}/v1/manager/agents/agent_missing/model-policy`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({ default_model: { provider: 'ollama', model: 'llama2' } }),
        });
        assert.equal(res.status, 404);

        // An MCP agent cannot pin a model that does not support tool calls.
        res = await fetch(`${BASE}/v1/manager/agents`, { method: 'POST', headers: H_YAML, body: mcpYaml('llama2') });
        assert.equal(res.status, 400);
        assert.equal((await res.json()).error.code, 'model_not_tool_capable');

        res = await fetch(`${BASE}/v1/manager/agents`, { method: 'POST', headers: H_YAML, body: mcpYaml(null) });
        assert.equal(res.status, 201);
        const { agent_id, agent_key } = await res.json();
        const mcp = await effectiveFor(agent_key);
        assert.equal(mcp.mcp_enabled, true);
        assert.deepEqual(mcp.data.map(m => m.model), ['gpt-4o-mini', 'gpt-4o', 'llama3.1:8b-instruct-q4_K_M']);

        // Policy updates are validated against tool capability.
        res = await fetch(`${BASE}/v1/manager/agents/${agent_id}/model-policy`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({ allowed_models: [{ provider: 'ollama', model: 'llama2' }] }),
        });
        assert.equal(res.status, 400);
        assert.equal((await res.json()).error.code, 'model_not_tool_capable');

        // A single recommended model can be pinned.
        res = await fetch(`${BASE}/v1/manager/agents/${agent_id}/model-policy`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({
                default_model: { provider: 'openai', model: 'gpt-4o' },
                allowed_models: [{ provider: 'openai', model: 'gpt-4o' }],
            }),
        });
        assert.equal(res.status, 200);
        assert.deepEqual((await effectiveFor(agent_key)).data.map(m => m.model), ['gpt-4o']);

        // Chat rejects an incompatible model for the MCP agent before calling the gateway.
        const chatsBefore = gateway.getChatCount();
        res = await fetch(`${BASE}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${agent_key}` },
            body: JSON.stringify({ model: 'llama2', provider: 'ollama', messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.equal(res.status, 403);
        assert.equal((await res.json()).error.code, 'model_not_allowed');
        assert.equal(gateway.getChatCount(), chatsBefore);
    } finally {
        stopServer(server, tmp);
        await gateway.close();
    }
});

test('provider models — parent and agent restrictions narrow consumer choices', async () => {
    const { server, tmp, dbPath } = startServer({ admin: true });
    try {
        await waitForServer(server, BASE);
        await fetch(`${BASE}/v1/manager/me`, { headers: HEADERS });
        const key = activeKey(dbPath);

        const parentPolicy = await fetch(`${BASE}/v1/manager/admin/parent-keys/${key.id}/model-restrictions`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({
                allowed_models: [
                    { provider: 'openai', model: 'gpt-4o-mini' },
                    { provider: 'openai', model: 'gpt-4o' },
                ],
            }),
        });
        assert.equal(parentPolicy.status, 200);

        const create = await fetch(`${BASE}/v1/manager/agents`, {
            method: 'POST',
            headers: H_YAML,
            body: `name: Narrow Agent
instructions: Test model restrictions
`,
        });
        assert.equal(create.status, 201);
        const { agent_id, agent_key } = await create.json();

        const agentPolicy = await fetch(`${BASE}/v1/manager/agents/${agent_id}/model-policy`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({
                default_model: { provider: 'openai', model: 'gpt-4o-mini' },
                allowed_models: [{ provider: 'openai', model: 'gpt-4o-mini' }],
            }),
        });
        assert.equal(agentPolicy.status, 200);

        const agentConfig = await fetch(`${BASE}/v1/agents/me`, {
            headers: { Authorization: `Bearer ${agent_key}` },
        });
        assert.equal(agentConfig.status, 200);
        assert.deepEqual((await agentConfig.json()).default_model, {
            provider: 'openai',
            model: 'gpt-4o-mini',
        });

        const effective = await fetch(`${BASE}/v1/models/effective`, {
            headers: { Authorization: `Bearer ${agent_key}` },
        });
        assert.equal(effective.status, 200);
        assert.deepEqual(
            (await effective.json()).data.map(model => `${model.provider}/${model.model}`),
            ['openai/gpt-4o-mini'],
        );
    } finally {
        stopServer(server, tmp);
    }
});

test('provider models — chat enforces allowed provider/model before gateway call', async () => {
    const gateway = await startGateway();
    const { server, tmp, dbPath } = startServer({
        admin: true,
        extraEnv: {
            LLM_BASE_URL: gateway.baseURL,
            LLM_API_KEY: 'test-key',
            LLM_MODEL: 'gpt-4o',
            ALLOW_MOCK: '',
        },
    });
    try {
        await waitForServer(server, BASE);
        await fetch(`${BASE}/v1/manager/me`, { headers: HEADERS });
        const key = activeKey(dbPath);

        const policy = await fetch(`${BASE}/v1/manager/admin/parent-keys/${key.id}/model-restrictions`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({ allowed_models: [{ provider: 'openai', model: 'gpt-4o' }] }),
        });
        assert.equal(policy.status, 200);

        const allowed = await fetch(`${BASE}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
            body: JSON.stringify({
                provider: 'openai',
                model: 'gpt-4o',
                messages: [{ role: 'user', content: 'allowed' }],
            }),
        });
        assert.equal(allowed.status, 200);
        assert.equal(gateway.getLastHeaders()['x-portkey-provider'], 'openai');
        assert.equal(gateway.getLastBody().model, 'gpt-4o');
        assert.equal(gateway.getLastBody().temperature, 0.7);

        const blocked = await fetch(`${BASE}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
            body: JSON.stringify({
                provider: 'openai',
                model: 'gpt-4o-mini',
                messages: [{ role: 'user', content: 'blocked' }],
            }),
        });
        assert.equal(blocked.status, 403);
        assert.equal((await blocked.json()).error.code, 'model_not_allowed');
        assert.equal(gateway.getChatCount(), 1);
    } finally {
        stopServer(server, tmp);
        await gateway.close();
    }
});

test('provider models — anthropic chat requests include default max_tokens', async () => {
    const gateway = await startGateway({
        anthropic: ['claude-sonnet-4-6'],
    });
    const { server, tmp, dbPath } = startServer({
        extraEnv: {
            LLM_BASE_URL: gateway.baseURL,
            LLM_API_KEY: 'test-key',
            LLM_MODEL: 'claude-sonnet-4-6',
            ALLOW_MOCK: '',
        },
    });
    try {
        await waitForServer(server, BASE);
        await fetch(`${BASE}/v1/manager/me`, { headers: HEADERS });
        const models = await fetch(`${BASE}/v1/manager/models`, { headers: HEADERS });
        assert.equal(models.status, 200);
        const key = activeKey(dbPath);

        const response = await fetch(`${BASE}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
            body: JSON.stringify({
                provider: 'anthropic',
                model: 'claude-sonnet-4-6',
                messages: [{ role: 'user', content: 'hello' }],
            }),
        });
        assert.equal(response.status, 200);
        assert.equal(gateway.getLastHeaders()['x-portkey-provider'], 'anthropic');
        assert.equal(gateway.getLastBody().model, 'claude-sonnet-4-6');
        assert.equal(gateway.getLastBody().max_tokens, 8192);
        assert.equal(gateway.getLastBody().temperature, undefined);
    } finally {
        stopServer(server, tmp);
        await gateway.close();
    }
});

test('provider models — gateway replies cut off with no output or mid tool call surface response_incomplete', async () => {
  for (const truncated of ['empty', 'toolCall']) {
    const gateway = await startGateway({ openai: ['gpt-4o-mini'] }, { truncated });
    const { server, tmp, dbPath } = startServer({
        extraEnv: { LLM_BASE_URL: gateway.baseURL, LLM_API_KEY: 'test-key', LLM_MODEL: 'gpt-4o-mini', ALLOW_MOCK: '' },
    });
    try {
        await waitForServer(server, BASE);
        await fetch(`${BASE}/v1/manager/me`, { headers: HEADERS });
        await fetch(`${BASE}/v1/manager/models`, { headers: HEADERS });
        const key = activeKey(dbPath);
        const post = (body) => fetch(`${BASE}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
            body: JSON.stringify({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hello' }], ...body }),
        });

        const nonStream = await post({});
        assert.equal(nonStream.status, 502, truncated);
        assert.equal((await nonStream.json()).error.code, 'response_incomplete');

        const streamed = await (await post({ stream: true })).text();
        assert.match(streamed, /event: error\ndata: [^\n]*"response_incomplete"/);
    } finally {
        stopServer(server, tmp);
        await gateway.close();
    }
  }
});

test('provider models — anthropic agent temperature is not forwarded', async () => {
    const gateway = await startGateway({
        anthropic: ['claude-sonnet-5'],
    });
    const { server, tmp } = startServer({
        extraEnv: {
            LLM_BASE_URL: gateway.baseURL,
            LLM_API_KEY: 'test-key',
            LLM_MODEL: 'claude-sonnet-5',
            ALLOW_MOCK: '',
        },
    });
    try {
        await waitForServer(server, BASE);
        await fetch(`${BASE}/v1/manager/me`, { headers: HEADERS });
        const models = await fetch(`${BASE}/v1/manager/models`, { headers: HEADERS });
        assert.equal(models.status, 200);

        const create = await fetch(`${BASE}/v1/manager/agents`, {
            method: 'POST',
            headers: H_YAML,
            body: `name: Anthropic Temperature Agent
instructions: Test Anthropic request params
provider: anthropic
model: claude-sonnet-5
temperature: 0.7
`,
        });
        assert.equal(create.status, 201);
        const { agent_key } = await create.json();

        const response = await fetch(`${BASE}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${agent_key}` },
            body: JSON.stringify({
                provider: 'anthropic',
                model: 'claude-sonnet-5',
                messages: [{ role: 'user', content: 'hello' }],
            }),
        });
        assert.equal(response.status, 200);
        assert.equal(gateway.getLastHeaders()['x-portkey-provider'], 'anthropic');
        assert.equal(gateway.getLastBody().model, 'claude-sonnet-5');
        assert.equal(gateway.getLastBody().max_tokens, 8192);
        assert.equal(gateway.getLastBody().temperature, undefined);
    } finally {
        stopServer(server, tmp);
        await gateway.close();
    }
});

test('provider models — ambiguous legacy model-only request requires provider', async () => {
    const gateway = await startGateway({
        openai: ['shared-model'],
        anthropic: ['shared-model'],
    });
    const { server, tmp, dbPath } = startServer({
        extraEnv: {
            LLM_BASE_URL: gateway.baseURL,
            LLM_API_KEY: 'test-key',
            LLM_MODEL: 'shared-model',
            ALLOW_MOCK: '',
        },
    });
    try {
        await waitForServer(server, BASE);
        await fetch(`${BASE}/v1/manager/me`, { headers: HEADERS });
        const models = await fetch(`${BASE}/v1/manager/models`, { headers: HEADERS });
        assert.equal(models.status, 200);
        const key = activeKey(dbPath);

        const response = await fetch(`${BASE}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
            body: JSON.stringify({
                model: 'shared-model',
                messages: [{ role: 'user', content: 'ambiguous' }],
            }),
        });
        assert.equal(response.status, 400);
        assert.equal((await response.json()).error.code, 'provider_required');
        assert.equal(gateway.getChatCount(), 0);
    } finally {
        stopServer(server, tmp);
        await gateway.close();
    }
});

test('provider models — unavailable agent default returns configured-model error', async () => {
    const gateway = await startGateway({
        openai: ['gpt-4o-mini'],
    });
    const { server, tmp } = startServer({
        extraEnv: {
            LLM_BASE_URL: gateway.baseURL,
            LLM_API_KEY: 'test-key',
            LLM_MODEL: 'gpt-4o-mini',
            ALLOW_MOCK: '',
        },
    });
    try {
        await waitForServer(server, BASE);
        await fetch(`${BASE}/v1/manager/me`, { headers: HEADERS });
        const models = await fetch(`${BASE}/v1/manager/models`, { headers: HEADERS });
        assert.equal(models.status, 200);

        const create = await fetch(`${BASE}/v1/manager/agents`, {
            method: 'POST',
            headers: H_YAML,
            body: `name: Legacy Missing Model Agent
instructions: Test unavailable model
model: gpt-oss:latest
`,
        });
        assert.equal(create.status, 201);
        const { agent_key } = await create.json();

        const response = await fetch(`${BASE}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${agent_key}` },
            body: JSON.stringify({
                messages: [{ role: 'user', content: 'hello' }],
            }),
        });
        assert.equal(response.status, 400);
        assert.equal((await response.json()).error.code, 'configured_model_unavailable');
        assert.equal(gateway.getChatCount(), 0);
    } finally {
        stopServer(server, tmp);
        await gateway.close();
    }
});

test('provider models — unavailable provider/model agent default returns configured-model error', async () => {
    const gateway = await startGateway({
        openai: ['gpt-4o-mini'],
    });
    const { server, tmp } = startServer({
        extraEnv: {
            LLM_BASE_URL: gateway.baseURL,
            LLM_API_KEY: 'test-key',
            LLM_MODEL: 'gpt-4o-mini',
            ALLOW_MOCK: '',
        },
    });
    try {
        await waitForServer(server, BASE);
        await fetch(`${BASE}/v1/manager/me`, { headers: HEADERS });
        const models = await fetch(`${BASE}/v1/manager/models`, { headers: HEADERS });
        assert.equal(models.status, 200);

        const create = await fetch(`${BASE}/v1/manager/agents`, {
            method: 'POST',
            headers: H_YAML,
            body: `name: Legacy Missing Provider Model Agent
instructions: Test unavailable provider model
provider: ollama
model: gpt-oss:latest
`,
        });
        assert.equal(create.status, 201);
        const { agent_key } = await create.json();

        const response = await fetch(`${BASE}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${agent_key}` },
            body: JSON.stringify({
                messages: [{ role: 'user', content: 'hello' }],
            }),
        });
        assert.equal(response.status, 400);
        assert.equal((await response.json()).error.code, 'configured_model_unavailable');
        assert.equal(gateway.getChatCount(), 0);
    } finally {
        stopServer(server, tmp);
        await gateway.close();
    }
});

const modelIds = payload => payload.data.map(model => `${model.provider}/${model.model}`);
const selectionIds = selections => selections.map(item => `${item.provider}/${item.model || '*'}`);

test('provider models — server-wide policy narrows listings and stacks with parent and agent policies', async () => {
    const gateway = await startGateway({
        openai: ['gpt-4o', 'gpt-4o-mini'],
        anthropic: ['claude-sonnet-4-6'],
    });
    const { server, tmp, dbPath } = startServer({
        admin: true,
        extraEnv: {
            LLM_BASE_URL: gateway.baseURL,
            LLM_API_KEY: 'test-key',
            LLM_PROVIDER: 'openai',
        },
    });
    try {
        await waitForServer(server, BASE);
        await fetch(`${BASE}/v1/manager/me`, { headers: HEADERS });
        const key = activeKey(dbPath);
        const allDiscovered = ['openai/gpt-4o', 'openai/gpt-4o-mini', 'anthropic/claude-sonnet-4-6'];

        // Warm the registry through discovery first; the admin endpoints read the cached registry.
        assert.deepEqual(
            modelIds(await (await fetch(`${BASE}/v1/manager/models`, { headers: HEADERS })).json()),
            allDiscovered,
        );

        // No global policy yet: everything behaves exactly as before.
        const initial = await fetch(`${BASE}/v1/manager/admin/model-restrictions`, { headers: HEADERS });
        assert.equal(initial.status, 200);
        const initialBody = await initial.json();
        assert.deepEqual(initialBody.allowed_models, []);
        assert.deepEqual(selectionIds(initialBody.effective_models), allDiscovered);

        // Global policy drops openai/gpt-4o for the whole server.
        const saved = await fetch(`${BASE}/v1/manager/admin/model-restrictions`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({
                allowed_models: [
                    { provider: 'openai', model: 'gpt-4o-mini' },
                    { provider: 'anthropic', model: 'claude-sonnet-4-6' },
                ],
            }),
        });
        assert.equal(saved.status, 200);
        const savedBody = await saved.json();
        assert.deepEqual(selectionIds(savedBody.allowed_models), ['openai/gpt-4o-mini', 'anthropic/claude-sonnet-4-6']);
        // discovered_models stays unfiltered so the admin picker still has every model to choose from.
        assert.deepEqual(selectionIds(savedBody.discovered_models), allDiscovered);

        // The raw manager listing — the one the agent picker uses — now narrows too.
        assert.deepEqual(
            modelIds(await (await fetch(`${BASE}/v1/manager/models`, { headers: HEADERS })).json()),
            ['openai/gpt-4o-mini', 'anthropic/claude-sonnet-4-6'],
        );

        // A parent-key policy that still lists gpt-4o cannot widen past the global policy.
        const parentPolicy = await fetch(`${BASE}/v1/manager/admin/parent-keys/${key.id}/model-restrictions`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({
                allowed_models: [
                    { provider: 'openai', model: 'gpt-4o' },
                    { provider: 'openai', model: 'gpt-4o-mini' },
                    { provider: 'anthropic', model: 'claude-sonnet-4-6' },
                ],
            }),
        });
        assert.equal(parentPolicy.status, 200);
        const parentBody = await parentPolicy.json();
        // The per-user policy is stored verbatim — the global policy narrows, it does not rewrite.
        assert.deepEqual(
            selectionIds(parentBody.allowed_models),
            ['openai/gpt-4o', 'openai/gpt-4o-mini', 'anthropic/claude-sonnet-4-6'],
        );
        assert.deepEqual(
            selectionIds(parentBody.effective_models),
            ['openai/gpt-4o-mini', 'anthropic/claude-sonnet-4-6'],
        );

        const create = await fetch(`${BASE}/v1/manager/agents`, {
            method: 'POST',
            headers: H_YAML,
            body: `name: Global Policy Agent
instructions: Test server-wide restrictions
`,
        });
        assert.equal(create.status, 201);
        const { agent_id, agent_key } = await create.json();

        const agentPolicy = await fetch(`${BASE}/v1/manager/agents/${agent_id}/model-policy`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({
                default_model: { provider: 'anthropic', model: 'claude-sonnet-4-6' },
                allowed_models: [{ provider: 'anthropic', model: 'claude-sonnet-4-6' }],
            }),
        });
        assert.equal(agentPolicy.status, 200);

        // Full chain: discovered -> server -> parent key -> agent.
        const agentEffective = await fetch(`${BASE}/v1/models/effective`, {
            headers: { Authorization: `Bearer ${agent_key}` },
        });
        assert.equal(agentEffective.status, 200);
        assert.deepEqual(modelIds(await agentEffective.json()), ['anthropic/claude-sonnet-4-6']);

        // Clearing the global policy restores the parent key's own wider choice.
        const cleared = await fetch(`${BASE}/v1/manager/admin/model-restrictions`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({ allowed_models: [] }),
        });
        assert.equal(cleared.status, 200);
        const parentEffective = await fetch(`${BASE}/v1/models/effective`, {
            headers: { Authorization: `Bearer ${key.key}` },
        });
        assert.deepEqual(modelIds(await parentEffective.json()), allDiscovered);
    } finally {
        stopServer(server, tmp);
        await gateway.close();
    }
});

test('provider models — server-wide policy blocks chat before upstream dispatch', async () => {
    const gateway = await startGateway({ openai: ['gpt-4o', 'gpt-4o-mini'] });
    const { server, tmp, dbPath } = startServer({
        admin: true,
        extraEnv: {
            LLM_BASE_URL: gateway.baseURL,
            LLM_API_KEY: 'test-key',
            LLM_MODEL: 'gpt-4o',
            ALLOW_MOCK: '',
        },
    });
    try {
        await waitForServer(server, BASE);
        await fetch(`${BASE}/v1/manager/me`, { headers: HEADERS });
        const key = activeKey(dbPath);

        const policy = await fetch(`${BASE}/v1/manager/admin/model-restrictions`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({ allowed_models: [{ provider: 'openai', model: 'gpt-4o' }] }),
        });
        assert.equal(policy.status, 200);

        // No parent-key or agent policy exists — the global policy alone must reject this.
        const blocked = await fetch(`${BASE}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
            body: JSON.stringify({
                provider: 'openai',
                model: 'gpt-4o-mini',
                messages: [{ role: 'user', content: 'blocked' }],
            }),
        });
        assert.equal(blocked.status, 403);
        assert.equal((await blocked.json()).error.code, 'model_not_allowed');
        assert.equal(gateway.getChatCount(), 0);

        const allowed = await fetch(`${BASE}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
            body: JSON.stringify({
                provider: 'openai',
                model: 'gpt-4o',
                messages: [{ role: 'user', content: 'allowed' }],
            }),
        });
        assert.equal(allowed.status, 200);
        assert.equal(gateway.getChatCount(), 1);
    } finally {
        stopServer(server, tmp);
        await gateway.close();
    }
});

test('provider models — narrowing server-wide policy notifies affected keys, and only when they lose access', async () => {
    const gateway = await startGateway({ openai: ['gpt-4o', 'gpt-4o-mini'] });
    const { server, tmp } = startServer({
        admin: true,
        extraEnv: {
            LLM_BASE_URL: gateway.baseURL,
            LLM_API_KEY: 'test-key',
            LLM_PROVIDER: 'openai',
        },
    });
    try {
        await waitForServer(server, BASE);
        await fetch(`${BASE}/v1/manager/me`, { headers: HEADERS });
        await fetch(`${BASE}/v1/manager/models`, { headers: HEADERS });

        const unread = async () => (await (await fetch(`${BASE}/v1/manager/notifications`, { headers: HEADERS })).json()).unread_count;
        assert.equal(await unread(), 0);

        // Narrowing removes gpt-4o from this key, so it must be told.
        const narrowed = await fetch(`${BASE}/v1/manager/admin/model-restrictions`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({ allowed_models: [{ provider: 'openai', model: 'gpt-4o-mini' }] }),
        });
        assert.equal(narrowed.status, 200);
        assert.equal(await unread(), 1);

        const listed = await (await fetch(`${BASE}/v1/manager/notifications`, { headers: HEADERS })).json();
        assert.equal(listed.data[0].type, 'model_policy_changed');
        assert.deepEqual(
            (listed.data[0].metadata.removed_models || []).map(item => `${item.provider}/${item.model}`),
            ['openai/gpt-4o'],
        );

        // Saving the same policy again removes nothing, so it must not notify again.
        await fetch(`${BASE}/v1/manager/admin/model-restrictions`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({ allowed_models: [{ provider: 'openai', model: 'gpt-4o-mini' }] }),
        });
        assert.equal(await unread(), 1);

        // Widening back gives access, which is not a loss and must stay quiet.
        await fetch(`${BASE}/v1/manager/admin/model-restrictions`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({ allowed_models: [] }),
        });
        assert.equal(await unread(), 1);
    } finally {
        stopServer(server, tmp);
        await gateway.close();
    }
});

test('provider models — server-wide policy endpoints are admin only', async () => {
    const { server, tmp } = startServer({ admin: false });
    try {
        await waitForServer(server, BASE);
        await fetch(`${BASE}/v1/manager/me`, { headers: HEADERS });

        const read = await fetch(`${BASE}/v1/manager/admin/model-restrictions`, { headers: HEADERS });
        assert.equal(read.status, 403);
        assert.equal((await read.json()).error.code, 'admin_required');

        const write = await fetch(`${BASE}/v1/manager/admin/model-restrictions`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({ allowed_models: [{ provider: 'openai', model: 'gpt-4o' }] }),
        });
        assert.equal(write.status, 403);
        assert.equal((await write.json()).error.code, 'admin_required');

        const readDefault = await fetch(`${BASE}/v1/manager/admin/default-model`, { headers: HEADERS });
        assert.equal(readDefault.status, 403);
        assert.equal((await readDefault.json()).error.code, 'admin_required');

        const writeDefault = await fetch(`${BASE}/v1/manager/admin/default-model`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({ provider: 'openai', model: 'gpt-4o' }),
        });
        assert.equal(writeDefault.status, 403);
        assert.equal((await writeDefault.json()).error.code, 'admin_required');
    } finally {
        stopServer(server, tmp);
    }
});

// #261: the agent's default provider was pinned onto a model the caller asked for, producing a pair
// that never existed (anthropic + an OpenAI model) and failing before the registry could resolve it.
test('provider models — model-only request resolves past the agent default provider', async () => {
    const gateway = await startGateway({ openai: ['gpt-4o-mini'], anthropic: ['claude-sonnet-5'] });
    const { server, tmp } = startServer({
        extraEnv: {
            LLM_BASE_URL: gateway.baseURL,
            LLM_API_KEY: 'test-key',
            LLM_MODEL: 'gpt-4o-mini',
            ALLOW_MOCK: '',
        },
    });
    try {
        await waitForServer(server, BASE);
        await fetch(`${BASE}/v1/manager/me`, { headers: HEADERS });
        await fetch(`${BASE}/v1/manager/models`, { headers: HEADERS });

        const create = await fetch(`${BASE}/v1/manager/agents`, {
            method: 'POST',
            headers: H_YAML,
            body: `name: Anthropic Default Agent
instructions: Test provider inference
`,
        });
        assert.equal(create.status, 201);
        const { agent_id, agent_key } = await create.json();

        const policy = await fetch(`${BASE}/v1/manager/agents/${agent_id}/model-policy`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({
                default_model: { provider: 'anthropic', model: 'claude-sonnet-5' },
                allowed_models: [],
            }),
        });
        assert.equal(policy.status, 200);

        // Model named, provider not. The agent's default provider is anthropic; the model is OpenAI's.
        const response = await fetch(`${BASE}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${agent_key}` },
            body: JSON.stringify({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
        assert.equal(gateway.getLastBody().model, 'gpt-4o-mini');
        assert.equal(gateway.getLastHeaders()['x-portkey-provider'], 'openai');

        // The agent's own default still applies when the caller names nothing.
        const bare = await fetch(`${BASE}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${agent_key}` },
            body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.equal(bare.status, 200);
        assert.equal(gateway.getLastBody().model, 'claude-sonnet-5');
    } finally {
        stopServer(server, tmp);
        await gateway.close();
    }
});

// #261: when the caller names nothing and the fallback is not available to them, the old message
// said "provider is required", pointing them at their own request. Nothing they send would help.
test('provider models — unusable fallback names the real cause, not provider_required', async () => {
    const gateway = await startGateway({ openai: ['gpt-4o-mini'], anthropic: ['claude-sonnet-5'] });
    const { server, tmp, dbPath } = startServer({
        admin: true,
        extraEnv: {
            LLM_BASE_URL: gateway.baseURL,
            LLM_API_KEY: 'test-key',
            LLM_MODEL: 'gpt-4o-mini',
            ALLOW_MOCK: '',
        },
    });
    try {
        await waitForServer(server, BASE);
        await fetch(`${BASE}/v1/manager/me`, { headers: HEADERS });
        await fetch(`${BASE}/v1/manager/models`, { headers: HEADERS });
        const key = activeKey(dbPath);

        // Restrict the key away from the fallback model.
        const policy = await fetch(`${BASE}/v1/manager/admin/parent-keys/${key.id}/model-restrictions`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({ allowed_models: [{ provider: 'anthropic' }] }),
        });
        assert.equal(policy.status, 200);

        const response = await fetch(`${BASE}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
            body: JSON.stringify({ messages: [{ role: 'user', content: 'no model named' }] }),
        });
        // Same status as every other model_not_allowed, so a client switching on status cannot see
        // one code mean two things.
        assert.equal(response.status, 403);
        const error = (await response.json()).error;
        assert.equal(error.code, 'model_not_allowed');
        assert.match(error.message, /No default model is available for this key/);
        assert.equal(gateway.getChatCount(), 0);
    } finally {
        stopServer(server, tmp);
        await gateway.close();
    }
});

// A model the caller named that matches nothing is not ambiguous either — no provider they could
// send would make it available. Same conclusion as the branch below, reached one step earlier.
test('provider models — a named model that matches nothing is not allowed, not ambiguous', async () => {
    const gateway = await startGateway({ openai: ['gpt-4o-mini'], anthropic: ['claude-sonnet-5'] });
    const { server, tmp, dbPath } = startServer({
        admin: true,
        extraEnv: {
            LLM_BASE_URL: gateway.baseURL,
            LLM_API_KEY: 'test-key',
            LLM_MODEL: 'gpt-4o-mini',
            ALLOW_MOCK: '',
        },
    });
    try {
        await waitForServer(server, BASE);
        await fetch(`${BASE}/v1/manager/me`, { headers: HEADERS });
        await fetch(`${BASE}/v1/manager/models`, { headers: HEADERS });
        const key = activeKey(dbPath);

        const policy = await fetch(`${BASE}/v1/manager/admin/parent-keys/${key.id}/model-restrictions`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({ allowed_models: [{ provider: 'anthropic' }] }),
        });
        assert.equal(policy.status, 200);

        // Names a model, sends no provider, and that model is not available to this key.
        const response = await fetch(`${BASE}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
            body: JSON.stringify({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'blocked' }] }),
        });
        assert.equal(response.status, 403);
        assert.equal((await response.json()).error.code, 'model_not_allowed');
        assert.equal(gateway.getChatCount(), 0);
    } finally {
        stopServer(server, tmp);
        await gateway.close();
    }
});

// The point of storing the fallback is that it beats the env value on a *running* server. Every
// assertion below happens against one process that is never restarted.
test('provider models — stored fallback beats the env value, live, and clearing it restores the env value', async () => {
    const gateway = await startGateway({ openai: ['gpt-4o', 'gpt-4o-mini'] });
    const { server, tmp, dbPath } = startServer({
        admin: true,
        extraEnv: {
            LLM_BASE_URL: gateway.baseURL,
            LLM_API_KEY: 'test-key',
            LLM_MODEL: 'gpt-4o',
            ALLOW_MOCK: '',
        },
    });
    const chatWithNoModel = async key => {
        const response = await fetch(`${BASE}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
            body: JSON.stringify({ messages: [{ role: 'user', content: 'which model answered?' }] }),
        });
        assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
        return gateway.getLastBody().model;
    };
    try {
        await waitForServer(server, BASE);
        await fetch(`${BASE}/v1/manager/me`, { headers: HEADERS });
        const key = activeKey(dbPath);

        const initial = await fetch(`${BASE}/v1/manager/admin/default-model`, { headers: HEADERS });
        assert.equal(initial.status, 200);
        assert.equal((await initial.json()).default_model, null);

        // Run discovery so both gateway models are in the registry — a fallback still has to name a
        // model the server knows about, exactly like any other request.
        await fetch(`${BASE}/v1/models`, { headers: { Authorization: `Bearer ${key.key}` } });
        assert.equal(await chatWithNoModel(key), 'gpt-4o', 'env value applies while nothing is stored');

        const saved = await fetch(`${BASE}/v1/manager/admin/default-model`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({ provider: 'openai', model: 'gpt-4o-mini' }),
        });
        assert.equal(saved.status, 200);
        assert.deepEqual((await saved.json()).default_model, { provider: 'openai', model: 'gpt-4o-mini' });
        assert.equal(await chatWithNoModel(key), 'gpt-4o-mini', 'stored fallback applies without a restart');

        // An explicitly requested model is still the caller's choice — the fallback only fills a gap.
        const explicit = await fetch(`${BASE}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
            body: JSON.stringify({ provider: 'openai', model: 'gpt-4o', messages: [{ role: 'user', content: 'explicit' }] }),
        });
        assert.equal(explicit.status, 200);
        assert.equal(gateway.getLastBody().model, 'gpt-4o');

        const cleared = await fetch(`${BASE}/v1/manager/admin/default-model`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({ provider: null, model: null }),
        });
        assert.equal(cleared.status, 200);
        assert.equal((await cleared.json()).default_model, null);
        assert.equal(await chatWithNoModel(key), 'gpt-4o', 'clearing drops back to the env value');
    } finally {
        stopServer(server, tmp);
        await gateway.close();
    }
});

// The mirror of the test below: the contradiction has to be refused from whichever side it arrives,
// or narrowing the allow-list past the stored fallback 403s every request that names no model.
test('provider models — allow-list cannot be narrowed past the stored fallback model', async () => {
    const gateway = await startGateway({ openai: ['gpt-4o', 'gpt-4o-mini'] });
    const { server, tmp, dbPath } = startServer({
        admin: true,
        extraEnv: {
            LLM_BASE_URL: gateway.baseURL,
            LLM_API_KEY: 'test-key',
            LLM_MODEL: 'gpt-4o-mini',
            ALLOW_MOCK: '',
        },
    });
    try {
        await waitForServer(server, BASE);
        await fetch(`${BASE}/v1/manager/me`, { headers: HEADERS });
        const key = activeKey(dbPath);
        await fetch(`${BASE}/v1/models`, { headers: { Authorization: `Bearer ${key.key}` } });

        await fetch(`${BASE}/v1/manager/admin/default-model`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({ provider: 'openai', model: 'gpt-4o' }),
        });

        const blocked = await fetch(`${BASE}/v1/manager/admin/model-restrictions`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({ allowed_models: [{ provider: 'openai', model: 'gpt-4o-mini' }] }),
        });
        assert.equal(blocked.status, 400);
        assert.equal((await blocked.json()).error.code, 'default_model_not_allowed');

        // The refused save changed nothing, so a request naming no model still works.
        const chat = await fetch(`${BASE}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
            body: JSON.stringify({ messages: [{ role: 'user', content: 'still working' }] }),
        });
        assert.equal(chat.status, 200);
        assert.equal(gateway.getLastBody().model, 'gpt-4o');

        // Keeping the fallback inside the narrowed list is allowed.
        const fine = await fetch(`${BASE}/v1/manager/admin/model-restrictions`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({ allowed_models: [{ provider: 'openai', model: 'gpt-4o' }] }),
        });
        assert.equal(fine.status, 200);
    } finally {
        stopServer(server, tmp);
        await gateway.close();
    }
});

// Every refusal below comes from the same check: the pair has to be one the server can actually
// serve. Unrestricted or narrowed only changes what the server can serve. The unrestricted case
// used to skip the check entirely, so a model the server had never discovered saved fine and then
// 403'd every request that named no model — reported by @abroa01 on PR #278.
test('provider models — fallback must be a pair the server can serve, unrestricted or narrowed', async () => {
    const gateway = await startGateway({ openai: ['gpt-4o', 'gpt-4o-mini'] });
    const { server, tmp, dbPath } = startServer({
        admin: true,
        extraEnv: {
            LLM_BASE_URL: gateway.baseURL,
            LLM_API_KEY: 'test-key',
            LLM_MODEL: 'gpt-4o',
        },
    });
    const putDefault = (body) => fetch(`${BASE}/v1/manager/admin/default-model`, { method: 'PUT', headers: H_JSON, body: JSON.stringify(body) });
    try {
        await waitForServer(server, BASE);
        await fetch(`${BASE}/v1/manager/me`, { headers: HEADERS });
        const key = activeKey(dbPath);
        await fetch(`${BASE}/v1/models`, { headers: { Authorization: `Bearer ${key.key}` } });

        // Unrestricted: no allow-list is set, so only what the server has bounds the choice.
        const policy = await (await fetch(`${BASE}/v1/manager/admin/model-restrictions`, { headers: HEADERS })).json();
        assert.deepEqual(policy.allowed_models, [], 'no allow-list, so nothing is restricted');

        const missing = await putDefault({ provider: 'openai', model: 'gpt-4o-typo' });
        assert.equal(missing.status, 400, 'a model the server cannot serve is refused, not stored');
        assert.equal((await missing.json()).error.code, 'default_model_not_allowed');

        // The check is on the pair, so a real model under the wrong provider fails too — and the
        // message has to say which provider does have it rather than claim it is missing.
        const wrongProvider = await putDefault({ provider: 'anthropic', model: 'gpt-4o' });
        assert.equal(wrongProvider.status, 400);
        const wrongProviderError = (await wrongProvider.json()).error;
        assert.equal(wrongProviderError.code, 'default_model_not_allowed');
        assert.match(wrongProviderError.message, /not available on anthropic/);
        assert.match(wrongProviderError.message, /available on openai/);

        // Nothing was stored, so requests that name no model still work.
        assert.equal((await (await fetch(`${BASE}/v1/manager/admin/default-model`, { headers: HEADERS })).json()).default_model, null);
        const chat = await fetch(`${BASE}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
            body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.equal(chat.status, 200);
        assert.equal(gateway.getLastBody().model, 'gpt-4o');

        // Narrowed: the allow-list now bounds the choice further, on the same check.
        const narrowed = await fetch(`${BASE}/v1/manager/admin/model-restrictions`, {
            method: 'PUT',
            headers: H_JSON,
            body: JSON.stringify({ allowed_models: [{ provider: 'openai', model: 'gpt-4o' }] }),
        });
        assert.equal(narrowed.status, 200);

        const blocked = await putDefault({ provider: 'openai', model: 'gpt-4o-mini' });
        assert.equal(blocked.status, 400);
        assert.equal((await blocked.json()).error.code, 'default_model_not_allowed');

        const allowed = await putDefault({ provider: 'openai', model: 'gpt-4o' });
        assert.equal(allowed.status, 200);
        assert.deepEqual((await allowed.json()).default_model, { provider: 'openai', model: 'gpt-4o' });

        // effective_models is what the admin picker offers, so it can only ever contain allowed models.
        const listed = await (await fetch(`${BASE}/v1/manager/admin/default-model`, { headers: HEADERS })).json();
        assert.deepEqual(listed.effective_models.map(item => item.model), ['gpt-4o']);
    } finally {
        stopServer(server, tmp);
        await gateway.close();
    }
});

// The env fallback carries a provider too. Without using it, a fallback model that exists on two
// providers returns provider_required for a request that names nothing — a caller cannot fix that
// by sending anything, and LLM_PROVIDER already says which one the server means.
test('provider models — env fallback provider resolves an ambiguous default model', async () => {
    const gateway = await startGateway({
        openai: ['shared-model'],
        anthropic: ['shared-model'],
    });
    const { server, tmp, dbPath } = startServer({
        extraEnv: {
            LLM_BASE_URL: gateway.baseURL,
            LLM_API_KEY: 'test-key',
            LLM_MODEL: 'shared-model',
            LLM_PROVIDER: 'anthropic',
            ALLOW_MOCK: '',
        },
    });
    try {
        await waitForServer(server, BASE);
        await fetch(`${BASE}/v1/manager/me`, { headers: HEADERS });
        await fetch(`${BASE}/v1/manager/models`, { headers: HEADERS });
        const key = activeKey(dbPath);

        const response = await fetch(`${BASE}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.key}` },
            body: JSON.stringify({ messages: [{ role: 'user', content: 'no model named' }] }),
        });
        assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
        assert.equal(gateway.getLastBody().model, 'shared-model');
        assert.equal(gateway.getLastHeaders()['x-portkey-provider'], 'anthropic');
    } finally {
        stopServer(server, tmp);
        await gateway.close();
    }
});
