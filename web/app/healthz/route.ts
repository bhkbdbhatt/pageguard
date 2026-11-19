import { NextResponse } from "next/server";
import { storeService } from "../../lib/server/store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  return NextResponse.json({
    status: "ok",
    inflight: storeService.inflightCount(),
    time: new Date().toISOString(),
  });
}
