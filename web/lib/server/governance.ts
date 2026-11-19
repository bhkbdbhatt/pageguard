import type {
  AuditRow,
  AuditRule,
  Beacon,
  BeaconReport,
  ConsentEntry,
  ConsentMatrix,
  Cookie,
  Finding,
  InventoryCookie,
  InventoryRequest,
  InventorySnapshot,
  InventoryTag,
  NetworkRequest,
  Overview,
  OverviewViolation,
  PageValidation,
  Project,
  Run,
  Scan,
  ScanResult,
  Tag,
  TrendPoint,
  ValidationReport,
  VendorSlice,
} from "../api";
import {
  VENDORS,
  detectHost,
  detectTagVendor,
  hostOfURL,
  isConsentHost,
  isEssentialCookie,
  isTrackerRequest,
} from "./martech";
import {
  evaluateAllRules,
  healthFromFindings,
  pageHealth,
  summarizeRuleResults,
  toRuleEvaluation,
  type EvalResult,
} from "./rules";

function categoryForTag(tag: Tag): string {
  switch (tag.category) {
    case "advertising":
      return "Marketing";
    case "analytics":
      return "Analytics";
    case "social":
      return "Social";
    case "tag_manager":
      return "Tag Manager";
    case "consent":
      return "Consent";
    case "cdp":
      return "CDP";
    case "monitoring":
      return "Monitoring";
    default:
      return tag.vendor ? categoryForVendor(tag.vendor) : "Other";
  }
}

function categoryForVendor(vendor: string): string {
  switch (vendor.toLowerCase()) {
    case "meta":
    case "tiktok":
    case "linkedin":
    case "pinterest":
    case "snap":
    case "x":
    case "amazon":
    case "criteo":
    case "taboola":
    case "outbrain":
      return "Marketing";
    case "adobe":
    case "ga4":
    case "hotjar":
    case "heap":
    case "amplitude":
    case "fullstory":
      return "Analytics";
    case "onetrust":
    case "cookiebot":
    case "usercentrics":
    case "didomi":
      return "Consent";
    case "segment":
    case "klaviyo":
    case "braze":
    case "mailchimp":
      return "CDP";
    default:
      return vendor ? "Analytics" : "Other";
  }
}

