/**
 * `@absolutejs/webmcp/health` — the health checks of WebMCP's action server,
 * for `@absolutejs/health`. Each check is described, so a status page can
 * import it. All of them are for the team.
 *
 *   const checker = createHealthChecker({
 *     checks: createWebMcpHealthChecks(),
 *   });
 *
 * Nothing to wire: `createWebMcpActionServer` records how each action ran,
 * each call to Agency, the rate-limit store and the passkey stores and
 * adapter, and how passkey approvals went. The server answers every problem
 * with the same "WebMCP action denied", so these checks are where a broken
 * dependency shows. Messages name tools and outcome kinds only: never an
 * input, a session, a user or a credential.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  webMcpCounts,
  webMcpHealthEvents,
  type WebMcpFailureKind,
  type WebMcpHealthEvent,
  type WebMcpHealthSeries,
} from "./healthLog";

export { clearWebMcpHealthLog, type WebMcpHealthEvent } from "./healthLog";

export type WebMcpHealthCheckName =
  | "webmcp_actions"
  | "webmcp_agency"
  | "webmcp_rate_limit"
  | "webmcp_passkeys"
  | "webmcp_approvals";

export type WebMcpHealthOptions = {
  /** Suggested status page heading, for checks you make public. */
  group?: string;
  /** The window failures are counted over. Default 15 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3. */
  failAfter?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly WebMcpHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<Record<WebMcpHealthCheckName, Partial<HealthDescription>>>;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/webmcp";
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 15 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;

/* Refused credentials or missing tables stop everything until fixed. */
const LASTING: readonly WebMcpHealthEvent["kind"][] = ["credentials", "schema"];
const REASONS: Partial<Record<WebMcpFailureKind, string>> = {
  busy: ": it is rate limiting or out of capacity",
  conflict: ": writes keep colliding",
  credentials: ": it refuses the app's credentials",
  down: ": it can't be reached",
  full: ": it is out of space",
  permission: ": it refuses the app's role",
  readonly: ": it only accepts reads",
  rejected: ": it refuses the request",
  schema: ": its tables are missing or out of date",
  timeout: ": it doesn't answer in time",
};

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly WebMcpHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;
const times = (count: number) => plural(count, "time", "times");

const reason = (events: readonly WebMcpHealthEvent[]) => {
  const [first] = events;
  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (REASONS[first.kind] ?? "")
    : "";
};

export const createWebMcpHealthChecks = (options: WebMcpHealthOptions = {}) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);
  const inWindow = `in the last ${Math.round(windowMs / MINUTE)} min`;

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: WebMcpHealthCheckName,
    description: Omit<HealthDescription, "impact"> &
      Partial<Pick<HealthDescription, "impact">>,
    check: () => CheckResult | Promise<CheckResult>,
  ) => {
    if (excluded.has(name)) return;
    const audience =
      options.describe?.[name]?.audience ?? description.audience ?? "team";
    checks.push({
      check: async () => graced(await check()),
      describe: {
        impact: "degraded",
        ...(options.group && audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        audience,
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each part is judged by itself, so one that always fails can't hide behind
   * the others. */
  const judge = (
    series: WebMcpHealthSeries,
    words: { failed: string; working: string },
    settings: { quiet?: WebMcpFailureKind; share?: number } = {},
  ) => {
    const since = now() - windowMs;
    const tolerated = settings.share ?? 0;
    const events = webMcpHealthEvents(series).filter(
      (event) => event.at >= since,
    );
    const byPart = Map.groupBy(events, (event) => event.key);
    const parts = [...byPart].map(([key, own]) => {
      const counts = webMcpCounts(series, key, since);
      return {
        counts,
        failures: own.filter((event) => !event.ok),
        key,
        row: failuresInRow(own),
        share: counts.failed / Math.max(1, counts.failed + counts.ok),
      };
    });
    const worst = parts.toSorted((a, b) => b.row.length - a.row.length);
    const observed = {
      failing: parts
        .filter((part) => part.failures.length > 0)
        .map((part) => part.key),
      failures: parts.reduce((sum, part) => sum + part.counts.failed, 0),
      failuresInRow: worst[0]?.row.length ?? 0,
      successes: parts.reduce((sum, part) => sum + part.counts.ok, 0),
      windowMs,
    };
    const stays = worst.find(({ row }) => {
      const last = row.at(-1);
      return last !== undefined && LASTING.includes(last.kind);
    });
    if (stays)
      return verdict(
        "fail",
        `${words.failed}${reason(stays.row.slice(-1))}`,
        observed,
      );
    const [longest] = worst;
    if (longest && longest.row.length >= failAfter)
      return verdict(
        "fail",
        `${words.failed} ${times(longest.row.length)} in a row${reason(longest.row)}`,
        observed,
      );
    const message = (part: (typeof parts)[number]) =>
      `${words.failed} ${times(part.counts.failed)} ${inWindow}${reason(part.failures)}`;
    const broken = parts.find(
      ({ counts, share }) =>
        counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE && share >= BROKEN_SHARE,
    );
    if (broken) return verdict("fail", message(broken), observed);
    // A quiet kind only counts in a row or as a broken share: anyone can
    // send one forged request.
    const some = parts.find(
      ({ failures, share }) =>
        failures.some((event) => event.kind !== settings.quiet) &&
        share >= tolerated,
    );
    if (some) return verdict("warn", message(some), observed);
    return verdict("pass", words.working, observed);
  };

  add(
    "webmcp_actions",
    {
      impact: "partial_outage",
      summary:
        "The app's WebMCP actions keep throwing, so agents' approved requests fail.",
      title: "WebMCP actions",
    },
    () =>
      judge("actions", {
        failed: "WebMCP actions failed",
        working: "WebMCP actions run",
      }),
  );

  add(
    "webmcp_agency",
    {
      impact: "partial_outage",
      summary:
        "Agency, or the store it keeps actions in, fails, so no WebMCP action can be requested, approved or run. Agency refusing a request (a disabled agent, an action outside its delegation) doesn't count.",
      title: "WebMCP approvals ledger",
    },
    () =>
      judge("agency", {
        failed: "Agency failed",
        working: "Agency answers",
      }),
  );

  add(
    "webmcp_rate_limit",
    {
      impact: "partial_outage",
      summary:
        "The rate-limit store fails, so every WebMCP action is turned away. Callers being limited doesn't count.",
      title: "WebMCP rate limiting",
    },
    () =>
      judge("rate-limit", {
        failed: "The rate-limit store failed",
        working: "The rate-limit store answers",
      }),
  );

  add(
    "webmcp_passkeys",
    {
      impact: "partial_outage",
      summary:
        "The passkey credential or challenge store, or the passkey adapter, fails, so actions that need approval can't be approved.",
      title: "WebMCP passkey approvals",
    },
    () =>
      judge("passkeys", {
        failed: "Passkey approval failed",
        working: "Passkey approval works",
      }),
  );

  add(
    "webmcp_approvals",
    {
      summary:
        "Many passkey approvals don't verify. It only warns: callers send the responses, so a caller could make it fail on purpose. It can mean a misconfigured origin or relying party id, or someone trying approvals that aren't theirs.",
      title: "WebMCP approval responses",
    },
    async () => {
      const result = await judge("approvals", {
        failed: "Passkey approvals didn't verify",
        working: "Passkey approvals verify",
      });
      return result.status === "fail" ? { ...result, status: "warn" } : result;
    },
  );

  return checks;
};
