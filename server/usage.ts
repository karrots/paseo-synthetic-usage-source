import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import {
  hashAccountKey,
  toneFromUsedPct,
  unavailable,
  type UsageAccount,
  type UsageBalance,
  type UsageReport,
  type UsageScope,
  usedPctOf,
  windowFromUsedPct,
} from "@getpaseo/plugin/server/usage";
import { inputSchema, type Input } from "../shared/input.js";

const quotasSchema = z.object({
  planWeeklyLimit: z
    .object({
      percentRemaining: z.number().finite().min(0).max(100),
      nextRegenAt: z.iso.datetime({ offset: true }).nullish(),
      nextRegenPercent: z.number().finite().min(0).max(100).nullish(),
    })
    .nullish(),
  rollingFiveHourLimit: z
    .object({
      nextTickAt: z.iso.datetime({ offset: true }),
      remaining: z.number().finite().nonnegative(),
      max: z.number().finite().nonnegative(),
    })
    .nullish(),
  weeklyTokenLimit: z
    .object({
      percentRemaining: z.number().finite().min(0).max(100),
      nextRegenAt: z.iso.datetime({ offset: true }).nullish(),
      maxCredits: z.string().optional(),
      remainingCredits: z.string().optional(),
      nextRegenCredits: z.string().optional(),
    })
    .nullish(),
  subscription: z
    .object({
      limit: z.number().finite().nonnegative(),
      requests: z.number().finite().nonnegative(),
      renewsAt: z.iso.datetime({ offset: true }),
    })
    .nullish(),
});
const openCodeKeySchema = z.object({ type: z.literal("key"), key: z.string().trim().min(1) });
const legacyAuthSchema = z.object({
  synthetic: z.object({ type: z.literal("api"), key: z.string().trim().min(1) }).optional(),
});

interface CredentialDatabase {
  prepare(sql: string): { get(...params: unknown[]): Record<string, unknown> | undefined };
  close(): void;
}
interface NodeSqliteModule {
  DatabaseSync: new (path: string, options: { readOnly: boolean }) => CredentialDatabase;
}

const environmentVariables = ["PASEO_SYNTHETIC_API_KEY", "SYNTHETIC_API_KEY"] as const;

function dataDirectory(input: Extract<Input, { store: "opencode" }>): string {
  return join(input.xdgDataHome || join(input.homeDir, ".local", "share"), "opencode");
}

function databasePath(input: Extract<Input, { store: "opencode" }>): string | null {
  const override = input.databaseOverride;
  if (override === ":memory:") return null;
  return resolve(dataDirectory(input), override || "opencode.db");
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

function credentialReadError(cause: unknown): Error {
  return new Error("Could not read Synthetic credentials from OpenCode", { cause });
}

function isCredentialDataError(error: unknown): boolean {
  if (error instanceof SyntaxError || error instanceof z.ZodError) return true;
  if (!(error instanceof Error) || !("code" in error)) return false;
  return typeof error.code === "string" && error.code.startsWith("ERR_SQLITE");
}

async function readOpenCodeLogin(
  input: Extract<Input, { store: "opencode" }>,
): Promise<{ credentialId: string | null; key: string } | null> {
  const dbPath = databasePath(input);
  if (dbPath && (await fileExists(dbPath))) {
    try {
      const sqliteSpecifier: string = "node:sqlite";
      const sqlite: NodeSqliteModule = await import(sqliteSpecifier);
      const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        const hasCredentials = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'credential'")
          .get();
        const row = hasCredentials
          ? db
              .prepare(
                // OpenCode migrated v1 logins with NULL flags. Prefer an explicit selection,
                // then the newest migrated row. Keep inactive rows last to block legacy fallback.
                `SELECT id, active, value FROM credential WHERE integration_id = ?
                 ORDER BY CASE WHEN active = 1 THEN 2 WHEN active IS NULL THEN 1 ELSE 0 END DESC,
                          time_created DESC, id DESC LIMIT 1`,
              )
              .get("synthetic")
          : undefined;
        if (row) {
          // An inactive login must not revive a stale auth.json credential.
          if (row.active !== 1 && row.active !== null) return null;
          const value = z.string().parse(row.value);
          return {
            credentialId: z.string().min(1).parse(row.id),
            key: openCodeKeySchema.parse(JSON.parse(value)).key,
          };
        }
      } finally {
        db.close();
      }
    } catch (error) {
      if (!isCredentialDataError(error)) throw error;
      throw credentialReadError(error);
    }
  }

  if (input.databaseOnly) return null;
  const authPath = join(dataDirectory(input), "auth.json");
  if (!(await fileExists(authPath))) return null;
  try {
    const auth = legacyAuthSchema.parse(JSON.parse(await readFile(authPath, "utf8")));
    return auth.synthetic ? { credentialId: null, key: auth.synthetic.key } : null;
  } catch (error) {
    if (!isCredentialDataError(error)) throw error;
    throw credentialReadError(error);
  }
}