export function buildConsentMatrix(sr: ScanResult, consentSimulation?: string): ConsentMatrix {
  const m: ConsentMatrix = {
    runId: sr.runId,
    url: sr.url,
    pageUrl: sr.finalUrl,
    pageId: sr.pageId,
    generatedAt: new Date().toISOString(),
    consentSimulation,
    cmpDetected: false,
    trackers: 0,
    beacons: 0,
    leaks: 0,
    preConsentScore: 100,
    postConsentScore: 100,
    entries: [],
  };

  const entries = new Map<string, ConsentEntry>();
  const essentialKey = (host: string) =>
    isConsentHost(host) || host.toLowerCase().includes("googletagmanager.com");

  const ensure = (key: string, category: string, name: string, vendor: string, type: string): ConsentEntry => {
    const existing = entries.get(key);
    if (existing) {
      if (name && !existing.name) existing.name = name;
      return existing;
    }
    const created: ConsentEntry = {
      key,
      category,
      name,
      vendor,
      type,
      essential: false,
      preConsent: false,
      postConsent: false,
      leak: false,
      status: "observed",
    };
    entries.set(key, created);
    return created;
  };

  for (const tag of sr.tags ?? []) {
    const vendor = detectTagVendor(tag);
    if (vendor.toLowerCase() === "onetrust" || tag.category === "consent") {
      m.cmpDetected = true;
      m.cmpVendor = vendor;
      const e = ensure("cmp", "Consent", "CMP banner", vendor, "Tag");
      e.essential = true;
      e.preConsent = true;
      e.postConsent = true;
      e.status = "allowed";
      e.evidence = tag.evidence;
      continue;
    }
    const key = vendor || tag.id;
    const e = ensure(key, categoryForTag(tag), tag.name, vendor, "Tag");
    e.evidence = tag.evidence;
    e.preConsent = true;
    e.postConsent = true;
    if (tag.category === "tag_manager") {
      e.essential = true;
      e.status = "allowed";
    }
  }

  for (const req of sr.requests ?? []) {
    if (!isTrackerRequest(req)) continue;
    m.beacons++;
    const host = req.host || hostOfURL(req.url);
    const vendor = detectHost(host);
    if (essentialKey(host)) {
      if (isConsentHost(host)) {
        m.cmpDetected = true;
        if (!m.cmpVendor) m.cmpVendor = "OneTrust";
      }
      const key = `essential:${host}`;
      const e = ensure(key, "Infrastructure", host, vendor, "Network");
      e.essential = true;
      e.preConsent = true;
      e.postConsent = true;
      e.status = "allowed";
      e.evidence = req.url;
      continue;
    }
    const key = vendor || `host:${host}`;
    const e = ensure(key, categoryForVendor(vendor), host, vendor, "Network");
    e.preConsent = true;
    e.postConsent = true;
    e.evidence = req.url;
  }

  for (const c of sr.cookies ?? []) {
    if (isEssentialCookie(c.name)) {
      const lower = c.name.toLowerCase();
      if (lower.includes("consent") || lower.includes("optanon")) {
        m.cmpDetected = true;
        if (!m.cmpVendor) m.cmpVendor = "OneTrust";
      }
      continue;
    }
    let vendor = detectHost(c.domain);
    if (!vendor && !c.firstParty) {
      vendor = "Other";
    }
    const key = vendor || "firstparty";
    const e = ensure(key, "Cookies", c.name, vendor, "Cookie");
    e.preConsent = true;
    e.postConsent = true;
    e.cookies = [...(e.cookies ?? []), c.name];
    if (!e.evidence) e.evidence = c.domain;
  }

  for (const e of entries.values()) {
    if (e.essential) continue;
    if (e.type === "Cookie" && !e.vendor) {
      e.status = "observed";
      continue;
    }
    e.leak = true;
    e.status = "leak";
  }

  for (const v of VENDORS) {
    if (v.display === "OneTrust") continue;
    const key = v.display;
    if (entries.has(key)) continue;
    entries.set(key, {
      key,
      category: categoryForVendor(v.display),
      name: `${v.display} tags`,
      vendor: v.display,
      type: "Network",
      essential: false,
      preConsent: false,
      postConsent: true,
      leak: false,
      status: "blocked",
    });
  }

  let leaks = 0;
  for (const e of entries.values()) {
    if (e.leak) leaks++;
  }

  m.entries = [...entries.values()].sort((a, b) => {
    if (a.leak !== b.leak) return a.leak ? -1 : 1;
    if (a.essential !== b.essential) return a.essential ? -1 : 1;
    if (a.category === b.category) return a.name.localeCompare(b.name);
    return a.category.localeCompare(b.category);
  });
  m.trackers = m.entries.length;
  m.leaks = leaks;

  if (m.beacons > 0 || leaks > 0) {
    const denom = Math.max(m.beacons, leaks);
    if (denom > 0) {
      m.preConsentScore = ((denom - leaks) / denom) * 100;
    }
  } else {
    m.preConsentScore = 100;
  }
  m.postConsentScore = 100;
  return m;
}

