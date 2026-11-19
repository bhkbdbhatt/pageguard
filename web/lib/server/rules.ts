import type {
  AuditRule,
  AuditRuleInput,
  Finding,
  RuleEvaluation,
  RuleOperator,
  RuleStat,
  RuleTarget,
  ScanResult,
  Severity,
} from "../api";
import { hostOfURL, isTrackerRequest, matchVendor } from "./martech";

export interface EvalResult {
  rule: AuditRule;
  status: "pass" | "fail" | "skipped";
  reason?: string;
  evidence: Record<string, unknown>;
}

interface Observation {
  present: boolean;
  value: string;
  source: string;
}

const TARGET_ALIASES: Record<string, RuleTarget> = {
  request: "request",
  beacon: "beacon",
  cookie: "cookie",
  tag: "tag",
  event: "event",
  datalayer: "event",
  network: "network",
  page: "page",
  script: "tag",
};

const VALID_OPERATORS = new Set<RuleOperator>([
  "exists",
  "not_exists",
  "equals",
  "not_equals",
  "matches",
  "not_matches",
]);

const VALID_SEVERITIES = new Set<Severity>(["info", "low", "medium", "high", "critical"]);

export function validateAndNormalizeRule(input: AuditRuleInput): AuditRuleInput & { target: RuleTarget; severity: Severity } {
  const name = (input.name || "").trim();
  if (!name) throw new Error("rule name is required");

  const canonicalTarget = TARGET_ALIASES[String(input.target || "").toLowerCase()];
  if (!canonicalTarget) {
    throw new Error("target must be one of beacon, cookie, event, network, page, request or tag");
  }
  if (!VALID_OPERATORS.has(input.operator)) {
    throw new Error(`unsupported operator "${input.operator}"`);
  }
  const severity: Severity = input.severity || "medium";
  if (!VALID_SEVERITIES.has(severity)) {
    throw new Error(`unsupported severity "${severity}"`);
  }
  if (input.urlPattern) {
    try {
      new RegExp(input.urlPattern);
    } catch {
      throw new Error("invalid urlPattern regex");
    }
  }
  if (input.operator === "equals" || input.operator === "not_equals") {
    if (!input.expected) throw new Error(`expected value is required for ${input.operator}`);
  }
  if (input.operator === "matches" || input.operator === "not_matches") {
    if (!input.expected) throw new Error(`expected pattern is required for ${input.operator}`);
    try {
      new RegExp(input.expected);
    } catch {
      throw new Error("invalid expected pattern regex");
    }
  }
  if (canonicalTarget === "request" && !(input.parameter || "").trim()) {
    throw new Error("request rules require a parameter");
  }
  if (canonicalTarget === "event" && !(input.parameter || "").trim() && !(input.event || "").trim()) {
    throw new Error("event rules require an event name or parameter");
  }
  return {
    ...input,
    name,
    target: canonicalTarget,
    severity,
  };
}

function flattenObject(prefix: string, val: unknown, out: Record<string, unknown>): void {
  if (Array.isArray(val)) {
    val.forEach((item, idx) => flattenObject(`${prefix}.${idx}`, item, out));
  } else if (val && typeof val === "object") {
    for (const [k, v] of Object.entries(val)) {
      flattenObject(prefix ? `${prefix}.${k}` : k, v, out);
    }
  } else if (prefix) {
    out[prefix] = val;
  }
}

function urlMatches(pattern: string, raw: string): boolean {
  if (!pattern) return true;
  try {
    return new RegExp(pattern).test(raw);
  } catch {
    return true;
  }
}

function requestObservations(rule: AuditRule, sr: ScanResult, trackersOnly: boolean): Observation[] {
  const param = (rule.parameter || "").trim();
  const out: Observation[] = [];
  for (const req of sr.requests ?? []) {
    if (trackersOnly && !isTrackerRequest(req)) continue;
    const host = req.host || hostOfURL(req.url);
    if (rule.vendor && !matchVendor(rule.vendor, host)) continue;
    if (!param) {
      out.push({ present: true, value: host, source: req.url });
      continue;
    }
    try {
      const u = new URL(req.url);
      const vals = u.searchParams.getAll(param);
      if (vals.length === 0) {
        out.push({ present: false, value: "", source: req.url });
      } else {
        for (const v of vals) out.push({ present: true, value: v, source: req.url });
      }
    } catch {
      /* ignore unparseable URL */
    }
  }
  return out;
}

