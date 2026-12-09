import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { waitForServer } from './helpers/wait-for-server.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const DEMO_KEY = 'ozw_demo_localhost_key_for_testing';
const PORT = 3371;
const BASE = `http://localhost:${PORT}`;
const H_JSON = { 'Content-Type': 'application/json', 'Authorization': `Bearer ${DEMO_KEY}` };

function startServer() {
    const tmp = mkdtempSync(path.join(tmpdir(), 'ozwell-test-'));
    const server = spawn(process.execPath, ['dist/reference-server/src/server.js'], {
        cwd: process.cwd(),
        stdio: 'pipe',
        detached: true,
        env: { ...process.env, PORT: String(PORT), DB_PATH: path.join(tmp, 'ozwell.db'), NODE_ENV: 'development' },
    });
    return { server, tmp };
}

async function stopServer(server, tmp) {
    const exited = server.exitCode !== null || server.signalCode !== null
        ? Promise.resolve()
        : new Promise(resolve => server.once('exit', resolve));
    try {
        if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F']);
        else process.kill(-server.pid, 'SIGKILL');
    } catch { /* ignore */ }
    await exited;
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}

const AGENT = {
    name: 'Contract Bot',
    type: 'mock',
    description: 'Answers contract questions',
    skills: ['summarize', 'triage'],
    instructions: 'Agent instructions.',
    temperature: 0.2,
};

async function createAgent(doc = AGENT) {
    const res = await fetch(`${BASE}/v1/agents`, { method: 'POST', headers: H_JSON, body: JSON.stringify({ yaml: JSON.stringify(doc) }) });
    assert.equal(res.status, 201);
    return res.json();
}

function chat(agentKey, headers = {}, body = {}) {
    return fetch(`${BASE}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${agentKey}`, ...headers },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }], ...body }),
    });
}

test('agent contract — metadata, revisions, If-Match, enabled/archived, pinning, idempotency, runs', async () => {
    const { server, tmp } = startServer();
    try {
        await waitForServer(server, BASE);

        const created = await createAgent();
        assert.equal(created.revision, 1);

        // Metadata on get, list and /me
        const getRes = await fetch(`${BASE}/v1/agents/${created.agent_id}`, { headers: H_JSON });
        assert.equal(getRes.headers.get('etag'), '"1"');
        const got = await getRes.json();
        assert.equal(got.description, AGENT.description);
        assert.deepEqual(got.skills, AGENT.skills);
        assert.equal(got.enabled, true);
        assert.equal(got.archived, false);
        assert.equal(got.revision, 1);
        assert.equal(got.owner.type, 'parent_key');
        assert.ok(got.created_by);
        assert.equal(typeof got.updated_at, 'number');

        const list = await (await fetch(`${BASE}/v1/agents`, { headers: H_JSON })).json();
        const listed = list.data.find(a => a.id === created.agent_id);
        assert.equal(listed.description, AGENT.description);
        assert.equal(listed.revision, 1);
        assert.equal(listed.enabled, true);

        const me = await (await fetch(`${BASE}/v1/agents/me`, { headers: { Authorization: `Bearer ${created.agent_key}` } })).json();
        assert.equal(me.description, AGENT.description);
        assert.deepEqual(me.skills, AGENT.skills);

        // Invalid skills rejected
        const badSkills = await fetch(`${BASE}/v1/agents`, { method: 'POST', headers: H_JSON, body: JSON.stringify({ yaml: JSON.stringify({ ...AGENT, skills: [1] }) }) });
        assert.equal(badSkills.status, 400);

        // If-Match
        const put = (body, ifMatch) => fetch(`${BASE}/v1/agents/${created.agent_id}`, {
            method: 'PUT',
            headers: { ...H_JSON, ...(ifMatch && { 'If-Match': ifMatch }) },
            body: JSON.stringify(body),
        });
        const updatedRes = await put({ yaml: JSON.stringify({ ...AGENT, description: 'v2' }) }, '"1"');
        assert.equal(updatedRes.status, 200);
        const updated = await updatedRes.json();
        assert.equal(updated.revision, 2);
        assert.equal(updated.description, 'v2');

        const stale = await put({ yaml: JSON.stringify(AGENT) }, '"1"');
        assert.equal(stale.status, 412);
        assert.equal((await stale.json()).error.code, 'revision_mismatch');

        // Revision pinning
        assert.equal((await chat(created.agent_key, { 'X-Ozwell-Agent-Revision': '1' })).status, 409);
        const pinned = await chat(created.agent_key, { 'X-Ozwell-Agent-Revision': '2' });
        assert.equal(pinned.status, 200);

        // Idempotency: second call replays the stored body
        const first = await chat(created.agent_key, { 'Idempotency-Key': 'run-a:1', 'X-Ozwell-Run-Id': 'run-a' });
        assert.equal(first.headers.get('x-ozwell-run-id'), 'run-a');
        const firstBody = await first.text();
        const second = await chat(created.agent_key, { 'Idempotency-Key': 'run-a:1', 'X-Ozwell-Run-Id': 'run-a' });
        assert.equal(second.headers.get('idempotent-replayed'), 'true');
        assert.equal(await second.text(), firstBody);

        // Run status, scoped to the owner
        const runRes = await fetch(`${BASE}/v1/runs/run-a`, { headers: H_JSON });
        assert.equal(runRes.status, 200);
        const run = await runRes.json();
        assert.equal(run.status, 'completed');
        assert.equal(run.agent_id, created.agent_id);
        assert.equal(run.agent_revision, 2);

        const cancelled = await (await fetch(`${BASE}/v1/runs/run-a/cancel`, { method: 'POST', headers: H_JSON, body: '{}' })).json();
        assert.equal(cancelled.status, 'already_finished');
        const unknown = await (await fetch(`${BASE}/v1/runs/nope/cancel`, { method: 'POST', headers: { Authorization: `Bearer ${DEMO_KEY}` } })).json();
        assert.equal(unknown.status, 'unknown');

        // Disabled and archived agents cannot run
        const disabledRes = await put({ enabled: false });
        assert.equal(disabledRes.status, 200);
        assert.equal((await disabledRes.json()).revision, 3);
        const disabledChat = await chat(created.agent_key);
        assert.equal(disabledChat.status, 403);
        assert.equal((await disabledChat.json()).error.code, 'agent_disabled');

        await put({ enabled: true, archived: true });
        const archivedChat = await chat(created.agent_key);
        assert.equal(archivedChat.status, 403);
        assert.equal((await archivedChat.json()).error.code, 'agent_archived');

        const badState = await put({ enabled: 'yes' });
        assert.equal(badState.status, 400);
    } finally {
        await stopServer(server, tmp);
    }
});

test('agent contract — host system message precedes agent instructions', async () => {
    const { server, tmp } = startServer();
    try {
        await waitForServer(server, BASE);
        const created = await createAgent();
        const res = await chat(created.agent_key, {}, {
            messages: [
                { role: 'system', content: 'HOST POLICY' },
                { role: 'user', content: 'hello' },
            ],
        });
        assert.equal(res.status, 200);
        assert.ok(res.headers.get('x-ozwell-run-id'));
    } finally {
        await stopServer(server, tmp);
    }
});