export function consentFromResults(results: ScanResult[]) {
  const matrices: ConsentMatrix[] = [];
  const leakKeys = new Set<string>();
  let beacons = 0;
  let cmpDetected = false;
  let cmpVendor = "";

  for (const sr of results) {
    const m = buildConsentMatrix(sr);
    matrices.push(m);
    beacons += m.beacons;
    if (m.cmpDetected) {
      cmpDetected = true;
      if (!cmpVendor && m.cmpVendor) cmpVendor = m.cmpVendor;
    }
    for (const e of m.entries) {
      if (e.leak) leakKeys.add(e.key);
    }
  }

  let score = 100;
  const leaks = leakKeys.size;
  if (beacons > 0 || leaks > 0) {
    const denom = Math.max(beacons, leaks);
    if (denom > 0) {
      score = ((denom - leaks) / denom) * 100;
    }
  }

  return {
    matrices,
    summary: {
      beacons,
      leaks,
      score,
      cmpDetected,
      cmpVendor,
    },
  };
}

export function pickResult(results: ScanResult[], rawUrl?: string): ScanResult | null {
  if (results.length === 0) return null;
  if (!rawUrl) {
    return [...results].sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt))[0] ?? null;
  }
  return results.find((r) => r.url === rawUrl || r.finalUrl === rawUrl) ?? null;
}

export function buildBeaconsReport(runId: string, sr: ScanResult): BeaconReport {
  const vendors: Record<string, number> = {};
  const beacons: Beacon[] = [];

  sr.requests?.forEach((req, idx) => {
    if (!isTrackerRequest(req)) return;
    const vendor = detectHost(req.host || hostOfURL(req.url)) || "Other";
    const query: Record<string, string> = {};
    try {
      const u = new URL(req.url);
      u.searchParams.forEach((v, k) => {
        if (!(k in query)) query[k] = v;
      });
    } catch {
      /* ignore invalid URL */
    }
    beacons.push({
      url: req.url,
      host: req.host || hostOfURL(req.url),
      vendor,
      method: req.method,
      resourceType: req.resourceType,
      status: req.status,
      thirdParty: req.thirdParty,
      durationMs: req.durationMs,
      sizeBytes: req.sizeBytes,
      startedAtMs: idx * 35 + 40,
      query: Object.keys(query).length > 0 ? query : undefined,
    });
    vendors[vendor] = (vendors[vendor] ?? 0) + 1;
  });

  beacons.sort((a, b) => (a.startedAtMs === b.startedAtMs ? a.url.localeCompare(b.url) : a.startedAtMs - b.startedAtMs));

  return {
    runId,
    url: sr.url,
    pageUrl: sr.finalUrl,
    pageId: sr.pageId,
    statusCode: sr.statusCode,
    durationMs: sr.durationMs,
    count: beacons.length,
    vendors,
    beacons,
  };
}

export function buildValidationReport(
  run: Run,
  scan: Scan | undefined,
  projectRules: AuditRule[],
  results: ScanResult[],
  findings: Finding[],
): ValidationReport {
  const byPage = new Map<string, EvalResult[]>();
  for (const sr of results) {
    byPage.set(sr.url, evaluateAllRules(projectRules, sr));
  }
  const agg = summarizeRuleResults(projectRules, byPage);
  const { summary: consent } = consentFromResults(results);

  const sortedResults = [...results].sort((a, b) => a.url.localeCompare(b.url));
  const pages: PageValidation[] = sortedResults.map((sr) => {
    const rs = byPage.get(sr.url) ?? [];
    const ph = pageHealth(rs);
    return {
      url: sr.url,
      finalUrl: sr.finalUrl,
      pageId: sr.pageId,
      statusCode: sr.statusCode,
      durationMs: sr.durationMs,
      error: sr.error,
      passed: ph.passed,
      evaluated: ph.evaluated,
      results: rs.map(toRuleEvaluation),
    };
  });

  const sortedRuleStats = [...agg.ruleStats].sort((a, b) =>
    a.rule.vendor === b.rule.vendor
      ? a.rule.name.localeCompare(b.rule.name)
      : a.rule.vendor.localeCompare(b.rule.vendor),
  );

  return {
    runId: run.id,
    scanId: run.scanId,
    generatedAt: new Date().toISOString(),
    consentSimulation: scan?.config?.consentSimulation,
    healthScore: agg.evaluated === 0 ? healthFromFindings(findings) : agg.healthScore,
    consentScore: consent.score,
    beacons: consent.beacons,
    pages,
    ruleStats: sortedRuleStats,
    vendorScores: agg.vendorScores,
    findings,
  };
}

