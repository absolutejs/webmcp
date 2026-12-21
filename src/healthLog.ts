// What WebMCP's action server saw while the app ran, for the checks in
// `@absolutejs/webmcp/health`: how each action ran, calls to Agency, the
// rate-limit store and the passkey stores and adapter, and how passkey
// approvals went.
//
// The server answers every problem with the same "WebMCP action denied" so a
// caller learns nothing, which also means a broken store looks like a denial.
// This log tells them apart. It is per process and lives on `globalThis`
// under a registered symbol, so every bundled entry point shares one log.
// Only tool names (fixed by the server) and outcome kinds are kept: never an
// input, a session, a user or a credential.

export type WebMcpHealthSeries =
  "actions" | "agency" | "approvals" | "passkeys" | "rate-limit";

export type WebMcpFailureKind =
  | "busy"
  | "conflict"
  | "credentials"
  | "down"
  | "error"
  | "full"
  | "permission"
  | "readonly"
  | "rejected"
  | "schema"
  | "timeout";

export type WebMcpHealthEvent = {
  at: number;
  key: string;
  kind: WebMcpFailureKind | "success";
  ok: boolean;
};

export type WebMcpHealthCounts = { failed: number; ok: number };

type WebMcpHealthLog = {
  counts: Map<string, Map<number, WebMcpHealthCounts>>;
  lastSuccess: Map<string, number>;
  series: Map<WebMcpHealthSeries, WebMcpHealthEvent[]>;
};

const MINUTE = 60_000;
const RETENTION_MS = 60 * MINUTE;
const MAX_EVENTS = 500;
const MAX_KEYS = 1_000;
const SUCCESS_SPACING_MS = 1_000;
const STATE = Symbol.for("@absolutejs/webmcp/health-log");

const isLog = (value: unknown): value is WebMcpHealthLog =>
  value instanceof Object &&
  Reflect.get(value, "series") instanceof Map &&
  Reflect.get(value, "lastSuccess") instanceof Map;

const sharedLog = () => {
  const existing: unknown = Reflect.get(globalThis, STATE);
  if (isLog(existing)) return existing;
  const fresh: WebMcpHealthLog = {
    counts: new Map(),
    lastSuccess: new Map(),
    series: new Map(),
  };
  Reflect.set(globalThis, STATE, fresh);
  return fresh;
};

const log = sharedLog();

const capped = <Key>(entries: {
  size: number;
  delete: (key: Key) => boolean;
  keys: () => Iterable<Key>;
}) => {
  for (const key of entries.keys()) {
    if (entries.size <= MAX_KEYS) return;
    entries.delete(key);
  }
};

const count = (
  name: string,
  added: Partial<WebMcpHealthCounts>,
  when: number,
) => {
  let minutes = log.counts.get(name);
  if (!minutes) {
    minutes = new Map();
    log.counts.set(name, minutes);
    capped(log.counts);
  }
  const minute = Math.floor(when / MINUTE) * MINUTE;
  let counts = minutes.get(minute);
  if (!counts) {
    counts = { failed: 0, ok: 0 };
    minutes.set(minute, counts);
    for (const at of minutes.keys())
      if (at < when - RETENTION_MS) minutes.delete(at);
  }
  counts.failed += added.failed ?? 0;
  counts.ok += added.ok ?? 0;
};

const append = (series: WebMcpHealthSeries, event: WebMcpHealthEvent) => {
  const events = log.series.get(series) ?? [];
  events.push(event);
  if (events.length >= MAX_EVENTS * 2) events.splice(0, MAX_EVENTS);
  log.series.set(series, events);
};

/** Success events are spaced a second apart, but the first one after a failure
 *  is always kept: "in a row" must mean nothing worked in between. */
export const recordWebMcpSuccess = (
  series: WebMcpHealthSeries,
  key: string,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { ok: 1 }, when);
  const last = log.lastSuccess.get(name);
  if (last !== undefined && when - last < SUCCESS_SPACING_MS) return;
  log.lastSuccess.set(name, when);
  capped(log.lastSuccess);
  append(series, { at: when, key, kind: "success", ok: true });
};

export const recordWebMcpProblem = (
  series: WebMcpHealthSeries,
  key: string,
  kind: WebMcpFailureKind,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { failed: 1 }, when);
  log.lastSuccess.delete(name);
  append(series, { at: when, key, kind, ok: false });
};

const read = (value: unknown, name: string): unknown =>
  value instanceof Object ? Reflect.get(value, name) : undefined;

const MAX_CAUSES = 5;
const causesOf = (error: unknown) => {
  const chain: unknown[] = [];
  for (
    let link = error;
    link instanceof Object &&
    chain.length < MAX_CAUSES &&
    !chain.includes(link);
    link = read(link, "cause")
  )
    chain.push(link);
  return chain;
};

const statusOf = (error: unknown) => {
  for (const name of ["status", "statusCode", "httpStatus"]) {
    const value = Number(read(error, name));
    if (Number.isInteger(value) && value >= 100 && value < 600) return value;
  }
  const nested = Number(read(read(error, "response"), "status"));
  return Number.isInteger(nested) ? nested : Number.NaN;
};

