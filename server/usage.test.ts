import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { discover, fetchUsage } from "./usage.js";

interface TestSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): { run(...params: unknown[]): void };
  close(): void;
}
interface TestSqliteModule {
  DatabaseSync: new (path: string) => TestSqliteDatabase;
}

const envKeys = [
  "HOME",
  "USERPROFILE",
  "XDG_DATA_HOME",
  "OPENCODE_DB",
  "PASEO_SYNTHETIC_API_KEY",
  "SYNTHETIC_API_KEY",
] as const;

describe("Synthetic usage source", () => {
  let originalEnv: NodeJS.ProcessEnv;
  let homeDir: string;

  beforeEach(async () => {
    originalEnv = { ...process.env };
    for (const key of envKeys) delete process.env[key];
    homeDir = await mkdtemp(join(tmpdir(), "synthetic-usage-source-"));
    process.env.HOME = homeDir;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.env = originalEnv;
    await rm(homeDir, { recursive: true, force: true });
  });

  test("keeps daemon credentials global", async () => {
    process.env.PASEO_SYNTHETIC_API_KEY = "synthetic-key";
    const global = await discover({ kind: "global" });
    const session = await discover({
      kind: "session",
      provider: "opencode",
      model: "synthetic/claude-sonnet",
      env: {},
    });

    expect(global).toHaveLength(1);
    expect(global[0]?.harness).toBe("Synthetic");
    expect(global[0]?.key).not.toContain("synthetic-key");
    expect(session).toEqual([]);
    await expect(
      discover({ kind: "session", provider: "opencode", model: "openai/gpt-5", env: {} }),
    ).resolves.toEqual([]);
  });

  test("isolates OpenCode sessions and model-less provider instances from daemon overrides", async () => {
    process.env.PASEO_SYNTHETIC_API_KEY = "daemon";
    process.env.OPENCODE_DB = "daemon.db";
    const directory = join(homeDir, "profile", "opencode");
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "auth.json"),
      JSON.stringify({ synthetic: { type: "api", key: "profile-key" } }),
    );
    const scope = {
      kind: "session" as const,
      provider: "opencode",
      env: { XDG_DATA_HOME: dirname(directory) },
    };
    const [account] = await discover({ ...scope, instance: { id: "custom", label: "Custom" } });
    expect(account.input).not.toHaveProperty("databaseOverride");
    expect(JSON.stringify(account)).not.toContain("profile-key");
    const agent = { ...scope, model: "synthetic/claude-sonnet" };
    expect(await discover(agent)).toEqual([account]);
    expect(await discover(scope)).toEqual([]);
    expect(await discover({ ...agent, provider: "pi" })).toEqual([]);
    expect(await discover({ ...agent, model: "openai/gpt-5" })).toEqual([]);
    const fetchApi = vi.fn(async () => Response.json({}));
    await fetchUsage(account.input, fetchApi);
    expect(fetchApi).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer profile-key" }),
      }),
    );
  });

  test.each([
    ["90", "2027-01-01T00:01:30.000Z"],
    ["Fri, 01 Jan 2027 00:05:00 GMT", "2027-01-01T00:05:00.000Z"],
    ["-1", undefined],
    ["invalid", undefined],
    ["0", undefined],
    ["Thu, 31 Dec 2026 23:59:59 GMT", undefined],
  ])("honors future Retry-After values (%s)", async (header, retryAt) => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2027-01-01T00:00:00Z"));
    process.env.SYNTHETIC_API_KEY = "key";
    const [account] = await discover({ kind: "global" });
    const report = await fetchUsage(
      account.input,
      async () => new Response(null, { status: 429, headers: { "Retry-After": header } }),
    );
    expect(report).toEqual({
      status: "error",
      error: "Synthetic usage request failed (HTTP 429)",
      retryAt,
    });
  });

  test("preserves nonnumeric credits as text and exposes plain amounts as credits", async () => {
    process.env.SYNTHETIC_API_KEY = "key";
    const [account] = await discover({ kind: "global" });
    const report = (remainingCredits: string) =>
      fetchUsage(account.input, async () =>
        Response.json({ weeklyTokenLimit: { percentRemaining: 20, remainingCredits } }),
      );
    expect(await report("20")).toMatchObject({
      balances: [{ remaining: 20, limit: null, unit: "credits" }],
    });
    expect(await report("unknown")).toMatchObject({
      details: [{ value: "unknown remaining of ?" }],
    });
  });

  test("prefers the Paseo environment key over the generic key", async () => {
    process.env.PASEO_SYNTHETIC_API_KEY = "paseo-key";
    process.env.SYNTHETIC_API_KEY = "generic-key";
    const fetchApi = vi.fn(async () =>
      Response.json({
        subscription: { requests: 5, limit: 100, renewsAt: "2026-10-08T00:00:00Z" },
      }),
    );

    const [account] = await discover({ kind: "global" });
    const report = await fetchUsage(account?.input, fetchApi);

    expect(fetchApi).toHaveBeenCalledWith(
      "https://api.synthetic.new/v2/quotas",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer paseo-key" }),
      }),
    );
    expect(report).toMatchObject({
      status: "available",
      windows: [{ id: "subscription", label: "Subscription", usedPct: 5 }],
      balances: [
        { id: "subscription_requests", used: 5, remaining: 95, limit: 100, unit: "requests" },
      ],
    });
  });

  test("reports only weekly credits for the website quota response", async () => {
    process.env.SYNTHETIC_API_KEY = "synthetic-key";
    const [account] = await discover({ kind: "global" });
    const report = await fetchUsage(account?.input, async () =>
      Response.json({
        subscription: { limit: 500, requests: 0, renewsAt: "2026-11-02T09:17:08.241Z" },
        search: { hourly: { limit: 250, requests: 0, renewsAt: "2026-11-02T05:17:08.242Z" } },
        planWeeklyLimit: {
          nextRegenAt: "2026-11-02T05:17:44.000Z",
          percentRemaining: 27.882715276190478,
          nextRegenPercent: 2,
        },
      }),
    );
    expect(report).toMatchObject({
      status: "available",
      windows: [
        {
          id: "weekly",
          usedPct: expect.closeTo(72.1172847238, 5),
          remainingPct: expect.closeTo(27.8827152762, 5),
          resetsAt: "2026-11-07T06:29:44.000Z",
          summary: true,
        },
      ],
    });
  });

  test.each([
    [99, 2, "2026-11-02T05:17:44.000Z"],
    [96, 2, "2026-11-02T08:39:44.000Z"],
    [0, 2, "2026-11-09T02:15:44.000Z"],
    [100, 2, null],
    [50, 0, null],
    [50, undefined, null],
  ])(
    "estimates full regeneration at %s percent remaining with %s percent ticks",
    async (percentRemaining, nextRegenPercent, resetsAt) => {
      process.env.SYNTHETIC_API_KEY = "synthetic-key";
      const [account] = await discover({ kind: "global" });
      const report = await fetchUsage(account?.input, async () =>
        Response.json({
          planWeeklyLimit: {
            percentRemaining,
            nextRegenPercent,
            nextRegenAt: "2026-11-02T05:17:44.000Z",
          },
        }),
      );
      expect(report).toMatchObject({
        status: "available",
        windows: [{ id: "weekly", resetsAt }],
      });
    },
  );

  test("reads Synthetic's current quota fields without requiring legacy subscription data", async () => {
    process.env.SYNTHETIC_API_KEY = "synthetic-key";
    const fetchApi = vi.fn(async () =>
      Response.json({
        rollingFiveHourLimit: {
          nextTickAt: "2026-10-21T20:15:00Z",
          tickPercent: 0.05,
          remaining: 613.4,
          max: 640,
          limited: false,
        },
        weeklyTokenLimit: {
          nextRegenAt: "2026-10-21T22:00:00Z",
          percentRemaining: 87.5,
          maxCredits: "$132.00",
          remainingCredits: "$115.50",
          nextRegenCredits: "$2.64",
        },
        search: {
          hourly: {
            limit: 250,
            requests: 25,
            renewsAt: "2026-10-21T21:00:00Z",
          },
        },
        freeToolCalls: {
          limit: 100,
          requests: 5,
          renewsAt: "2026-10-22T00:00:00Z",
        },
      }),
    );

    const [account] = await discover({ kind: "global" });
    const report = await fetchUsage(account?.input, fetchApi);

    expect(report).toMatchObject({
      status: "available",
      windows: [{ id: "weekly", usedPct: 12.5, resetsAt: null, summary: true }],
      balances: [{ id: "weekly_credits", remaining: 115.5, limit: 132, unit: "usd" }],
    });
  });

  test("prefers plan weekly credits over legacy weekly credits", async () => {
    process.env.SYNTHETIC_API_KEY = "synthetic-key";
    const [account] = await discover({ kind: "global" });
    const report = await fetchUsage(account?.input, async () =>
      Response.json({
        planWeeklyLimit: { percentRemaining: 25 },
        weeklyTokenLimit: { percentRemaining: 90, remainingCredits: "$90" },
      }),
    );
    expect(report).toMatchObject({
      status: "available",
      windows: [{ id: "weekly", usedPct: 75, summary: true, resetsAt: null }],
    });
    expect(report).not.toHaveProperty("details");
    expect(report).not.toHaveProperty("balances");
  });

  test("falls back to one rolling bar when weekly credits are absent", async () => {
    process.env.SYNTHETIC_API_KEY = "synthetic-key";
    const [account] = await discover({ kind: "global" });
    const report = await fetchUsage(account?.input, async () =>
      Response.json({
        rollingFiveHourLimit: { remaining: 75, max: 100, nextTickAt: "2026-11-02T05:17:44Z" },
        subscription: { requests: 0, limit: 500, renewsAt: "2026-11-02T09:17:08Z" },
      }),
    );
    expect(report).toMatchObject({
      status: "available",
      windows: [{ id: "five_hour", usedPct: 25, summary: true }],
      balances: [
        { id: "five_hour_requests", used: 25, remaining: 75, limit: 100, unit: "requests" },
      ],
    });
  });

  test("reports no quota data when Synthetic returns an empty quota object", async () => {
    process.env.SYNTHETIC_API_KEY = "synthetic-key";
    const [account] = await discover({ kind: "global" });

    await expect(fetchUsage(account?.input, async () => Response.json({}))).resolves.toMatchObject({
      status: "unavailable",
      problem: {
        kind: "no_quota",
        detail: "Synthetic returned no quota data for this account",
      },
    });
  });

  test("reads OpenCode's selected v2 credential through a read-only database", async () => {
    const dataHome = join(homeDir, "xdg");
    const databasePath = join(dataHome, "opencode", "custom.db");
    await mkdir(dirname(databasePath), { recursive: true });
    const sqliteSpecifier: string = "node:sqlite";
    const sqlite: TestSqliteModule = await import(sqliteSpecifier);
    const db = new sqlite.DatabaseSync(databasePath);
    db.exec(
      "CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, active INTEGER, time_created INTEGER, value TEXT)",
    );
    const insert = db.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, ?)");
    insert.run("old", "synthetic", 0, 100, JSON.stringify({ type: "key", key: "old-key" }));
    insert.run("active", "synthetic", 1, 200, JSON.stringify({ type: "key", key: "selected-key" }));
    insert.run(
      "other",
      "other-provider",
      1,
      300,
      JSON.stringify({ type: "key", key: "other-key" }),
    );
    db.close();
    process.env.XDG_DATA_HOME = dataHome;
    process.env.OPENCODE_DB = "custom.db";

    const [account] = await discover({ kind: "global" });
    const fetchApi = vi.fn(async () =>
      Response.json({
        rollingFiveHourLimit: {
          nextTickAt: "2026-10-07T20:00:00Z",
          remaining: 720.2,
          max: 750,
        },
        weeklyTokenLimit: { percentRemaining: 40, nextRegenAt: "2026-10-08T00:00:00Z" },
        subscription: { requests: 1, limit: 100, renewsAt: "2026-10-08T00:00:00Z" },
      }),
    );

    const report = await fetchUsage(account?.input, fetchApi);

    expect(fetchApi).toHaveBeenCalledWith(
      "https://api.synthetic.new/v2/quotas",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer selected-key" }),
      }),
    );
    expect(report).toMatchObject({
      status: "available",
      windows: [{ id: "weekly", usedPct: 60, resetsAt: null, summary: true }],
    });
  });

  test("uses the newest migrated OpenCode login until an explicit selection", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const path = join(homeDir, "migrated.db");
    const db = new DatabaseSync(path);
    try {
      db.exec(
        "CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, active INTEGER, time_created INTEGER, value TEXT)",
      );
      const insert = db.prepare("INSERT INTO credential VALUES (?, 'synthetic', ?, ?, ?)");
      const value = JSON.stringify({ type: "key", key: "fixture" });
      insert.run("old", null, 100, value);
      insert.run("migrated", null, 200, value);
      process.env.OPENCODE_DB = path;
      const global = { kind: "global" as const };
      expect(await discover(global)).toMatchObject([{ input: { credentialId: "migrated" } }]);
      insert.run("inactive", 0, 300, value);
      const session = {
        kind: "session" as const,
        provider: "opencode",
        model: "synthetic/test",
        env: { OPENCODE_DB: path },
      };
      expect(await discover(session)).toMatchObject([{ input: { credentialId: "migrated" } }]);
      db.exec("UPDATE credential SET active = 1 WHERE id = 'old'");
      expect(await discover(global)).toMatchObject([{ input: { credentialId: "old" } }]);
    } finally {
      db.close();
    }
  });

  test("never sends inactive or switched credentials, even with legacy auth present", async () => {
    const directory = join(homeDir, ".local", "share", "opencode");
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "auth.json"),
      JSON.stringify({ synthetic: { type: "api", key: "stale" } }),
    );
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(directory, "opencode.db"));
    try {
      db.exec(
        "CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, active INTEGER, time_created INTEGER, value TEXT)",
      );
      const insert = db.prepare("INSERT INTO credential VALUES (?, 'synthetic', 0, 100, ?)");
      for (const id of ["first", "second"])
        insert.run(id, JSON.stringify({ type: "key", key: id }));
      const scope = { kind: "global" as const };
      expect(await discover(scope)).toEqual([]);
      db.exec("UPDATE credential SET active = 1 WHERE id = 'first'");
      const [first] = await discover(scope);
      db.exec("UPDATE credential SET active = (id = 'second')");
      const [second] = await discover(scope);
      expect(second.key).not.toEqual(first.key);
      const fetchApi = vi.fn();
      expect(await fetchUsage(first.input, fetchApi)).toMatchObject({ status: "error" });
      db.exec("DELETE FROM credential");
      expect(await fetchUsage(second.input, fetchApi)).toMatchObject({ status: "error" });
      expect(fetchApi).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  test("an isolated database cannot fall back to daemon auth.json", async () => {
    const directory = join(homeDir, ".local", "share", "opencode");
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "auth.json"),
      JSON.stringify({ synthetic: { type: "api", key: "daemon" } }),
    );
    const accounts = await discover({
      kind: "session",
      provider: "opencode",
      model: "synthetic/test",
      env: { OPENCODE_DB: join(homeDir, "missing.db") },
    });
    expect(accounts).toEqual([]);
  });

  test("honors an absolute OpenCode database override", async () => {
    const databasePath = join(homeDir, "custom-location", "synthetic.db");
    await mkdir(dirname(databasePath), { recursive: true });
    const sqliteSpecifier: string = "node:sqlite";
    const sqlite: TestSqliteModule = await import(sqliteSpecifier);
    const db = new sqlite.DatabaseSync(databasePath);
    db.exec(
      "CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, active INTEGER, time_created INTEGER, value TEXT)",
    );
    db.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, ?)").run(
      "active",
      "synthetic",
      1,
      200,
      JSON.stringify({ type: "key", key: "absolute-key" }),
    );
    db.close();
    process.env.OPENCODE_DB = databasePath;

    const [account] = await discover({ kind: "global" });
    const fetchApi = vi.fn(async () =>
      Response.json({
        subscription: { requests: 1, limit: 100, renewsAt: "2026-10-08T00:00:00Z" },
      }),
    );
    await fetchUsage(account?.input, fetchApi);

    expect(fetchApi).toHaveBeenCalledWith(
      "https://api.synthetic.new/v2/quotas",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer absolute-key" }),
      }),
    );
  });

  test("uses the legacy auth file when OpenCode has no v2 credential", async () => {
    const directory = join(homeDir, ".local", "share", "opencode");
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "auth.json"),
      JSON.stringify({ synthetic: { type: "api", key: "legacy-key" } }),
    );

    const [account] = await discover({ kind: "global" });
    const fetchApi = vi.fn(async () =>
      Response.json({
        subscription: { requests: 1, limit: 100, renewsAt: "2026-10-08T00:00:00Z" },
      }),
    );
    await fetchUsage(account?.input, fetchApi);

    expect(fetchApi).toHaveBeenCalledWith(
      "https://api.synthetic.new/v2/quotas",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer legacy-key" }),
      }),
    );
  });

  test("does not fall back to the legacy account after an invalid selected credential", async () => {
    const directory = join(homeDir, ".local", "share", "opencode");
    const databasePath = join(directory, "opencode.db");
    await mkdir(directory, { recursive: true });
    const sqliteSpecifier: string = "node:sqlite";
    const sqlite: TestSqliteModule = await import(sqliteSpecifier);
    const db = new sqlite.DatabaseSync(databasePath);
    db.exec(
      "CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, active INTEGER, time_created INTEGER, value TEXT)",
    );
    db.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, ?)").run(
      "active",
      "synthetic",
      1,
      200,
      JSON.stringify({ type: "oauth", access: "wrong-account" }),
    );
    db.close();
    await writeFile(
      join(directory, "auth.json"),
      JSON.stringify({ synthetic: { type: "api", key: "legacy-key" } }),
    );

    const [account] = await discover({ kind: "global" });
    const fetchApi = vi.fn();
    await expect(fetchUsage(account?.input, fetchApi)).resolves.toMatchObject({
      status: "error",
      error: "Could not read Synthetic credentials from OpenCode",
    });
    expect(fetchApi).not.toHaveBeenCalled();
  });
});
