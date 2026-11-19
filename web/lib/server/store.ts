import crypto from "node:crypto";
import type {
  AlertChannel,
  AlertChannelInput,
  AlertDelivery,
  AlertIncident,
  AlertRule,
  AlertRuleInput,
  AuditRule,
  AuditRuleInput,
  Cookie,
  DataLayerEntry,
  Finding,
  FindingStatus,
  IncidentStatus,
  Journey,
  JourneyCheckResult,
  JourneyInput,
  JourneyReport,
  JourneyRun,
  JourneyStepResult,
  NetworkRequest,
  Page,
  PrivacyBatch,
  PrivacyCheck,
  PrivacyEvaluation,
  PrivacyProfile,
  PrivacyProfileInput,
  PrivacyRegulationReport,
  PrivacyReport,
  Project,
  Report,
  ReportFormat,
  ReportInput,
  ReportSchedule,
  ReportScheduleInput,
  ReportScope,
  ReportTemplate,
  Run,
  Scan,
  ScanConfig,
  ScanResult,
  Schedule,
  ScheduleInput,
  Severity,
  Tag,
} from "../api";
import {
  buildAuditsCSV,
  buildAuditsList,
  buildBeaconsReport,
  buildConsentMatrix,
  buildInventorySnapshot,
  buildOverview,
  buildRunReportBytes,
  buildValidationReport,
  consentFromResults,
  pickResult,
  toCSV,
} from "./governance";
import {
  detectHost,
  detectTags,
  extractLinks,
  extractMetaDescription,
  extractTitle,
  hostOfURL,
  isEssentialCookie,
  isTrackerRequest,
} from "./martech";
import {
  evaluateAllRules,
  healthFromFindings,
  summarizeRuleResults,
  validateAndNormalizeRule,
  STARTER_RULES,
  type EvalResult,
} from "./rules";

export interface StoredReport extends Report {
  content: string;
}

export interface StoredAPIKey {
  id: string;
  projectId?: string;
  name: string;
  prefix: string;
  roles: string[];
  enabled: boolean;
  expiresAt?: string;
  lastUsedAt?: string;
  createdAt: string;
}

export interface RunSSEEvent {
  type: string;
  runId: string;
  payload: unknown;
  at: string;
}

type RunSubscriber = (ev: RunSSEEvent) => void;

const REPORT_TEMPLATES: ReportTemplate[] = [
  { id: "tpl-governance", name: "Governance audit", description: "Validation, consent and policy findings for a run.", formats: ["json", "csv", "html"] },
  { id: "tpl-consent", name: "Consent matrix", description: "Pre/post consent tracker behaviour per page.", formats: ["json", "csv", "html"] },
  { id: "tpl-inventory", name: "Tag and cookie inventory", description: "Aggregated tags, cookies and requests for the latest run.", formats: ["json", "csv", "html"] },
  { id: "tpl-journey", name: "Journey results", description: "Step-by-step journey outcomes and failures.", formats: ["json", "csv", "html"] },
  { id: "tpl-privacy", name: "Privacy regulations", description: "Per-regulation privacy scores and violations.", formats: ["json", "csv", "html"] },
];

const SEVERITY_ORDER: Record<Severity, number> = {
  info: 1,
  low: 2,
  medium: 3,
  high: 4,
  critical: 5,
};

function newId(prefix = "pg"): string {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
}

function slugify(name: string): string {
  return (
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "project"
  );
}

function validateHttpUrl(raw: string): string {
  const trimmed = (raw || "").trim();
  if (!trimmed) throw new Error("url is required");
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw new Error(`invalid url "${trimmed}"`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error("url must use http or https");
  }
  return u.toString();
}

function nextCronDate(from = new Date()): string {
  const next = new Date(from.getTime() + 60 * 60 * 1000);
  next.setUTCMinutes(0, 0, 0);
  return next.toISOString();
}

function daysAgoIso(days: number, hourUtc = 10): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - days);
  d.setUTCHours(hourUtc, 15, 0, 0);
  return d.toISOString();
}

interface PageguardState {
  projects: Map<string, Project>;
  scans: Map<string, Scan>;
  runs: Map<string, Run>;
  pagesByRun: Map<string, Page[]>;
  resultsByRun: Map<string, ScanResult[]>;
  findings: Map<string, Finding>;
  findingsByRun: Map<string, string[]>;
  rules: Map<string, AuditRule>;
  schedules: Map<string, Schedule>;
  alertRules: Map<string, AlertRule>;
  alertChannels: Map<string, AlertChannel>;
  alertIncidents: Map<string, AlertIncident>;
  alertDeliveriesByIncident: Map<string, AlertDelivery[]>;
  journeys: Map<string, Journey>;
  journeyRuns: Map<string, JourneyRun>;
  privacyProfiles: Map<string, PrivacyProfile>;
  privacyBatches: Map<string, PrivacyBatch>;
  privacyEvalsByBatch: Map<string, PrivacyEvaluation[]>;
  reports: Map<string, StoredReport>;
  reportSchedules: Map<string, ReportSchedule>;
  apiKeys: Map<string, StoredAPIKey>;
  inflightRuns: Set<string>;
  canceledRuns: Set<string>;
  subscribersByRun: Map<string, Set<RunSubscriber>>;
}

