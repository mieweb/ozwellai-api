import type { FastifyReply } from 'fastify';

/**
 * In-memory run registry and Idempotency-Key cache for chat completions.
 * State is per-process and expires after RUN_TTL_MS; it is not shared across replicas.
 */

export type RunStatus = 'running' | 'cancelling' | 'completed' | 'failed' | 'cancelled';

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
    response: { statusCode: number; contentType: string | undefined; body: string; complete: boolean } | null;
    stream: boolean;
    // True when the response exceeded the capture budget and cannot be replayed.
    overflow: boolean;
    bytes: number;
    // Number of registries (runs, idempotency) holding this record.
    refs: number;
    idempotent: boolean;
    // Set when cancel interrupted a remote tool call whose side effects cannot be confirmed.
    remote_outcome_unknown: boolean;
    isSettled: boolean;
    settled: Promise<void>;
    settle: () => void;
}

const RUN_TTL_MS = Number(process.env.RUN_TTL_MS || 24 * 60 * 60 * 1000);
// Completed runs without an Idempotency-Key are history only and evicted oldest-first.
const MAX_RUN_HISTORY = Number(process.env.MAX_RUN_HISTORY || 5_000);
// In-flight runs plus retry records per parent key; these are never evicted early.
const MAX_PROTECTED_PER_TENANT = Number(process.env.MAX_PROTECTED_RUNS_PER_KEY || 1_000);
const MAX_RETAINED_BYTES = Number(process.env.MAX_RETAINED_RUN_BYTES || 64 * 1024 * 1024);
const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
const CANCEL_CONFIRM_MS = 5_000;
export const RUN_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

const runs = new Map<string, RunRecord>();
const idempotency = new Map<string, RunRecord>();
const protectedCount = new Map<string, number>();
let retainedBytes = 0;

const tenant = (run: RunRecord) => run.parent_key_id ?? '-';
const isActive = (run: RunRecord) => run.status === 'running' || run.status === 'cancelling';

function release(run: RunRecord): void {
    run.refs--;
    if (run.refs <= 0) {
        retainedBytes -= run.bytes;
        run.bytes = 0;
    }
}

function adjustProtected(run: RunRecord, delta: number): void {
    const next = (protectedCount.get(tenant(run)) ?? 0) + delta;
    if (next <= 0) protectedCount.delete(tenant(run));
    else protectedCount.set(tenant(run), next);
}

function expired(run: RunRecord, now: number): boolean {
    return run.finished_at !== null && run.finished_at * 1000 + RUN_TTL_MS <= now;
}

function prune(now = Date.now()): void {
    for (const [key, run] of idempotency) {
        if (isActive(run) || !expired(run, now)) continue;
        idempotency.delete(key);
        run.idempotent = false;
        adjustProtected(run, -1);
        release(run);
    }
    let history = 0;
    for (const run of runs.values()) if (!isActive(run) && !run.idempotent) history++;
    for (const [id, run] of runs) {
        if (isActive(run)) continue;
        if (!expired(run, now) && (run.idempotent || history <= MAX_RUN_HISTORY)) continue;
        runs.delete(id);
        if (!run.idempotent) history--;
        release(run);
    }
}

function scopedRunKey(parentKeyId: string | null, runId: string): string {
    return `${parentKeyId ?? '-'}:${runId}`;
}

export function getRun(parentKeyId: string | null, runId: string): RunRecord | null {
    prune();
    return runs.get(scopedRunKey(parentKeyId, runId)) ?? null;
}

export function isRunActive(run: RunRecord | null): boolean {
    return Boolean(run && isActive(run));
}

export type IdempotencyLookup =
    | { kind: 'new' }
    | { kind: 'in_flight'; run: RunRecord }
    | { kind: 'unavailable'; run: RunRecord }
    | { kind: 'replay'; run: RunRecord };

export function lookupIdempotency(parentKeyId: string | null, agentId: string | null, key: string): IdempotencyLookup {
    prune();
    const run = idempotency.get(`${parentKeyId ?? '-'}:${agentId ?? '-'}:${key}`);
    if (!run) return { kind: 'new' };
    if (isActive(run)) return { kind: 'in_flight', run };
    if (run.overflow || !run.response || !run.response.complete) return { kind: 'unavailable', run };
    return { kind: 'replay', run };
}

