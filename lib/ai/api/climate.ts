import { listHomes } from "../../xiaomi-cloud.ts";
import { authenticateXiaomiSession, jsonResponse, readJsonBody, webApiErrorResponse, type AiWebContext } from "../web-chat/web-api-boundary.ts";
import { ClimateError, climateInventory, deleteClimateState, publicClimateState, readClimateState, reconcileClimateConfig, sampleClimate, updateClimateConfig, writeClimateState, type ClimateStore } from "../climate/climate-store.ts";

type Action = "config" | "sample" | "observations" | "profiles" | "derive" | "review" | "memory";
type Dependencies = { store?: ClimateStore; homes?: typeof listHomes; fetch?: typeof fetch };
const MAX_BODY = 64 * 1024;
const MAX_DERIVATION_EVIDENCE = 80;
const MAX_MANUAL_EVIDENCE = 40;

function homeIdOf(request: Request, body?: unknown) {
  const candidate = body && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>).homeId
    : new URL(request.url).searchParams.get("homeId");
  if (typeof candidate !== "string" || !candidate || candidate.length > 100) throw new ClimateError("AI_INVALID_REQUEST");
  return candidate;
}

function localContext(capturedAt: string, timezone: string) {
  const value = new Date(capturedAt);
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: timezone, hour: "numeric", hourCycle: "h23", weekday: "short" }).formatToParts(value);
  const weekday = parts.find(item => item.type === "weekday")?.value ?? "Mon";
  return { localHour: Number(parts.find(item => item.type === "hour")?.value ?? value.getUTCHours()), dayOfWeek: Math.max(1, ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(weekday) + 1) };
}

function ambientBand(value: number) { return value < 16 ? "below-16" : value < 20 ? "16-20" : value < 24 ? "20-24" : value < 28 ? "24-28" : "28-plus"; }

export function climateDerivationPayload(state: Awaited<ReturnType<typeof readClimateState>>) {
  const observations = state.observations.slice(-Math.min(MAX_MANUAL_EVIDENCE, MAX_DERIVATION_EVIDENCE));
  const history = state.samples.slice(-(MAX_DERIVATION_EVIDENCE - observations.length));
  type Point = { kind: "manual" | "history"; roomRef: string; actuatorRef: string; ambientTemperature: number; targetTemperature: number; mode: string | null; powerOn: boolean | null; capturedAt: string; localHour: number };
  const points: Point[] = [
    ...observations.filter(item => !item.excluded).map(item => ({ kind: "manual" as const, ...item })),
    ...history.map(item => ({ kind: "history" as const, ...item, powerOn: item.power, ...localContext(item.capturedAt, state.timezone) })),
  ];
  const grouped = new Map<string, Point[]>();
  for (const point of points) {
    const timeWindow = `${String(Math.floor(point.localHour / 6) * 6).padStart(2, "0")}-${String(Math.floor(point.localHour / 6) * 6 + 6).padStart(2, "0")}`;
    const key = JSON.stringify([point.roomRef, point.actuatorRef, timeWindow, ambientBand(point.ambientTemperature)]);
    grouped.set(key, [...(grouped.get(key) ?? []), point]);
  }
  const cells = [...grouped].map(([key, items]) => {
    const [roomRef, actuatorRef, timeWindow, band] = JSON.parse(key) as string[];
    const newest = Math.max(...items.map(item => Date.parse(item.capturedAt)));
    const summary = (kind: Point["kind"]) => {
      const selected = items.filter(item => item.kind === kind);
      if (!selected.length) return undefined;
      const targets = new Map<number, number>(), modes = new Map<string, number>(), modeCounts = new Map<string, number>();
      for (const item of selected) {
        const ageDays = Math.max(0, newest - Date.parse(item.capturedAt)) / 86400000;
        const weight = (kind === "manual" ? 4 : 1) * (item.powerOn === false ? 0.5 : 1) * Math.pow(0.5, ageDays / 30);
        targets.set(item.targetTemperature, (targets.get(item.targetTemperature) ?? 0) + weight);
        if (item.mode !== null) { modes.set(item.mode, (modes.get(item.mode) ?? 0) + weight); modeCounts.set(item.mode, (modeCounts.get(item.mode) ?? 0) + 1); }
      }
      return {
        count: selected.length,
        dates: [...new Set(selected.map(item => item.capturedAt.slice(0, 10)))],
        from: selected.map(item => item.capturedAt).sort()[0],
        to: selected.map(item => item.capturedAt).sort().at(-1),
        targets: [...targets].map(([value, weight]) => [value, Number(weight.toFixed(6))]),
        modes: [...modes].map(([value, weight]) => [value, Number(weight.toFixed(6))]),
        modeCounts: [...modeCounts],
      };
    };
    return { roomRef, actuatorRef, timeWindow, ambientBand: band, manual: summary("manual"), history: summary("history") };
  });
  return { timezone: state.timezone, cells };
}

