import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as http from 'node:http';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import type { FastifyInstance } from 'fastify';
import type { Logger } from '../../src/1-domain/types/logger.types.js';

const mockLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => mockLogger,
  level: 'info',
  silent: false,
  bindings: () => ({}),
  flush: async () => {},
} as unknown as Logger;

// OpenCode Go responde 400 sin `x-opencode-session`. El proxy elimina la
// cabecera de sesión nativa de Claude Code antes de reenviar (privacidad),
// así que la derivación debe ocurrir en el preHandler previo a la auditoría.

describe('Inyección de x-opencode-session hacia upstream', () => {
  let mockUpstream: http.Server;
  let upstreamPort: number;
  let proxyApp: FastifyInstance;
  let tempSessionsDir: string;
  let originalEnv: NodeJS.ProcessEnv;
  let sessionPersistence: { flush: () => Promise<void> };
  const seenHeaders: Array<http.IncomingHttpHeaders> = [];

  const requestBody = JSON.stringify({
    model: 'muse-ember-1.1',
    messages: [{ role: 'user', content: 'test' }],
    tools: [{ name: 'Read', description: 'lee', input_schema: { type: 'object', properties: {} } }],
    max_tokens: 4096,
  });

  beforeAll(async () => {
    mockUpstream = http.createServer((req, res) => {
      seenHeaders.push(req.headers);
      const plaintext = JSON.stringify({
        message: 'ok',
        usage: { input_tokens: 10, output_tokens: 5 },
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'ok' }],
      });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(plaintext).toString(),
      });
      res.end(plaintext);
    });

    await new Promise<void>((resolve) => {
      mockUpstream.listen(0, '127.0.0.1', () => {
        upstreamPort = (mockUpstream.address() as import('node:net').AddressInfo).port;
        resolve();
      });
    });

    originalEnv = { ...process.env };
    tempSessionsDir = path.join(os.tmpdir(), `scp-opencode-ses-${Date.now()}`);
    process.env.UPSTREAM_ORIGIN = `http://127.0.0.1:${upstreamPort}`;

    const { vi } = await import('vitest');
    vi.resetModules();

    const { config } = await import('../../src/4-api/config/env.config.js');
    const { createProxyDependencies: createDeps } =
      await import('../../src/4-api/composition-root.js');
    const deps = await createDeps(config, mockLogger, tempSessionsDir);
    sessionPersistence = deps.sessionPersistence;
    proxyApp = (await import('../../src/app.js')).buildApp(deps, mockLogger);
    await proxyApp.ready();
  });

  afterAll(async () => {
    await sessionPersistence.flush();
    await proxyApp.close();
    mockUpstream.close();
    process.env = { ...originalEnv };
    await fs.rm(tempSessionsDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('deriva x-opencode-session de x-claude-code-session-id y no reenvía la nativa', async () => {
    const sessionId = '123e4567-e89b-12d3-a456-426614174000';
    const res = await proxyApp.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        'x-claude-code-session-id': sessionId,
        'content-type': 'application/json',
      },
      payload: requestBody,
    });

    expect(res.statusCode).toBe(200);
    const upstreamHeaders = seenHeaders[seenHeaders.length - 1];
    expect(upstreamHeaders['x-opencode-session']).toBe('ses_123e4567e89b12d3a456426614174000');
    expect(upstreamHeaders['x-claude-code-session-id']).toBeUndefined();
  });

  it('respeta un x-opencode-session explícito del cliente', async () => {
    const res = await proxyApp.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        'x-cc-audit-session': 'test-opencode-ses',
        'x-opencode-session': 'ses_explicit123',
        'content-type': 'application/json',
      },
      payload: requestBody,
    });

    expect(res.statusCode).toBe(200);
    const upstreamHeaders = seenHeaders[seenHeaders.length - 1];
    expect(upstreamHeaders['x-opencode-session']).toBe('ses_explicit123');
  });
});
