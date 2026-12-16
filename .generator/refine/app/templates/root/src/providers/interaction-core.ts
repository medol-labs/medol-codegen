export type InteractionPolicy = {
  mode: "MANUAL" | "POLLING" | "SUBSCRIBE";
  intervalMs: number;
  reconcileMs: number;
  timeoutMs: number;
  waitPollMs: number;
};
type Strategy = Partial<InteractionPolicy> & {
  refresh?: Partial<Pick<InteractionPolicy, "mode" | "intervalMs" | "reconcileMs">>;
  wait?: { timeoutMs?: number; pollMs?: number };
};
export type InteractionOptions = Strategy & { resource?: string; provider?: string };
type Config = { default?: Partial<InteractionPolicy>; resources?: Record<string, Partial<InteractionPolicy>> };

const defaults: InteractionPolicy = {
  mode: "MANUAL", intervalMs: 3000, reconcileMs: 30000, timeoutMs: 0, waitPollMs: 500,
};

function policy(value: unknown, strict = false): Partial<InteractionPolicy> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Invalid interaction policy");
  const result: Partial<InteractionPolicy> = {};
  for (const [key, field] of Object.entries(value)) {
    if (field === undefined) continue;
    if (key === "mode") {
      if (field !== "MANUAL" && field !== "POLLING" && field !== "SUBSCRIBE")
        throw new RangeError("Invalid interaction mode");
      result.mode = field;
    } else if (key === "intervalMs" || key === "reconcileMs" || key === "timeoutMs" || key === "waitPollMs") {
      if (!Number.isInteger(field) || field < (key === "timeoutMs" ? 0 : 1) || field > 2147483647)
        throw new RangeError("Invalid interaction " + key);
      result[key] = field;
    } else if (key === "refresh" || key === "wait") {
      // Nested fields override the legacy flat keys at the same level.
      continue;
    } else if (strict) throw new TypeError("Unknown interaction setting " + key);
  }
  for (const [key, fields] of Object.entries(value)) {
    if ((key !== "refresh" && key !== "wait") || fields === undefined) continue;
    const allowed = key === "refresh" ? ["mode", "intervalMs", "reconcileMs"] : ["timeoutMs", "pollMs"];
    if (!fields || typeof fields !== "object" || Array.isArray(fields) ||
        Object.keys(fields).some(name => !allowed.includes(name))) throw new TypeError("Invalid interaction " + key);
    Object.assign(result, policy(key === "refresh" ? fields :
      { timeoutMs: fields.timeoutMs, waitPollMs: fields.pollMs }, true));
  }
  return result;
}

export function parseInteractionConfig(raw: string): Config {
  if (!raw) return {};
  const data = JSON.parse(raw);
  if (!data || typeof data !== "object" || Object.keys(data).some(k => k !== "default" && k !== "resources")
      || Array.isArray(data)) throw new TypeError("Invalid interaction config");
  const resources = data.resources === undefined ? {} : data.resources;
  if (!resources || typeof resources !== "object" || Array.isArray(resources))
    throw new TypeError("Invalid interaction resources");
  return {
    default: policy(data.default === undefined ? {} : data.default, true),
    resources: Object.fromEntries(Object.entries(resources).map(([name, rule]) => [name, policy(rule, true)])),
  };
}

export function resolveInteraction(config: Config, options: InteractionOptions = {}, enabled = false): InteractionPolicy {
  const { provider, resource } = options;
  const rules = config.resources;
  const lookup = (key?: string) => key && rules && Object.hasOwn(rules, key) ? rules[key] : {};
  return {
    ...defaults, mode: enabled ? "SUBSCRIBE" : "MANUAL",
    ...config.default, ...lookup(resource), ...lookup(provider && resource ? provider + "." + resource : undefined),
    ...policy(options),
  };
}

export type InteractionStatus = "DISABLED" | "CONNECTING" | "SUBSCRIBED" | "POLLING" | "RECONNECTING" | "UNAUTHORIZED" | "STOPPED";
type Controls = {
  onStatus?: (status: InteractionStatus) => void;
  onError?: (error: unknown) => void;
  signal?: AbortSignal;
  hintsOnly?: boolean;
};
export type RefreshSource = (refresh: () => void, controls?: Controls) => () => void;
type Outcome = "success" | "failure" | "cancelled";
type Result<K, T> = { id: K; status: Outcome; value: T } | { id: K; status: "pending" };
type Observation<K, T> = Controls & {
  read: (id: K, signal: AbortSignal) => Promise<T | null>;
  classify: (value: T) => Outcome | "pending";
  subscribe?: RefreshSource;
  resourceSource?: (id: K) => RefreshSource;
  timeoutMs: number;
  waitPollMs?: number;
  session?: AbortSignal;
  scope?: string;
};
type Submission<K> = { submit: () => Promise<K>; onAccepted?: (id: K) => void };

