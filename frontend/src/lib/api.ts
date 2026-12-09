/**
 * The single fetch wrapper. Every call to the API goes through here.
 *
 *  - credentials: 'include'  the session is an HttpOnly cookie scoped to
 *                            /ZBDGT (SEC-28). JavaScript never sees a token.
 *  - X-Requested-With        sent on every request; the server refuses a
 *                            state-changing request without it (CSRF guard).
 *  - errors are RFC 7807     problem+json becomes an ApiError carrying the
 *                            server's `code`; screens branch on codes.
 *  - silent refresh          a 401 TOKEN_EXPIRED / AUTH_REQUIRED triggers ONE
 *                            refresh (shared by every call waiting on it -
 *                            two refreshes with the same token would look
 *                            like a replay and end the session), then a
 *                            single retry.
 *  - SESSION_LOCKED          -> the 'locked' event; the app shows the PIN pad.
 *  - SESSION_REVOKED / a failed refresh -> the 'signed-out' event.
 *
 * Nothing returned from here is ever written to localStorage, IndexedDB or
 * the Cache API (SEC-29). Every app on this host can read those.
 */

import { API_PREFIX } from './config';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail?: string;
  readonly body: Record<string, unknown>;

  constructor(status: number, code: string, message: string, body: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.detail = typeof body.detail === 'string' ? body.detail : undefined;
    this.body = body;
  }
}

export const LOCKED_EVENT = 'zbdgt:session-locked';
export const SIGNED_OUT_EVENT = 'zbdgt:signed-out';

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

interface RequestOptions {
  method?: Method;
  body?: unknown;
  /** A file sent as the raw request body (a receipt, a backup) instead of JSON. */
  raw?: Blob;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** Resolve with the parsed body even on non-2xx (used by /health). */
  acceptErrorBody?: boolean;
}

// Calls that must never trigger a refresh-and-retry of their own.
const NO_REFRESH = ['/auth/login', '/auth/register', '/auth/forgot-password', '/auth/reset-password', '/auth/refresh', '/auth/logout', '/auth/config'];

let refreshing: Promise<boolean> | null = null;

/** One refresh at a time, shared by every caller that needs it. */
export function refreshSession(): Promise<boolean> {
  if (!refreshing) {
    refreshing = rawFetch('/auth/refresh', { method: 'POST' })
      .then((r) => r.ok)
      .catch(() => false)
      .finally(() => {
        refreshing = null;
      });
  }
  return refreshing;
}

function rawFetch(path: string, { method = 'GET', body, raw, headers, signal }: RequestOptions): Promise<Response> {
  // The production IIS lets only GET and POST through, so PUT/PATCH/DELETE go
  // out as POST and the server's MethodOverrideMiddleware restores the verb.
  const tunnelled = method !== 'GET' && method !== 'POST';
  return fetch(`${API_PREFIX}${path}`, {
    method: tunnelled ? 'POST' : method,
    signal,
    credentials: 'include',
    cache: 'no-store',
    headers: {
      Accept: 'application/json, application/problem+json',
      'X-Requested-With': 'fetch',
      ...(tunnelled ? { 'X-HTTP-Method-Override': method } : {}),
      ...(raw !== undefined ? { 'Content-Type': 'application/octet-stream' } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
  });
}

async function parse(response: Response): Promise<Record<string, unknown> | null> {
  if (response.status === 204) return null;
  const isJson = (response.headers.get('content-type') ?? '').includes('json');
  return isJson ? ((await response.json().catch(() => null)) as Record<string, unknown> | null) : null;
}

export async function api<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { response, payload } = await send(path, options, true);
  if (response.ok || options.acceptErrorBody) return payload as T;
  throw toError(path, response, payload);
}

/**
 * A file from the API - a backup, a CSV, a receipt - with the same refresh and
 * error rules as `api`. The blob lives in page memory only (SEC-29).
 */
export async function apiBlob(path: string, options: RequestOptions = {}): Promise<Blob> {
  const { response, payload } = await send(path, options, false);
  if (response.ok) return response.blob();
  throw toError(path, response, payload);
}

/** Save a blob as a download, then let the page forget it. */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function send(path: string, options: RequestOptions, parseOk: boolean) {
  const attempt = async (): Promise<Response> => {
    try {
      return await rawFetch(path, options);
    } catch (error) {
      if ((error as Error).name === 'AbortError') throw error;
      throw new ApiError(0, 'OFFLINE', 'You appear to be offline.');
    }
  };
  const read = (r: Response) => (r.ok && !parseOk ? Promise.resolve(null) : parse(r));

  let response = await attempt();
  let payload = await read(response);

  const code = (payload?.code as string | undefined) ?? '';
  if (
    response.status === 401 &&
    (code === 'TOKEN_EXPIRED' || code === 'AUTH_REQUIRED') &&
    !NO_REFRESH.some((p) => path.startsWith(p))
  ) {
    const recovered = await recoverSession(attempt);
    if (recovered) {
      response = recovered;
      payload = await read(response);
    }
  }
  return { response, payload };
}

const REFRESH_LOCK = 'zbdgt-session-refresh';

/**
 * A fresh session, then the request again - without two TABS refreshing at
 * once. Tabs share one refresh cookie, and if two sent it together the second
 * would look like a replayed token and end the session (SEC-06). The Web Locks
 * API makes tabs take turns: a tab that had to wait retries its request first,
 * because the tab before it has already put fresh cookies in the shared jar.
 * A browser without Web Locks (iOS Safari before 15.4) keeps the one-tab
 * behaviour, which `refreshSession` already covers.
 */
async function recoverSession(retry: () => Promise<Response>): Promise<Response | null> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (!locks) return (await refreshSession()) ? retry() : null;
  return locks.request(REFRESH_LOCK, { ifAvailable: true }, async (lock) => {
    if (lock) return (await refreshSession()) ? retry() : null;
    return locks.request(REFRESH_LOCK, async () => {
      const again = await retry();
      if (again.status !== 401) return again;
      return (await refreshSession()) ? retry() : null;
    });
  });
}

function toError(path: string, response: Response, payload: Record<string, unknown> | null): ApiError {
  const problem = payload ?? {};
  const finalCode = (problem.code as string | undefined) ?? `HTTP_${response.status}`;
  if (finalCode === 'SESSION_LOCKED') window.dispatchEvent(new Event(LOCKED_EVENT));
  if (
    response.status === 401 &&
    !NO_REFRESH.some((p) => path.startsWith(p)) &&
    finalCode !== 'SESSION_LOCKED' &&
    finalCode !== 'INVALID_CREDENTIALS'
  ) {
    window.dispatchEvent(new Event(SIGNED_OUT_EVENT));
  }
  const message =
    (typeof problem.detail === 'string' && problem.detail) ||
    (typeof problem.title === 'string' && problem.title) ||
    'Something went wrong.';
  return new ApiError(response.status, finalCode, message, problem);
}

export interface HealthStatus {
  status: 'ok' | 'degraded';
  app: string;
  version: string;
  checks: {
    database: { reachable: boolean; schema_present: boolean };
    encryption: { master_key_loaded: boolean };
  };
}

export const getHealth = (signal?: AbortSignal) =>
  api<HealthStatus>('/health', { signal, acceptErrorBody: true });