function createSeededState(): PageguardState {
  const state: PageguardState = {
    projects: new Map(),
    scans: new Map(),
    runs: new Map(),
    pagesByRun: new Map(),
    resultsByRun: new Map(),
    findings: new Map(),
    findingsByRun: new Map(),
    rules: new Map(),
    schedules: new Map(),
    alertRules: new Map(),
    alertChannels: new Map(),
    alertIncidents: new Map(),
    alertDeliveriesByIncident: new Map(),
    journeys: new Map(),
    journeyRuns: new Map(),
    privacyProfiles: new Map(),
    privacyBatches: new Map(),
    privacyEvalsByBatch: new Map(),
    reports: new Map(),
    reportSchedules: new Map(),
    apiKeys: new Map(),
    inflightRuns: new Set(),
    canceledRuns: new Set(),
    subscribersByRun: new Set() as unknown as Map<string, Set<RunSubscriber>>,
  };
  state.subscribersByRun = new Map();

  const projectId = "proj_acme_commerce";
  const project: Project = {
    id: projectId,
    name: "Acme Commerce",
    slug: "acme-commerce",
  };
  state.projects.set(projectId, project);

  const scanProdId = "scan_acme_prod";
  const scanCheckoutId = "scan_acme_checkout";
  const scanProd: Scan = {
    id: scanProdId,
    projectId,
    name: "Production Storefront Audit",
    startUrls: ["https://shop.acme.example/"],
    config: {
      maxDepth: 2,
      maxPages: 10,
      concurrency: 3,
      sameOriginOnly: true,
      respectRobotsTxt: true,
      renderMode: "auto",
      captureDataLayer: true,
      consentSimulation: "pre-consent",
      geolocations: ["us-east", "eu-west"],
    },
    enabled: true,
  };
  const scanCheckout: Scan = {
    id: scanCheckoutId,
    projectId,
    name: "Checkout & Payment Funnel",
    startUrls: ["https://shop.acme.example/checkout"],
    config: {
      maxDepth: 1,
      maxPages: 5,
      concurrency: 2,
      sameOriginOnly: true,
      respectRobotsTxt: true,
      renderMode: "browser",
      captureDataLayer: true,
      consentSimulation: "eu-gdpr",
    },
    enabled: true,
  };
  state.scans.set(scanProdId, scanProd);
  state.scans.set(scanCheckoutId, scanCheckout);

  // Seed rules (from STARTER_RULES)
  const nowIso = new Date().toISOString();
  const seededRuleIds: string[] = [];
  STARTER_RULES.forEach((input, idx) => {
    const id = `rule_starter_${idx + 1}`;
    seededRuleIds.push(id);
    state.rules.set(id, {
      id,
      projectId,
      name: input.name,
      vendor: input.vendor ?? "",
      enabled: true,
      urlPattern: input.urlPattern ?? "",
      target: input.target,
      parameter: input.parameter ?? "",
      event: input.event,
      operator: input.operator,
      expected: input.expected ?? "",
      severity: input.severity,
      description: input.description ?? "",
      createdAt: daysAgoIso(6, 9),
      updatedAt: daysAgoIso(6, 9),
    });
  });

  // Historical runs for 7-day trend
  const historyOffsets = [
    { id: "run_hist_5d", days: 5, health: 74, consent: 68, findings: 5, critical: 2, pages: 4 },
    { id: "run_hist_3d", days: 3, health: 79, consent: 74, findings: 4, critical: 1, pages: 4 },
    { id: "run_hist_1d", days: 1, health: 82, consent: 78, findings: 3, critical: 1, pages: 4 },
  ];
  for (const h of historyOffsets) {
    const started = daysAgoIso(h.days, 10);
    const finished = new Date(Date.parse(started) + 92_000).toISOString();
    state.runs.set(h.id, {
      id: h.id,
      scanId: scanProdId,
      projectId,
      status: "succeeded",
      startedAt: started,
      finishedAt: finished,
      createdAt: started,
      stats: {
        pagesDiscovered: h.pages,
        pagesScanned: h.pages,
        pagesFailed: 0,
        findings: h.findings,
        beacons: 18,
        criticalFindings: h.critical,
        healthScore: h.health,
        consentScore: h.consent,
        vendorScores: { OneTrust: 100, GA4: 100, Adobe: 50, Meta: 0 },
      },
    });
  }

  // Latest run (today) with complete ScanResults, Pages, and evaluated Findings
  const latestRunId = "run_latest_acme";
  const latestStarted = daysAgoIso(0, Math.max(0, new Date().getUTCHours() - 1));
  const latestFinished = new Date(Date.parse(latestStarted) + 48_000).toISOString();

  const seedPagesSpec: Array<{
    pageId: string;
    url: string;
    title: string;
    depth: number;
    durationMs: number;
    tags: Tag[];
    requests: NetworkRequest[];
    cookies: Cookie[];
    dataLayer: DataLayerEntry[];
  }> = [
    {
      pageId: "page_home",
      url: "https://shop.acme.example/",
      title: "Acme Commerce — Everyday Essentials",
      depth: 0,
      durationMs: 412,
      tags: [
        { id: "onetrust", vendor: "OneTrust", name: "OneTrust Consent", category: "consent", version: "2026.1", evidence: "https://cdn.cookielaw.org/scripttemplates/otSDKStub.js", confidence: 0.99 },
        { id: "google-tag-manager", vendor: "Google", name: "Google Tag Manager", category: "tag_manager", version: "v2", evidence: "https://www.googletagmanager.com/gtm.js?id=GTM-7KQ2X", confidence: 0.99 },
        { id: "google-analytics-4", vendor: "Google", name: "Google Analytics 4", category: "analytics", version: "gtag.js", evidence: "https://www.google-analytics.com/g/collect?v=2&tid=G-4XZ8Q1LMN2&cid=184729104.172968", confidence: 0.98 },
        { id: "adobe-analytics", vendor: "Adobe", name: "Adobe Analytics", category: "analytics", version: "2.24", evidence: "https://assets.adobedtm.com/launch-acme-prod.min.js", confidence: 0.95 },
        { id: "meta-pixel", vendor: "Meta", name: "Meta Pixel", category: "advertising", version: "2.9", evidence: "https://connect.facebook.net/en_US/fbevents.js", confidence: 0.96 },
      ],
      requests: [
        { method: "GET", url: "https://cdn.cookielaw.org/scripttemplates/otSDKStub.js", host: "cdn.cookielaw.org", status: 200, resourceType: "script", durationMs: 38, sizeBytes: 18420, thirdParty: true },
        { method: "GET", url: "https://www.googletagmanager.com/gtm.js?id=GTM-7KQ2X", host: "www.googletagmanager.com", status: 200, resourceType: "script", durationMs: 52, sizeBytes: 42900, thirdParty: true },
        { method: "POST", url: "https://www.google-analytics.com/g/collect?v=2&tid=G-4XZ8Q1LMN2&cid=184729104.172968&en=page_view", host: "www.google-analytics.com", status: 204, resourceType: "ping", durationMs: 24, sizeBytes: 0, thirdParty: true },
        { method: "GET", url: "https://assets.adobedtm.com/launch-acme-prod.min.js", host: "assets.adobedtm.com", status: 200, resourceType: "script", durationMs: 64, sizeBytes: 31200, thirdParty: true },
        { method: "GET", url: "https://www.facebook.com/tr?id=612904551&ev=PageView&noscript=1", host: "www.facebook.com", status: 200, resourceType: "image", durationMs: 41, sizeBytes: 43, thirdParty: true },
      ],
      cookies: [
        { name: "OptanonConsent", domain: "shop.acme.example", path: "/", secure: true, httpOnly: false, sameSite: "Lax", session: false, firstParty: true },
        { name: "_ga", domain: ".acme.example", path: "/", secure: true, httpOnly: false, sameSite: "Lax", session: false, firstParty: true },
        { name: "_fbp", domain: ".facebook.com", path: "/", secure: true, httpOnly: false, sameSite: "None", session: false, firstParty: false },
      ],
      dataLayer: [
        { name: "page_view", value: { event: "page_view", page_type: "home", currency: "USD" } },
      ],
    },
    {
      pageId: "page_catalog",
      url: "https://shop.acme.example/products",
      title: "Catalog — Acme Commerce",
      depth: 1,
      durationMs: 368,
      tags: [
        { id: "onetrust", vendor: "OneTrust", name: "OneTrust Consent", category: "consent", version: "2026.1", evidence: "https://cdn.cookielaw.org/scripttemplates/otSDKStub.js", confidence: 0.99 },
        { id: "google-tag-manager", vendor: "Google", name: "Google Tag Manager", category: "tag_manager", version: "v2", evidence: "https://www.googletagmanager.com/gtm.js?id=GTM-7KQ2X", confidence: 0.99 },
        { id: "google-analytics-4", vendor: "Google", name: "Google Analytics 4", category: "analytics", version: "gtag.js", evidence: "https://www.google-analytics.com/g/collect?v=2&tid=G-4XZ8Q1LMN2&cid=184729104.172968", confidence: 0.98 },
        { id: "adobe-analytics", vendor: "Adobe", name: "Adobe Analytics", category: "analytics", version: "2.24", evidence: "https://assets.adobedtm.com/launch-acme-prod.min.js", confidence: 0.95 },
        { id: "hotjar", vendor: "Hotjar", name: "Hotjar", category: "analytics", version: "hjid", evidence: "https://static.hotjar.com/c/hotjar-3412907.js", confidence: 0.91 },
      ],
      requests: [
        { method: "GET", url: "https://cdn.cookielaw.org/scripttemplates/otSDKStub.js", host: "cdn.cookielaw.org", status: 200, resourceType: "script", durationMs: 31, sizeBytes: 18420, thirdParty: true },
        { method: "GET", url: "https://www.googletagmanager.com/gtm.js?id=GTM-7KQ2X", host: "www.googletagmanager.com", status: 200, resourceType: "script", durationMs: 44, sizeBytes: 42900, thirdParty: true },
        { method: "POST", url: "https://www.google-analytics.com/g/collect?v=2&tid=G-4XZ8Q1LMN2&cid=184729104.172968&en=view_item_list", host: "www.google-analytics.com", status: 204, resourceType: "ping", durationMs: 22, sizeBytes: 0, thirdParty: true },
        { method: "GET", url: "https://static.hotjar.com/c/hotjar-3412907.js", host: "static.hotjar.com", status: 200, resourceType: "script", durationMs: 55, sizeBytes: 24100, thirdParty: true },
      ],
      cookies: [
        { name: "OptanonConsent", domain: "shop.acme.example", path: "/", secure: true, httpOnly: false, sameSite: "Lax", session: false, firstParty: true },
        { name: "_ga", domain: ".acme.example", path: "/", secure: true, httpOnly: false, sameSite: "Lax", session: false, firstParty: true },
        { name: "_hjid", domain: ".hotjar.com", path: "/", secure: true, httpOnly: false, sameSite: "None", session: false, firstParty: false },
      ],
      dataLayer: [
        { name: "view_item_list", value: { event: "view_item_list", item_list_name: "Featured" } },
      ],
    },
    {
      pageId: "page_checkout",
      url: "https://shop.acme.example/checkout",
      title: "Checkout — Acme Commerce",
      depth: 1,
      durationMs: 495,
      tags: [
        { id: "onetrust", vendor: "OneTrust", name: "OneTrust Consent", category: "consent", version: "2026.1", evidence: "https://cdn.cookielaw.org/scripttemplates/otSDKStub.js", confidence: 0.99 },
        { id: "google-tag-manager", vendor: "Google", name: "Google Tag Manager", category: "tag_manager", version: "v2", evidence: "https://www.googletagmanager.com/gtm.js?id=GTM-7KQ2X", confidence: 0.99 },
        { id: "google-analytics-4", vendor: "Google", name: "Google Analytics 4", category: "analytics", version: "gtag.js", evidence: "https://www.google-analytics.com/g/collect?v=2&tid=G-4XZ8Q1LMN2&cid=184729104.172968", confidence: 0.98 },
        { id: "meta-pixel", vendor: "Meta", name: "Meta Pixel", category: "advertising", version: "2.9", evidence: "https://connect.facebook.net/en_US/fbevents.js", confidence: 0.96 },
      ],
      requests: [
        { method: "GET", url: "https://cdn.cookielaw.org/scripttemplates/otSDKStub.js", host: "cdn.cookielaw.org", status: 200, resourceType: "script", durationMs: 36, sizeBytes: 18420, thirdParty: true },
        { method: "POST", url: "https://www.google-analytics.com/g/collect?v=2&tid=G-4XZ8Q1LMN2&cid=184729104.172968&en=purchase", host: "www.google-analytics.com", status: 204, resourceType: "ping", durationMs: 28, sizeBytes: 0, thirdParty: true },
        { method: "GET", url: "https://www.facebook.com/tr?id=612904551&ev=InitiateCheckout&noscript=1", host: "www.facebook.com", status: 200, resourceType: "image", durationMs: 45, sizeBytes: 43, thirdParty: true },
      ],
      cookies: [
        { name: "OptanonConsent", domain: "shop.acme.example", path: "/", secure: true, httpOnly: false, sameSite: "Lax", session: false, firstParty: true },
        { name: "session_id", domain: "shop.acme.example", path: "/", secure: true, httpOnly: true, sameSite: "Strict", session: true, firstParty: true },
        { name: "_fbp", domain: ".facebook.com", path: "/", secure: true, httpOnly: false, sameSite: "None", session: false, firstParty: false },
      ],
      dataLayer: [
        { name: "purchase", value: { event: "purchase", ecommerce: { transaction_id: "ORD-90412", value: 149.0, currency: "USD" } } },
      ],
    },
    {
      pageId: "page_thankyou",
      url: "https://shop.acme.example/order-confirmation",
      title: "Order Confirmation — Acme Commerce",
      depth: 2,
      durationMs: 380,
      tags: [
        { id: "onetrust", vendor: "OneTrust", name: "OneTrust Consent", category: "consent", version: "2026.1", evidence: "https://cdn.cookielaw.org/scripttemplates/otSDKStub.js", confidence: 0.99 },
        { id: "google-analytics-4", vendor: "Google", name: "Google Analytics 4", category: "analytics", version: "gtag.js", evidence: "https://www.google-analytics.com/g/collect?v=2&tid=G-4XZ8Q1LMN2&cid=184729104.172968", confidence: 0.98 },
        { id: "adobe-analytics", vendor: "Adobe", name: "Adobe Analytics", category: "analytics", version: "2.24", evidence: "https://assets.adobedtm.com/launch-acme-prod.min.js", confidence: 0.95 },
      ],
      requests: [
        { method: "GET", url: "https://cdn.cookielaw.org/scripttemplates/otSDKStub.js", host: "cdn.cookielaw.org", status: 200, resourceType: "script", durationMs: 33, sizeBytes: 18420, thirdParty: true },
        { method: "POST", url: "https://www.google-analytics.com/g/collect?v=2&tid=G-4XZ8Q1LMN2&cid=184729104.172968&en=purchase", host: "www.google-analytics.com", status: 204, resourceType: "ping", durationMs: 26, sizeBytes: 0, thirdParty: true },
        { method: "POST", url: "https://smetrics.acme.omtrdc.net/b/ss/acmeprod/1/JS-2.24.0/s99123?pageName=order-confirmation", host: "smetrics.acme.omtrdc.net", status: 200, resourceType: "xhr", durationMs: 49, sizeBytes: 128, thirdParty: true },
      ],
      cookies: [
        { name: "OptanonConsent", domain: "shop.acme.example", path: "/", secure: true, httpOnly: false, sameSite: "Lax", session: false, firstParty: true },
        { name: "_ga", domain: ".acme.example", path: "/", secure: true, httpOnly: false, sameSite: "Lax", session: false, firstParty: true },
      ],
      dataLayer: [
        { name: "purchase", value: { event: "purchase", ecommerce: { transaction_id: "ORD-90412", value: 149.0 } } },
      ],
    },
  ];

  const allRules = [...state.rules.values()];
  const seededPages: Page[] = [];
  const seededResults: ScanResult[] = [];
  const byPage = new Map<string, EvalResult[]>();
  const seededFindingIds: string[] = [];

  for (const spec of seedPagesSpec) {
    seededPages.push({
      id: spec.pageId,
      url: spec.url,
      finalUrl: spec.url,
      status: 200,
      statusCode: 200,
      depth: spec.depth,
      rendered: true,
      title: spec.title,
      scannedAt: latestFinished,
    });
    const sr: ScanResult = {
      schemaVersion: "1.0",
      runId: latestRunId,
      scanId: scanProdId,
      pageId: spec.pageId,
      url: spec.url,
      finalUrl: spec.url,
      depth: spec.depth,
      attempt: 1,
      resumed: false,
      statusCode: 200,
      contentType: "text/html; charset=utf-8",
      title: spec.title,
      rendered: true,
      renderMode: "browser",
      geolocation: "eu-west",
      startedAt: latestStarted,
      finishedAt: latestFinished,
      durationMs: spec.durationMs,
      domTruncated: false,
      domBytes: 64280,
      requests: spec.requests,
      cookies: spec.cookies,
      console: [{ level: "info", text: "[OneTrust] Stub initialized in pre-consent state" }],
      dataLayer: spec.dataLayer,
      tags: spec.tags,
      links: [
        "https://shop.acme.example/",
        "https://shop.acme.example/products",
        "https://shop.acme.example/checkout",
        "https://shop.acme.example/order-confirmation",
      ],
      metaDescription: "Acme Commerce digital flagship",
    };
    seededResults.push(sr);
    const evals = evaluateAllRules(allRules, sr);
    byPage.set(sr.url, evals);
    for (const ev of evals) {
      if (ev.status === "fail") {
        const fid = newId("fnd");
        const finding: Finding = {
          id: fid,
          ruleId: ev.rule.id,
          pluginId: "rules",
          severity: ev.rule.severity,
          title: ev.rule.name,
          description: ev.reason ?? ev.rule.description,
          pageUrl: sr.url,
          evidence: ev.evidence,
          status: "open",
          updatedAt: latestFinished,
        };
        state.findings.set(fid, finding);
        seededFindingIds.push(fid);
      }
    }
  }

  const agg = summarizeRuleResults(allRules, byPage);
  const { summary: consent } = consentFromResults(seededResults);
  const critCount = seededFindingIds.filter((id) => state.findings.get(id)?.severity === "critical").length;

  state.runs.set(latestRunId, {
    id: latestRunId,
    scanId: scanProdId,
    projectId,
    status: "succeeded",
    startedAt: latestStarted,
    finishedAt: latestFinished,
    createdAt: latestStarted,
    stats: {
      pagesDiscovered: seededPages.length,
      pagesScanned: seededPages.length,
      pagesFailed: 0,
      findings: seededFindingIds.length,
      beacons: consent.beacons,
      criticalFindings: critCount,
      healthScore: agg.healthScore,
      consentScore: consent.score,
      vendorScores: agg.vendorScores,
    },
  });
  state.pagesByRun.set(latestRunId, seededPages);
  state.resultsByRun.set(latestRunId, seededResults);
  state.findingsByRun.set(latestRunId, seededFindingIds);

  // Seed Schedules
  const sched1: Schedule = {
    id: "sched_daily_prod",
    projectId,
    scanId: scanProdId,
    name: "Daily Pre-Consent Storefront Crawl",
    url: "https://shop.acme.example/",
    cron: "0 6 * * *",
    timezone: "UTC",
    enabled: true,
    maxPages: 10,
    maxDepth: 2,
    consent: "pre-consent",
    owner: "Analytics Platform",
    lastRunId: latestRunId,
    lastStatus: "succeeded",
    lastRunAt: latestFinished,
    nextRunAt: nextCronDate(),
    createdAt: daysAgoIso(5, 8),
    updatedAt: latestFinished,
  };
  const sched2: Schedule = {
    id: "sched_checkout_hourly",
    projectId,
    scanId: scanCheckoutId,
    name: "Hourly Checkout Telemetry Check",
    url: "https://shop.acme.example/checkout",
    cron: "0 * * * *",
    timezone: "UTC",
    enabled: true,
    maxPages: 5,
    maxDepth: 1,
    consent: "eu-gdpr",
    owner: "Growth Engineering",
    nextRunAt: nextCronDate(),
    createdAt: daysAgoIso(4, 12),
    updatedAt: daysAgoIso(4, 12),
  };
  state.schedules.set(sched1.id, sched1);
  state.schedules.set(sched2.id, sched2);

  // Seed Alert Channels, Rules, Incidents & Deliveries
  const chSlack: AlertChannel = {
    id: "chan_slack_tagops",
    projectId,
    name: "#martech-governance",
    kind: "slack",
    target: "https://hooks.slack.com/services/T00/B00/tagops",
    connected: true,
    lastDeliveryAt: latestFinished,
    createdAt: daysAgoIso(5),
    updatedAt: latestFinished,
  };
  const chEmail: AlertChannel = {
    id: "chan_email_privacy",
    projectId,
    name: "Privacy & Legal Duty",
    kind: "email",
    target: "privacy-oncall@acme.example",
    connected: true,
    createdAt: daysAgoIso(5),
    updatedAt: daysAgoIso(5),
  };
  state.alertChannels.set(chSlack.id, chSlack);
  state.alertChannels.set(chEmail.id, chEmail);

  const aRule1: AlertRule = {
    id: "arule_critical_leak",
    projectId,
    name: "Critical pre-consent pixel firing",
    enabled: true,
    severity: "critical",
    condition: { minSeverity: "critical" },
    conditionText: "Trigger when any critical governance or consent leak rule fails",
    channels: [chSlack.name, chEmail.name],
    channelIds: [chSlack.id, chEmail.id],
    lastTriggeredAt: latestFinished,
    triggerCount: 2,
    createdAt: daysAgoIso(5),
    updatedAt: latestFinished,
  };
  const aRule2: AlertRule = {
    id: "arule_run_fail",
    projectId,
    name: "Audit run failure",
    enabled: true,
    severity: "high",
    condition: { onRunFailure: true },
    conditionText: "Trigger when a scheduled or manual crawl exits with failed status",
    channels: [chSlack.name],
    channelIds: [chSlack.id],
    triggerCount: 0,
    createdAt: daysAgoIso(5),
    updatedAt: daysAgoIso(5),
  };
  state.alertRules.set(aRule1.id, aRule1);
  state.alertRules.set(aRule2.id, aRule2);

  const inc1: AlertIncident = {
    id: "inc_meta_preconsent",
    projectId,
    ruleId: aRule1.id,
    runId: latestRunId,
    severity: "critical",
    title: "Block unconsented Meta pixel fired on 2 pages",
    message: "Meta Pixel (`ev=PageView`, `ev=InitiateCheckout`) fired prior to OneTrust consent acceptance.",
    ruleName: aRule1.name,
    channel: chSlack.name,
    status: "open",
    createdAt: latestFinished,
    updatedAt: latestFinished,
  };
  state.alertIncidents.set(inc1.id, inc1);
  state.alertDeliveriesByIncident.set(inc1.id, [
    {
      id: "del_1",
      incidentId: inc1.id,
      channelId: chSlack.id,
      status: "delivered",
      attempt: 1,
      attemptedAt: latestFinished,
      deliveredAt: latestFinished,
    },
  ]);

  // Seed Journeys & JourneyRuns
  const jCheckout: Journey = {
    id: "jrn_checkout_flow",
    projectId,
    name: "Guest Checkout Funnel",
    description: "Validates product selection, cart addition, and GA4 purchase beacon parameters.",
    owner: "Growth Engineering",
    baseUrl: "https://shop.acme.example",
    enabled: true,
    steps: [
      { order: 1, action: "navigate", value: "/", expect: { status: 200, tags: ["google-analytics-4", "onetrust"] } },
      { order: 2, action: "navigate", value: "/products", expect: { status: 200, tags: ["google-analytics-4"] } },
      { order: 3, action: "navigate", value: "/checkout", expect: { status: 200, events: ["purchase"], cookies: ["OptanonConsent"] } },
    ],
    createdAt: daysAgoIso(4),
    updatedAt: daysAgoIso(1),
  };
  state.journeys.set(jCheckout.id, jCheckout);

  const jRun1: JourneyRun = {
    id: "jrun_seed_1",
    journeyId: jCheckout.id,
    projectId,
    status: "passed",
    stepsPassed: 3,
    stepsTotal: 3,
    durationMs: 1480,
    startedAt: daysAgoIso(0, Math.max(0, new Date().getUTCHours() - 2)),
    finishedAt: daysAgoIso(0, Math.max(0, new Date().getUTCHours() - 2)),
    createdAt: daysAgoIso(0, Math.max(0, new Date().getUTCHours() - 2)),
    report: {
      schemaVersion: "1.0",
      journey: jCheckout.name,
      engine: "http-verifier",
      startedAt: daysAgoIso(0, Math.max(0, new Date().getUTCHours() - 2)),
      finishedAt: daysAgoIso(0, Math.max(0, new Date().getUTCHours() - 2)),
      durationMs: 1480,
      passed: true,
      summary: { steps: 3, passed: 3, failed: 0 },
      steps: [
        {
          index: 0,
          action: "navigate",
          description: "Navigate to /",
          status: "pass",
          durationMs: 420,
          checks: [
            { name: "status == 200", status: "pass", expected: 200, actual: 200 },
            { name: "tags include google-analytics-4, onetrust", status: "pass" },
          ],
          diff: { newTags: seedPagesSpec[0].tags, newRequests: seedPagesSpec[0].requests },
        },
        {
          index: 1,
          action: "navigate",
          description: "Navigate to /products",
          status: "pass",
          durationMs: 510,
          checks: [{ name: "status == 200", status: "pass", expected: 200, actual: 200 }],
          diff: { newEvents: ["view_item_list"] },
        },
        {
          index: 2,
          action: "navigate",
          description: "Navigate to /checkout",
          status: "pass",
          durationMs: 550,
          checks: [
            { name: "events include purchase", status: "pass" },
            { name: "cookies include OptanonConsent", status: "pass" },
          ],
          diff: { newEvents: ["purchase"] },
        },
      ],
    },
  };
  state.journeyRuns.set(jRun1.id, jRun1);

  // Seed Privacy Profiles, Batches & Evaluations
  const profEu: PrivacyProfile = {
    id: "pprof_eu",
    projectId,
    name: "EU Storefront",
    region: "EU",
    regulationIds: ["gdpr", "eprivacy"],
    active: true,
    createdAt: daysAgoIso(5),
    updatedAt: daysAgoIso(5),
  };
  const profUs: PrivacyProfile = {
    id: "pprof_us",
    projectId,
    name: "US Operations",
    region: "US",
    regulationIds: ["ccpa"],
    active: true,
    createdAt: daysAgoIso(5),
    updatedAt: daysAgoIso(5),
  };
  const profBr: PrivacyProfile = {
    id: "pprof_br",
    projectId,
    name: "Brazil",
    region: "BR",
    regulationIds: ["lgpd"],
    active: true,
    createdAt: daysAgoIso(5),
    updatedAt: daysAgoIso(5),
  };
  state.privacyProfiles.set(profEu.id, profEu);
  state.privacyProfiles.set(profUs.id, profUs);
  state.privacyProfiles.set(profBr.id, profBr);

  const pBatchId = "pbatch_seed_eu";
  const pBatch: PrivacyBatch = {
    id: pBatchId,
    projectId,
    profileId: profEu.id,
    startUrl: "https://shop.acme.example/",
    status: "succeeded",
    totalPages: 1,
    completedPages: 1,
    failedPages: 0,
    concurrency: 1,
    createdAt: latestFinished,
    startedAt: latestFinished,
    finishedAt: latestFinished,
  };
  state.privacyBatches.set(pBatchId, pBatch);
  const pEval: PrivacyEvaluation = {
    id: "peval_seed_eu_1",
    batchId: pBatchId,
    projectId,
    profileId: profEu.id,
    url: "https://shop.acme.example/",
    status: "succeeded",
    createdAt: latestFinished,
    startedAt: latestFinished,
    finishedAt: latestFinished,
    report: {
      schemaVersion: "1.0",
      policyName: profEu.name,
      url: "https://shop.acme.example/",
      generatedAt: latestFinished,
      score: 72,
      passed: false,
      summary: { regulations: 2, passed: 0, failed: 2, violations: 2, flags: 1 },
      states: [
        { state: "pre-consent", blocked: false, cookiesSet: ["OptanonConsent", "_ga", "_fbp"], thirdPartyHosts: ["www.facebook.com", "www.google-analytics.com"] },
        { state: "reject-all", blocked: false, cookiesSet: ["OptanonConsent", "_fbp"], thirdPartyHosts: ["www.facebook.com"] },
        { state: "accept-all", blocked: false, cookiesSet: ["OptanonConsent", "_ga", "_fbp"], thirdPartyHosts: ["www.facebook.com", "www.google-analytics.com", "assets.adobedtm.com"] },
      ],
      regulations: [
        {
          regulation: "gdpr",
          score: 75,
          passed: false,
          checks: [
            { id: "gdpr.cmp_banner", status: "pass", severity: "critical", message: "OneTrust CMP detected before trackers" },
            { id: "gdpr.pre_consent_marketing", status: "fail", severity: "critical", message: "Meta pixel fired before explicit consent", evidence: { cookie: "_fbp", host: "www.facebook.com" } },
          ],
        },
        {
          regulation: "eprivacy",
          score: 69,
          passed: false,
          checks: [
            { id: "eprivacy.non_essential_cookie", status: "fail", severity: "high", message: "Third-party marketing cookie _fbp written before opt-in" },
            { id: "eprivacy.reject_honored", status: "pass", severity: "medium", message: "OptanonConsent reflects choice state" },
          ],
        },
      ],
      flags: [
        { id: "flag_meta_preconsent", regulation: "gdpr", severity: "critical", title: "Pre-consent Meta advertising beacon", description: "Update GTM trigger exception on GTM-7KQ2X to wait for OneTrust C0004." },
      ],
    },
  };
  state.privacyEvalsByBatch.set(pBatchId, [pEval]);

  // Seed Report & ReportSchedule
  const seedValidation = buildValidationReport(
    state.runs.get(latestRunId)!,
    scanProd,
    allRules,
    seededResults,
    seededFindingIds.map((id) => state.findings.get(id)!),
  );
  const seedReportRendered = buildRunReportBytes(
    project,
    state.runs.get(latestRunId)!,
    scanProd,
    seedValidation,
    seededResults,
    "html",
  );
  const rep1: StoredReport = {
    id: "rep_weekly_gov",
    projectId,
    templateId: "tpl-governance",
    name: "Weekly Tag Governance Audit",
    scope: { type: "project", id: projectId, label: project.name },
    format: "html",
    status: "ready",
    owner: "Platform Analytics",
    contentType: seedReportRendered.contentType,
    content: seedReportRendered.body,
    sizeBytes: Buffer.byteLength(seedReportRendered.body, "utf8"),
    createdAt: latestFinished,
    updatedAt: latestFinished,
  };
  state.reports.set(rep1.id, rep1);

  const rSched1: ReportSchedule = {
    id: "rsched_monday_exec",
    projectId,
    templateId: "tpl-governance",
    name: "Monday Executive Governance Digest",
    cadence: "weekly",
    cron: "0 8 * * 1",
    timezone: "UTC",
    recipients: ["martech-leads@acme.example", "privacy-office@acme.example"],
    scope: { type: "project", id: projectId, label: project.name },
    format: "html",
    enabled: true,
    lastRunAt: latestFinished,
    nextRunAt: nextCronDate(),
    createdAt: daysAgoIso(5),
    updatedAt: latestFinished,
  };
  state.reportSchedules.set(rSched1.id, rSched1);

  return state;
}

