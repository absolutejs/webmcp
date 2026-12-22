import { createMemoryAgencyResults } from "@absolutejs/agency";
import { beforeEach, describe, expect, test } from "bun:test";
import {
  allowAllPolicy,
  createAgency,
  createAgentControlPlane,
  createMemoryAgentControlStore,
  createMemoryAgencyStore,
  type AgencyStore,
} from "@absolutejs/agency";
import {
  createInMemoryWebAuthnChallengeStore,
  createInMemoryWebAuthnCredentialStore,
} from "@absolutejs/auth";
import { createSimpleWebAuthnAdapter } from "@absolutejs/auth/webauthn";
import {
  memoryStore,
  slidingWindow,
  type Store,
} from "@absolutejs/rate-limit/core";
import { Type } from "typebox";
import {
  clearWebMcpHealthLog,
  createWebMcpHealthChecks,
  type WebMcpHealthCheckName,
} from "../src/health";
import { createWebMcpActionServer } from "../src/server";

const session = {
  tenantId: "tenant",
  actor: { agentId: "a1", scopes: ["send"], userId: "u1" },
  sessionId: "s1",
};
const schema = Type.Object(
  { to: Type.String() },
  { additionalProperties: false },
);
const down = () =>
  Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });

beforeEach(() => clearWebMcpHealthLog());

const run = async (name: WebMcpHealthCheckName) => {
  const check = createWebMcpHealthChecks({ graceMs: 0 }).find(
    (entry) => entry.name === name,
  );
  if (!check) throw new Error(`no check ${name}`);
  return check.check();
};

const setup = async (
  options: {
    action?: (input: object) => Promise<unknown>;
    control?: { assertActive: (agentId: string) => Promise<void> };
    agencyStore?: AgencyStore;
    rateLimitStore?: Store;
    listCredentials?: () => Promise<never>;
    verify?: () => Promise<never>;
  } = {},
) => {
  const agencyStore = options.agencyStore ?? createMemoryAgencyStore();
  const credentials = createInMemoryWebAuthnCredentialStore();
  await credentials.saveCredential({
    counter: 0,
    createdAt: Date.now(),
    credentialId: "passkey-1",
    publicKey: "unused",
    userId: "u1",
  });
  const adapter = await createSimpleWebAuthnAdapter();
  const action = options.action ?? (async (input: object) => input);
  return createWebMcpActionServer({
    businessKey: () => ({
      key: crypto.randomUUID(),
      expiresAt: Date.now() + 120000,
    }),
    authorizeWrite: async ({ session, actionId }) => ({
      approval: {
        tenant: session.tenantId,
        account: session.actor.userId,
        businessKey: "ticket",
        authorizationId: actionId,
        expiresAt: Date.now() + 60000,
      },
      ledger: { durable: true, execute: (_, run) => run("test-key") },
    }),
    actions: [
      {
        authorization: { effects: ["read"] },
        inputSchema: schema,
        risk: "R0",
        run: action,
        transportName: "preview",
      },
      {
        authorization: { effects: ["send"] },
        inputSchema: schema,
        risk: "R1",
        run: action,
        transportName: "send",
      },
    ],
    agency: createAgency({
      tenantId: "fixture",
      policyRevision: () => "v1",
      authorize: () => true,
      results: createMemoryAgencyResults(),
      control: options.control,
      policy: allowAllPolicy(),
      store: agencyStore,
    }),
    authorize: () => true,
    passkeys: {
      adapter: options.verify
        ? { ...adapter, verifyAuthentication: options.verify }
        : adapter,
      challenges: createInMemoryWebAuthnChallengeStore(),
      credentials: options.listCredentials
        ? { ...credentials, listCredentialsByUser: options.listCredentials }
        : credentials,
      origin: "https://example.org",
      rpId: "example.org",
    },
    rateLimit: {
      algorithm: slidingWindow({ periodMs: 60_000, requestsPerPeriod: 100 }),
      store: options.rateLimitStore ?? memoryStore(),
    },
  });
};

