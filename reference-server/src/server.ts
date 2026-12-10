import 'dotenv/config';
import Fastify, { type FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUI from '@fastify/swagger-ui';
import multipart from '@fastify/multipart';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import path from 'path';
import { execSync } from 'child_process';

// Import routes
import modelsRoute, { refreshProviderModels } from './routes/models';
import chatRoute from './routes/chat';
import responsesRoute from './routes/responses';
import embeddingsRoute from './routes/embeddings';
import filesRoute from './routes/files';
import agentsRoute from './routes/agents';
import audioRoute from './routes/audio';
import clientErrorsRoute from './routes/client-errors';
import authRoute from './routes/auth';
import desktopAuthRoute from './routes/desktop-auth';
import apiKeyIdentityRoute from './routes/api-key-identity';
import { desktopAuthorizations } from './storage/desktop-auth';
import googleOidcRoute from './routes/oidc-google';
import appleOidcRoute from './routes/oidc-apple';
import { getDatabase, initializeAuthTables, seedDemoData, seedMockAgent } from './storage/agents';
import { sweepExpiredSessionState } from './storage/sessions';
import { desktopAttestation } from './storage/desktop-attestation';
import { installDesktopSessionAuthorization } from './util/desktop-session-auth';
import { redactUrl } from './util/log-redaction';
// Import schemas for OpenAPI generation
import * as schemas from '../../spec';

const DEFAULT_BODY_LIMIT_MB = 50;
const DEFAULT_MODEL_DISCOVERY_REFRESH_MS = 10 * 60 * 1000;

function getBodyLimitBytes(): number {
  const raw = parseInt(process.env.BODY_LIMIT_MB || `${DEFAULT_BODY_LIMIT_MB}`, 10);
  const mb = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_BODY_LIMIT_MB;
  return mb * 1024 * 1024;
}

function getCommitHash(): string {
  const configuredCommit = process.env.GIT_COMMIT || process.env.APP_REVISION || process.env.SOURCE_VERSION || process.env.GITHUB_SHA;
  if (configuredCommit?.trim()) {
    return configuredCommit.trim();
  }

  if (process.env.NODE_ENV === 'production') {
    return 'unknown';
  }

  try {
    return execSync('git rev-parse HEAD', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1000,
      maxBuffer: 128 * 1024,
    }).trim();
  } catch {
    return 'unknown';
  }
}

const fastify = Fastify({
  logger: {
    level: process.env.LOG_LEVEL || 'info',
    timestamp: () => `,"time":"${new Date().toISOString()}"`,
    formatters: { level: (label: string) => ({ level: label }) },
    serializers: {
      req: (req: { method: string; url: string; hostname?: string; ip?: string; socket?: { remotePort?: number } }) => ({
        method: req.method,
        url: redactUrl(req.url),
        hostname: req.hostname,
        remoteAddress: req.ip,
        remotePort: req.socket?.remotePort,
      }),
    },
  },
  bodyLimit: getBodyLimitBytes(),
  trustProxy: process.env.TRUSTED_PROXY_CIDRS?.split(',').map(value => value.trim()).filter(Boolean) || false,
});

const commitHash = getCommitHash();