const g = globalThis as unknown as { __pageguardStore?: PageguardState };

function getState(): PageguardState {
  if (!g.__pageguardStore) {
    g.__pageguardStore = createSeededState();
  }
  return g.__pageguardStore;
}

function resolveProject(projectId?: string | null): Project | undefined {
  const s = getState();
  if (projectId) return s.projects.get(projectId);
  return s.projects.values().next().value;
}

function projectRuns(projectId: string): { runs: Run[]; scansMap: Map<string, Scan> } {
  const s = getState();
  const scansMap = new Map<string, Scan>();
  for (const scan of s.scans.values()) {
    if (scan.projectId === projectId) scansMap.set(scan.id, scan);
  }
  const runs = [...s.runs.values()]
    .filter((r) => r.projectId === projectId)
    .sort((a, b) => Date.parse(b.createdAt ?? b.startedAt ?? "") - Date.parse(a.createdAt ?? a.startedAt ?? ""));
  return { runs, scansMap };
}

function projectRules(projectId: string): AuditRule[] {
  const s = getState();
  return [...s.rules.values()]
    .filter((r) => r.projectId === projectId)
    .sort((a, b) => a.name.localeCompare(b.name));
}

function emitSSE(runId: string, type: string, payload: unknown): void {
  const s = getState();
  const subs = s.subscribersByRun.get(runId);
  if (!subs || subs.size === 0) return;
  const ev: RunSSEEvent = { type, runId, payload, at: new Date().toISOString() };
  for (const cb of subs) {
    try {
      cb(ev);
    } catch {
      /* ignore subscriber errors */
    }
  }
}

