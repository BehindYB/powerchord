import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { fetchResidency, unloadModel } from './residency.ts';

/** Answers GET requests from `routes`, records POST bodies, and returns 404 otherwise. */
async function serve(routes: Record<string, unknown>) {
  const posts: { path: string; body: unknown }[] = [];
  const server = createServer((request: IncomingMessage, response) => {
    const path = request.url ?? '';
    if (request.method === 'POST') {
      let body = '';
      request.on('data', (chunk: Buffer) => (body += chunk.toString()));
      request.on('end', () => {
        posts.push({ path, body: JSON.parse(body) as unknown });
        response.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
      });
      return;
    }
    if (path in routes) {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(routes[path]));
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return { endpoint: { baseUrl: `http://127.0.0.1:${port}/v1` }, posts };
}

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
});

describe('model residency', () => {
  it('reads and unloads llama.cpp router models', async () => {
    const { endpoint, posts } = await serve({
      '/v1/models': {
        data: [
          { id: 'inkling', status: { value: 'sleeping', args: [] } },
          { id: 'qwen', status: { value: 'unloaded', args: [] } },
          { id: 'gemma', status: { value: 'loaded', args: [] } },
        ],
      },
    });
    expect(await fetchResidency(endpoint)).toEqual({
      server: 'llama.cpp',
      models: [
        { id: 'inkling', state: 'sleeping' },
        { id: 'gemma', state: 'loaded' },
      ],
    });
    await unloadModel(endpoint, 'llama.cpp', 'gemma');
    expect(posts).toEqual([{ path: '/models/unload', body: { model: 'gemma' } }]);
  });

  it('reads and unloads every LM Studio instance of a model', async () => {
    const { endpoint, posts } = await serve({
      '/v1/models': { data: [{ id: 'qwen3-8b' }] },
      '/api/v1/models': {
        models: [
          { key: 'qwen3-8b', loaded_instances: [{ id: 'qwen3-8b' }, { id: 'qwen3-8b:2' }] },
          { key: 'gemma-3', loaded_instances: [] },
        ],
      },
    });
    expect(await fetchResidency(endpoint)).toEqual({
      server: 'lm-studio',
      models: [{ id: 'qwen3-8b', state: 'loaded' }],
    });
    await unloadModel(endpoint, 'lm-studio', 'qwen3-8b');
    expect(posts).toEqual([
      { path: '/api/v1/models/unload', body: { instance_id: 'qwen3-8b' } },
      { path: '/api/v1/models/unload', body: { instance_id: 'qwen3-8b:2' } },
    ]);
  });

  it('reads and unloads Ollama models', async () => {
    const { endpoint, posts } = await serve({
      '/v1/models': { data: [{ id: 'llama3.2:1b' }] },
      '/api/ps': { models: [{ name: 'llama3.2:1b', model: 'llama3.2:1b' }] },
    });
    expect(await fetchResidency(endpoint)).toEqual({
      server: 'ollama',
      models: [{ id: 'llama3.2:1b', state: 'loaded' }],
    });
    await unloadModel(endpoint, 'ollama', 'llama3.2:1b');
    expect(posts).toEqual([
      { path: '/api/generate', body: { model: 'llama3.2:1b', keep_alive: 0 } },
    ]);
  });

  it('reports nothing for servers without a residency API', async () => {
    const { endpoint } = await serve({ '/v1/models': { data: [{ id: 'model' }] } });
    expect(await fetchResidency(endpoint)).toBeNull();
  });
});