function dayKey(isoOrDate: string | Date): string {
  const d = typeof isoOrDate === "string" ? new Date(isoOrDate) : isoOrDate;
  return d.toISOString().slice(0, 10);
}

function isTerminal(status: Run["status"]): boolean {
  return status === "succeeded" || status === "failed" || status === "canceled";
}

function sevenDays(runs: Run[]): TrendPoint[] {
  const now = new Date();
  const keys: string[] = [];
  const healthMap = new Map<string, number[]>();
  const consentMap = new Map<string, number[]>();
  const countMap = new Map<string, number>();

  for (let i = 6; i >= 0; i--) {
    const d = new Date(now);
    d.setUTCDate(now.getUTCDate() - i);
    const key = dayKey(d);
    keys.push(key);
    healthMap.set(key, []);
    consentMap.set(key, []);
    countMap.set(key, 0);
  }

  for (const r of runs) {
    if (!isTerminal(r.status)) continue;
    const at = r.finishedAt || r.createdAt || r.startedAt;
    if (!at) continue;
    const key = dayKey(at);
    if (!healthMap.has(key)) continue;
    healthMap.get(key)!.push(r.stats.healthScore ?? 0);
    consentMap.get(key)!.push(r.stats.consentScore ?? 0);
    countMap.set(key, (countMap.get(key) ?? 0) + 1);
  }

  const avg = (arr: number[]) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);

  return keys.map((date) => ({
    date,
    health: avg(healthMap.get(date) ?? []),
    consent: avg(consentMap.get(date) ?? []),
    runs: countMap.get(date) ?? 0,
  }));
}

function vendorSlices(results: ScanResult[]): VendorSlice[] {
  const counts: Record<string, number> = {};
  const seenHosts = new Set<string>();

  for (const sr of results) {
    for (const tag of sr.tags ?? []) {
      const v = detectTagVendor(tag);
      if (v) counts[v] = (counts[v] ?? 0) + 1;
    }
    for (const req of sr.requests ?? []) {
      const h = req.host || hostOfURL(req.url);
      const v = detectHost(h);
      if (!v || seenHosts.has(h)) continue;
      seenHosts.add(h);
      counts[v] = (counts[v] ?? 0) + 1;
    }
  }

  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  return Object.entries(counts)
    .map(([vendor, count]) => ({
      vendor,
      count,
      percent: total > 0 ? (count / total) * 100 : 0,
    }))
    .sort((a, b) => (a.count === b.count ? a.vendor.localeCompare(b.vendor) : b.count - a.count))
    .slice(0, 6);
}

function vendorForFinding(f: Finding): string {
  if (typeof f.evidence?.vendor === "string" && f.evidence.vendor) return f.evidence.vendor;
  if (Array.isArray(f.evidence?.samples)) {
    for (const s of f.evidence.samples) {
      if (s && typeof s === "object" && "source" in s && typeof s.source === "string") {
        const v = detectHost(hostOfURL(s.source));
        if (v) return v;
      }
    }
  }
  return f.pluginId === "rules" ? "Custom rule" : f.pluginId;
}