/**
 * Register a run and tee everything written to the response so it can be replayed for a
 * repeated Idempotency-Key and summarized by GET /v1/runs/{id}. Returns null when this
 * parent key is at its limit of in-flight runs and retry records.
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
    if ((protectedCount.get(params.parentKeyId ?? '-') ?? 0) >= MAX_PROTECTED_PER_TENANT) return null;
    const key = scopedRunKey(params.parentKeyId, params.runId);
    let resolveSettled!: () => void;
    const settled = new Promise<void>(resolve => { resolveSettled = resolve; });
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
        refs: 0,
        idempotent: false,
        remote_outcome_unknown: false,
        isSettled: false,
        settled,
        settle: () => {
            if (run.isSettled) return;
            run.isSettled = true;
            adjustProtected(run, -1);
            if (run.status === 'cancelling') {
                run.status = 'cancelled';
                run.finished_at = Math.floor(Date.now() / 1000);
            }
            resolveSettled();
        },
    };
    adjustProtected(run, 1);
    const previous = runs.get(key);
    if (previous) {
        runs.delete(key);
        release(previous);
    }
    runs.set(key, run);
    run.refs++;
    if (params.idempotencyKey) {
        idempotency.set(`${params.parentKeyId ?? '-'}:${params.agentId ?? '-'}:${params.idempotencyKey}`, run);
        run.idempotent = true;
        run.refs++;
        adjustProtected(run, 1);
    }

    const raw = params.reply.raw;
    const chunks: Buffer[] = [];
    const capture = (chunk: unknown, encoding?: unknown) => {
        if (run.overflow || chunk === undefined || chunk === null || typeof chunk === 'function') return;
        const buf = Buffer.isBuffer(chunk)
            ? chunk
            : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding as BufferEncoding : 'utf8');
        if (run.bytes + buf.length > MAX_CAPTURE_BYTES || retainedBytes + buf.length > MAX_RETAINED_BYTES) {
            run.overflow = true;
            retainedBytes -= run.bytes;
            run.bytes = 0;
            chunks.length = 0;
            return;
        }
        run.bytes += buf.length;
        retainedBytes += buf.length;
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
            // False when the client disconnected or the run was cancelled mid-response.
            complete: raw.writableFinished && run.status === 'running',
        };
        run.status_code = raw.statusCode;
        if (run.status !== 'running') return;
        if (!raw.writableFinished) {
            // Stays non-terminal until the handler confirms it stopped.
            run.status = run.isSettled ? 'cancelled' : 'cancelling';
        } else {
            run.status = raw.statusCode >= 400 || /^event: error$/m.test(body) ? 'failed' : 'completed';
        }
        if (run.status !== 'cancelling') run.finished_at = Math.floor(Date.now() / 1000);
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
 * Cancel a run: abort in-flight work, close its response, and wait for the handler to stop.
 * Returns 'cancelling' (and the run stays non-terminal) if that isn't confirmed within CANCEL_CONFIRM_MS.
 */
export async function cancelRun(run: RunRecord, reply: FastifyReply | null): Promise<'cancelled' | 'cancelling' | 'already_finished'> {
    if (!isActive(run)) return run.status === 'cancelled' ? 'cancelled' : 'already_finished';
    if (run.status === 'running') {
        run.status = 'cancelling';
        run.controller.abort();
        if (reply && !reply.raw.writableEnded) {
            if (reply.raw.headersSent && run.stream) {
                reply.raw.write(`event: error\ndata: ${JSON.stringify({ code: 'run_cancelled', message: 'Run was cancelled', usage: run.usage })}\n\n`);
                reply.raw.end('data: [DONE]\n\n');
            } else {
                reply.raw.destroy();
            }
        }
    }
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(true), CANCEL_CONFIRM_MS); });
    const unconfirmed = await Promise.race([run.settled.then(() => false), timedOut]);
    clearTimeout(timer);
    if (unconfirmed) return 'cancelling';
    // settle() may have run before this cancel, so it never saw the 'cancelling' state.
    if (run.status === 'cancelling') {
        run.status = 'cancelled';
        run.finished_at = Math.floor(Date.now() / 1000);
    }
    return 'cancelled';
}

export class RunAbortedError extends Error {
    constructor() {
        super('Run was cancelled');
    }
}

/** Reject as soon as the signal fires, without waiting for `promise` to settle. */
export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
        promise.catch(() => { /* abandoned */ });
        return Promise.reject(new RunAbortedError());
    }
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => {
            promise.catch(() => { /* abandoned */ });
            reject(new RunAbortedError());
        };
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
            value => { signal.removeEventListener('abort', onAbort); resolve(value); },
            err => { signal.removeEventListener('abort', onAbort); reject(err); },
        );
    });
}

/** Iterate a stream until the signal fires, then wait for it to close so shutdown is confirmed. */
export async function* abortableIterable<T>(source: AsyncIterable<T>, signal: AbortSignal): AsyncGenerator<T> {
    const iterator = source[Symbol.asyncIterator]();
    try {
        while (true) {
            const next = await raceAbort(iterator.next(), signal);
            if (next.done) return;
            yield next.value;
        }
    } finally {
        try { await iterator.return?.(); } catch { /* already closed or aborted */ }
    }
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
        remote_outcome_unknown: run.remote_outcome_unknown,
        output: isActive(run) ? null : runOutput(run),
        created_at: run.created_at,
        finished_at: run.finished_at,
    };
}