function openCodeInput(env: NodeJS.ProcessEnv): Extract<Input, { store: "opencode" }> {
  const homeDir = env.HOME || env.USERPROFILE || homedir();
  const input: Extract<Input, { store: "opencode" }> = { store: "opencode", homeDir };
  if (env.XDG_DATA_HOME) input.xdgDataHome = env.XDG_DATA_HOME;
  if (env.OPENCODE_DB) input.databaseOverride = env.OPENCODE_DB;
  return input;
}

function environmentInput(): Extract<Input, { store: "environment" }> | null {
  for (const variable of environmentVariables) {
    if (process.env[variable]?.trim()) return { store: "environment", variable };
  }
  return null;
}

function account(input: Input, harness: string): UsageAccount {
  return { key: hashAccountKey(JSON.stringify(input)), harness, input };
}

export async function discover(scope: UsageScope): Promise<UsageAccount[]> {
  if (scope.kind === "global") {
    const envInput = environmentInput();
    if (envInput) return [account(envInput, "Synthetic")];
    return discoverOpenCode(process.env);
  }

  if (scope.provider !== "opencode") return [];
  // Configured provider instances can be discovered before an agent chooses a model.
  if (scope.model ? !scope.model.toLowerCase().startsWith("synthetic/") : !scope.instance)
    return [];
  const env = scope.env;
  const databaseOnly = !env.HOME && !env.USERPROFILE && !env.XDG_DATA_HOME;
  if (databaseOnly && (!env.OPENCODE_DB || !isAbsolute(env.OPENCODE_DB))) return [];
  return discoverOpenCode(env, databaseOnly);
}

async function discoverOpenCode(
  env: NodeJS.ProcessEnv,
  databaseOnly = false,
): Promise<UsageAccount[]> {
  const input = openCodeInput(env);
  if (databaseOnly) input.databaseOnly = true;
  try {
    const login = await readOpenCodeLogin(input);
    if (!login) return [];
    input.credentialId = login.credentialId;
  } catch {
    const dbPath = databasePath(input);
    const authPath = join(dataDirectory(input), "auth.json");
    if (
      !(
        await Promise.all([
          dbPath ? fileExists(dbPath) : false,
          !databaseOnly && fileExists(authPath),
        ])
      ).some(Boolean)
    )
      throw new Error("Could not locate Synthetic credentials in OpenCode");
  }
  return [account(input, "OpenCode")];
}

interface QuotaFetchResult {
  ok: true;
  quotas: z.infer<typeof quotasSchema>;
}

interface QuotaFetchFailure {
  ok: false;
  report: UsageReport;
}

function retryTime(header: string | null): string | undefined {
  if (!header) return undefined;
  const now = Date.now();
  const time = /^\d+$/.test(header)
    ? now + Number(header) * 1000
    : header.endsWith(" GMT")
      ? Date.parse(header)
      : NaN;
  return time > now && time <= 8.64e15 ? new Date(time).toISOString() : undefined;
}