export function buildOverview(
  project: Project | undefined,
  runs: Run[],
  scansMap: Map<string, Scan>,
  projectRules: AuditRule[],
  latestResults: ScanResult[],
  latestFindings: Finding[],
): Overview {
  const now = new Date().toISOString();
  if (!project) {
    return {
      generatedAt: now,
      kpi: {
        pagesAudited: 0,
        pagesTarget: 0,
        healthScore: 0,
        beacons: 0,
        criticalFindings: 0,
        complianceScore: 0,
        findings: 0,
        consentLeaks: 0,
        pagesValidated: 0,
      },
      trend: sevenDays([]),
      vendors: [],
      violations: [],
      inFlight: 0,
    };
  }

  let inFlight = 0;
  for (const r of runs) {
    if (r.status === "running" || r.status === "queued") inFlight++;
  }
  const latestRun = runs[0];

  const latestByScan = new Map<string, Run>();
  for (const r of runs) {
    if (!latestByScan.has(r.scanId)) latestByScan.set(r.scanId, r);
  }

  let pagesAudited = 0;
  let pagesTarget = 0;
  for (const [scanId, r] of latestByScan.entries()) {
    pagesAudited += r.stats.pagesScanned;
    const scan = scansMap.get(scanId);
    if (scan) pagesTarget += scan.config.maxPages ?? 0;
  }

  let healthScore = latestRun?.stats.healthScore ?? 0;
  let beacons = latestRun?.stats.beacons ?? 0;
  let criticalFindings = latestRun?.stats.criticalFindings ?? 0;
  let complianceScore = latestRun?.stats.consentScore ?? 0;
  const findingsCount = latestRun?.stats.findings ?? 0;
  let pagesValidated = 0;

  if (latestRun) {
    const byPage = new Map<string, EvalResult[]>();
    for (const sr of latestResults) {
      byPage.set(sr.url, evaluateAllRules(projectRules, sr));
    }
    const summary = summarizeRuleResults(projectRules, byPage);
    pagesValidated = byPage.size;
    if (healthScore === 0 && summary.evaluated > 0) {
      healthScore = summary.healthScore;
    }
  }

  const violations: OverviewViolation[] = latestFindings.map((f) => ({
    id: f.id,
    runId: latestRun?.id ?? "",
    pageUrl: f.pageUrl,
    ruleId: f.ruleId,
    title: f.title,
    description: f.description,
    vendor: vendorForFinding(f),
    severity: f.severity,
    at: f.updatedAt || latestRun?.finishedAt || latestRun?.createdAt || now,
  }));

  if (criticalFindings === 0) {
    for (const f of latestFindings) {
      if (f.severity === "critical") criticalFindings++;
    }
  }

  const { summary: consent } = consentFromResults(latestResults);
  if (latestRun && beacons === 0) beacons = consent.beacons;
  if (latestRun && complianceScore === 0) complianceScore = consent.score;

  return {
    project,
    generatedAt: now,
    kpi: {
      pagesAudited,
      pagesTarget,
      healthScore,
      beacons,
      criticalFindings,
      complianceScore,
      findings: findingsCount,
      consentLeaks: consent.leaks,
      pagesValidated,
    },
    trend: sevenDays(runs),
    vendors: vendorSlices(latestResults),
    violations,
    latestRun,
    inFlight,
  };
}

export function buildAuditsList(runs: Run[], scansMap: Map<string, Scan>, limit = 100): AuditRow[] {
  const sliced = limit > 0 ? runs.slice(0, limit) : runs;
  return sliced.map((run) => {
    const scan = scansMap.get(run.scanId);
    let durationSec = 0;
    if (run.startedAt) {
      const startMs = Date.parse(run.startedAt);
      const endMs = run.finishedAt ? Date.parse(run.finishedAt) : Date.now();
      if (!Number.isNaN(startMs) && !Number.isNaN(endMs)) {
        durationSec = Math.max(0, Math.floor((endMs - startMs) / 1000));
      }
    }
    return {
      runId: run.id,
      scanId: run.scanId,
      projectId: run.projectId,
      scanName: scan?.name ?? "",
      startUrl: scan?.startUrls?.[0] ?? "",
      status: run.status,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      durationSec,
      stats: run.stats,
      error: run.error,
      createdAt: run.createdAt ?? run.startedAt ?? new Date().toISOString(),
    };
  });
}