function statusCode(error: unknown): number | undefined {
  const e = error as {statusCode?: number; status?: number; response?: {status?: number}};
  return e?.statusCode ?? e?.status ?? e?.response?.status;
}
export function unauthorized(error: unknown) {
  return [401, 403].includes(statusCode(error) ?? 0);
}

export class ObservationError<K> extends Error {
  readonly id: K;
  readonly statusCode?: number;
  constructor(id: K, cause: unknown) {
    super(cause instanceof Error ? cause.message : "Observation failed", { cause });
    this.id = id;
    this.statusCode = statusCode(cause);
    this.name = cause instanceof Error && cause.name === "AbortError" ? "AbortError" : "ObservationError";
  }
}

// An application callback must not tear down a shared connection.
function deliver(callback: () => void, onError?: Controls["onError"]) {
  const report = (error: unknown) => {
    if (onError) deliver(() => onError(error));
    else console.warn("Interaction callback failed", error);
  };
  try { Promise.resolve(callback()).catch(report); } catch (error) { report(error); }
}

function validate(timeout: number, signal?: AbortSignal, session?: AbortSignal) {
  policy({ timeoutMs: timeout });
  signal?.throwIfAborted();
  session?.throwIfAborted();
}

// A refresh may join a query already started by the page. In that case the
// joined result predates the hint, so one fresh query must follow it.
export function refreshQueue(fetch: () => Promise<unknown>, fetching: () => boolean) {
  let running = false, dirty = false, closed = false;
  return {
    close() { closed = true; },
    async refresh() {
      if (closed) return;
      if (running) { dirty = true; return; }
      running = true;
      dirty = fetching();
      try {
        while (!closed) {
          await fetch();
          if (!dirty) break;
          dirty = false;
        }
      } finally { running = false; }
    },
  };
}

// Share only concurrent snapshots with the same reader, scope and business key.
// Each observer releases its own lease, including when the reader ignores abort.
type Flight = { controller: AbortController; promise: Promise<unknown>; users: number; scope?: string; session?: AbortSignal; id: unknown };
const flights = new WeakMap<object, Set<Flight>>();
function snapshot<K, T>(id: K, { read, scope, session }: Observation<K, T>, signal: AbortSignal) {
  const active = flights.get(read) ?? new Set<Flight>();
  flights.set(read, active);
  let entry = [...active].find(f => f.session === session && f.scope === scope && Object.is(f.id, id));
  if (!entry) {
    const controller = new AbortController();
    const created = { id, scope, session, controller, users: 0, promise: read(id, controller.signal) };
    active.add(created);
    const done = () => active.delete(created);
    created.promise.then(done, done);
    entry = created;
  }
  const flight = entry;
  flight.users++;
  function release() {
    signal.removeEventListener("abort", release);
    if (--flight.users === 0 && active.delete(flight)) flight.controller.abort();
  }
  if (signal.aborted) release();
  else {
    signal.addEventListener("abort", release, { once: true });
    const settle = () => { if (!signal.aborted) release(); };
    flight.promise.then(settle, settle);
  }
  return flight.promise as Promise<T | null>;
}

export async function executeAndAwait<K, T>(options: Observation<K, T> & Submission<K>): Promise<Result<K, T>> {
  validate(options.timeoutMs, options.signal, options.session);
  const id = await options.submit();
  try { options.onAccepted?.(id); } catch (error) { throw new ObservationError(id, error); }
  return awaitResult(id, options);
}