export function climateDerivationHeaders(secret: string, requestId = crypto.randomUUID()) {
  const suffix = requestId.replace(/[^0-9A-Za-z_.-]/g, "").slice(0, 24) || "request";
  return {
    Authorization: `Bearer ${secret}`,
    "Content-Type": "application/json",
    "Makers-Conversation-Id": `climate-${suffix}`,
  };
}

export async function deriveClimateProfile(homeId: string, state: Awaited<ReturnType<typeof readClimateState>>, env: Record<string, string | undefined>, store?: ClimateStore, fetcher: typeof fetch = fetch) {
  const base = env.AI_AGENT_BASE_URL?.replace(/\/$/, "");
  const secret = env.AI_AGENT_INTERNAL_SECRET;
  if (!base || !secret) throw new ClimateError("AI_CLIMATE_DERIVATION_UNAVAILABLE", 503);
  const body = JSON.stringify(climateDerivationPayload(state));
  if (new TextEncoder().encode(body).byteLength > MAX_BODY) throw new ClimateError("AI_CLIMATE_DERIVATION_UNAVAILABLE", 503);
  const response = await fetcher(`${base}/climate-profile`, {
    method: "POST", headers: climateDerivationHeaders(secret),
    body,
  });
  if (!response.ok) throw new ClimateError("AI_CLIMATE_DERIVATION_UNAVAILABLE", 502);
  const profile = await response.json() as typeof state.draftProfile;
  state.draftProfile = profile;
  if (profile && !state.profileRevisions.some(item => item.revision === profile.revision)) state.profileRevisions.push(profile);
  state.updatedAt = new Date().toISOString();
  await writeClimateState(homeId, state, store, env);
  return state;
}

async function derive(homeId: string, context: AiWebContext, dependencies: Dependencies) {
  return deriveClimateProfile(homeId, await readClimateState(homeId, dependencies.store, context.env), context.env, dependencies.store, dependencies.fetch);
}

