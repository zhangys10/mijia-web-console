import { listHomes, type XiaomiSession } from "../../xiaomi-cloud.ts";
import { deriveClimateProfile } from "../api/climate.ts";
import { migrateLegacyClimateStore, sampleClimate, type ClimateStore } from "./climate-store.ts";
import { claimDailyClimateRun, listScheduledXiaomiSessions, type ScheduledSessionStore } from "./scheduled-session-store.ts";

type Dependencies = {
  sessionStore?: ScheduledSessionStore;
  climateStore?: ClimateStore;
  homes?: (session: XiaomiSession) => ReturnType<typeof listHomes>;
  fetch?: typeof fetch;
  sample?: typeof sampleClimate;
  derive?: typeof deriveClimateProfile;
  migrate?: typeof migrateLegacyClimateStore;
  legacyClimateStore?: ClimateStore;
};

function shanghaiDay(now: Date) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

export async function runDailyClimateSampling(env: Record<string, string | undefined>, dependencies: Dependencies = {}, now = new Date()) {
  if (env.AI_ENVIRONMENT === "development") return { ran: false, reason: "development" as const };
  if (!await claimDailyClimateRun(shanghaiDay(now), env, dependencies.sessionStore)) return { ran: false, reason: "already_ran" as const };
  const migration = await (dependencies.migrate ?? migrateLegacyClimateStore)(env, dependencies.climateStore, dependencies.legacyClimateStore);
  const sessions = await listScheduledXiaomiSessions(env, dependencies.sessionStore, now);
  const homes = new Map<string, XiaomiSession>();
  for (const session of sessions) {
    try { for (const home of await (dependencies.homes ?? listHomes)(session)) if (!homes.has(home.id)) homes.set(home.id, session); }
    catch { /* One expired/revoked account must not stop other accounts. */ }
  }
  let sampledHomes = 0, failedHomes = 0;
  for (const [homeId, session] of homes) {
    try {
      const result = await (dependencies.sample ?? sampleClimate)(session, homeId, dependencies.climateStore, env, now, undefined, 86400000);
      if (result.sampled) {
        sampledHomes++;
        if (result.newSamples || result.acceptedOverrides) await (dependencies.derive ?? deriveClimateProfile)(homeId, result.state, env, dependencies.climateStore, dependencies.fetch);
      }
    } catch { failedHomes++; }
  }
  return { ran: true, sampledHomes, failedHomes, migration };
}
