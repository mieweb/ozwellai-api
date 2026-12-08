import type { FastifyReply } from 'fastify';

/**
 * In-memory run registry and Idempotency-Key cache for chat completions.
 * State is per-process and expires after RUN_TTL_MS; it is not shared across replicas.
 */

export type RunStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export interface RunUsage {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
}

export interface RunRecord {
    id: string;
    parent_key_id: string | null;
    agent_id: string | null;
    agent_revision: number | null;
    status: RunStatus;
    status_code: number | null;
    usage: RunUsage;
    created_at: number;
    finished_at: number | null;
    controller: AbortController;
    response: { statusCode: number; contentType: string | undefined; body: string } | null;
    stream: boolean;
    // True when the response exceeded the capture budget and cannot be replayed.
    overflow: boolean;
    bytes: number;
    settled: Promise<void>;
    settle: () => void;
}

const RUN_TTL_MS = Number(process.env.RUN_TTL_MS || 24 * 60 * 60 * 1000);
const MAX_RETAINED_RUNS = Number(process.env.MAX_RETAINED_RUNS || 5_000);
const MAX_RETAINED_BYTES = Number(process.env.MAX_RETAINED_RUN_BYTES || 64 * 1024 * 1024);
const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
const CANCEL_CONFIRM_MS = 5_000;
export const RUN_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

const runs = new Map<string, RunRecord>();
const idempotency = new Map<string, { run: RunRecord; expiresAt: number }>();

function expired(run: RunRecord, now: number): boolean {
    return run.finished_at !== null && run.finished_at * 1000 + RUN_TTL_MS <= now;
}

function prune(now = Date.now()): void {
    for (const [key, entry] of idempotency) {
        if (entry.expiresAt <= now) idempotency.delete(key);
    }
    for (const [id, run] of runs) {
        if (expired(run, now)) runs.delete(id);
    }
}

// Records held by either registry; used for admission so retry-safety entries are never evicted early.
function retained(): { count: number; bytes: number } {
    const all = new Set<RunRecord>(runs.values());
    for (const entry of idempotency.values()) all.add(entry.run);
    let bytes = 0;
    for (const run of all) bytes += run.bytes;
    return { count: all.size, bytes };
}

function scopedRunKey(parentKeyId: string | null, runId: string): string {
    return `${parentKeyId ?? '-'}:${runId}`;
}

export function getRun(parentKeyId: string | null, runId: string): RunRecord | null {
    prune();
    return runs.get(scopedRunKey(parentKeyId, runId)) ?? null;
}

export type IdempotencyLookup =
    | { kind: 'new' }
    | { kind: 'in_flight'; run: RunRecord }
    | { kind: 'unavailable'; run: RunRecord }
    | { kind: 'replay'; run: RunRecord };

export function lookupIdempotency(parentKeyId: string | null, agentId: string | null, key: string): IdempotencyLookup {
    prune();
    const entry = idempotency.get(`${parentKeyId ?? '-'}:${agentId ?? '-'}:${key}`);
    const run = entry?.run;
    if (!run) return { kind: 'new' };
    if (run.status === 'running') return { kind: 'in_flight', run };
    if (run.overflow || !run.response) return { kind: 'unavailable', run };
    return { kind: 'replay', run };
}

/**
 * Register a run and tee everything written to the response so it can be replayed for a
 * repeated Idempotency-Key and summarized by GET /v1/runs/{id}. Returns null at capacity.
 */
