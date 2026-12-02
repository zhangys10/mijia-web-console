import { getStore } from "@edgeone/pages-blob";
import { logStoreError } from "../../store-error-diagnostics.ts";
import { sealWithSecret, unsealWithSecret, type XiaomiSession } from "../../xiaomi-cloud.ts";

export type ScheduledSessionStore = {
  get(key: string, options?: { type?: "json"; consistency?: "strong" | "eventual" }): Promise<unknown>;
  setJSON(key: string, value: unknown, options?: { onlyIfNew?: boolean }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; consistency?: "strong" | "eventual" }): Promise<{ blobs: Array<{ key: string }> }>;
};

type StoredBinding = { version: 1; sealedBinding: string; expiresAt: string; updatedAt: string };
const ACCOUNT_PREFIX = "accounts/";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

async function hash(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function storeFor(env: Record<string, string | undefined>): ScheduledSessionStore {
  const name = env.AI_XIAOMI_SCHEDULED_SESSION_STORE?.trim() || "mijia-xiaomi-scheduled-sessions-v1";
  const projectId = env.PAGES_PROJECT_ID?.trim(), token = env.PAGES_BLOB_API_TOKEN?.trim();
  return (projectId && token ? getStore({ name, projectId, token }) : getStore(name)) as ScheduledSessionStore;
}

async function accountKey(userId: string) { return `${ACCOUNT_PREFIX}${await hash(userId)}.json`; }

export async function persistScheduledXiaomiSession(session: XiaomiSession, env: Record<string, string | undefined> = {}, supplied?: ScheduledSessionStore, now = new Date()) {
  if (env.AI_ENVIRONMENT === "development" && !supplied) return;
  try {
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
    const sealedBinding = await sealWithSecret({ session, expiresAt }, env.XIAOMI_SESSION_SECRET);
    await (supplied ?? storeFor(env)).setJSON(await accountKey(session.userId), { version: 1, sealedBinding, expiresAt, updatedAt: now.toISOString() } satisfies StoredBinding);
  } catch (error) {
    logStoreError({ component: "scheduled_xiaomi_session", operation: "persist_binding" }, error);
    throw new Error("SCHEDULED_SESSION_STORE_UNAVAILABLE");
  }
}

export async function deleteScheduledXiaomiSession(userId: string, env: Record<string, string | undefined> = {}, supplied?: ScheduledSessionStore) {
  if (env.AI_ENVIRONMENT === "development" && !supplied) return;
  try { await (supplied ?? storeFor(env)).delete(await accountKey(userId)); }
  catch (error) {
    logStoreError({ component: "scheduled_xiaomi_session", operation: "delete_binding" }, error);
    throw new Error("SCHEDULED_SESSION_STORE_UNAVAILABLE");
  }
}

export async function listScheduledXiaomiSessions(env: Record<string, string | undefined> = {}, supplied?: ScheduledSessionStore, now = new Date()) {
  const store = supplied ?? storeFor(env), sessions: XiaomiSession[] = [];
  try {
    const result = await store.list({ prefix: ACCOUNT_PREFIX, consistency: "strong" });
    for (const { key } of result.blobs) {
      const value = await store.get(key, { type: "json", consistency: "strong" }) as StoredBinding | null;
      if (!value || value.version !== 1 || typeof value.sealedBinding !== "string" || Date.parse(value.expiresAt) <= now.getTime()) { await store.delete(key); continue; }
      try {
        const binding = await unsealWithSecret<{ session: XiaomiSession; expiresAt: string }>(value.sealedBinding, env.XIAOMI_SESSION_SECRET);
        if (Date.parse(binding.expiresAt) <= now.getTime()) { await store.delete(key); continue; }
        sessions.push(binding.session);
      } catch { await store.delete(key); }
    }
    return sessions;
  } catch (error) {
    logStoreError({ component: "scheduled_xiaomi_session", operation: "list_bindings" }, error);
    throw new Error("SCHEDULED_SESSION_STORE_UNAVAILABLE");
  }
}

export async function claimDailyClimateRun(day: string, env: Record<string, string | undefined> = {}, supplied?: ScheduledSessionStore) {
  try { await (supplied ?? storeFor(env)).setJSON(`runs/${day}.json`, { version: 1, claimedAt: new Date().toISOString() }, { onlyIfNew: true }); return true; }
  catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (/exist|conflict|already/i.test(message)) return false;
    logStoreError({ component: "scheduled_xiaomi_session", operation: "claim_daily_run" }, error);
    throw new Error("SCHEDULED_SESSION_STORE_UNAVAILABLE");
  }
}