function getModelDiscoveryRefreshMs(): number {
  const raw = parseInt(process.env.MODEL_DISCOVERY_REFRESH_MS || `${DEFAULT_MODEL_DISCOVERY_REFRESH_MS}`, 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function scheduleModelDiscoveryRefresh(server: FastifyInstance) {
  const refreshMs = getModelDiscoveryRefreshMs();
  if (!refreshMs) return;

  const refresh = async () => {
    try {
      const models = await refreshProviderModels(server.log);
      server.log.info({ model_count: models.length }, 'Provider model registry refreshed');
    } catch (err) {
      server.log.warn({ err }, 'Provider model registry refresh failed');
    }
  };

  const firstRun = setTimeout(() => { void refresh(); }, 1000);
  const interval = setInterval(() => { void refresh(); }, refreshMs);
  firstRun.unref?.();
  interval.unref?.();

  server.addHook('onClose', (_instance, done) => {
    clearTimeout(firstRun);
    clearInterval(interval);
    done();
  });
}

const SESSION_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

function scheduleSessionSweep(server: FastifyInstance) {
  const interval = setInterval(() => {
    const removed = sweepExpiredSessionState();
    desktopAuthorizations.sweep();
    desktopAttestation.sweep();
    if (removed) server.log.debug({ removed }, 'Expired widget sign-in state swept');
  }, SESSION_SWEEP_INTERVAL_MS);
  interval.unref?.();

  server.addHook('onClose', (_instance, done) => {
    clearInterval(interval);
    done();
  });
}

async function buildServer() {
  const rootDir = path.resolve(process.cwd());

  // Must be set before any register() call: route plugins capture the handler when they are registered.
  fastify.setErrorHandler((error, request, reply) => {
    const statusCode = typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500
      ? error.statusCode
      : error.validation ? 400 : 500;
    const logDetails = { err: error, statusCode, method: request.method, url: redactUrl(request.url) };
    if (statusCode >= 500) request.log.error(logDetails, 'Unhandled route error');
    else request.log.warn(logDetails, 'Request rejected');

    if (error.validation) {
      return reply.code(400).send({
        error: {
          message: 'Invalid request body',
          type: 'invalid_request_error',
          param: error.validation[0]?.schemaPath || null,
          code: null,
        },
      });
    }

    // Client errors raised by Fastify itself (e.g. 413 body too large) keep their status.
    if (statusCode < 500) {
      return reply.code(statusCode).send({
        error: {
          message: error.message,
          type: 'invalid_request_error',
          param: null,
          code: error.code ?? null,
        },
      });
    }

    reply.code(500).send({
      error: {
        message: `Internal server error (request id: ${request.id}). Check server logs for this id.`,
        type: 'server_error',
        param: null,
        code: null,
      },
    });
  });

  // Register CORS
  await fastify.register(cors, {
    origin: true,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  });

  // Register multipart for file uploads
  await fastify.register(multipart, {
    limits: {
      fileSize: 100 * 1024 * 1024, // 100MB
    },
  });

  // Register Swagger for OpenAPI documentation
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await fastify.register(swagger as any, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'OzwellAI Reference API',
        description: 'OpenAI-compatible API reference implementation',
        version: '1.0.0',
        contact: {
          name: 'OzwellAI',
          email: 'support@ozwellai.com',
        },
        license: {
          name: 'Apache 2.0',
          url: 'https://www.apache.org/licenses/LICENSE-2.0.html',
        },
      },
      servers: [
        {
          url: 'http://localhost:3000',
          description: 'Local development',
        },
        {
          url: 'https://ozwellapi.os.mieweb.org',
          description: 'Current dev-container API server',
        },
      ],
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'API Key (ozw_... for management, agnt_key-... for chat)',
          },
        },
        schemas: {
          // Add schemas for OpenAPI documentation
          Error: schemas.ErrorSchema,
          Model: schemas.ModelSchema,
          ModelsListResponse: schemas.ModelsListResponseSchema,
          ChatCompletionRequest: schemas.ChatCompletionRequestSchema,
          ChatCompletionResponse: schemas.ChatCompletionResponseSchema,
          ResponseRequest: schemas.ResponseRequestSchema,
          Response: schemas.ResponseSchema,
          EmbeddingRequest: schemas.EmbeddingRequestSchema,
          EmbeddingResponse: schemas.EmbeddingResponseSchema,
          FileObject: schemas.FileObjectSchema,
          FileListResponse: schemas.FileListResponseSchema,
          AudioTranscriptionRequest: schemas.AudioTranscriptionRequestSchema,
          AudioTranscriptionResponse: schemas.AudioTranscriptionResponseSchema,
        },
      },
      security: [
        {
          bearerAuth: [],
        },
      ],
    },
  });

  // Register Swagger UI
  await fastify.register(swaggerUI, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: false,
    },
    uiHooks: {
      onRequest: function (_request, _reply, next) { next(); },
      preHandler: function (_request, _reply, next) { next(); },
    },
    staticCSP: true,
    transformStaticCSP: (header) => header,
    transformSpecification: (swaggerObject, _request, _reply) => {
      return swaggerObject;
    },
    transformSpecificationClone: true,
  });

  // Health check endpoint
  fastify.get('/health', { logLevel: 'warn' }, async (_request, _reply) => {
    return { status: 'ok', timestamp: new Date().toISOString(), commit: commitHash };
  });

  // OpenAPI spec endpoint
  fastify.get('/openapi.json', async (_request, _reply) => {
    return fastify.swagger();
  });

  // Extension toolbar popups use non-network schemes, which CSP's '*' excludes.
  // They get the same isolated widget surface as website embeds.
  fastify.addHook('onSend', async (request, reply) => {
    if (request.url === '/widget' || request.url.startsWith('/widget/')) {
      reply.header('Content-Security-Policy', 'frame-ancestors * chrome-extension: safari-web-extension:');
    }
  });

  installDesktopSessionAuthorization(fastify);

  // Register API routes
  await fastify.register(desktopAuthRoute);
  await fastify.register(apiKeyIdentityRoute);
  await fastify.register(authRoute);        // Widget sign-in (email OTP sessions)
  await fastify.register(googleOidcRoute);  // Widget sign-in (Google OIDC)
  await fastify.register(appleOidcRoute);
  await fastify.register(modelsRoute);
  await fastify.register(chatRoute);
  await fastify.register(responsesRoute);
  await fastify.register(embeddingsRoute);
  await fastify.register(filesRoute);
  await fastify.register(agentsRoute);  // Agent registration CRUD
  await fastify.register(audioRoute);   // Audio transcription
  await fastify.register(clientErrorsRoute);

  // Expose only the widget runtime files under the API origin.
  await fastify.register(fastifyStatic, {
    root: path.join(rootDir, 'embed'),
    serve: false,
  });

  // Static widget assets are requested on every page load; only log their failures.
  const quiet = { logLevel: 'warn' as const };

  fastify.get('/auth/desktop/login.js', quiet, async (_request, reply) => {
    return reply.type('application/javascript; charset=utf-8').sendFile('desktop-login.js');
  });

  fastify.get('/widget', quiet, async (_request, reply) => {
    return reply.type('application/javascript; charset=utf-8').sendFile('ozwell-loader.js');
  });

  fastify.get('/widget/ozwell.js', quiet, async (_request, reply) => {
    return reply.type('application/javascript; charset=utf-8').sendFile('ozwell.js');
  });

  fastify.get('/widget/ozwell-icon.png', quiet, async (_request, reply) => {
    return reply.type('image/png').sendFile('ozwell-icon.png');
  });

  fastify.get('/widget/frame/', quiet, async (_request, reply) => {
    return reply.type('text/html; charset=utf-8').sendFile('frame/index.html');
  });

  fastify.get('/embed/ozwell-loader.js', quiet, async (_request, reply) => {
    return reply.redirect('/widget');
  });

  // Serve public assets (documentation, misc).
  await fastify.register(fastifyStatic, {
    root: path.join(rootDir, 'public'),
    prefix: '/',
    decorateReply: false,
  });

  // 404 handler
  fastify.setNotFoundHandler((request, reply) => {
    reply.code(404).send({
      error: {
        message: `Route ${request.method} ${request.url} not found`,
        type: 'invalid_request_error',
        param: null,
        code: null,
      },
    });
  });

  return fastify;
}