function eventObservations(rule: AuditRule, sr: ScanResult): Observation[] {
  const out: Observation[] = [];
  for (const entry of sr.dataLayer ?? []) {
    const flat: Record<string, unknown> = {};
    let decoded = entry.value;
    if (typeof decoded === "string" && (decoded.startsWith("{") || decoded.startsWith("["))) {
      try {
        decoded = JSON.parse(decoded);
      } catch {
        /* keep string */
      }
    }
    if (decoded !== undefined) {
      flattenObject("", decoded, flat);
    }
    if (entry.name) {
      flat._entry = entry.name;
      if (!("event" in flat)) flat.event = entry.name;
    }
    if (rule.event) {
      const evName = typeof flat.event === "string" ? flat.event : "";
      if (evName.toLowerCase() !== rule.event.toLowerCase() && (entry.name || "").toLowerCase() !== rule.event.toLowerCase()) {
        continue;
      }
    }
    const key = rule.parameter || "event";
    if (!(key in flat)) {
      out.push({ present: false, value: "", source: entry.name });
    } else {
      const v = flat[key];
      out.push({ present: true, value: v === null || v === undefined ? "" : String(v), source: entry.name });
    }
  }
  return out;
}

function tagObservations(rule: AuditRule, sr: ScanResult): Observation[] {
  const out: Observation[] = [];
  const param = (rule.parameter || "").toLowerCase();
  for (const tag of sr.tags ?? []) {
    if (rule.vendor) {
      const hay = [tag.vendor, tag.name, tag.id, tag.evidence].join(" ");
      if (!matchVendor(rule.vendor, hay)) continue;
    }
    if (param && !`${tag.id} ${tag.name} ${tag.evidence}`.toLowerCase().includes(param)) continue;
    out.push({ present: true, value: tag.name, source: tag.evidence });
  }
  return out;
}

function cookieObservations(rule: AuditRule, sr: ScanResult): Observation[] {
  const out: Observation[] = [];
  const param = (rule.parameter || "").toLowerCase();
  for (const c of sr.cookies ?? []) {
    if (rule.vendor && !matchVendor(rule.vendor, c.domain)) continue;
    if (param && !c.name.toLowerCase().includes(param)) continue;
    out.push({ present: true, value: c.name, source: c.domain });
  }
  return out;
}

function assertCollection(op: RuleOperator, expected: string, obs: Observation[]): boolean {
  let anyPresent = false;
  let positive = false;
  let re: RegExp | null = null;
  if (op === "matches" || op === "not_matches") {
    try {
      re = new RegExp(expected);
    } catch {
      re = null;
    }
  }
  for (const o of obs) {
    if (o.present) anyPresent = true;
    switch (op) {
      case "exists":
      case "not_exists":
        if (o.present) positive = true;
        break;
      case "equals":
      case "not_equals":
        if (o.present && o.value === expected) positive = true;
        break;
      case "matches":
      case "not_matches":
        if (re && o.present && re.test(o.value)) positive = true;
        break;
    }
  }
  if (op === "exists") return anyPresent;
  if (op === "equals" || op === "matches") return positive;
  if (op === "not_exists" || op === "not_equals" || op === "not_matches") return !positive;
  return false;
}

function failureReason(rule: AuditRule, obs: Observation[]): string {
  if (obs.length === 0) return `no ${rule.target} evidence matched the rule`;
  switch (rule.operator) {
    case "exists":
      return `${rule.target} "${rule.parameter}" was not found`;
    case "equals":
      return `${rule.target} "${rule.parameter}" did not equal "${rule.expected}"`;
    case "matches":
      return `${rule.target} "${rule.parameter}" did not match "${rule.expected}"`;
    case "not_exists":
      return `${rule.target} "${rule.parameter}" is present but should not be`;
    case "not_equals":
      return `${rule.target} "${rule.parameter}" equals forbidden value "${rule.expected}"`;
    case "not_matches":
      return `${rule.target} "${rule.parameter}" matches forbidden pattern "${rule.expected}"`;
  }
}

export function evaluateRule(rule: AuditRule, sr: ScanResult): EvalResult {
  const evidence: Record<string, unknown> = {
    pageUrl: sr.url,
    vendor: rule.vendor,
    target: rule.target,
    parameter: rule.parameter,
    operator: rule.operator,
    expected: rule.expected,
  };
  if (sr.error) {
    return { rule, status: "skipped", reason: "page scan failed", evidence };
  }
  if (!urlMatches(rule.urlPattern, sr.url)) {
    return { rule, status: "skipped", reason: "page URL does not match rule scope", evidence };
  }

  let obs: Observation[] = [];
  switch (rule.target) {
    case "request":
      if (!(rule.parameter || "").trim()) {
        return { rule, status: "skipped", reason: "request rule requires a parameter", evidence };
      }
      obs = requestObservations(rule, sr, false);
      break;
    case "beacon":
      obs = requestObservations(rule, sr, true);
      break;
    case "network":
      obs = requestObservations(rule, sr, false);
      break;
    case "page": {
      const val = sr.finalUrl || sr.url;
      obs = [{ present: Boolean(val), value: val, source: sr.url }];
      break;
    }
    case "event":
    case "datalayer":
      obs = eventObservations(rule, sr);
      break;
    case "tag":
    case "script":
      obs = tagObservations(rule, sr);
      break;
    case "cookie":
      obs = cookieObservations(rule, sr);
      break;
    default:
      return { rule, status: "skipped", reason: `unsupported target "${rule.target}"`, evidence };
  }

  const pass = assertCollection(rule.operator, rule.expected || "", obs);
  evidence.matched = obs.length;
  evidence.samples = obs.slice(0, 3).map((o) => ({ present: o.present, value: o.value, source: o.source }));
  if (pass) {
    return { rule, status: "pass", evidence };
  }
  return { rule, status: "fail", reason: failureReason(rule, obs), evidence };
}

