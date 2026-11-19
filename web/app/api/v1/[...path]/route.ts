import { NextRequest, NextResponse } from "next/server";
import { storeService, subscribeRunEvents } from "../../../../lib/server/store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type RouteContext = { params: Promise<{ path: string[] }> };

function parseLimit(raw: string | null, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function reportFilename(name: string, format: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "pageguard-report";
  return `${slug}.${format || "json"}`;
}

function errorResponse(err: unknown): NextResponse {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg === "not found" || msg.endsWith("not found")) {
    return NextResponse.json({ error: msg }, { status: 404 });
  }
  if (msg.includes("conflict") || msg.includes("already running")) {
    return NextResponse.json({ error: msg }, { status: 409 });
  }
  return NextResponse.json({ error: msg }, { status: 400 });
}

async function readBody<T = Record<string, unknown>>(req: NextRequest): Promise<T> {
  const text = await req.text();
  if (!text.trim()) return {} as T;
  return JSON.parse(text) as T;
}

function handleSSE(runId: string, req: NextRequest): Response {
  try {
    storeService.getRun(runId);
  } catch (err) {
    return errorResponse(err);
  }

  const encoder = new TextEncoder();
  let cleanup: (() => void) | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: string, data: unknown) => {
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          /* stream closed */
        }
      };

      const run = storeService.getRun(runId);
      send("snapshot", { run });

      const unsub = subscribeRunEvents(runId, (ev) => {
        send(ev.type, ev);
      });

      const heartbeat = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(": ping\n\n"));
        } catch {
          /* ignore */
        }
      }, 15_000);

      cleanup = () => {
        unsub();
        clearInterval(heartbeat);
      };

      req.signal.addEventListener("abort", () => {
        cleanup?.();
        try {
          controller.close();
        } catch {
          /* ignore */
        }
      });
    },
    cancel() {
      cleanup?.();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204 });
}