export function csvEscape(val: unknown): string {
  const s = val === null || val === undefined ? "" : String(val);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function toCSV(header: string[], rows: unknown[][]): string {
  const lines = [header.map(csvEscape).join(",")];
  for (const row of rows) {
    lines.push(row.map(csvEscape).join(","));
  }
  return lines.join("\n") + "\n";
}

export function buildAuditsCSV(rows: AuditRow[]): string {
  const header = [
    "run_id",
    "scan",
    "start_url",
    "status",
    "started_at",
    "duration_sec",
    "pages_scanned",
    "pages_failed",
    "beacons",
    "findings",
    "critical",
    "health_score",
    "consent_score",
  ];
  const data = rows.map((r) => [
    r.runId,
    r.scanName,
    r.startUrl,
    r.status,
    r.startedAt ?? "",
    r.durationSec,
    r.stats.pagesScanned,
    r.stats.pagesFailed,
    r.stats.beacons ?? 0,
    r.stats.findings,
    r.stats.criticalFindings ?? 0,
    (r.stats.healthScore ?? 0).toFixed(1),
    (r.stats.consentScore ?? 0).toFixed(1),
  ]);
  return toCSV(header, data);
}

function escapeHTML(str: unknown): string {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function buildRunReportBytes(
  project: Project | undefined,
  run: Run,
  scan: Scan | undefined,
  validation: ValidationReport,
  results: ScanResult[],
  format: string,
): { body: string; contentType: string } {
  const generatedAt = new Date().toISOString();
  const latest = pickResult(results);
  const consent = latest ? buildConsentMatrix(latest, scan?.config?.consentSimulation) : undefined;
  const payload = { generatedAt, project, run, scan, validation, consent };

  if (!format || format === "json") {
    return { body: JSON.stringify(payload, null, 2), contentType: "application/json" };
  }
  if (format === "csv") {
    const header = ["page_url", "rule", "vendor", "severity", "status", "reason"];
    const rows: unknown[][] = [];
    for (const p of validation.pages) {
      for (const r of p.results) {
        rows.push([p.url, r.name, r.vendor, r.severity, r.status, r.reason ?? ""]);
      }
    }
    if (rows.length === 0) rows.push(["", "", "", "", "", "no validation results"]);
    return { body: toCSV(header, rows), contentType: "text/csv" };
  }
  if (format === "html") {
    let durationLabel = "";
    if (run.startedAt) {
      const end = run.finishedAt ? Date.parse(run.finishedAt) : Date.now();
      durationLabel = `${Math.max(0, Math.floor((end - Date.parse(run.startedAt)) / 1000))}s`;
    }
    const rulesRows = validation.pages
      .flatMap((p) =>
        p.results.map(
          (r) =>
            `<tr><td>${escapeHTML(p.url)}</td><td>${escapeHTML(r.name)}</td><td>${escapeHTML(r.vendor)}</td><td>${escapeHTML(
              r.severity,
            )}</td><td class="${r.status === "fail" ? "fail" : "pass"}">${escapeHTML(r.status)}</td><td>${escapeHTML(
              r.reason ?? "",
            )}</td></tr>`,
        ),
      )
      .join("");
    const consentHtml = consent
      ? `<h2>Consent matrix</h2><div class="muted">CMP: ${escapeHTML(consent.cmpVendor || "None")} &middot; pre-consent score ${consent.preConsentScore.toFixed(
          1,
        )}% &middot; ${consent.leaks} leaks</div><table><thead><tr><th>Category</th><th>Tracker</th><th>Vendor</th><th>Pre-consent</th><th>Post-consent</th><th>Status</th></tr></thead><tbody>${consent.entries
          .map(
            (e) =>
              `<tr><td>${escapeHTML(e.category)}</td><td>${escapeHTML(e.name)}</td><td>${escapeHTML(e.vendor)}</td><td>${
                e.preConsent ? "Yes" : "No"
              }</td><td>${e.postConsent ? "Yes" : "No"}</td><td class="${
                e.status === "leak" ? "fail" : e.status === "allowed" ? "pass" : ""
              }">${escapeHTML(e.status)}</td></tr>`,
          )
          .join("")}</tbody></table>`
      : "";

    const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Governance report</title>
<style>
body{font-family:Inter,Arial,sans-serif;color:#0f172a;margin:40px;line-height:1.45}
h1{font-size:26px;margin:0 0 4px}h2{font-size:17px;margin:28px 0 10px;border-bottom:1px solid #e2e8f0;padding-bottom:6px}
.muted{color:#64748b;font-size:12px}.kpis{display:flex;gap:12px;flex-wrap:wrap;margin-top:18px}
.kpi{border:1px solid #e2e8f0;border-radius:10px;padding:12px 16px;min-width:130px}
.kpi b{display:block;font-size:22px}.kpi span{font-size:11px;color:#64748b;text-transform:uppercase}
table{width:100%;border-collapse:collapse;font-size:12px}th,td{border-bottom:1px solid #e2e8f0;padding:7px 8px;text-align:left;vertical-align:top}
th{background:#f8fafc;text-transform:uppercase;font-size:10px;color:#64748b}.fail{color:#b91c1c;font-weight:600}.pass{color:#047857}
@media print{body{margin:18mm}.no-print{display:none}}
</style></head><body>
<h1>Tag Governance Audit Report</h1>
<div class="muted">${escapeHTML(project?.name ?? "")} &middot; ${escapeHTML(scan?.name ?? "")} &middot; generated ${escapeHTML(generatedAt)}</div>
<div class="kpis">
<div class="kpi"><b>${validation.healthScore.toFixed(1)}%</b><span>Health score</span></div>
<div class="kpi"><b>${run.stats.pagesScanned}</b><span>Pages scanned</span></div>
<div class="kpi"><b>${validation.beacons}</b><span>Beacons</span></div>
<div class="kpi"><b>${validation.findings.length}</b><span>Findings</span></div>
<div class="kpi"><b>${validation.consentScore.toFixed(1)}%</b><span>CMP compliance</span></div>
</div>
<h2>Rule results</h2><table><thead><tr><th>Page</th><th>Rule</th><th>Vendor</th><th>Severity</th><th>Status</th><th>Detail</th></tr></thead><tbody>${rulesRows}</tbody></table>
${consentHtml}
<h2>Run summary</h2><table><tbody>
<tr><th>Run ID</th><td>${escapeHTML(run.id)}</td></tr><tr><th>Status</th><td>${escapeHTML(run.status)}</td></tr>
<tr><th>Started</th><td>${escapeHTML(run.startedAt ?? "")}</td></tr><tr><th>Duration</th><td>${escapeHTML(durationLabel)}</td></tr>
<tr><th>Pages failed</th><td>${run.stats.pagesFailed}</td></tr><tr><th>Critical findings</th><td>${run.stats.criticalFindings ?? 0}</td></tr>
</tbody></table>
<p class="muted" style="margin-top:30px">Generated by Pageguard OpenTagValidator. Consent results are derived from the captured pre-consent snapshot.</p></body></html>`;
    return { body: html, contentType: "text/html" };
  }
  throw new Error(`unsupported report format "${format}"`);
}