export function evaluateAllRules(rules: AuditRule[], sr: ScanResult): EvalResult[] {
  return rules.filter((r) => r.enabled).map((r) => evaluateRule(r, sr));
}

export function pageHealth(results: EvalResult[]): { passed: boolean; evaluated: number } {
  let passed = true;
  let evaluated = 0;
  for (const res of results) {
    if (res.status === "skipped") continue;
    evaluated++;
    if (res.status === "fail") passed = false;
  }
  return { passed, evaluated };
}

export function healthFromFindings(findings: Finding[]): number {
  let penalty = 0;
  for (const f of findings) {
    if (f.severity === "critical") penalty += 10;
    else if (f.severity === "high") penalty += 5;
    else if (f.severity === "medium") penalty += 2;
    else if (f.severity === "low") penalty += 1;
  }
  return Math.max(0, 100 - penalty);
}

export function summarizeRuleResults(allRules: AuditRule[], byPage: Map<string, EvalResult[]>) {
  const stats = new Map<string, RuleStat>();
  for (const r of allRules) {
    stats.set(r.id, { rule: r, passed: 0, failed: 0, skipped: 0, passRate: 0 });
  }
  let pageEvaluated = 0;
  let pagePassed = 0;
  for (const results of byPage.values()) {
    const ph = pageHealth(results);
    if (ph.evaluated > 0) {
      pageEvaluated++;
      if (ph.passed) pagePassed++;
    }
    for (const res of results) {
      const st = stats.get(res.rule.id);
      if (!st) continue;
      if (res.status === "pass") st.passed++;
      else if (res.status === "fail") st.failed++;
      else st.skipped++;
    }
  }
  let evaluated = 0;
  let passed = 0;
  let failed = 0;
  const vendorPass: Record<string, number> = {};
  const vendorTotal: Record<string, number> = {};
  const ruleStats: RuleStat[] = [];

  for (const st of stats.values()) {
    passed += st.passed;
    failed += st.failed;
    evaluated += st.passed + st.failed;
    if (st.rule.vendor) {
      vendorPass[st.rule.vendor] = (vendorPass[st.rule.vendor] ?? 0) + st.passed;
      vendorTotal[st.rule.vendor] = (vendorTotal[st.rule.vendor] ?? 0) + st.passed + st.failed;
    }
    if (st.passed + st.failed > 0) {
      st.passRate = (st.passed / (st.passed + st.failed)) * 100;
    }
    ruleStats.push(st);
  }

  const vendorScores: Record<string, number> = {};
  for (const [v, tot] of Object.entries(vendorTotal)) {
    if (tot > 0) vendorScores[v] = (vendorPass[v] / tot) * 100;
  }

  return {
    totalRules: stats.size,
    evaluated,
    passed,
    failed,
    vendorScores,
    healthScore: pageEvaluated > 0 ? (pagePassed / pageEvaluated) * 100 : 0,
    ruleStats,
  };
}

export function toRuleEvaluation(res: EvalResult): RuleEvaluation {
  return {
    ruleId: res.rule.id,
    name: res.rule.name,
    vendor: res.rule.vendor,
    target: res.rule.target,
    severity: res.rule.severity,
    status: res.status,
    reason: res.reason,
    evidence: res.evidence,
  };
}

export const STARTER_RULES: AuditRuleInput[] = [
  {
    name: "OneTrust CMP present",
    vendor: "OneTrust",
    target: "tag",
    operator: "exists",
    severity: "critical",
    description: "A consent management platform tag must load on every page.",
  },
  {
    name: "Require Adobe ECID tag",
    vendor: "Adobe",
    target: "tag",
    operator: "exists",
    severity: "high",
    description: "Adobe Experience Cloud ID must initialise.",
  },
  {
    name: "GA4 collects client_id",
    vendor: "GA4",
    target: "request",
    parameter: "cid",
    operator: "exists",
    severity: "high",
    description: "GA4 collect requests should include the client identifier.",
  },
  {
    name: "Block unconsented Meta pixel",
    vendor: "Meta",
    target: "request",
    parameter: "ev",
    operator: "not_exists",
    severity: "critical",
    description: "No Meta pixel event should fire before consent.",
  },
  {
    name: "No email addresses in analytics",
    vendor: "GA4",
    target: "request",
    parameter: "email",
    operator: "not_matches",
    expected: "^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$",
    severity: "critical",
    description: "Analytics requests must not carry raw email addresses.",
  },
  {
    name: "Purchase event has transaction id",
    target: "event",
    event: "purchase",
    parameter: "ecommerce.transaction_id",
    operator: "exists",
    severity: "medium",
    description: "Purchase data layer events must carry a transaction id.",
  },
];