export async function climateRequest(context: AiWebContext, action: Action, dependencies: Dependencies = {}) {
  try {
    const store = dependencies.store ?? (context.env.AI_ENVIRONMENT === "development" ? (await import("../climate/local-climate-store.ts")).localClimateStore : undefined);
    dependencies = { ...dependencies, store };
    const allowed: Record<Action, string[]> = { config: ["GET", "PUT"], sample: ["POST"], observations: ["GET", "PATCH"], profiles: ["GET"], derive: ["POST"], review: ["POST"], memory: ["DELETE"] };
    if (!allowed[action].includes(context.request.method)) return jsonResponse({ code: "AI_INVALID_REQUEST" }, 405);
    const session = await authenticateXiaomiSession(context.request, context.env);
    const body = ["PUT", "POST", "PATCH", "DELETE"].includes(context.request.method) ? await readJsonBody(context.request, MAX_BODY) : undefined;
    const homeId = homeIdOf(context.request, body);
    if (!(await (dependencies.homes ?? listHomes)(session)).some(home => home.id === homeId)) throw new ClimateError("AI_HOME_NOT_FOUND", 403);

    if (action === "config") {
      let result;
      if (context.request.method === "GET") {
        const state = await readClimateState(homeId, dependencies.store, context.env), inventory = await climateInventory(session, homeId);
        if (reconcileClimateConfig(state, inventory)) {
          state.updatedAt = new Date().toISOString();
          await writeClimateState(homeId, state, dependencies.store, context.env);
        }
        result = { state, inventory };
      } else result = await updateClimateConfig(session, homeId, stripHome(body), dependencies.store, context.env);
      return jsonResponse(publicClimateState(result.state, sanitizeInventory(result.inventory)), 200);
    }
    if (action === "sample") {
      const result = await sampleClimate(session, homeId, dependencies.store, context.env);
      let derivationPending = false;
      if (result.newSamples || result.acceptedOverrides) try { result.state = await derive(homeId, context, dependencies); } catch { derivationPending = true; }
      return jsonResponse({ sampled: result.sampled, updatedAt: result.state.updatedAt, newSamples: result.newSamples, acceptedOverrides: result.acceptedOverrides, derivationPending }, 200);
    }
    if (action === "observations") {
      const state = await readClimateState(homeId, dependencies.store, context.env);
      if (context.request.method === "PATCH") {
        const value = stripHome(body) as Record<string, unknown>;
        if (!value || Object.keys(value).some(key => !["observationRef", "excluded"].includes(key)) || typeof value.observationRef !== "string" || typeof value.excluded !== "boolean") throw new ClimateError("AI_INVALID_REQUEST");
        const observation = state.observations.find(item => item.observationRef === value.observationRef);
        if (!observation) throw new ClimateError("AI_CLIMATE_OBSERVATION_NOT_FOUND", 404);
        observation.excluded = value.excluded;
        await writeClimateState(homeId, state, dependencies.store, context.env);
      }
      return jsonResponse({ recentObservations: state.observations.slice(-20), observationCount: state.observations.length }, 200);
    }
    if (action === "derive") return jsonResponse(publicClimateState(await derive(homeId, context, dependencies)), 200);
    if (action === "review") {
      const state = await readClimateState(homeId, dependencies.store, context.env), value = stripHome(body) as Record<string, unknown>;
      if (value && Object.keys(value).every(key => ["revision", "edit"].includes(key)) && value.revision === state.draftProfile?.revision && value.edit && typeof value.edit === "object" && !Array.isArray(value.edit)) {
        const profile = state.draftProfile;
        if (!profile) throw new ClimateError("AI_INVALID_REQUEST");
        const edit = value.edit as Record<string, unknown>;
        if (Object.keys(edit).some(key => !["roomRef", "actuatorRef", "timeWindow", "ambientBand", "targetTemperature", "mode"].includes(key)) || typeof edit.roomRef !== "string" || typeof edit.actuatorRef !== "string" || typeof edit.timeWindow !== "string" || typeof edit.ambientBand !== "string" || (edit.targetTemperature !== undefined && (typeof edit.targetTemperature !== "number" || edit.targetTemperature < 5 || edit.targetTemperature > 80)) || (edit.mode !== undefined && (typeof edit.mode !== "string" || edit.mode.length > 40))) throw new ClimateError("AI_INVALID_REQUEST");
        const cell = profile.rooms.find(room => room.roomRef === edit.roomRef && room.actuatorRef === edit.actuatorRef)?.cells.find(item => item.timeWindow === edit.timeWindow && item.ambientBand === edit.ambientBand);
        if (!cell) throw new ClimateError("AI_INVALID_REQUEST");
        if (typeof edit.targetTemperature === "number") cell.explicitTargetTemperature = edit.targetTemperature;
        if (typeof edit.mode === "string") cell.explicitMode = edit.mode;
        const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(profile.rooms)));
        profile.revision = `climate_${Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("").slice(0, 24)}`;
        profile.generatedAt = new Date().toISOString();
        state.profileRevisions.push(structuredClone(profile));
        await writeClimateState(homeId, state, dependencies.store, context.env);
        return jsonResponse(publicClimateState(state), 200);
      }
      if (!value || Object.keys(value).some(key => key !== "revision") || value.revision !== state.draftProfile?.revision) throw new ClimateError("AI_INVALID_REQUEST");
      state.reviewedRevision = value.revision as string; state.reviewedAt = new Date().toISOString();
      await writeClimateState(homeId, state, dependencies.store, context.env);
      return jsonResponse(publicClimateState(state), 200);
    }
    if (action === "memory") {
      const value = stripHome(body) as Record<string, unknown>;
      if (value && Object.keys(value).length) {
        if (Object.keys(value).some(key => key !== "roomRef") || typeof value.roomRef !== "string") throw new ClimateError("AI_INVALID_REQUEST");
        const state = await readClimateState(homeId, dependencies.store, context.env), roomRef = value.roomRef;
        state.rooms = state.rooms.filter(room => room.roomRef !== roomRef); state.samples = state.samples.filter(item => item.roomRef !== roomRef); state.observations = state.observations.filter(item => item.roomRef !== roomRef); delete state.runtime[roomRef];
        for (const profile of state.profileRevisions) profile.rooms = profile.rooms.filter(room => room.roomRef !== roomRef);
        if (state.draftProfile) state.draftProfile.rooms = state.draftProfile.rooms.filter(room => room.roomRef !== roomRef);
        await writeClimateState(homeId, state, dependencies.store, context.env);
        return jsonResponse(publicClimateState(state), 200);
      }
      await deleteClimateState(homeId, dependencies.store, context.env); return jsonResponse({ deleted: true }, 200);
    }
    return jsonResponse(publicClimateState(await readClimateState(homeId, dependencies.store, context.env)), 200);
  } catch (error) {
    if (error instanceof ClimateError) return jsonResponse({ code: error.code }, error.status);
    return webApiErrorResponse(error);
  }
}

function stripHome(body: unknown) {
  return body && typeof body === "object" && !Array.isArray(body)
    ? Object.fromEntries(Object.entries(body as Record<string, unknown>).filter(([key]) => key !== "homeId")) : body;
}
function sanitizeInventory(inventory: { sensors: Array<{ ref: string; name: string; room: string }>; actuators: Array<{ ref: string; name: string; room: string }> }) {
  return { sensors: inventory.sensors.map(({ ref, name, room }) => ({ ref, name, room })), actuators: inventory.actuators.map(({ ref, name, room }) => ({ ref, name, room })) };
}