const COOKIE_PURPOSES: Record<string, string> = {
  _ga: "analytics",
  _gid: "analytics",
  _gat: "analytics",
  _fbp: "advertising",
  _fbc: "advertising",
  _gcl_au: "advertising",
  ide: "advertising",
  nid: "advertising",
  test_cookie: "advertising",
  sessionid: "necessary",
  session: "necessary",
  csrftoken: "necessary",
  ph_phc: "analytics",
  ajs_anonymous_id: "analytics",
  intercom: "support",
  hubspotutk: "marketing",
};

function cookiePurpose(name: string): string {
  const lower = name.toLowerCase();
  if (COOKIE_PURPOSES[lower]) return COOKIE_PURPOSES[lower];
  if (lower.startsWith("_ga") || lower.startsWith("amp_") || lower.includes("analytics") || lower.includes("_hjid")) {
    return "analytics";
  }
  if (lower.startsWith("_fb") || lower.includes("ads") || lower.includes("campaign") || lower.includes("track")) {
    return "advertising";
  }
  if (lower.includes("csrf") || lower.includes("session") || lower.includes("auth") || lower.includes("token")) {
    return "necessary";
  }
  return "unknown";
}

function cookieVendor(c: Cookie): string {
  return (c.domain || "").trim().toLowerCase().replace(/^\./, "");
}