export async function GET(req: NextRequest, context: RouteContext) {
  const { path } = await context.params;
  const q = req.nextUrl.searchParams;
  const [r0, r1, r2] = path;

  try {
    if (r0 === "projects" && path.length === 1) {
      return NextResponse.json({ projects: storeService.listProjects() });
    }

    if (r0 === "scans") {
      if (path.length === 1) {
        return NextResponse.json({ scans: storeService.listScans(q.get("projectId") || undefined) });
      }
      if (path.length === 2) {
        return NextResponse.json(storeService.getScan(r1));
      }
      if (path.length === 3 && r2 === "runs") {
        return NextResponse.json({ runs: storeService.listScanRuns(r1, parseLimit(q.get("limit"), 50)) });
      }
    }

    if (r0 === "runs" && path.length >= 2) {
      if (path.length === 2) {
        return NextResponse.json(storeService.getRun(r1));
      }
      if (path.length === 3) {
        switch (r2) {
          case "pages":
            return NextResponse.json({
              pages: storeService.listPages(r1, q.get("failedOnly") === "true", parseLimit(q.get("limit"), 500)),
            });
          case "results":
            return NextResponse.json({
              results: storeService.listScanResults(r1, parseLimit(q.get("limit"), 500)),
            });
          case "result": {
            const url = q.get("url")?.trim();
            if (!url) return NextResponse.json({ error: "url query parameter is required" }, { status: 400 });
            return NextResponse.json(storeService.getScanResult(r1, url));
          }
          case "findings":
            return NextResponse.json({
              findings: storeService.listFindings(r1, {
                minSeverity: q.get("minSeverity") || undefined,
                ruleId: q.get("ruleId") || undefined,
                pluginId: q.get("pluginId") || undefined,
                status: q.get("status") || undefined,
                owner: q.get("owner") || undefined,
                limit: parseLimit(q.get("limit"), 500),
              }),
            });
          case "events":
            return handleSSE(r1, req);
          case "validation":
            return NextResponse.json(storeService.validation(r1));
          case "beacons":
            return NextResponse.json(storeService.beacons(r1, q.get("url") || undefined));
          case "consent":
            return NextResponse.json(storeService.consent(r1, q.get("url") || undefined));
          case "report": {
            const format = q.get("format") || "json";
            const { body, contentType } = storeService.runReportBytes(r1, format);
            return new NextResponse(body, {
              status: 200,
              headers: {
                "Content-Type": `${contentType}; charset=utf-8`,
                "Content-Disposition": `${format === "html" ? "inline" : "attachment"}; filename="audit-${r1}.${format}"`,
              },
            });
          }
        }
      }
    }

    if (r0 === "overview" && path.length === 1) {
      return NextResponse.json(storeService.overview(q.get("projectId") || undefined));
    }

    if (r0 === "audits") {
      if (path.length === 1) {
        return NextResponse.json({
          audits: storeService.listAudits(q.get("projectId") || undefined, parseLimit(q.get("limit"), 100)),
        });
      }
      if (path.length === 2 && r1 === "export") {
        const csv = storeService.auditsCSV(q.get("projectId") || undefined);
        return new NextResponse(csv, {
          status: 200,
          headers: {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": 'attachment; filename="pageguard-audits.csv"',
          },
        });
      }
    }

    if (r0 === "rules" && path.length === 1) {
      return NextResponse.json({ rules: storeService.listRules(q.get("projectId") || undefined) });
    }

    if (r0 === "inventory" && path.length === 1) {
      return NextResponse.json(
        storeService.inventory(q.get("projectId") || undefined, q.get("runId") || undefined),
      );
    }

    if (r0 === "schedules") {
      if (path.length === 1) {
        return NextResponse.json({ schedules: storeService.listSchedules(q.get("projectId") || undefined) });
      }
      if (path.length === 2) {
        return NextResponse.json(storeService.getSchedule(r1));
      }
    }

    if (r0 === "alert-rules" && path.length === 1) {
      return NextResponse.json({ rules: storeService.listAlertRules(q.get("projectId") || undefined) });
    }

    if (r0 === "alert-channels" && path.length === 1) {
      return NextResponse.json({ channels: storeService.listAlertChannels(q.get("projectId") || undefined) });
    }

    if (r0 === "alert-incidents") {
      if (path.length === 1) {
        return NextResponse.json({
          incidents: storeService.listAlertIncidents(q.get("projectId") || undefined, parseLimit(q.get("limit"), 100)),
        });
      }
      if (path.length === 3 && r2 === "deliveries") {
        return NextResponse.json({ deliveries: storeService.listAlertDeliveries(r1) });
      }
    }

    if (r0 === "journeys") {
      if (path.length === 1) {
        return NextResponse.json({ journeys: storeService.listJourneys(q.get("projectId") || undefined) });
      }
      if (path.length === 2) {
        return NextResponse.json(storeService.getJourney(r1));
      }
      if (path.length === 3 && r2 === "runs") {
        return NextResponse.json({ runs: storeService.listJourneyRuns(r1, parseLimit(q.get("limit"), 25)) });
      }
    }

    if (r0 === "journey-runs" && path.length === 2) {
      return NextResponse.json(storeService.getJourneyRun(r1));
    }

    if (r0 === "privacy") {
      if (r1 === "profiles" && path.length === 2) {
        return NextResponse.json({ profiles: storeService.listPrivacyProfiles(q.get("projectId") || undefined) });
      }
      if (r1 === "batches") {
        if (path.length === 2) {
          return NextResponse.json({
            batches: storeService.listPrivacyBatches(q.get("projectId") || undefined, parseLimit(q.get("limit"), 50)),
          });
        }
        if (path.length === 3) {
          return NextResponse.json(storeService.getPrivacyBatch(r2));
        }
        if (path.length === 4 && path[3] === "evaluations") {
          return NextResponse.json({
            evaluations: storeService.listPrivacyEvaluations(r2, parseLimit(q.get("limit"), 100)),
          });
        }
      }
    }

    if (r0 === "report-templates" && path.length === 1) {
      return NextResponse.json({ templates: storeService.listReportTemplates() });
    }

    if (r0 === "reports") {
      if (path.length === 1) {
        return NextResponse.json({
          reports: storeService.listReports(q.get("projectId") || undefined, parseLimit(q.get("limit"), 50)),
        });
      }
      if (path.length === 2) {
        const { content: _c, ...meta } = storeService.getReport(r1);
        return NextResponse.json(meta);
      }
      if (path.length === 3 && r2 === "download") {
        const row = storeService.getReport(r1);
        const filename = reportFilename(row.name, row.format);
        return new NextResponse(row.content, {
          status: 200,
          headers: {
            "Content-Type": `${row.contentType || "application/octet-stream"}; charset=utf-8`,
            "Content-Disposition": `${row.format === "html" ? "inline" : "attachment"}; filename="${filename}"`,
          },
        });
      }
    }

    if (r0 === "report-schedules" && path.length === 1) {
      return NextResponse.json({ schedules: storeService.listReportSchedules(q.get("projectId") || undefined) });
    }

    if (r0 === "plugins" && path.length === 1) {
      return NextResponse.json({ plugins: storeService.listPlugins() });
    }

    if (r0 === "api-keys" && path.length === 1) {
      return NextResponse.json({ keys: storeService.listAPIKeys(q.get("projectId") || undefined) });
    }

    return NextResponse.json({ error: "not found" }, { status: 404 });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: NextRequest, context: RouteContext) {
  const { path } = await context.params;
  const [r0, r1, r2] = path;

  try {
    if (r0 === "projects" && path.length === 1) {
      const body = await readBody<{ name: string; slug?: string }>(req);
      return NextResponse.json(storeService.createProject(body.name, body.slug), { status: 201 });
    }

    if (r0 === "scans") {
      if (path.length === 1) {
        const body = await readBody<Parameters<typeof storeService.createScan>[0]>(req);
        return NextResponse.json(storeService.createScan(body), { status: 201 });
      }
      if (path.length === 3 && r2 === "runs") {
        return NextResponse.json(storeService.startRun(r1), { status: 202 });
      }
    }

    if (r0 === "runs" && path.length === 3) {
      if (r2 === "cancel") {
        storeService.cancelRun(r1);
        return NextResponse.json({ status: "canceled" });
      }
      if (r2 === "resume") {
        return NextResponse.json(storeService.resumeRun(r1), { status: 202 });
      }
    }

    if (r0 === "audits" && path.length === 1) {
      const body = await readBody<Parameters<typeof storeService.createAudit>[0]>(req);
      return NextResponse.json(storeService.createAudit(body), { status: 202 });
    }

    if (r0 === "rules") {
      if (path.length === 1) {
        const body = await readBody<Parameters<typeof storeService.createRule>[0]>(req);
        return NextResponse.json(storeService.createRule(body), { status: 201 });
      }
      if (path.length === 2 && r1 === "starter") {
        const body = await readBody<{ projectId?: string }>(req);
        return NextResponse.json({ rules: storeService.installStarterRules(body.projectId) }, { status: 201 });
      }
    }

    if (r0 === "schedules") {
      if (path.length === 1) {
        const body = await readBody<Parameters<typeof storeService.createSchedule>[0]>(req);
        return NextResponse.json(storeService.createSchedule(body), { status: 201 });
      }
      if (path.length === 3 && r2 === "run") {
        return NextResponse.json({ run: storeService.runScheduleNow(r1) }, { status: 202 });
      }
    }

    if (r0 === "alert-rules" && path.length === 1) {
      const body = await readBody<Parameters<typeof storeService.createAlertRule>[0]>(req);
      return NextResponse.json(storeService.createAlertRule(body), { status: 201 });
    }

    if (r0 === "alert-channels") {
      if (path.length === 1) {
        const body = await readBody<Parameters<typeof storeService.createAlertChannel>[0]>(req);
        return NextResponse.json(storeService.createAlertChannel(body), { status: 201 });
      }
      if (path.length === 3 && r2 === "test") {
        return NextResponse.json({ status: "sent", delivery: storeService.testAlertChannel(r1) });
      }
    }

    if (r0 === "journeys") {
      if (path.length === 1) {
        const body = await readBody<Parameters<typeof storeService.createJourney>[0]>(req);
        return NextResponse.json(storeService.createJourney(body), { status: 201 });
      }
      if (path.length === 3 && r2 === "runs") {
        return NextResponse.json({ run: storeService.runJourney(r1) }, { status: 202 });
      }
    }

    if (r0 === "privacy") {
      if (r1 === "profiles" && path.length === 2) {
        const body = await readBody<Parameters<typeof storeService.createPrivacyProfile>[0]>(req);
        return NextResponse.json(storeService.createPrivacyProfile(body), { status: 201 });
      }
      if (r1 === "batches" && path.length === 2) {
        const body = await readBody<Parameters<typeof storeService.startPrivacyBatch>[0]>(req);
        return NextResponse.json(storeService.startPrivacyBatch(body), { status: 202 });
      }
    }

    if (r0 === "reports" && path.length === 1) {
      const body = await readBody<Parameters<typeof storeService.createReport>[0]>(req);
      return NextResponse.json(storeService.createReport(body), { status: 201 });
    }

    if (r0 === "report-schedules") {
      if (path.length === 1) {
        const body = await readBody<Parameters<typeof storeService.createReportSchedule>[0]>(req);
        return NextResponse.json(storeService.createReportSchedule(body), { status: 201 });
      }
      if (path.length === 3 && r2 === "run") {
        return NextResponse.json(storeService.runReportScheduleNow(r1), { status: 201 });
      }
    }

    if (r0 === "api-keys" && path.length === 1) {
      const body = await readBody<Parameters<typeof storeService.createAPIKey>[0]>(req);
      return NextResponse.json(storeService.createAPIKey(body), { status: 201 });
    }

    return NextResponse.json({ error: "not found" }, { status: 404 });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function PATCH(req: NextRequest, context: RouteContext) {
  const { path } = await context.params;
  const [r0, r1, r2] = path;

  try {
    if (r0 === "findings" && path.length === 2) {
      const body = await readBody<Parameters<typeof storeService.updateFinding>[1]>(req);
      return NextResponse.json(storeService.updateFinding(r1, body));
    }

    if (r0 === "rules" && path.length === 2) {
      const body = await readBody<Parameters<typeof storeService.updateRule>[1]>(req);
      return NextResponse.json(storeService.updateRule(r1, body));
    }

    if (r0 === "schedules" && path.length === 2) {
      const body = await readBody<Parameters<typeof storeService.updateSchedule>[1]>(req);
      return NextResponse.json(storeService.updateSchedule(r1, body));
    }

    if (r0 === "alert-rules" && path.length === 2) {
      const body = await readBody<Parameters<typeof storeService.updateAlertRule>[1]>(req);
      return NextResponse.json(storeService.updateAlertRule(r1, body));
    }

    if (r0 === "alert-channels" && path.length === 2) {
      const body = await readBody<Parameters<typeof storeService.updateAlertChannel>[1]>(req);
      return NextResponse.json(storeService.updateAlertChannel(r1, body));
    }

    if (r0 === "alert-incidents" && path.length === 2) {
      const body = await readBody<Parameters<typeof storeService.updateAlertIncident>[1]>(req);
      return NextResponse.json(storeService.updateAlertIncident(r1, body));
    }

    if (r0 === "journeys" && path.length === 2) {
      const body = await readBody<Parameters<typeof storeService.updateJourney>[1]>(req);
      return NextResponse.json(storeService.updateJourney(r1, body));
    }

    if (r0 === "privacy" && r1 === "profiles" && path.length === 3) {
      const body = await readBody<Parameters<typeof storeService.updatePrivacyProfile>[1]>(req);
      return NextResponse.json(storeService.updatePrivacyProfile(r2, body));
    }

    if (r0 === "report-schedules" && path.length === 2) {
      const body = await readBody<Parameters<typeof storeService.updateReportSchedule>[1]>(req);
      return NextResponse.json(storeService.updateReportSchedule(r1, body));
    }

    if (r0 === "api-keys" && path.length === 2) {
      const body = await readBody<Parameters<typeof storeService.updateAPIKey>[1]>(req);
      return NextResponse.json(storeService.updateAPIKey(r1, body));
    }

    return NextResponse.json({ error: "not found" }, { status: 404 });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function DELETE(_req: NextRequest, context: RouteContext) {
  const { path } = await context.params;
  const [r0, r1, r2] = path;

  try {
    if (r0 === "rules" && path.length === 2) {
      storeService.deleteRule(r1);
      return new NextResponse(null, { status: 204 });
    }
    if (r0 === "schedules" && path.length === 2) {
      storeService.deleteSchedule(r1);
      return new NextResponse(null, { status: 204 });
    }
    if (r0 === "alert-rules" && path.length === 2) {
      storeService.deleteAlertRule(r1);
      return new NextResponse(null, { status: 204 });
    }
    if (r0 === "alert-channels" && path.length === 2) {
      storeService.deleteAlertChannel(r1);
      return new NextResponse(null, { status: 204 });
    }
    if (r0 === "journeys" && path.length === 2) {
      storeService.deleteJourney(r1);
      return new NextResponse(null, { status: 204 });
    }
    if (r0 === "privacy" && r1 === "profiles" && path.length === 3) {
      storeService.deletePrivacyProfile(r2);
      return new NextResponse(null, { status: 204 });
    }
    if (r0 === "reports" && path.length === 2) {
      storeService.deleteReport(r1);
      return new NextResponse(null, { status: 204 });
    }
    if (r0 === "report-schedules" && path.length === 2) {
      storeService.deleteReportSchedule(r1);
      return new NextResponse(null, { status: 204 });
    }
    if (r0 === "api-keys" && path.length === 2) {
      storeService.deleteAPIKey(r1);
      return NextResponse.json({ deleted: true });
    }

    return NextResponse.json({ error: "not found" }, { status: 404 });
  } catch (err) {
    return errorResponse(err);
  }
}
