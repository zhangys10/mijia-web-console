import assert from "node:assert/strict";
import test from "node:test";

import { runDailyClimateSampling } from "../lib/ai/climate/daily-sampler.ts";
import { deleteScheduledXiaomiSession, listScheduledXiaomiSessions, persistScheduledXiaomiSession } from "../lib/ai/climate/scheduled-session-store.ts";

function memoryStore() {
  const values = new Map();
  return {
    values,
    async get(key) { return values.get(key) ?? null; },
    async setJSON(key, value, options) { if (options?.onlyIfNew && values.has(key)) throw new Error("already exists"); values.set(key, structuredClone(value)); },
    async delete(key) { values.delete(key); },
    async list({ prefix } = {}) { return { blobs: [...values.keys()].filter(key => !prefix || key.startsWith(prefix)).map(key => ({ key })) }; },
  };
}

const session = { userId: "fake-user", cUserId: "fake", ssecurity: "fake", serviceToken: "fake", region: "cn", deviceId: "fake", userAgent: "fake", createdAt: 0 };
const env = { AI_ENVIRONMENT: "production", XIAOMI_SESSION_SECRET: "fake-session-secret-for-unit-tests" };

test("scheduled Xiaomi bindings are encrypted, expiring, and removable", async () => {
  const store = memoryStore(), now = new Date("2026-12-02T00:00:00Z");
  await persistScheduledXiaomiSession(session, env, store, now);
  const raw = JSON.stringify([...store.values.values()]);
  assert.doesNotMatch(raw, /fake-user|serviceToken|ssecurity/);
  assert.deepEqual(await listScheduledXiaomiSessions(env, store, now), [session]);
  await deleteScheduledXiaomiSession(session.userId, env, store);
  assert.equal((await listScheduledXiaomiSessions(env, store, now)).length, 0);
});

test("daily climate sampling deduplicates homes and can run only once per day", async () => {
  const store = memoryStore(), now = new Date("2026-12-02T18:00:00Z");
  await persistScheduledXiaomiSession(session, env, store, now);
  let samples = 0, derivations = 0;
  const dependencies = {
    sessionStore: store,
    migrate: async () => ({ migrated: 0, deleted: 0 }),
    homes: async () => [{ id: "home-a", name: "A" }],
    sample: async () => { samples++; return { state: { updatedAt: now.toISOString() }, sampled: true, newSamples: 1, acceptedOverrides: 0 }; },
    derive: async (_homeId, state) => { derivations++; return state; },
  };
  assert.equal((await runDailyClimateSampling(env, dependencies, now)).ran, true);
  assert.equal((await runDailyClimateSampling(env, dependencies, now)).ran, false);
  assert.equal(samples, 1);
  assert.equal(derivations, 1);
});
