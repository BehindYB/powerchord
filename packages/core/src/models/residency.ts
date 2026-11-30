import type { ModelEndpoint } from './openai-compatible.ts';

/*
 * Which models a self-hosted server keeps in memory, and unloading them to free (V)RAM. Each
 * server has its own API for this, so only servers that document one are supported:
 * - llama.cpp in router mode: `GET /models` reports each model's status, `POST /models/unload`
 * - LM Studio 0.4+: `GET /api/v1/models` lists `loaded_instances`, `POST /api/v1/models/unload`
 * - Ollama: `GET /api/ps` lists running models; a request with `keep_alive: 0` unloads one
 */

const REQUEST_TIMEOUT_MS = 4000;
/** Unloading waits for the server to release the memory, which can take a while. */
const UNLOAD_TIMEOUT_MS = 30_000;

export type ModelServerKind = 'llama.cpp' | 'lm-studio' | 'ollama';

/** `sleeping`: llama.cpp released the weights after being idle and reloads them on request. */
export type ModelResidency = 'loaded' | 'loading' | 'sleeping';

export interface ResidentModel {
  id: string;
  state: ModelResidency;
}

export interface ServerResidency {
  server: ModelServerKind;
  /** Models in memory, or on their way in or out. */
  models: ResidentModel[];
}

interface Target {
  base: string;
  root: string;
  headers: Record<string, string>;
}

function target(endpoint: ModelEndpoint): Target {
  const base = endpoint.baseUrl.replace(/\/+$/, '');
  return {
    base,
    root: base.replace(/\/v1$/, ''),
    headers: endpoint.apiKey ? { Authorization: `Bearer ${endpoint.apiKey}` } : {},
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function getJson(url: string, headers: Record<string, string>, signal?: AbortSignal) {
  try {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const response = await fetch(url, {
      headers,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) return null;
    return (await response.json()) as unknown;
  } catch {
    return null;
  }
}

/** llama.cpp router: every model has a `status` whose `value` names its state. */
function llamaCppResidency(body: unknown): ResidentModel[] | null {
  if (!isObject(body) || !Array.isArray(body['data'])) return null;
  const entries = body['data'].filter(isObject);
  if (entries.length === 0 || !entries.every((entry) => isObject(entry['status']))) return null;
  return entries.flatMap((entry) => {
    const id = entry['id'];
    const value = (entry['status'] as Record<string, unknown>)['value'];
    return typeof id === 'string' &&
      (value === 'loaded' || value === 'loading' || value === 'sleeping')
      ? [{ id, state: value }]
      : [];
  });
}

/** LM Studio: models with at least one entry in `loaded_instances` are in memory. */
function lmStudioInstances(body: unknown): Map<string, string[]> | null {
  if (!isObject(body) || !Array.isArray(body['models'])) return null;
  const loaded = new Map<string, string[]>();
  for (const model of body['models']) {
    if (!isObject(model) || typeof model['key'] !== 'string') continue;
    if (!Array.isArray(model['loaded_instances'])) return null;
    const ids = model['loaded_instances'].flatMap((instance) =>
      isObject(instance) && typeof instance['id'] === 'string' ? [instance['id']] : [],
    );
    if (ids.length > 0) loaded.set(model['key'], ids);
  }
  return loaded;
}

/** Ollama: `/api/ps` lists the models currently loaded. */
function ollamaResidency(body: unknown): ResidentModel[] | null {
  if (!isObject(body) || !Array.isArray(body['models'])) return null;
  return body['models'].flatMap((model) => {
    if (!isObject(model)) return [];
    const id = typeof model['name'] === 'string' ? model['name'] : model['model'];
    return typeof id === 'string' ? [{ id, state: 'loaded' as const }] : [];
  });
}

/**
 * Reports which models the server keeps in memory. Resolves null for servers without a
 * documented way to tell, such as llama.cpp serving a single model or vLLM.
 */
export async function fetchResidency(
  endpoint: ModelEndpoint,
  signal?: AbortSignal,
): Promise<ServerResidency | null> {
  const { base, root, headers } = target(endpoint);
  const router = llamaCppResidency(await getJson(`${base}/models`, headers, signal));
  if (router) return { server: 'llama.cpp', models: router };
  const studio = lmStudioInstances(await getJson(`${root}/api/v1/models`, headers, signal));
  if (studio) {
    return {
      server: 'lm-studio',
      models: [...studio.keys()].map((id) => ({ id, state: 'loaded' })),
    };
  }
  const ollama = ollamaResidency(await getJson(`${root}/api/ps`, headers, signal));
  if (ollama) return { server: 'ollama', models: ollama };
  return null;
}

async function post(url: string, headers: Record<string, string>, body: unknown): Promise<void> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(UNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).trim().slice(0, 300);
    throw new Error(
      `The server refused to unload the model (HTTP ${response.status})${detail ? `: ${detail}` : ''}`,
    );
  }
}

/** Unloads `model` from a server of the given kind, freeing the memory it holds. */
export async function unloadModel(
  endpoint: ModelEndpoint,
  server: ModelServerKind,
  model: string,
): Promise<void> {
  const { root, headers } = target(endpoint);
  switch (server) {
    case 'llama.cpp':
      return post(`${root}/models/unload`, headers, { model });
    case 'ollama':
      // An empty request with keep_alive 0 unloads the model (Ollama API, "Unload a model").
      return post(`${root}/api/generate`, headers, { model, keep_alive: 0 });
    case 'lm-studio': {
      const instances = lmStudioInstances(await getJson(`${root}/api/v1/models`, headers))?.get(
        model,
      );
      for (const instance of instances ?? []) {
        await post(`${root}/api/v1/models/unload`, headers, { instance_id: instance });
      }
      return;
    }
  }
}