/* Postgres reports a five-character SQLSTATE: in `code` (node-postgres,
 * postgres.js) or `errno` (Bun's SQL). */
const sqlStateOf = (error: unknown) =>
  [read(error, "code"), read(error, "errno")].find(
    (value): value is string =>
      typeof value === "string" && /^[0-9A-Z]{5}$/u.test(value),
  );

const SQL_STATES: ReadonlyArray<[RegExp, WebMcpFailureKind]> = [
  [/^42P01$|^42703$|^42883$/u, "schema"],
  [/^42501$/u, "permission"],
  [/^25006$/u, "readonly"],
  [/^57014$/u, "timeout"],
  [/^53100$/u, "full"],
  [/^53/u, "busy"],
  [/^08|^57P0[123]$/u, "down"],
  [/^40001$|^40P01$/u, "conflict"],
];

const kindOf = (error: unknown): WebMcpFailureKind => {
  const state = sqlStateOf(error);
  const known = state && SQL_STATES.find(([pattern]) => pattern.test(state));
  if (known) return known[1];
  const text = [
    read(error, "name"),
    read(error, "code"),
    read(error, "message"),
  ]
    .filter((part) => typeof part === "string")
    .join(" ");
  const status = statusOf(error);
  if (
    /TimeoutError|ETIMEDOUT|timed? ?out/iu.test(text) ||
    status === 408 ||
    status === 504
  )
    return "timeout";
  if (
    (status >= 500 && status < 600) ||
    /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE|fetch failed|unable to connect|Connection terminated|connection closed/iu.test(
      text,
    )
  )
    return "down";
  if (
    status === 401 ||
    status === 403 ||
    /unauthori[sz]ed|forbidden|invalid api key/iu.test(text)
  )
    return "credentials";
  if (status === 429) return "busy";
  if (status >= 400 && status < 500) return "rejected";
  return "error";
};

/** The first cause that says more than "it failed". */
export const webMcpFailureKind = (error: unknown): WebMcpFailureKind =>
  causesOf(error)
    .map(kindOf)
    .find((kind) => kind !== "error") ?? "error";

export const recordWebMcpFailure = (
  series: WebMcpHealthSeries,
  key: string,
  error: unknown,
) => recordWebMcpProblem(series, key, webMcpFailureKind(error));

export const webMcpCounts = (
  series: WebMcpHealthSeries,
  key: string,
  since: number,
) => {
  const total: WebMcpHealthCounts = { failed: 0, ok: 0 };
  for (const [minute, counts] of log.counts.get(`${series}:${key}`) ?? []) {
    if (minute + MINUTE <= since) continue;
    total.failed += counts.failed;
    total.ok += counts.ok;
  }
  return total;
};

export const webMcpHealthEvents = (series: WebMcpHealthSeries) => {
  const oldest = Date.now() - RETENTION_MS;
  return (log.series.get(series) ?? []).filter((event) => event.at >= oldest);
};

/** Forget everything recorded, for tests. */
export const clearWebMcpHealthLog = () => {
  log.counts.clear();
  log.lastSuccess.clear();
  log.series.clear();
};

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  value instanceof Object && typeof Reflect.get(value, "then") === "function";

/**
 * Record every method call on a dependency in a series, keyed by the method.
 * Methods run on the object itself; wrapping twice records once.
 */
export const watchWebMcpCalls = <Target extends object>(
  series: WebMcpHealthSeries,
  target: Target,
  options: {
    /** Errors that aren't this dependency's fault, like an action's own
     *  error passing back through Agency. */
    skip?: (error: unknown) => boolean;
    /** Calls this dependency makes that aren't recorded. */
    ignore?: readonly string[];
  } = {},
): Target => {
  const skip = options.skip ?? (() => false);
  const ignored = new Set(options.ignore ?? []);
  const marker = Symbol.for(`@absolutejs/webmcp/watched/${series}`);
  if (Reflect.get(target, marker) === true) return target;
  /* The proxy stands on an empty object that inherits from the dependency,
   * not on the dependency itself: a frozen store's methods are
   * non-configurable, and a proxy must return those exactly as they are. */
  const stand: Target = Object.create(target);
  return new Proxy(stand, {
    get: (_stand, property) => {
      const object = target;
      if (property === marker) return true;
      const value: unknown = Reflect.get(object, property, object);
      if (
        typeof value !== "function" ||
        typeof property !== "string" ||
        ignored.has(property)
      )
        return value;
      return (...args: unknown[]) => {
        let result: unknown;
        try {
          result = Reflect.apply(value, object, args);
        } catch (error) {
          if (!skip(error)) recordWebMcpFailure(series, property, error);
          throw error;
        }
        if (!isThenable(result)) {
          recordWebMcpSuccess(series, property);
          return result;
        }
        return Promise.resolve(result).then(
          (resolved) => {
            recordWebMcpSuccess(series, property);
            return resolved;
          },
          (error: unknown) => {
            if (!skip(error)) recordWebMcpFailure(series, property, error);
            throw error;
          },
        );
      };
    },
  });
};