describe("webmcp health", () => {
  test("quiet is never broken", async () => {
    const checks = createWebMcpHealthChecks({ graceMs: 0 });
    expect(checks.map((check) => check.name)).toEqual([
      "webmcp_actions",
      "webmcp_agency",
      "webmcp_rate_limit",
      "webmcp_passkeys",
      "webmcp_approvals",
    ]);
    for (const check of checks) {
      expect((await check.check()).status).toBe("pass");
      expect(check.describe?.source).toBe("@absolutejs/webmcp");
    }
  });

  test("a working action passes, and an approval starts", async () => {
    const server = await setup();
    expect((await server.invoke(session, "preview", { to: "x" })).kind).toBe(
      "executed",
    );
    expect((await server.invoke(session, "send", { to: "x" })).kind).toBe(
      "approval-required",
    );
    for (const name of [
      "webmcp_actions",
      "webmcp_agency",
      "webmcp_rate_limit",
      "webmcp_passkeys",
    ] as const) {
      const result = await run(name);
      expect(result.status).toBe("pass");
      expect(result.observed?.successes).toBeGreaterThan(0);
    }
  });

  test("an action that throws fails actions, not Agency", async () => {
    const server = await setup({
      action: async () => {
        throw down();
      },
    });
    for (let attempt = 0; attempt < 3; attempt += 1)
      await expect(
        server.invoke(session, "preview", { to: "secret-recipient" }),
      ).rejects.toThrow();
    const actions = await run("webmcp_actions");
    expect(actions.status).toBe("fail");
    expect(actions.message).toBe(
      "WebMCP actions failed 3 times in a row: it can't be reached",
    );
    expect(actions.observed?.failing).toEqual(["preview"]);
    expect(JSON.stringify(actions)).not.toContain("secret-recipient");
    expect((await run("webmcp_agency")).observed?.failures).toBe(0);
  });

  test("a broken Agency store fails Agency, though the caller only sees a denial or error", async () => {
    const memory = createMemoryAgencyStore();
    const agencyStore: AgencyStore = {
      ...memory,
      commit: async () => {
        throw down();
      },
    };
    const server = await setup({ agencyStore });
    for (let attempt = 0; attempt < 3; attempt += 1)
      await expect(
        server.invoke(session, "preview", { to: "x" }),
      ).rejects.toThrow();
    expect((await run("webmcp_agency")).status).toBe("fail");
  });

  test("Agency refusing doesn't count", async () => {
    const store = createMemoryAgentControlStore();
    await store.setKillSwitch({
      agentId: "a1",
      activatedAt: Date.now(),
      activatedBy: "operator",
      reason: "paused",
    });
    const server = await setup({
      control: createAgentControlPlane({ sources: [], store }),
    });
    for (let attempt = 0; attempt < 3; attempt += 1)
      await expect(
        server.invoke(session, "preview", { to: "x" }),
      ).rejects.toThrow("Agent is disabled: paused");
    expect((await run("webmcp_agency")).observed?.failures).toBe(0);
  });

  test("a broken rate-limit store fails rate limiting", async () => {
    const server = await setup({
      rateLimitStore: {
        update: () => {
          throw down();
        },
      },
    });
    for (let attempt = 0; attempt < 3; attempt += 1)
      await expect(
        server.invoke(session, "preview", { to: "x" }),
      ).rejects.toThrow();
    expect((await run("webmcp_rate_limit")).status).toBe("fail");
  });

  test("a broken credential store fails passkeys", async () => {
    const server = await setup({
      listCredentials: async () => {
        throw down();
      },
    });
    for (let attempt = 0; attempt < 3; attempt += 1)
      await expect(
        server.invoke(session, "send", { to: "x" }),
      ).rejects.toThrow();
    const passkeys = await run("webmcp_passkeys");
    expect(passkeys.status).toBe("fail");
    expect(passkeys.observed?.failing).toEqual(["listCredentialsByUser"]);
  });

  test("approvals that don't verify only warn", async () => {
    const server = await setup({
      verify: async () => {
        throw new Error("bad signature");
      },
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const started = await server.invoke(session, "send", { to: "x" });
      if (started.kind !== "approval-required") throw new Error("no approval");
      await expect(
        server.confirm(session, started.actionId, { id: "passkey-1" }),
      ).rejects.toThrow("WebMCP action denied");
    }
    const approvals = await run("webmcp_approvals");
    expect(approvals.status).toBe("warn");
    expect(approvals.message).toBe(
      "Passkey approvals didn't verify 3 times in a row: it refuses the request",
    );
    expect((await run("webmcp_passkeys")).observed?.failures).toBe(0);
  });
});