async function fetchQuotas(
  key: string,
  input: Input,
  fetchApi: typeof fetch,
): Promise<QuotaFetchResult | QuotaFetchFailure> {
  let response: Response;
  try {
    response = await fetchApi("https://api.synthetic.new/v2/quotas", {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    return {
      ok: false,
      report: { status: "error", error: error instanceof Error ? error.message : String(error) },
    };
  }
  if (response.status === 401 || response.status === 403) {
    return {
      ok: false,
      report: unavailable({
        kind: "rejected",
        status: response.status,
        ...(input.store === "opencode" ? { refreshedBy: "OpenCode" } : {}),
      }),
    };
  }
  if (!response.ok) {
    const retryAt = retryTime(response.headers.get("Retry-After"));
    return {
      ok: false,
      report: {
        status: "error",
        ...(retryAt ? { retryAt } : {}),
        error: `Synthetic usage request failed (HTTP ${response.status})`,
      },
    };
  }
  try {
    return { ok: true, quotas: quotasSchema.parse(await response.json()) };
  } catch {
    return {
      ok: false,
      report: { status: "error", error: "Synthetic returned an invalid quota response" },
    };
  }
}

// Synthetic restores weekly credits in discrete ticks every 202 minutes.
// https://synthetic.new/rate-limits
const weeklyRegenerationIntervalMs = 202 * 60 * 1_000;

function fullRegenerationAt(
  weekly: z.infer<typeof quotasSchema>["planWeeklyLimit"],
): string | null {
  if (!weekly?.nextRegenAt || !weekly.nextRegenPercent || weekly.percentRemaining >= 100)
    return null;

  const ticksNeeded = Math.ceil((100 - weekly.percentRemaining) / weekly.nextRegenPercent);
  const fullAt = Date.parse(weekly.nextRegenAt) + (ticksNeeded - 1) * weeklyRegenerationIntervalMs;
  return Number.isFinite(fullAt) && fullAt <= 8.64e15 ? new Date(fullAt).toISOString() : null;
}

function creditBalance(remaining?: string, limit?: string): UsageBalance | null {
  const usd = (remaining ?? limit)?.startsWith("$");
  const pattern = usd ? /^\$\d+(?:\.\d+)?$/ : /^\d+(?:\.\d+)?$/;
  const balance: UsageBalance = {
    id: "weekly_credits",
    label: "Weekly credits",
    shortLabel: usd ? "" : "cr",
    unit: usd ? "usd" : "credits",
    remaining: null,
    limit: null,
  };
  for (const field of ["remaining", "limit"] as const) {
    const raw = field === "remaining" ? remaining : limit;
    if (raw === undefined) continue;
    const value = Number(usd ? raw.slice(1) : raw);
    if (!pattern.test(raw) || !Number.isFinite(value)) return null;
    balance[field] = value;
  }
  return balance;
}

function reportFromQuotas(quotas: z.infer<typeof quotasSchema>): UsageReport {
  const rolling = quotas.rollingFiveHourLimit;
  const subscription = quotas.subscription;
  const windows = [];
  const balances: UsageBalance[] = [];
  const details = [];

  const weekly = quotas.planWeeklyLimit ?? quotas.weeklyTokenLimit;
  if (weekly) {
    const weeklyUsedPct = 100 - weekly.percentRemaining;
    windows.push(
      windowFromUsedPct({
        id: "weekly",
        label: "Weekly",
        shortLabel: "wk",
        utilizationPct: weeklyUsedPct,
        resetsAt: fullRegenerationAt(quotas.planWeeklyLimit),
        tone: toneFromUsedPct(weeklyUsedPct),
        summary: true,
      }),
    );
    if (!quotas.planWeeklyLimit && quotas.weeklyTokenLimit) {
      const { remainingCredits, maxCredits } = quotas.weeklyTokenLimit;
      if (remainingCredits || maxCredits) {
        const balance = creditBalance(remainingCredits, maxCredits);
        if (balance) balances.push(balance);
        else
          details.push({
            id: "weekly_credits",
            label: "Weekly credits",
            value: `${remainingCredits ?? "?"} remaining of ${maxCredits ?? "?"}`,
          });
      }
    }
  } else if (rolling) {
    const requests = Math.max(0, rolling.max - rolling.remaining);
    const usedPct = usedPctOf(requests, rolling.max);
    windows.push(
      windowFromUsedPct({
        id: "five_hour",
        label: "5 hours",
        shortLabel: "5h",
        utilizationPct: usedPct,
        resetsAt: rolling.nextTickAt,
        tone: toneFromUsedPct(usedPct),
        summary: true,
      }),
    );
    balances.push({
      id: "five_hour_requests",
      label: "Requests",
      shortLabel: "req",
      unit: "requests",
      used: Math.round(requests * 100) / 100,
      remaining: rolling.remaining,
      limit: rolling.max,
    });
  } else if (subscription) {
    const usedPct = usedPctOf(subscription.requests, subscription.limit);
    windows.push(
      windowFromUsedPct({
        id: "subscription",
        label: "Subscription",
        shortLabel: "Plan",
        utilizationPct: usedPct,
        resetsAt: subscription.renewsAt,
        tone: toneFromUsedPct(usedPct),
        summary: true,
      }),
    );
    balances.push({
      id: "subscription_requests",
      label: "Requests",
      shortLabel: "req",
      unit: "requests",
      used: subscription.requests,
      remaining: Math.max(0, subscription.limit - subscription.requests),
      limit: subscription.limit,
    });
  }
  if (windows.length === 0)
    return unavailable({
      kind: "no_quota",
      detail: "Synthetic returned no quota data for this account",
    });

  return {
    status: "available",
    windows,
    ...(balances.length ? { balances } : {}),
    ...(details.length > 0 ? { details } : {}),
  };
}

async function resolveKey(input: Input): Promise<string> {
  if (input.store === "environment") {
    const key = process.env[input.variable]?.trim();
    if (!key) throw new Error("Synthetic API key is no longer available in the daemon environment");
    return key;
  }
  const login = await readOpenCodeLogin(input);
  if (!login || input.credentialId !== login.credentialId)
    throw new Error("Synthetic login changed or disappeared in OpenCode. Refresh usage.");
  return login.key;
}

export async function fetchUsage(
  rawInput: unknown,
  fetchApi: typeof fetch = fetch,
): Promise<UsageReport> {
  const input = inputSchema.parse(rawInput);
  let key: string;
  try {
    key = await resolveKey(input);
  } catch (error) {
    return { status: "error", error: error instanceof Error ? error.message : String(error) };
  }
  const result = await fetchQuotas(key, input, fetchApi);
  return result.ok ? reportFromQuotas(result.quotas) : result.report;
}