// Start server if this file is executed directly
if (require.main === module) {
  // Exit so the process supervisor (pm2) restarts a server left in an unknown state.
  process.on('unhandledRejection', (reason) => {
    fastify.log.fatal({ err: reason }, 'Unhandled promise rejection; exiting');
    process.exit(1);
  });
  process.on('uncaughtException', (err) => {
    fastify.log.fatal({ err }, 'Uncaught exception; exiting');
    process.exit(1);
  });

  const start = async () => {
    try {
      const server = await buildServer();
      const port = parseInt(process.env.PORT || '3000', 10);
      const host = process.env.HOST || '0.0.0.0';
      const displayHost = host === '0.0.0.0' ? 'localhost' : host;

      // Initialize auth database and seed demo data
      const db = getDatabase();
      initializeAuthTables(db);
      if (process.env.NODE_ENV !== 'production') {
        try {
          seedDemoData(db);
          seedMockAgent();
        } catch (_e) {
          // Seeding may fail on repeated starts — that's fine
        }
      }

      scheduleModelDiscoveryRefresh(server);
      scheduleSessionSweep(server);
      await server.listen({ port, host });
      console.log(`🚀 OzwellAI Reference Server running at http://${displayHost}:${port}`);
      console.log(`📖 API Documentation available at http://${displayHost}:${port}/docs`);
      console.log(`🔧 OpenAPI spec available at http://${displayHost}:${port}/openapi.json`);
    } catch (err) {
      console.error('Error starting server:', err);
      process.exit(1);
    }
  };

  start();
}

export default buildServer;