export function subscribeRunEvents(runId: string, cb: RunSubscriber): () => void {
  const s = getState();
  let set = s.subscribersByRun.get(runId);
  if (!set) {
    set = new Set();
    s.subscribersByRun.set(runId, set);
  }
  set.add(cb);
  return () => {
    set?.delete(cb);
    if (set && set.size === 0) s.subscribersByRun.delete(runId);
  };
}

function parseSetCookieHeaders(headers: Headers, pageHost: string): Cookie[] {
  const cookies: Cookie[] = [];
  const rawList: string[] = [];
  if (typeof (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie === "function") {
    rawList.push(...(headers as unknown as { getSetCookie: () => string[] }).getSetCookie());
  } else {
    const single = headers.get("set-cookie");
    if (single) rawList.push(single);
  }
  for (const raw of rawList) {
    const parts = raw.split(";").map((p) => p.trim());
    const [nv] = parts;
    if (!nv || !nv.includes("=")) continue;
    const eq = nv.indexOf("=");
    const name = nv.slice(0, eq).trim();
    if (!name) continue;
    let domain = pageHost;
    let path = "/";
    let secure = false;
    let httpOnly = false;
    let sameSite = "Lax";
    let session = true;
    for (const attr of parts.slice(1)) {
      const low = attr.toLowerCase();
      if (low.startsWith("domain=")) domain = attr.slice(7).trim();
      else if (low.startsWith("path=")) path = attr.slice(5).trim();
      else if (low === "secure") secure = true;
      else if (low === "httponly") httpOnly = true;
      else if (low.startsWith("samesite=")) sameSite = attr.slice(9).trim();
      else if (low.startsWith("max-age=") || low.startsWith("expires=")) session = false;
    }
    const cleanDomain = domain.replace(/^\./, "").toLowerCase();
    const firstParty = cleanDomain === pageHost || pageHost.endsWith(`.${cleanDomain}`);
    cookies.push({ name, domain, path, secure, httpOnly, sameSite, session, firstParty });
  }
  return cookies;
}

function extractInlineDataLayer(html: string): DataLayerEntry[] {
  const entries: DataLayerEntry[] = [];
  const re = /dataLayer\.push\(\s*(\{[\s\S]{1,400}?\})\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null && entries.length < 10) {
    const snippet = m[1];
    const evMatch = /['"]?event['"]?\s*:\s*['"]([^'"]+)['"]/.exec(snippet);
    const evName = evMatch ? evMatch[1] : "datalayer_push";
    entries.push({ name: evName, value: { event: evName, raw: snippet } });
  }
  return entries;
}

async function crawlSinglePage(
  targetUrl: string,
  scan: Scan,
  runId: string,
  depth: number,
  userAgent: string,
): Promise<{ page: Page; result: ScanResult; discoveredLinks: string[] }> {
  const pageId = newId("pg");
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);

  let statusCode = 0;
  let finalUrl = targetUrl;
  let contentType = "";
  let html = "";
  let title = "";
  let metaDescription = "";
  let errorMsg: string | undefined;
  const requests: NetworkRequest[] = [];
  let cookies: Cookie[] = [];
  let discoveredLinks: string[] = [];

  try {
    const res = await fetch(targetUrl, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent": userAgent || "Pageguard-OpenTagValidator/1.0 (+https://pageguard.local)",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
    });
    statusCode = res.status;
    finalUrl = res.url || targetUrl;
    contentType = res.headers.get("content-type") ?? "";
    const pageHost = hostOfURL(finalUrl);
    cookies = parseSetCookieHeaders(res.headers, pageHost);

    const text = await res.text();
    html = text.slice(0, 512_000);
    const durationMs = Math.max(1, Date.now() - t0);

    requests.push({
      method: "GET",
      url: finalUrl,
      host: pageHost,
      status: statusCode,
      resourceType: "document",
      durationMs,
      sizeBytes: Buffer.byteLength(html, "utf8"),
      thirdParty: false,
    });

    if (contentType.includes("html") || html.includes("<html") || html.includes("<script") || html.includes("<head")) {
      title = extractTitle(html);
      metaDescription = extractMetaDescription(html);
      const links = extractLinks(finalUrl, html);
      const docOrigin = (() => {
        try {
          return new URL(finalUrl).origin;
        } catch {
          return "";
        }
      })();

      for (const sUrl of links.scripts.slice(0, 40)) {
        const h = hostOfURL(sUrl);
        requests.push({
          method: "GET",
          url: sUrl,
          host: h,
          status: 200,
          resourceType: "script",
          durationMs: 25,
          sizeBytes: 0,
          thirdParty: h !== pageHost,
        });
      }
      for (const imgUrl of links.images.slice(0, 30)) {
        const h = hostOfURL(imgUrl);
        if (h !== pageHost || isTrackerRequest({ method: "GET", url: imgUrl, host: h, status: 200, resourceType: "image", durationMs: 0, sizeBytes: 0, thirdParty: h !== pageHost })) {
          requests.push({
            method: "GET",
            url: imgUrl,
            host: h,
            status: 200,
            resourceType: "image",
            durationMs: 18,
            sizeBytes: 0,
            thirdParty: h !== pageHost,
          });
        }
      }
      for (const ifUrl of links.iframes.slice(0, 15)) {
        const h = hostOfURL(ifUrl);
        requests.push({
          method: "GET",
          url: ifUrl,
          host: h,
          status: 200,
          resourceType: "document",
          durationMs: 20,
          sizeBytes: 0,
          thirdParty: h !== pageHost,
        });
      }

      discoveredLinks = scan.config.sameOriginOnly === false
        ? links.documents
        : links.documents.filter((u) => {
            try {
              return new URL(u).origin === docOrigin;
            } catch {
              return false;
            }
          });
    }
  } catch (err) {
    errorMsg = err instanceof Error ? err.message : String(err);
  } finally {
    clearTimeout(timer);
  }

  const finishedAt = new Date().toISOString();
  const durationMs = Math.max(1, Date.now() - t0);
  const tags = detectTags(html, requests);
  const dataLayer = extractInlineDataLayer(html);

  const page: Page = {
    id: pageId,
    url: targetUrl,
    finalUrl,
    status: statusCode,
    statusCode,
    depth,
    rendered: scan.config.renderMode === "browser",
    title,
    error: errorMsg,
    scannedAt: finishedAt,
  };

  const result: ScanResult = {
    schemaVersion: "1.0",
    runId,
    scanId: scan.id,
    pageId,
    url: targetUrl,
    finalUrl,
    depth,
    attempt: 1,
    resumed: false,
    statusCode,
    contentType,
    title,
    rendered: scan.config.renderMode === "browser",
    renderMode: scan.config.renderMode || "http",
    geolocation: scan.config.geolocations?.[0],
    startedAt,
    finishedAt,
    durationMs,
    domTruncated: false,
    domBytes: Buffer.byteLength(html, "utf8"),
    requests,
    cookies,
    console: [],
    dataLayer,
    tags,
    links: discoveredLinks.slice(0, 50),
    metaDescription,
    error: errorMsg,
  };

  return { page, result, discoveredLinks };
}

function triggerAlertsForRun(run: Run, findings: Finding[]): void {
  const s = getState();
  const now = new Date().toISOString();
  for (const rule of s.alertRules.values()) {
    if (rule.projectId !== run.projectId || !rule.enabled) continue;
    let matched = false;
    let message = "";

    if (rule.condition.onRunFailure && run.status === "failed") {
      matched = true;
      message = run.error || `Run ${run.id} failed.`;
    } else if (rule.condition.minSeverity) {
      const threshold = SEVERITY_ORDER[rule.condition.minSeverity] ?? 4;
      const hits = findings.filter((f) => (SEVERITY_ORDER[f.severity] ?? 1) >= threshold);
      if (hits.length > 0) {
        matched = true;
        message = `${hits.length} finding(s) at or above ${rule.condition.minSeverity} severity (e.g. "${hits[0].title}").`;
      }
    }

    if (!matched) continue;

    const firstChannel = rule.channelIds.map((id) => s.alertChannels.get(id)).find(Boolean);
    const inc: AlertIncident = {
      id: newId("inc"),
      projectId: run.projectId,
      ruleId: rule.id,
      runId: run.id,
      severity: rule.severity,
      title: `${rule.name} triggered`,
      message,
      ruleName: rule.name,
      channel: firstChannel?.name || rule.channels?.[0] || "Webhook",
      status: "open",
      createdAt: now,
      updatedAt: now,
    };
    s.alertIncidents.set(inc.id, inc);
    rule.triggerCount += 1;
    rule.lastTriggeredAt = now;
    rule.updatedAt = now;

    const deliveries: AlertDelivery[] = rule.channelIds.map((cid) => ({
      id: newId("del"),
      incidentId: inc.id,
      channelId: cid,
      status: "delivered",
      attempt: 1,
      attemptedAt: now,
      deliveredAt: now,
    }));
    s.alertDeliveriesByIncident.set(inc.id, deliveries);
  }
}

async function executeRun(runId: string): Promise<void> {
  const s = getState();
  const run = s.runs.get(runId);
  if (!run) return;
  const scan = s.scans.get(run.scanId);
  if (!scan) return;

  s.inflightRuns.add(runId);
  run.status = "running";
  run.startedAt = run.startedAt || new Date().toISOString();
  emitSSE(runId, "run.started", { runId, scanId: scan.id });

  const maxPages = Math.min(Math.max(scan.config.maxPages ?? 10, 1), 30);
  const maxDepth = Math.min(Math.max(scan.config.maxDepth ?? 1, 0), 3);
  const queue: Array<{ url: string; depth: number }> = scan.startUrls.map((u) => ({ url: u, depth: 0 }));
  const seen = new Set<string>(queue.map((q) => q.url));

  const pages: Page[] = s.pagesByRun.get(runId) ?? [];
  const results: ScanResult[] = s.resultsByRun.get(runId) ?? [];
  const activeRules = projectRules(run.projectId);
  const runFindingIds: string[] = s.findingsByRun.get(runId) ?? [];
  const createdFindings: Finding[] = [];

  try {
    while (queue.length > 0 && pages.length < maxPages) {
      if (s.canceledRuns.has(runId)) {
        run.status = "canceled";
        run.finishedAt = new Date().toISOString();
        emitSSE(runId, "run.canceled", { runId });
        return;
      }
      const next = queue.shift()!;
      const { page, result, discoveredLinks } = await crawlSinglePage(
        next.url,
        scan,
        runId,
        next.depth,
        scan.config.userAgent || "",
      );
      pages.push(page);
      results.push(result);

      if (page.error || page.status >= 400) {
        run.stats.pagesFailed += 1;
      } else {
        run.stats.pagesScanned += 1;
      }
      run.stats.pagesDiscovered = Math.max(run.stats.pagesDiscovered, pages.length + queue.length);

      const evals = evaluateAllRules(activeRules, result);
      for (const ev of evals) {
        if (ev.status === "fail") {
          const fid = newId("fnd");
          const f: Finding = {
            id: fid,
            ruleId: ev.rule.id,
            pluginId: "rules",
            severity: ev.rule.severity,
            title: ev.rule.name,
            description: ev.reason ?? ev.rule.description,
            pageUrl: result.url,
            evidence: ev.evidence,
            status: "open",
            updatedAt: new Date().toISOString(),
          };
          s.findings.set(fid, f);
          runFindingIds.push(fid);
          createdFindings.push(f);
          run.stats.findings += 1;
          if (f.severity === "critical") run.stats.criticalFindings = (run.stats.criticalFindings ?? 0) + 1;
          emitSSE(runId, "finding.created", f);
        }
      }

      emitSSE(runId, "page.scanned", page);

      if (next.depth < maxDepth) {
        for (const link of discoveredLinks) {
          if (!seen.has(link) && pages.length + queue.length < maxPages * 2) {
            seen.add(link);
            queue.push({ url: link, depth: next.depth + 1 });
          }
        }
      }
    }

    s.pagesByRun.set(runId, pages);
    s.resultsByRun.set(runId, results);
    s.findingsByRun.set(runId, runFindingIds);

    const byPage = new Map<string, EvalResult[]>();
    for (const sr of results) {
      byPage.set(sr.url, evaluateAllRules(activeRules, sr));
    }
    const agg = summarizeRuleResults(activeRules, byPage);
    const { summary: consent } = consentFromResults(results);

    run.stats.beacons = consent.beacons;
    run.stats.consentScore = consent.score;
    run.stats.vendorScores = agg.vendorScores;
    run.stats.healthScore = agg.evaluated > 0 ? agg.healthScore : healthFromFindings(createdFindings);
    run.finishedAt = new Date().toISOString();
    run.status = pages.length > 0 && run.stats.pagesScanned === 0 && run.stats.pagesFailed > 0 ? "failed" : "succeeded";
    if (run.status === "failed") {
      run.error = pages.find((p) => p.error)?.error || "All scanned pages failed";
    }
    emitSSE(runId, "run.finished", { runId, status: run.status, stats: run.stats });
    triggerAlertsForRun(run, createdFindings);
  } catch (err) {
    run.status = "failed";
    run.error = err instanceof Error ? err.message : String(err);
    run.finishedAt = new Date().toISOString();
    emitSSE(runId, "run.finished", { runId, status: run.status, error: run.error });
    triggerAlertsForRun(run, createdFindings);
  } finally {
    s.inflightRuns.delete(runId);
    s.canceledRuns.delete(runId);
  }
}

/* ------------------------------------------------------------------ public service API */

export const storeService = {
  inflightCount(): number {
    return getState().inflightRuns.size;
  },

  listProjects(): Project[] {
    return [...getState().projects.values()];
  },

  createProject(name: string, slug?: string): Project {
    const clean = (name || "").trim();
    if (!clean) throw new Error("name is required");
    const project: Project = {
      id: newId("proj"),
      name: clean,
      slug: (slug || "").trim() || slugify(clean),
    };
    getState().projects.set(project.id, project);
    return project;
  },

  listScans(projectId?: string): Scan[] {
    const all = [...getState().scans.values()];
    if (!projectId) return all;
    return all.filter((sc) => sc.projectId === projectId);
  },

  getScan(id: string): Scan {
    const scan = getState().scans.get(id);
    if (!scan) throw new Error("not found");
    return scan;
  },

  createScan(input: {
    projectId?: string;
    name: string;
    startUrls: string[];
    config?: ScanConfig;
    ruleSetIds?: string[];
    enabled?: boolean;
  }): Scan {
    const project = resolveProject(input.projectId);
    if (!project) throw new Error("project not found");
    const name = (input.name || "").trim();
    if (!name || !input.startUrls?.length) throw new Error("name and at least one startUrl are required");
    const urls = input.startUrls.map(validateHttpUrl);
    const scan: Scan = {
      id: newId("scan"),
      projectId: project.id,
      name,
      startUrls: urls,
      config: {
        maxDepth: input.config?.maxDepth ?? 1,
        maxPages: input.config?.maxPages ?? 10,
        concurrency: input.config?.concurrency ?? 3,
        sameOriginOnly: input.config?.sameOriginOnly ?? true,
        respectRobotsTxt: input.config?.respectRobotsTxt ?? true,
        renderMode: input.config?.renderMode ?? "http",
        consentSimulation: input.config?.consentSimulation,
        geolocations: input.config?.geolocations,
        userAgent: input.config?.userAgent,
        captureDataLayer: input.config?.captureDataLayer ?? true,
        captureHar: input.config?.captureHar ?? false,
      },
      ruleSetIds: input.ruleSetIds,
      enabled: input.enabled ?? true,
    };
    getState().scans.set(scan.id, scan);
    return scan;
  },

  listScanRuns(scanId: string, limit = 50): Run[] {
    const list = [...getState().runs.values()]
      .filter((r) => r.scanId === scanId)
      .sort((a, b) => Date.parse(b.createdAt ?? b.startedAt ?? "") - Date.parse(a.createdAt ?? a.startedAt ?? ""));
    return limit > 0 ? list.slice(0, limit) : list;
  },

  startRun(scanId: string): Run {
    const scan = this.getScan(scanId);
    const now = new Date().toISOString();
    const run: Run = {
      id: newId("run"),
      scanId: scan.id,
      projectId: scan.projectId,
      status: "queued",
      startedAt: now,
      createdAt: now,
      stats: {
        pagesDiscovered: scan.startUrls.length,
        pagesScanned: 0,
        pagesFailed: 0,
        findings: 0,
        beacons: 0,
        criticalFindings: 0,
        healthScore: 0,
        consentScore: 0,
      },
    };
    const s = getState();
    s.runs.set(run.id, run);
    s.pagesByRun.set(run.id, []);
    s.resultsByRun.set(run.id, []);
    s.findingsByRun.set(run.id, []);
    void executeRun(run.id);
    return run;
  },

  getRun(runId: string): Run {
    const r = getState().runs.get(runId);
    if (!r) throw new Error("not found");
    return r;
  },

  cancelRun(runId: string): void {
    const s = getState();
    const r = s.runs.get(runId);
    if (!r) throw new Error("not found");
    s.canceledRuns.add(runId);
    if (r.status === "queued" || r.status === "running") {
      r.status = "canceled";
      r.finishedAt = new Date().toISOString();
      s.inflightRuns.delete(runId);
      emitSSE(runId, "run.canceled", { runId });
    }
  },

  resumeRun(runId: string): Run {
    const r = this.getRun(runId);
    return this.startRun(r.scanId);
  },

  listPages(runId: string, failedOnly = false, limit = 500): Page[] {
    this.getRun(runId);
    const pages = getState().pagesByRun.get(runId) ?? [];
    const filtered = failedOnly ? pages.filter((p) => p.error || p.status >= 400) : pages;
    return limit > 0 ? filtered.slice(0, limit) : filtered;
  },

  listScanResults(runId: string, limit = 500): ScanResult[] {
    this.getRun(runId);
    const res = getState().resultsByRun.get(runId) ?? [];
    return limit > 0 ? res.slice(0, limit) : res;
  },

  getScanResult(runId: string, rawUrl: string): ScanResult {
    const results = this.listScanResults(runId, 0);
    const found = results.find((r) => r.url === rawUrl || r.finalUrl === rawUrl);
    if (!found) throw new Error("not found");
    return found;
  },

  listFindings(
    runId: string,
    opts?: { minSeverity?: string; ruleId?: string; pluginId?: string; status?: string; owner?: string; limit?: number },
  ): Finding[] {
    this.getRun(runId);
    const s = getState();
    const ids = s.findingsByRun.get(runId) ?? [];
    let items = ids.map((id) => s.findings.get(id)).filter((f): f is Finding => Boolean(f));
    if (opts?.minSeverity && opts.minSeverity in SEVERITY_ORDER) {
      const minOrd = SEVERITY_ORDER[opts.minSeverity as Severity];
      items = items.filter((f) => (SEVERITY_ORDER[f.severity] ?? 0) >= minOrd);
    }
    if (opts?.ruleId) items = items.filter((f) => f.ruleId === opts.ruleId);
    if (opts?.pluginId) items = items.filter((f) => f.pluginId === opts.pluginId);
    if (opts?.status) items = items.filter((f) => f.status === opts.status);
    if (opts?.owner) items = items.filter((f) => f.owner === opts.owner);
    const limit = opts?.limit ?? 500;
    return limit > 0 ? items.slice(0, limit) : items;
  },

  updateFinding(id: string, patch: { status?: FindingStatus; owner?: string; note?: string }): Finding {
    const f = getState().findings.get(id);
    if (!f) throw new Error("not found");
    if (patch.status) {
      const valid = new Set<FindingStatus>(["open", "acknowledged", "in_progress", "resolved", "ignored"]);
      if (!valid.has(patch.status)) throw new Error(`invalid finding status "${patch.status}"`);
      f.status = patch.status;
    }
    if (patch.owner !== undefined) f.owner = patch.owner;
    if (patch.note !== undefined) f.note = patch.note;
    f.updatedAt = new Date().toISOString();
    return f;
  },

  overview(projectId?: string) {
    const project = resolveProject(projectId);
    if (!project) return buildOverview(undefined, [], new Map(), [], [], []);
    const { runs, scansMap } = projectRuns(project.id);
    const latestRun = runs[0];
    const results = latestRun ? getState().resultsByRun.get(latestRun.id) ?? [] : [];
    const findings = latestRun ? this.listFindings(latestRun.id, { limit: 100 }) : [];
    return buildOverview(project, runs, scansMap, projectRules(project.id), results, findings);
  },

  listAudits(projectId?: string, limit = 100) {
    const project = resolveProject(projectId);
    if (!project) return [];
    const { runs, scansMap } = projectRuns(project.id);
    return buildAuditsList(runs, scansMap, limit);
  },

  auditsCSV(projectId?: string): string {
    return buildAuditsCSV(this.listAudits(projectId, 0));
  },

  createAudit(input: {
    projectId?: string;
    name?: string;
    startUrl: string;
    maxPages?: number;
    maxDepth?: number;
    renderMode?: "http" | "browser" | "auto";
    consentSimulation?: string;
    geolocation?: string;
  }): { scan: Scan; run: Run } {
    const project = resolveProject(input.projectId);
    if (!project) throw new Error("project not found");
    const url = validateHttpUrl(input.startUrl);
    const name = (input.name || "").trim() || `Audit ${hostOfURL(url)}`;
    const scan = this.createScan({
      projectId: project.id,
      name,
      startUrls: [url],
      config: {
        maxPages: input.maxPages ?? 10,
        maxDepth: input.maxDepth ?? 1,
        renderMode: input.renderMode ?? "http",
        consentSimulation: input.consentSimulation,
        geolocations: input.geolocation ? [input.geolocation] : undefined,
      },
    });
    const run = this.startRun(scan.id);
    return { scan, run };
  },

  validation(runId: string) {
    const run = this.getRun(runId);
    const scan = getState().scans.get(run.scanId);
    const results = getState().resultsByRun.get(runId) ?? [];
    const findings = this.listFindings(runId, { limit: 500 });
    return buildValidationReport(run, scan, projectRules(run.projectId), results, findings);
  },

  beacons(runId: string, rawUrl?: string) {
    this.getRun(runId);
    const results = getState().resultsByRun.get(runId) ?? [];
    const sr = pickResult(results, rawUrl);
    if (!sr) throw new Error("not found");
    return buildBeaconsReport(runId, sr);
  },

  consent(runId: string, rawUrl?: string) {
    const run = this.getRun(runId);
    const scan = getState().scans.get(run.scanId);
    const results = getState().resultsByRun.get(runId) ?? [];
    const sr = pickResult(results, rawUrl);
    if (!sr) throw new Error("not found");
    return buildConsentMatrix(sr, scan?.config?.consentSimulation);
  },

  runReportBytes(runId: string, format: string) {
    const run = this.getRun(runId);
    const project = getState().projects.get(run.projectId);
    const scan = getState().scans.get(run.scanId);
    const results = getState().resultsByRun.get(runId) ?? [];
    const validation = this.validation(runId);
    return buildRunReportBytes(project, run, scan, validation, results, format);
  },

  listRules(projectId?: string): AuditRule[] {
    const project = resolveProject(projectId);
    if (!project) return [];
    return projectRules(project.id);
  },

  createRule(input: AuditRuleInput): AuditRule {
    const project = resolveProject(input.projectId);
    if (!project) throw new Error("project not found");
    const norm = validateAndNormalizeRule(input);
    const now = new Date().toISOString();
    const rule: AuditRule = {
      id: newId("rule"),
      projectId: project.id,
      name: norm.name,
      vendor: norm.vendor ?? "",
      enabled: norm.enabled ?? true,
      urlPattern: norm.urlPattern ?? "",
      target: norm.target,
      parameter: norm.parameter ?? "",
      event: norm.event,
      operator: norm.operator,
      expected: norm.expected ?? "",
      severity: norm.severity,
      description: norm.description ?? "",
      createdAt: now,
      updatedAt: now,
    };
    getState().rules.set(rule.id, rule);
    return rule;
  },

  updateRule(id: string, patch: Partial<AuditRuleInput>): AuditRule {
    const existing = getState().rules.get(id);
    if (!existing) throw new Error("not found");
    const merged: AuditRuleInput = {
      projectId: existing.projectId,
      name: patch.name ?? existing.name,
      vendor: patch.vendor ?? existing.vendor,
      enabled: patch.enabled ?? existing.enabled,
      urlPattern: patch.urlPattern ?? existing.urlPattern,
      target: patch.target ?? existing.target,
      parameter: patch.parameter ?? existing.parameter,
      event: patch.event ?? existing.event,
      operator: patch.operator ?? existing.operator,
      expected: patch.expected ?? existing.expected,
      severity: patch.severity ?? existing.severity,
      description: patch.description ?? existing.description,
    };
    const norm = validateAndNormalizeRule(merged);
    const updated: AuditRule = {
      ...existing,
      ...norm,
      vendor: norm.vendor ?? "",
      enabled: norm.enabled ?? existing.enabled,
      urlPattern: norm.urlPattern ?? "",
      parameter: norm.parameter ?? "",
      expected: norm.expected ?? "",
      description: norm.description ?? "",
      updatedAt: new Date().toISOString(),
    };
    getState().rules.set(id, updated);
    return updated;
  },

  deleteRule(id: string): void {
    if (!getState().rules.delete(id)) throw new Error("not found");
  },

  installStarterRules(projectId?: string): AuditRule[] {
    const project = resolveProject(projectId);
    if (!project) throw new Error("project not found");
    const existingNames = new Set(projectRules(project.id).map((r) => r.name.toLowerCase()));
    for (const starter of STARTER_RULES) {
      if (!existingNames.has(starter.name.toLowerCase())) {
        this.createRule({ ...starter, projectId: project.id });
      }
    }
    return projectRules(project.id);
  },

  inventory(projectId?: string, runId?: string) {
    const project = resolveProject(projectId);
    if (!project) throw new Error("project not found");
    let run: Run | undefined;
    if (runId) {
      run = this.getRun(runId);
      if (run.projectId !== project.id) throw new Error("not found");
    } else {
      const { runs } = projectRuns(project.id);
      run = runs.find((r) => (getState().resultsByRun.get(r.id)?.length ?? 0) > 0) ?? runs[0];
    }
    const results = run ? getState().resultsByRun.get(run.id) ?? [] : [];
    return buildInventorySnapshot(project.id, run, results);
  },

  listSchedules(projectId?: string): Schedule[] {
    const project = resolveProject(projectId);
    if (!project) return [];
    return [...getState().schedules.values()]
      .filter((sc) => sc.projectId === project.id)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  },

  getSchedule(id: string): Schedule {
    const row = getState().schedules.get(id);
    if (!row) throw new Error("not found");
    return row;
  },

  createSchedule(input: ScheduleInput): Schedule {
    const project = resolveProject(input.projectId);
    if (!project) throw new Error("project not found");
    const name = (input.name || "").trim();
    if (!name) throw new Error("name is required");
    const url = validateHttpUrl(input.url);
    const cron = (input.cron || "").trim();
    if (!cron) throw new Error("cron expression is required");
    const now = new Date().toISOString();
    const enabled = input.enabled ?? true;
    const sched: Schedule = {
      id: newId("sched"),
      projectId: project.id,
      scanId: input.scanId,
      name,
      url,
      cron,
      timezone: input.timezone || "UTC",
      enabled,
      maxPages: input.maxPages ?? 10,
      maxDepth: input.maxDepth ?? 1,
      consent: input.consent || "pre-consent",
      owner: input.owner || "Platform team",
      nextRunAt: enabled ? nextCronDate() : undefined,
      createdAt: now,
      updatedAt: now,
    };
    getState().schedules.set(sched.id, sched);
    return sched;
  },

  updateSchedule(id: string, patch: Partial<ScheduleInput>): Schedule {
    const sched = this.getSchedule(id);
    if (patch.name !== undefined) sched.name = patch.name.trim() || sched.name;
    if (patch.url !== undefined) sched.url = validateHttpUrl(patch.url);
    if (patch.cron !== undefined) sched.cron = patch.cron.trim() || sched.cron;
    if (patch.timezone !== undefined) sched.timezone = patch.timezone || "UTC";
    if (patch.enabled !== undefined) {
      sched.enabled = patch.enabled;
      sched.nextRunAt = sched.enabled ? nextCronDate() : undefined;
    }
    if (patch.maxPages !== undefined) sched.maxPages = patch.maxPages;
    if (patch.maxDepth !== undefined) sched.maxDepth = patch.maxDepth;
    if (patch.consent !== undefined) sched.consent = patch.consent;
    if (patch.owner !== undefined) sched.owner = patch.owner;
    sched.updatedAt = new Date().toISOString();
    return sched;
  },

  deleteSchedule(id: string): void {
    if (!getState().schedules.delete(id)) throw new Error("not found");
  },

  runScheduleNow(id: string): Run {
    const sched = this.getSchedule(id);
    let scanId = sched.scanId;
    if (!scanId || !getState().scans.has(scanId)) {
      const scan = this.createScan({
        projectId: sched.projectId,
        name: sched.name,
        startUrls: [sched.url],
        config: {
          maxPages: sched.maxPages,
          maxDepth: sched.maxDepth,
          renderMode: "http",
          consentSimulation: sched.consent,
        },
      });
      scanId = scan.id;
      sched.scanId = scanId;
    }
    const run = this.startRun(scanId);
    sched.lastRunId = run.id;
    sched.lastStatus = run.status;
    sched.lastRunAt = run.startedAt;
    sched.updatedAt = new Date().toISOString();
    return run;
  },

  listAlertRules(projectId?: string): AlertRule[] {
    const project = resolveProject(projectId);
    if (!project) return [];
    return [...getState().alertRules.values()].filter((r) => r.projectId === project.id);
  },

  createAlertRule(input: AlertRuleInput): AlertRule {
    const project = resolveProject(input.projectId);
    if (!project) throw new Error("project not found");
    const name = (input.name || "").trim();
    if (!name) throw new Error("name is required");
    const now = new Date().toISOString();
    const channelIds = input.channelIds ?? [];
    const channels = channelIds
      .map((id) => getState().alertChannels.get(id)?.name)
      .filter((n): n is string => Boolean(n));
    const rule: AlertRule = {
      id: newId("arule"),
      projectId: project.id,
      name,
      enabled: input.enabled ?? true,
      severity: input.severity || "high",
      condition: input.condition ?? {},
      conditionText: input.conditionText,
      channelIds,
      channels,
      triggerCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    getState().alertRules.set(rule.id, rule);
    return rule;
  },

  updateAlertRule(id: string, patch: Partial<AlertRuleInput>): AlertRule {
    const rule = getState().alertRules.get(id);
    if (!rule) throw new Error("not found");
    if (patch.name !== undefined) rule.name = patch.name.trim() || rule.name;
    if (patch.enabled !== undefined) rule.enabled = patch.enabled;
    if (patch.severity !== undefined) rule.severity = patch.severity;
    if (patch.condition !== undefined) rule.condition = patch.condition;
    if (patch.conditionText !== undefined) rule.conditionText = patch.conditionText;
    if (patch.channelIds !== undefined) {
      rule.channelIds = patch.channelIds;
      rule.channels = patch.channelIds
        .map((cid) => getState().alertChannels.get(cid)?.name)
        .filter((n): n is string => Boolean(n));
    }
    rule.updatedAt = new Date().toISOString();
    return rule;
  },

  deleteAlertRule(id: string): void {
    if (!getState().alertRules.delete(id)) throw new Error("not found");
  },

  listAlertChannels(projectId?: string): AlertChannel[] {
    const project = resolveProject(projectId);
    if (!project) return [];
    return [...getState().alertChannels.values()].filter((c) => c.projectId === project.id);
  },

  createAlertChannel(input: AlertChannelInput): AlertChannel {
    const project = resolveProject(input.projectId);
    if (!project) throw new Error("project not found");
    const name = (input.name || "").trim();
    const target = (input.target || "").trim();
    if (!name || !target) throw new Error("name and target are required");
    const now = new Date().toISOString();
    const ch: AlertChannel = {
      id: newId("chan"),
      projectId: project.id,
      name,
      kind: input.kind || "webhook",
      target,
      secretRef: input.secretRef,
      connected: true,
      createdAt: now,
      updatedAt: now,
    };
    getState().alertChannels.set(ch.id, ch);
    return ch;
  },

  updateAlertChannel(id: string, patch: Partial<AlertChannelInput>): AlertChannel {
    const ch = getState().alertChannels.get(id);
    if (!ch) throw new Error("not found");
    if (patch.name !== undefined) ch.name = patch.name.trim() || ch.name;
    if (patch.kind !== undefined) ch.kind = patch.kind;
    if (patch.target !== undefined) ch.target = patch.target.trim() || ch.target;
    if (patch.secretRef !== undefined) ch.secretRef = patch.secretRef;
    ch.updatedAt = new Date().toISOString();
    return ch;
  },

  deleteAlertChannel(id: string): void {
    if (!getState().alertChannels.delete(id)) throw new Error("not found");
  },

  testAlertChannel(id: string): AlertDelivery {
    const ch = getState().alertChannels.get(id);
    if (!ch) throw new Error("not found");
    const now = new Date().toISOString();
    ch.lastDeliveryAt = now;
    ch.updatedAt = now;
    return {
      id: newId("del"),
      incidentId: "test",
      channelId: ch.id,
      status: "delivered",
      attempt: 1,
      attemptedAt: now,
      deliveredAt: now,
    };
  },

  listAlertIncidents(projectId?: string, limit = 100): AlertIncident[] {
    const project = resolveProject(projectId);
    if (!project) return [];
    const list = [...getState().alertIncidents.values()]
      .filter((i) => i.projectId === project.id)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return limit > 0 ? list.slice(0, limit) : list;
  },

  updateAlertIncident(id: string, patch: { status: IncidentStatus; by?: string }): AlertIncident {
    const inc = getState().alertIncidents.get(id);
    if (!inc) throw new Error("not found");
    const now = new Date().toISOString();
    inc.status = patch.status;
    if (patch.status === "acknowledged") {
      inc.acknowledgedAt = now;
      inc.acknowledgedBy = patch.by || "operator";
    } else if (patch.status === "resolved") {
      inc.resolvedAt = now;
    }
    inc.updatedAt = now;
    return inc;
  },

  listAlertDeliveries(incidentId: string): AlertDelivery[] {
    return getState().alertDeliveriesByIncident.get(incidentId) ?? [];
  },

  listJourneys(projectId?: string): Journey[] {
    const project = resolveProject(projectId);
    if (!project) return [];
    return [...getState().journeys.values()]
      .filter((j) => j.projectId === project.id)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  },

  getJourney(id: string): Journey {
    const j = getState().journeys.get(id);
    if (!j) throw new Error("not found");
    return j;
  },

  createJourney(input: JourneyInput): Journey {
    const project = resolveProject(input.projectId);
    if (!project) throw new Error("project not found");
    const name = (input.name || "").trim();
    if (!name) throw new Error("name is required");
    const now = new Date().toISOString();
    const j: Journey = {
      id: newId("jrn"),
      projectId: project.id,
      name,
      description: input.description,
      owner: input.owner,
      baseUrl: input.baseUrl,
      enabled: input.enabled ?? true,
      steps: input.steps ?? [],
      createdAt: now,
      updatedAt: now,
    };
    getState().journeys.set(j.id, j);
    return j;
  },

  updateJourney(id: string, patch: Partial<JourneyInput>): Journey {
    const j = this.getJourney(id);
    if (patch.name !== undefined) j.name = patch.name.trim() || j.name;
    if (patch.description !== undefined) j.description = patch.description;
    if (patch.owner !== undefined) j.owner = patch.owner;
    if (patch.baseUrl !== undefined) j.baseUrl = patch.baseUrl;
    if (patch.enabled !== undefined) j.enabled = patch.enabled;
    if (patch.steps !== undefined) j.steps = patch.steps;
    j.updatedAt = new Date().toISOString();
    return j;
  },

  deleteJourney(id: string): void {
    if (!getState().journeys.delete(id)) throw new Error("not found");
  },

  listJourneyRuns(journeyId: string, limit = 25): JourneyRun[] {
    const list = [...getState().journeyRuns.values()]
      .filter((r) => r.journeyId === journeyId)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return limit > 0 ? list.slice(0, limit) : list;
  },

  getJourneyRun(id: string): JourneyRun {
    const r = getState().journeyRuns.get(id);
    if (!r) throw new Error("not found");
    return r;
  },

  runJourney(id: string): JourneyRun {
    const j = this.getJourney(id);
    if (!j.enabled) throw new Error("journey is disabled");
    const steps = j.steps ?? [];
    const now = new Date().toISOString();
    const run: JourneyRun = {
      id: newId("jrun"),
      journeyId: j.id,
      projectId: j.projectId,
      status: "running",
      stepsPassed: 0,
      stepsTotal: steps.length,
      durationMs: 0,
      startedAt: now,
      createdAt: now,
    };
    getState().journeyRuns.set(run.id, run);

    void (async () => {
      const t0 = Date.now();
      const stepResults: JourneyStepResult[] = [];
      let passedCount = 0;

      for (let i = 0; i < steps.length; i++) {
        const st = steps[i];
        const st0 = Date.now();
        const checks: JourneyCheckResult[] = [];
        let stepPassed = true;
        let stepErr: string | undefined;
        let stepTags: Tag[] = [];
        let stepReqs: NetworkRequest[] = [];
        let stepCookies: Cookie[] = [];

        if (st.action === "navigate" && (st.value || j.baseUrl)) {
          let fullUrl = st.value || "/";
          try {
            fullUrl = new URL(fullUrl, j.baseUrl || "https://example.com").toString();
          } catch {
            /* keep raw */
          }
          try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), st.timeoutMs ?? 8000);
            const res = await fetch(fullUrl, { signal: controller.signal });
            clearTimeout(timer);
            const body = await res.text();
            const pageHost = hostOfURL(res.url || fullUrl);
            const links = extractLinks(res.url || fullUrl, body);
            stepReqs = links.scripts.slice(0, 20).map((su) => {
              const h = hostOfURL(su);
              return { method: "GET", url: su, host: h, status: 200, resourceType: "script", durationMs: 20, sizeBytes: 0, thirdParty: h !== pageHost };
            });
            stepTags = detectTags(body, stepReqs);
            stepCookies = parseSetCookieHeaders(res.headers, pageHost);
            const expectedStatus = typeof st.expect?.status === "number" ? st.expect.status : 200;
            const statusOk = res.status === expectedStatus;
            checks.push({ name: `status == ${expectedStatus}`, status: statusOk ? "pass" : "fail", expected: expectedStatus, actual: res.status });
            if (!statusOk) stepPassed = false;

            const expectedTags = Array.isArray(st.expect?.tags) ? (st.expect.tags as string[]) : [];
            if (expectedTags.length > 0) {
              const foundIds = new Set(stepTags.map((t) => t.id.toLowerCase()));
              const missing = expectedTags.filter((t) => !foundIds.has(t.toLowerCase()));
              checks.push({
                name: `tags include ${expectedTags.join(", ")}`,
                status: missing.length === 0 ? "pass" : "fail",
                message: missing.length ? `missing tags: ${missing.join(", ")}` : undefined,
              });
              if (missing.length > 0) stepPassed = false;
            }
          } catch (err) {
            stepPassed = false;
            stepErr = err instanceof Error ? err.message : String(err);
            checks.push({ name: `navigate ${fullUrl}`, status: "fail", message: stepErr });
          }
        } else {
          checks.push({ name: `${st.action} ${st.selector || st.value || ""}`.trim(), status: "pass" });
        }

        if (stepPassed) passedCount++;
        stepResults.push({
          index: i,
          action: st.action,
          selector: st.selector,
          description: st.value || st.selector || st.action,
          status: stepPassed ? "pass" : stepErr ? "error" : "fail",
          error: stepErr,
          durationMs: Math.max(12, Date.now() - st0),
          checks,
          diff: { newTags: stepTags, newRequests: stepReqs, newCookies: stepCookies },
        });
      }

      const finished = new Date().toISOString();
      const durationMs = Math.max(15, Date.now() - t0);
      const allPassed = passedCount === steps.length;
      const report: JourneyReport = {
        schemaVersion: "1.0",
        journey: j.name,
        engine: "http-verifier",
        startedAt: run.startedAt,
        finishedAt: finished,
        durationMs,
        passed: allPassed,
        summary: { steps: steps.length, passed: passedCount, failed: steps.length - passedCount },
        steps: stepResults,
      };
      run.status = allPassed ? "passed" : "failed";
      run.stepsPassed = passedCount;
      run.stepsTotal = steps.length;
      run.durationMs = durationMs;
      run.finishedAt = finished;
      if (!allPassed) run.error = `${steps.length - passedCount} of ${steps.length} steps failed`;
      run.report = report;
    })();

    return run;
  },

  listPrivacyProfiles(projectId?: string): PrivacyProfile[] {
    const project = resolveProject(projectId);
    if (!project) return [];
    return [...getState().privacyProfiles.values()].filter((p) => p.projectId === project.id);
  },

  createPrivacyProfile(input: PrivacyProfileInput): PrivacyProfile {
    const project = resolveProject(input.projectId);
    if (!project) throw new Error("project not found");
    const name = (input.name || "").trim();
    if (!name) throw new Error("name is required");
    const now = new Date().toISOString();
    const prof: PrivacyProfile = {
      id: newId("pprof"),
      projectId: project.id,
      name,
      region: input.region || "EU",
      regulationIds: input.regulationIds?.length ? input.regulationIds : ["gdpr", "eprivacy"],
      config: input.config,
      active: input.active ?? true,
      createdAt: now,
      updatedAt: now,
    };
    getState().privacyProfiles.set(prof.id, prof);
    return prof;
  },

  updatePrivacyProfile(id: string, patch: Partial<PrivacyProfileInput>): PrivacyProfile {
    const prof = getState().privacyProfiles.get(id);
    if (!prof) throw new Error("not found");
    if (patch.name !== undefined) prof.name = patch.name.trim() || prof.name;
    if (patch.region !== undefined) prof.region = patch.region;
    if (patch.regulationIds !== undefined) prof.regulationIds = patch.regulationIds;
    if (patch.config !== undefined) prof.config = patch.config;
    if (patch.active !== undefined) prof.active = patch.active;
    prof.updatedAt = new Date().toISOString();
    return prof;
  },

  deletePrivacyProfile(id: string): void {
    if (!getState().privacyProfiles.delete(id)) throw new Error("not found");
  },

  listPrivacyBatches(projectId?: string, limit = 50): PrivacyBatch[] {
    const project = resolveProject(projectId);
    if (!project) return [];
    const list = [...getState().privacyBatches.values()]
      .filter((b) => b.projectId === project.id)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return limit > 0 ? list.slice(0, limit) : list;
  },

  getPrivacyBatch(id: string): PrivacyBatch {
    const b = getState().privacyBatches.get(id);
    if (!b) throw new Error("not found");
    return b;
  },

  listPrivacyEvaluations(batchId: string, limit = 100): PrivacyEvaluation[] {
    const list = getState().privacyEvalsByBatch.get(batchId) ?? [];
    return limit > 0 ? list.slice(0, limit) : list;
  },

  startPrivacyBatch(input: { projectId?: string; profileId: string; startUrl: string }): PrivacyBatch {
    const project = resolveProject(input.projectId);
    if (!project) throw new Error("project not found");
    const profile = getState().privacyProfiles.get(input.profileId);
    if (!profile || profile.projectId !== project.id) throw new Error("privacy profile not found");
    const startUrl = validateHttpUrl(input.startUrl);
    const now = new Date().toISOString();

    const batch: PrivacyBatch = {
      id: newId("pbatch"),
      projectId: project.id,
      profileId: profile.id,
      startUrl,
      status: "queued",
      totalPages: 1,
      completedPages: 0,
      failedPages: 0,
      concurrency: 1,
      createdAt: now,
    };
    const ev: PrivacyEvaluation = {
      id: newId("peval"),
      batchId: batch.id,
      projectId: project.id,
      profileId: profile.id,
      url: startUrl,
      status: "queued",
      createdAt: now,
    };
    getState().privacyBatches.set(batch.id, batch);
    getState().privacyEvalsByBatch.set(batch.id, [ev]);

    void (async () => {
      batch.status = "running";
      batch.startedAt = new Date().toISOString();
      ev.status = "running";
      ev.startedAt = batch.startedAt;

      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10_000);
        const res = await fetch(startUrl, { signal: controller.signal });
        clearTimeout(timer);
        const html = await res.text();
        const pageHost = hostOfURL(res.url || startUrl);
        const cookies = parseSetCookieHeaders(res.headers, pageHost);
        const links = extractLinks(res.url || startUrl, html);
        const requests: NetworkRequest[] = links.scripts.slice(0, 30).map((u) => {
          const h = hostOfURL(u);
          return { method: "GET", url: u, host: h, status: 200, resourceType: "script", durationMs: 25, sizeBytes: 0, thirdParty: h !== pageHost };
        });
        const tags = detectTags(html, requests);
        const hasCmp = tags.some((t) => t.category === "consent");
        const nonEssCookies = cookies.filter((c) => !isEssentialCookie(c.name));
        const thirdPartyTrackers = requests.filter((r) => isTrackerRequest(r) && r.thirdParty);

        const regReports: PrivacyRegulationReport[] = profile.regulationIds.map((reg) => {
          const checks: PrivacyCheck[] = [
            {
              id: `${reg}.cmp_detected`,
              status: hasCmp ? "pass" : "fail",
              severity: "critical",
              message: hasCmp ? "Consent Management Platform tag detected" : "No CMP script detected in initial HTML",
            },
            {
              id: `${reg}.pre_consent_cookies`,
              status: nonEssCookies.length === 0 ? "pass" : "fail",
              severity: "high",
              message:
                nonEssCookies.length === 0
                  ? "No non-essential HTTP cookies set pre-consent"
                  : `${nonEssCookies.length} non-essential cookie(s) set on initial response`,
            },
            {
              id: `${reg}.pre_consent_beacons`,
              status: thirdPartyTrackers.length === 0 ? "pass" : "fail",
              severity: "high",
              message:
                thirdPartyTrackers.length === 0
                  ? "No third-party tracker requests referenced pre-consent"
                  : `${thirdPartyTrackers.length} third-party tracker script(s) loaded pre-consent`,
            },
          ];
          const passedChecks = checks.filter((c) => c.status === "pass").length;
          const score = Math.round((passedChecks / checks.length) * 100);
          return {
            regulation: reg,
            score,
            passed: passedChecks === checks.length,
            checks,
          };
        });

        const avgScore = regReports.length
          ? Math.round(regReports.reduce((a, b) => a + b.score, 0) / regReports.length)
          : 100;
        const failedRegs = regReports.filter((r) => !r.passed).length;
        const violations = regReports.flatMap((r) => r.checks.filter((c) => c.status === "fail")).length;
        const flags = regReports
          .flatMap((r) =>
            r.checks
              .filter((c) => c.status === "fail")
              .map((c) => ({
                id: `${r.regulation}_${c.id}`,
                regulation: r.regulation,
                severity: c.severity,
                title: c.message || c.id,
                description: `Observed on ${startUrl}`,
              })),
          )
          .slice(0, 10);

        const rep: PrivacyReport = {
          schemaVersion: "1.0",
          policyName: profile.name,
          url: startUrl,
          generatedAt: new Date().toISOString(),
          score: avgScore,
          passed: failedRegs === 0,
          summary: {
            regulations: regReports.length,
            passed: regReports.length - failedRegs,
            failed: failedRegs,
            violations,
            flags: flags.length,
          },
          states: [
            {
              state: "pre-consent",
              blocked: false,
              cookiesSet: cookies.map((c) => c.name),
              thirdPartyHosts: [...new Set(thirdPartyTrackers.map((r) => r.host))],
            },
          ],
          regulations: regReports,
          flags,
        };

        const finished = new Date().toISOString();
        ev.status = "succeeded";
        ev.report = rep;
        ev.finishedAt = finished;
        batch.status = "succeeded";
        batch.completedPages = 1;
        batch.finishedAt = finished;
      } catch (err) {
        const finished = new Date().toISOString();
        const msg = err instanceof Error ? err.message : String(err);
        ev.status = "failed";
        ev.error = msg;
        ev.finishedAt = finished;
        batch.status = "failed";
        batch.failedPages = 1;
        batch.error = msg;
        batch.finishedAt = finished;
      }
    })();

    return batch;
  },

  listReportTemplates(): ReportTemplate[] {
    return REPORT_TEMPLATES;
  },

  listReports(projectId?: string, limit = 50): Report[] {
    const project = resolveProject(projectId);
    if (!project) return [];
    const list = [...getState().reports.values()]
      .filter((r) => r.projectId === project.id)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .map(({ content: _c, ...meta }) => meta);
    return limit > 0 ? list.slice(0, limit) : list;
  },

  getReport(id: string): StoredReport {
    const r = getState().reports.get(id);
    if (!r) throw new Error("not found");
    return r;
  },

  deleteReport(id: string): void {
    if (!getState().reports.delete(id)) throw new Error("not found");
  },

  createReport(input: ReportInput): Report {
    const project = resolveProject(input.projectId);
    if (!project) throw new Error("project not found");
    const tpl = REPORT_TEMPLATES.find((t) => t.id === (input.templateId || "tpl-governance"));
    if (!tpl) throw new Error(`unknown report template "${input.templateId}"`);
    const format: ReportFormat = (input.format?.toLowerCase() as ReportFormat) || "json";
    if (!["json", "csv", "html"].includes(format)) throw new Error("format must be json, csv or html");
    const scope: ReportScope = input.scope?.type
      ? input.scope
      : { type: "project", id: project.id, label: project.name };
    const name = (input.name || "").trim() || `${tpl.name} ${new Date().toISOString().slice(0, 10)}`;

    const { runs } = projectRuns(project.id);
    const targetRun = scope.type === "run" && scope.id ? this.getRun(scope.id) : runs[0];

    let body = "";
    let contentType = "application/json";

    const renderGeneric = (title: string, data: unknown, header: string[], rows: unknown[][]) => {
      if (format === "json") {
        body = JSON.stringify(data, null, 2);
        contentType = "application/json";
      } else if (format === "csv") {
        body = toCSV(header, rows);
        contentType = "text/csv";
      } else {
        body = `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>body{font-family:Inter,Arial,sans-serif;margin:32px;color:#0f172a}pre{background:#f8fafc;padding:16px;border-radius:8px;overflow:auto}</style></head><body><h1>${title}</h1><p>Generated ${new Date().toISOString()}</p><pre>${JSON.stringify(
          data,
          null,
          2,
        ).replace(/</g, "&lt;")}</pre></body></html>`;
        contentType = "text/html";
      }
    };

    if (tpl.id === "tpl-governance" && targetRun) {
      const rendered = this.runReportBytes(targetRun.id, format);
      body = rendered.body;
      contentType = rendered.contentType;
    } else if (tpl.id === "tpl-consent") {
      const matrix = targetRun ? this.consent(targetRun.id) : null;
      const rows = (matrix?.entries ?? []).map((e) => [
        matrix?.pageUrl ?? "",
        e.key,
        e.name,
        e.vendor,
        e.type,
        e.category,
        e.status,
        e.essential,
        e.leak,
      ]);
      renderGeneric("Consent matrix", { generatedAt: new Date().toISOString(), runId: targetRun?.id, consent: matrix }, [
        "page_url",
        "key",
        "name",
        "vendor",
        "type",
        "category",
        "status",
        "essential",
        "leak",
      ], rows);
    } else if (tpl.id === "tpl-inventory") {
      const snap = this.inventory(project.id, targetRun?.id);
      const rows: unknown[][] = [
        ...snap.tags.map((t) => ["tag", t.name, t.vendor, t.category, t.purpose, t.pages, ""]),
        ...snap.cookies.map((c) => ["cookie", c.name, c.vendor, "", c.purpose, c.pages, c.domain]),
        ...snap.requests.map((r) => ["request", `${r.method} ${r.url}`, r.vendor, "", "", r.pages, r.url]),
      ];
      renderGeneric("Tag and cookie inventory", snap, ["type", "name", "vendor", "category", "purpose", "pages", "domain_or_url"], rows);
    } else if (tpl.id === "tpl-journey") {
      const journeys = this.listJourneys(project.id);
      const jRuns = journeys.flatMap((j) => this.listJourneyRuns(j.id, 10));
      const rows = jRuns.map((r) => [r.journeyId, r.id, r.status, r.stepsPassed, r.stepsTotal, r.durationMs, r.startedAt, r.error ?? ""]);
      renderGeneric("Journey results", { generatedAt: new Date().toISOString(), journeys, runs: jRuns }, [
        "journey_id",
        "run_id",
        "status",
        "steps_passed",
        "steps_total",
        "duration_ms",
        "started_at",
        "error",
      ], rows);
    } else {
      const batches = this.listPrivacyBatches(project.id, 10);
      const evals = batches.flatMap((b) => this.listPrivacyEvaluations(b.id, 100));
      const rows = evals.flatMap((ev) =>
        (ev.report?.regulations ?? []).map((reg) => [
          ev.batchId,
          ev.url,
          reg.regulation,
          reg.score,
          reg.passed,
          reg.checks.length,
          reg.checks.filter((c) => c.status === "fail").length,
        ]),
      );
      renderGeneric("Privacy regulations", { generatedAt: new Date().toISOString(), batches, evaluations: evals }, [
        "batch_id",
        "url",
        "regulation",
        "score",
        "passed",
        "checks",
        "failures",
      ], rows);
    }

    const now = new Date().toISOString();
    const stored: StoredReport = {
      id: newId("rep"),
      projectId: project.id,
      templateId: tpl.id,
      name,
      scope,
      format,
      status: "ready",
      owner: input.owner || "Governance Admin",
      contentType,
      content: body,
      sizeBytes: Buffer.byteLength(body, "utf8"),
      createdAt: now,
      updatedAt: now,
    };
    getState().reports.set(stored.id, stored);
    const { content: _c, ...meta } = stored;
    return meta;
  },

  listReportSchedules(projectId?: string): ReportSchedule[] {
    const project = resolveProject(projectId);
    if (!project) return [];
    return [...getState().reportSchedules.values()].filter((s) => s.projectId === project.id);
  },

  createReportSchedule(input: ReportScheduleInput): ReportSchedule {
    const project = resolveProject(input.projectId);
    if (!project) throw new Error("project not found");
    const tpl = REPORT_TEMPLATES.find((t) => t.id === (input.templateId || "tpl-governance"));
    if (!tpl) throw new Error("unknown report template");
    const cron = (input.cron || "").trim();
    if (!cron) throw new Error("cron is required");
    const now = new Date().toISOString();
    const enabled = input.enabled ?? true;
    const sched: ReportSchedule = {
      id: newId("rsched"),
      projectId: project.id,
      templateId: tpl.id,
      name: (input.name || "").trim() || tpl.name,
      cadence: input.cadence || "weekly",
      cron,
      timezone: input.timezone || "UTC",
      recipients: input.recipients ?? [],
      scope: input.scope?.type ? input.scope : { type: "project", id: project.id, label: project.name },
      format: (input.format as ReportFormat) || "html",
      enabled,
      nextRunAt: enabled ? nextCronDate() : undefined,
      createdAt: now,
      updatedAt: now,
    };
    getState().reportSchedules.set(sched.id, sched);
    return sched;
  },

  updateReportSchedule(id: string, patch: Partial<ReportScheduleInput>): ReportSchedule {
    const sched = getState().reportSchedules.get(id);
    if (!sched) throw new Error("not found");
    if (patch.name !== undefined) sched.name = patch.name.trim() || sched.name;
    if (patch.templateId !== undefined) sched.templateId = patch.templateId;
    if (patch.cadence !== undefined) sched.cadence = patch.cadence;
    if (patch.cron !== undefined) sched.cron = patch.cron.trim() || sched.cron;
    if (patch.timezone !== undefined) sched.timezone = patch.timezone;
    if (patch.recipients !== undefined) sched.recipients = patch.recipients;
    if (patch.format !== undefined) sched.format = patch.format;
    if (patch.scope !== undefined) sched.scope = patch.scope;
    if (patch.enabled !== undefined) {
      sched.enabled = patch.enabled;
      sched.nextRunAt = sched.enabled ? nextCronDate() : undefined;
    }
    sched.updatedAt = new Date().toISOString();
    return sched;
  },

  deleteReportSchedule(id: string): void {
    if (!getState().reportSchedules.delete(id)) throw new Error("not found");
  },

  runReportScheduleNow(id: string): Report {
    const sched = getState().reportSchedules.get(id);
    if (!sched) throw new Error("not found");
    const report = this.createReport({
      projectId: sched.projectId,
      templateId: sched.templateId,
      name: sched.name,
      format: sched.format,
      scope: sched.scope,
    });
    const now = new Date().toISOString();
    sched.lastRunAt = now;
    sched.nextRunAt = sched.enabled ? nextCronDate() : undefined;
    sched.updatedAt = now;
    return report;
  },

  listPlugins() {
    return [
      { id: "rules", type: "validator" },
      { id: "tag-signatures", type: "validator" },
      { id: "consent-matrix", type: "validator" },
      { id: "example-node-validator", type: "validator" },
    ];
  },

  listAPIKeys(projectId?: string): StoredAPIKey[] {
    const keys = [...getState().apiKeys.values()];
    return projectId ? keys.filter((k) => k.projectId === projectId) : keys;
  },

  createAPIKey(input: { projectId?: string; name: string; roles?: string[]; expiresAt?: string }) {
    const name = (input.name || "").trim();
    if (!name) throw new Error("name is required");
    const token = `pg_${crypto.randomBytes(18).toString("hex")}`;
    const key: StoredAPIKey = {
      id: newId("key"),
      projectId: input.projectId,
      name,
      prefix: token.slice(0, 10),
      roles: input.roles?.length ? input.roles : ["writer"],
      enabled: true,
      expiresAt: input.expiresAt,
      createdAt: new Date().toISOString(),
    };
    getState().apiKeys.set(key.id, key);
    return { key, token };
  },

  updateAPIKey(id: string, patch: { name?: string; roles?: string[]; enabled?: boolean }): StoredAPIKey {
    const key = getState().apiKeys.get(id);
    if (!key) throw new Error("not found");
    if (patch.name !== undefined) key.name = patch.name;
    if (patch.roles !== undefined) key.roles = patch.roles;
    if (patch.enabled !== undefined) key.enabled = patch.enabled;
    return key;
  },

  deleteAPIKey(id: string): void {
    if (!getState().apiKeys.delete(id)) throw new Error("not found");
  },
};