export async function awaitResult<K, T>(id: K, options: Observation<K, T>): Promise<Result<K, T>> {
  const { classify, signal, session, timeoutMs, subscribe, onStatus } = options;
  const controller = new AbortController();
  let unsubscribe: (() => void) | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setTimeout> | undefined;
  const stop = () => controller.abort(session?.aborted ? session.reason : signal?.reason);
  let state: InteractionStatus | undefined;
  const status = (next: InteractionStatus) => {
    if (next === state) return;
    state = next;
    deliver(() => onStatus?.(next));
  };
  try {
    validate(timeoutMs, signal, session);
    if (timeoutMs === 0) return { id, status: "pending" };
    signal?.addEventListener("abort", stop, { once: true });
    session?.addEventListener("abort", stop, { once: true });
    return await new Promise<Result<K, T>>((resolve, reject) => {
      let running = false, dirty = false;
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
      deadline = setTimeout(() => resolve({ id, status: "pending" }), timeoutMs);
      const refresh = async () => {
        if (controller.signal.aborted) return;
        if (running) { dirty = true; return; }
        clearTimeout(poll);
        running = true;
        try {
          do {
            dirty = false;
            const value = await snapshot(id, options, controller.signal);
            if (controller.signal.aborted) return;
            if (value !== null) {
              const outcome = classify(value);
              if (outcome !== "pending") { resolve({ id, status: outcome, value }); return; }
              // Open only after the first authorized, non-terminal snapshot. A ready
              // hint during this read sets dirty and closes the read/subscribe race.
              if (!unsubscribe && options.resourceSource) {
                try {
                  unsubscribe = options.resourceSource(id)(refresh, {
                    signal: controller.signal, hintsOnly: true, onStatus: status, onError: options.onError,
                  });
                } catch (error) {
                  unsubscribe = () => {};
                  status("POLLING");
                  deliver(() => options.onError?.(error));
                }
              }
            }
          } while (dirty);
          const base = options.waitPollMs ?? defaults.waitPollMs;
          const delay = state === "SUBSCRIBED" && !options.resourceSource ? Math.max(base, Math.min(3000, Math.floor(timeoutMs / 2))) : base;
          poll = setTimeout(refresh, delay);
        } catch (error) { reject(error); }
        finally { running = false; }
      };
      if (!subscribe) status("POLLING");
      unsubscribe = subscribe?.(refresh, { hintsOnly: true, onStatus: status, onError: options.onError });
      void refresh();
    });
  } catch (error) {
    if (unauthorized(error)) status("UNAUTHORIZED");
    throw new ObservationError(id, error);
  } finally {
    signal?.removeEventListener("abort", stop);
    session?.removeEventListener("abort", stop);
    clearTimeout(deadline);
    clearTimeout(poll);
    controller.abort();
    if (unsubscribe) deliver(unsubscribe, options.onError);
    if (state && state !== "UNAUTHORIZED") status("STOPPED");
  }
}

// Consume only our two SSE event names. Never treat the stream as query data.
export async function consumeUpdates(response: Response, refresh: () => void, heartbeat: () => void) {
  if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith("text/event-stream"))
    throw new Error("Interaction stream unavailable");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      heartbeat();
      const frames = (buffer + value).split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? "";
      if (buffer.length > 4096) throw new Error("Invalid interaction frame");
      for (const frame of frames) {
        if (/^event:\s*(ready|refresh)\s*$/m.test(frame)) refresh();
      }
    }
  } finally { await reader.cancel(); }
}

type Listener = { refresh: () => void; status: (state: InteractionStatus) => void };
const streams = new Map<string, ReturnType<typeof openStream>>();

function openStream(url: string, headers: () => Promise<Record<string, string>>, authEvent: string) {
  const listeners = new Set<Listener>();
  let closed = false;
  let connection: AbortController | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = 1000;
  let state: InteractionStatus = "CONNECTING";
  function update(next: InteractionStatus) {
    if (closed || state === next) return;
    state = next;
    listeners.forEach(listener => deliver(() => listener.status(next)));
  }
  const connect = async () => {
    if (closed) return;
    clearTimeout(retry);
    connection?.abort();
    const current = new AbortController();
    connection = current;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const heartbeat = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => current.abort(), 25000);
    };
    heartbeat();
    try {
      const response = await fetch(url, {
        signal: current.signal, headers: { ...await headers(), Accept: "text/event-stream" }, cache: "no-store",
      });
      if (closed || connection !== current) return;
      // A stream denial says nothing about access to the ordinary query.
      if ([204, 401, 403, 404, 405].includes(response.status)) {
        update("POLLING");
        return;
      }
      await consumeUpdates(response, () => {
        if (current.signal.aborted) return;
        update("SUBSCRIBED");
        delay = 1000;
        listeners.forEach(listener => deliver(listener.refresh));
      }, heartbeat);
    } catch {
      // The original query is still authoritative during transport failure.
    } finally { clearTimeout(watchdog); }
    if (!closed && connection === current) {
      update("RECONNECTING");
      retry = setTimeout(connect, delay);
      delay = Math.min(30000, delay * 2);
    }
  };
  window.addEventListener(authEvent, connect);
  void connect();
  return {
    listeners, state: () => state,
    close() {
      closed = true;
      window.removeEventListener(authEvent, connect);
      connection?.abort();
      clearTimeout(retry);
    },
  };
}

