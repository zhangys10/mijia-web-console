import { NextResponse } from "next/server";
import { runDailyClimateSampling } from "../../../../../../lib/ai/climate/daily-sampler";

function inScheduleWindow(now: Date) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const minute = Number(parts.find(part => part.type === "hour")?.value) * 60 + Number(parts.find(part => part.type === "minute")?.value);
  return minute >= 115 && minute <= 145;
}

export async function POST(request: Request) {
  const body = await request.json().catch(() => null) as { source?: unknown } | null;
  if (body?.source !== "edgeone-schedule-v1" || !inScheduleWindow(new Date())) return NextResponse.json({ code: "AI_INVALID_REQUEST" }, { status: 404 });
  try {
    await runDailyClimateSampling(process.env);
    return new NextResponse(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ code: "AI_CLIMATE_DAILY_SAMPLE_FAILED" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