export function startRun(params: {
    reply: FastifyReply;
    runId: string;
    parentKeyId: string | null;
    agentId: string | null;
    agentRevision: number | null;
    idempotencyKey: string | null;
    stream: boolean;
}): RunRecord | null {
    prune();
    if (retained().count >= MAX_RETAINED_RUNS) return null;
    const key = scopedRunKey(params.parentKeyId, params.runId);
    let settle!: () => void;
    const settled = new Promise<void>(resolve => { settle = resolve; });
    const run: RunRecord = {
        id: params.runId,
        parent_key_id: params.parentKeyId,
        agent_id: params.agentId,
        agent_revision: params.agentRevision,
        status: 'running',
        status_code: null,
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        created_at: Math.floor(Date.now() / 1000),
        finished_at: null,
        controller: new AbortController(),
        response: null,
        stream: params.stream,
        overflow: false,
        bytes: 0,
        settled,
        settle,
    };
    runs.delete(key);
    runs.set(key, run);
    if (params.idempotencyKey) {
        idempotency.set(`${params.parentKeyId ?? '-'}:${params.agentId ?? '-'}:${params.idempotencyKey}`, {
            run,
            expiresAt: Date.now() + RUN_TTL_MS,
        });
    }

    const raw = params.reply.raw;
    const chunks: Buffer[] = [];
    const capture = (chunk: unknown, encoding?: unknown) => {
        if (run.overflow || chunk === undefined || chunk === null || typeof chunk === 'function') return;
        const buf = Buffer.isBuffer(chunk)
            ? chunk
            : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding as BufferEncoding : 'utf8');
        if (run.bytes + buf.length > MAX_CAPTURE_BYTES || retained().bytes + buf.length > MAX_RETAINED_BYTES) {
            run.overflow = true;
            run.bytes = 0;
            chunks.length = 0;
            return;
        }
        run.bytes += buf.length;
        chunks.push(buf);
    };
    const origWrite = raw.write.bind(raw) as (...args: unknown[]) => boolean;
    const origEnd = raw.end.bind(raw) as (...args: unknown[]) => unknown;
    // After cancel the stream is already ended; later writes from in-flight work are dropped.
    raw.write = ((chunk: unknown, ...rest: unknown[]) => {
        if (raw.writableEnded || raw.destroyed) return true;
        capture(chunk, rest[0]);
        return origWrite(chunk, ...rest);
    }) as typeof raw.write;
    raw.end = ((chunk?: unknown, ...rest: unknown[]) => {
        if (raw.writableEnded) return raw;
        capture(chunk, rest[0]);
        return origEnd(chunk, ...rest);
    }) as typeof raw.end;

    raw.once('close', () => {
        if (!raw.writableFinished) run.controller.abort();
        const body = Buffer.concat(chunks).toString('utf8');
        run.response = {
            statusCode: raw.statusCode,
            contentType: raw.getHeader('content-type') as string | undefined,
            body,
        };
        run.status_code = raw.statusCode;
        if (run.status !== 'running') return;
        run.status = !raw.writableFinished
            ? 'cancelled'
            : (raw.statusCode >= 400 || /^event: error$/m.test(body) ? 'failed' : 'completed');
        run.finished_at = Math.floor(Date.now() / 1000);
    });
    return run;
}

export function addRunUsage(run: RunRecord, usage: Partial<RunUsage> | undefined | null): void {
    if (!usage) return;
    run.usage.prompt_tokens += usage.prompt_tokens ?? 0;
    run.usage.completion_tokens += usage.completion_tokens ?? 0;
    run.usage.total_tokens += usage.total_tokens ?? 0;
}

/**
 * Cancel a running run: abort in-flight work, close its response, and wait for the handler to
 * stop. Returns 'cancelling' if work has not confirmed it stopped within CANCEL_CONFIRM_MS.
 */
export async function cancelRun(run: RunRecord, reply: FastifyReply | null): Promise<'cancelled' | 'cancelling' | 'already_finished'> {
    if (run.status !== 'running') return 'already_finished';
    run.status = 'cancelled';
    run.finished_at = Math.floor(Date.now() / 1000);
    run.controller.abort();
    if (reply && !reply.raw.writableEnded) {
        if (reply.raw.headersSent && run.stream) {
            reply.raw.write(`event: error\ndata: ${JSON.stringify({ code: 'run_cancelled', message: 'Run was cancelled', usage: run.usage })}\n\n`);
            reply.raw.end('data: [DONE]\n\n');
        } else {
            reply.raw.destroy();
        }
    }
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(true), CANCEL_CONFIRM_MS); });
    const unconfirmed = await Promise.race([run.settled.then(() => false), timedOut]);
    clearTimeout(timer);
    return unconfirmed ? 'cancelling' : 'cancelled';
}

const activeReplies = new Map<RunRecord, FastifyReply>();

export function trackReply(run: RunRecord, reply: FastifyReply): void {
    activeReplies.set(run, reply);
    reply.raw.once('close', () => activeReplies.delete(run));
}

export function replyFor(run: RunRecord): FastifyReply | null {
    return activeReplies.get(run) ?? null;
}

/** Final assistant text from a captured JSON or SSE response. */
export function runOutput(run: RunRecord): string | null {
    const body = run.response?.body;
    if (!body) return null;
    if (!run.stream) {
        try {
            const parsed = JSON.parse(body) as { choices?: { message?: { content?: string } }[] };
            return parsed.choices?.[0]?.message?.content ?? null;
        } catch {
            return null;
        }
    }
    let text = '';
    for (const line of body.split('\n')) {
        if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
        try {
            const chunk = JSON.parse(line.slice(6)) as { choices?: { delta?: { content?: string } }[] };
            text += chunk.choices?.[0]?.delta?.content ?? '';
        } catch { /* non-chunk data line */ }
    }
    return text || null;
}

export function runView(run: RunRecord) {
    return {
        id: run.id,
        object: 'run',
        status: run.status,
        agent_id: run.agent_id,
        agent_revision: run.agent_revision,
        status_code: run.status_code,
        usage: run.usage,
        output: run.status === 'running' ? null : runOutput(run),
        created_at: run.created_at,
        finished_at: run.finished_at,
    };
}