export function updates(listUrl: string, headers: () => Promise<Record<string, string>>, authEvent: string,
  { mode, intervalMs, reconcileMs }: InteractionPolicy = { ...defaults, mode: "SUBSCRIBE" },
): RefreshSource {
  return (refresh, { onStatus, onError, hintsOnly, signal } = {}) => {
    const report = (state: InteractionStatus) => deliver(() => onStatus?.(state), onError);
    if (signal?.aborted || mode === "MANUAL") {
      report(signal?.aborted ? "STOPPED" : "DISABLED");
      return () => {};
    }
    const url = listUrl.replace(/\/$/, "") + "/_interaction/updates";
    const stream = mode === "SUBSCRIBE" ? streams.get(url) ?? openStream(url, headers, authEvent) : undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    let closed = false;
    function close(state: InteractionStatus) {
      if (closed) return;
      closed = true;
      signal?.removeEventListener("abort", stop);
      clearInterval(timer);
      page?.removeEventListener("visibilitychange", visible);
      if (stream && stream.listeners.delete(listener) && !stream.listeners.size) {
        stream.close();
        streams.delete(url);
      }
      if (!hintsOnly) report(state);
    }
    const stop = () => close(unauthorized(signal?.reason) ? "UNAUTHORIZED" : "STOPPED");
    const page = !hintsOnly && typeof document !== "undefined" ? document : undefined;
    const visible = () => { if (!page?.hidden) listener.refresh(); };
    const listener: Listener = {
      refresh() {
        if (closed || page?.hidden) return;
        deliver(refresh, error => {
          if (unauthorized(error)) close("UNAUTHORIZED");
          if (onError) onError(error);
          else if (!unauthorized(error)) console.warn("Interaction refresh failed", error);
        });
      },
      status(state) {
        if (closed) return;
        clearInterval(timer);
        if (!hintsOnly) {
          timer = setInterval(listener.refresh, state === "SUBSCRIBED" ? reconcileMs : intervalMs);
        }
        report(state);
      },
    };
    if (stream) {
      streams.set(url, stream);
      stream.listeners.add(listener);
    }
    signal?.addEventListener("abort", stop, { once: true });
    page?.addEventListener("visibilitychange", visible);
    listener.status(stream?.state() ?? "POLLING");
    return stop;
  };
}

type WaitOptions<K, T> = Omit<Observation<K, T>, "timeoutMs" | "session" | "scope" | "hintsOnly" | "resourceSource"> &
  InteractionOptions & { listUrl?: string; resourceUrl?: (id: K) => string };

export function createInteraction(config: Config, enabled: boolean,
  source: (url: string, settings: InteractionPolicy) => RefreshSource,
  session: () => AbortSignal | undefined = () => undefined,
) {
  function waitOptions<K, T>(options: WaitOptions<K, T>): Observation<K, T> {
    const settings = resolveInteraction(config, options, enabled || !!options.subscribe);
    const url = options.resourceUrl;
    const streaming = settings.mode === "SUBSCRIBE" && settings.timeoutMs > 0;
    const resourceSource = streaming && url && !options.subscribe
      ? (id: K) => source(url(id), settings) : undefined;
    const subscribe = streaming && !resourceSource
      ? options.subscribe ?? (options.listUrl ? source(options.listUrl, settings) : undefined)
      : undefined;
    const scope = JSON.stringify([options.provider, options.resource, options.listUrl]);
    return { ...options, ...settings, subscribe, resourceSource, session: session(), scope };
  }
  return {
    resolve: (options: InteractionOptions = {}) => resolveInteraction(config, options, enabled),
    observeReadModel(listUrl: string, options: InteractionOptions = {}): RefreshSource {
      const subscribe = source(listUrl, resolveInteraction(config, options, enabled || !options.resource));
      return (refresh, controls) => {
        const current = session();
        if (!current) return subscribe(refresh, controls);
        const signal = controls?.signal ? AbortSignal.any([current, controls.signal]) : current;
        return subscribe(refresh, { ...controls, signal });
      };
    },
    async executeAndAwait<K, T>(options: WaitOptions<K, T> & Submission<K>) {
      return executeAndAwait({ ...waitOptions(options), submit: options.submit });
    },
    async awaitResult<K, T>(id: K, options: WaitOptions<K, T>) {
      return awaitResult(id, waitOptions(options));
    },
  };
}