function requestVendor(r: NetworkRequest): string {
  const host = (r.host || hostOfURL(r.url)).split(":")[0].toLowerCase();
  return host.replace(/^www\./, "");
}

export function buildInventorySnapshot(projectId: string, run: Run | undefined, results: ScanResult[]): InventorySnapshot {
  const now = new Date().toISOString();
  if (!run) {
    return {
      projectId,
      pagesScanned: 0,
      tags: [],
      cookies: [],
      requests: [],
      generatedAt: now,
    };
  }

  const tagsMap = new Map<string, InventoryTag>();
  const cookiesMap = new Map<string, InventoryCookie>();
  const requestsMap = new Map<string, InventoryRequest>();
  const tagPages = new Map<string, Set<string>>();
  const cookiePages = new Map<string, Set<string>>();
  const requestPages = new Map<string, Set<string>>();

  for (const res of results) {
    const page = res.url || res.finalUrl;
    const seen = res.startedAt || res.finishedAt || run.createdAt || now;

    for (const tag of res.tags ?? []) {
      if (!tag.id) continue;
      const key = tag.id.toLowerCase();
      let item = tagsMap.get(key);
      if (!item) {
        item = { ...tag, purpose: tag.category, pages: 0, firstSeen: seen, lastSeen: seen };
        tagsMap.set(key, item);
        tagPages.set(key, new Set());
      }
      if (seen < item.firstSeen) item.firstSeen = seen;
      if (seen > item.lastSeen) item.lastSeen = seen;
      const set = tagPages.get(key)!;
      if (!set.has(page)) {
        set.add(page);
        item.pages++;
      }
    }

    for (const c of res.cookies ?? []) {
      if (!c.name) continue;
      const key = `${c.name}|${c.domain}`.toLowerCase();
      let item = cookiesMap.get(key);
      if (!item) {
        item = { ...c, vendor: cookieVendor(c), purpose: cookiePurpose(c.name), pages: 0 };
        cookiesMap.set(key, item);
        cookiePages.set(key, new Set());
      }
      const set = cookiePages.get(key)!;
      if (!set.has(page)) {
        set.add(page);
        item.pages++;
      }
    }

    for (const r of res.requests ?? []) {
      if (!r.url) continue;
      const key = `${r.method.toUpperCase()} ${r.url}`;
      let item = requestsMap.get(key);
      if (!item) {
        item = { ...r, vendor: requestVendor(r), count: 0, pages: 0 };
        requestsMap.set(key, item);
        requestPages.set(key, new Set());
      }
      item.count++;
      const set = requestPages.get(key)!;
      if (!set.has(page)) {
        set.add(page);
        item.pages++;
      }
    }
  }

  return {
    projectId,
    runId: run.id,
    scanId: run.scanId,
    pagesScanned: results.length,
    tags: [...tagsMap.values()].sort((a, b) => (a.pages !== b.pages ? b.pages - a.pages : a.name.localeCompare(b.name))),
    cookies: [...cookiesMap.values()].sort((a, b) => (a.pages !== b.pages ? b.pages - a.pages : a.name.localeCompare(b.name))),
    requests: [...requestsMap.values()].sort((a, b) => (a.pages !== b.pages ? b.pages - a.pages : a.url.localeCompare(b.url))),
    generatedAt: now,
  };
}
