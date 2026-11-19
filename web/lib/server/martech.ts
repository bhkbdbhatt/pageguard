import type { Cookie, NetworkRequest, Tag } from "../api";

export interface VendorDef {
  key: string;
  display: string;
  hosts: string[];
  tagHints: string[];
}

export const VENDORS: VendorDef[] = [
  { key: "adobe", display: "Adobe", hosts: ["adobedc.net", "demdex.net", "omtrdc.net", "2o7.net", "everesttech.net", "adobe.com", "adobedtm.com"], tagHints: ["adobe", "ecid", "launch", "at.js", "appmeasurement"] },
  { key: "ga4", display: "GA4", hosts: ["google-analytics.com", "analytics.google.com", "googletagmanager.com", "google.com"], tagHints: ["google", "ga4", "gtag", "analytics", "gtm"] },
  { key: "meta", display: "Meta", hosts: ["facebook.com", "facebook.net", "fbcdn.net", "connect.facebook.net"], tagHints: ["meta", "facebook", "fbevents", "fbq"] },
  { key: "onetrust", display: "OneTrust", hosts: ["onetrust.com", "cookielaw.org", "optanon.blob.core.windows.net"], tagHints: ["onetrust", "optanon", "cookielaw"] },
  { key: "tiktok", display: "TikTok", hosts: ["analytics.tiktok.com", "tiktok.com"], tagHints: ["tiktok", "ttq"] },
  { key: "linkedin", display: "LinkedIn", hosts: ["snap.licdn.com", "px.ads.linkedin.com", "licdn.com"], tagHints: ["linkedin", "licdn"] },
  { key: "pinterest", display: "Pinterest", hosts: ["ct.pinterest.com", "pinterest.com"], tagHints: ["pinterest", "pintrk"] },
  { key: "snap", display: "Snap", hosts: ["sc-static.net", "tr.snapchat.com", "snapchat.com"], tagHints: ["snapchat", "snaptr"] },
  { key: "x", display: "X", hosts: ["static.ads-twitter.com", "analytics.twitter.com", "twitter.com", "x.com"], tagHints: ["twitter", "twq"] },
  { key: "amazon", display: "Amazon", hosts: ["amazon-adsystem.com", "assoc-amazon.com"], tagHints: ["amazon-adsystem", "amazon"] },
  { key: "criteo", display: "Criteo", hosts: ["criteo.com", "criteo.net"], tagHints: ["criteo"] },
  { key: "taboola", display: "Taboola", hosts: ["taboola.com"], tagHints: ["taboola"] },
  { key: "outbrain", display: "Outbrain", hosts: ["outbrain.com"], tagHints: ["outbrain"] },
  { key: "hotjar", display: "Hotjar", hosts: ["hotjar.com", "hotjar.io"], tagHints: ["hotjar", "_hjsettings"] },
  { key: "heap", display: "Heap", hosts: ["heap.io", "heapanalytics.com"], tagHints: ["heap"] },
  { key: "amplitude", display: "Amplitude", hosts: ["amplitude.com"], tagHints: ["amplitude"] },
  { key: "fullstory", display: "FullStory", hosts: ["fullstory.com", "fs.fullstory.com"], tagHints: ["fullstory"] },
  { key: "segment", display: "Segment", hosts: ["segment.io", "segment.com", "cdn.segment.com"], tagHints: ["segment"] },
  { key: "klaviyo", display: "Klaviyo", hosts: ["klaviyo.com", "static.klaviyo.com"], tagHints: ["klaviyo"] },
  { key: "braze", display: "Braze", hosts: ["braze.com", "appboy.com"], tagHints: ["braze", "appboy"] },
  { key: "mailchimp", display: "Mailchimp", hosts: ["mailchimp.com", "chimpstatic.com"], tagHints: ["mailchimp"] },
  { key: "cookiebot", display: "Cookiebot", hosts: ["cookiebot.com", "cookiebot.eu"], tagHints: ["cookiebot"] },
  { key: "usercentrics", display: "Usercentrics", hosts: ["usercentrics.eu", "usercentrics.com"], tagHints: ["usercentrics"] },
  { key: "didomi", display: "Didomi", hosts: ["didomi.io"], tagHints: ["didomi"] },
  { key: "tealium", display: "Tealium", hosts: ["tealiumiq.com", "tags.tiqcdn.com"], tagHints: ["tealium", "utag"] },
];

export function hostOfURL(raw: string): string {
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function detectHost(host: string): string {
  const h = host.trim().toLowerCase();
  if (!h) return "";
  for (const v of VENDORS) {
    for (const suffix of v.hosts) {
      if (h === suffix || h.endsWith(`.${suffix}`)) {
        return v.display;
      }
    }
  }
  return "";
}

export function detectTagVendor(tag: Tag): string {
  const haystack = [tag.vendor, tag.name, tag.id, tag.evidence].join(" ").toLowerCase();
  for (const v of VENDORS) {
    if (tag.vendor.toLowerCase() === v.display.toLowerCase() || tag.vendor.toLowerCase() === v.key.toLowerCase()) {
      return v.display;
    }
    for (const hint of v.tagHints) {
      if (haystack.includes(hint)) return v.display;
    }
  }
  return tag.vendor || "Other";
}

export function matchVendor(vendor: string, value: string): boolean {
  const lowerVendor = vendor.toLowerCase();
  const def = VENDORS.find((v) => v.key.toLowerCase() === lowerVendor || v.display.toLowerCase() === lowerVendor);
  const haystack = value.toLowerCase();
  if (!def) {
    return haystack.includes(lowerVendor);
  }
  for (const h of def.hosts) {
    if (haystack === h || haystack.endsWith(`.${h}`) || haystack.includes(h)) return true;
  }
  for (const hint of def.tagHints) {
    if (haystack.includes(hint)) return true;
  }
  return false;
}

export function isTrackerRequest(req: NetworkRequest): boolean {
  const rt = (req.resourceType || "").toLowerCase();
  const allowedTypes = new Set(["image", "script", "xhr", "fetch", "ping", "beacon", "websocket"]);
  const detected = detectHost(req.host || hostOfURL(req.url));
  if (!allowedTypes.has(rt) && !detected) {
    return false;
  }
  if (detected) return true;
  if (!req.thirdParty) return false;
  const lowUrl = (req.url || "").toLowerCase();
  if (lowUrl.includes("collect") || lowUrl.includes("beacon") || lowUrl.includes("track")) {
    return true;
  }
  return rt === "xhr" || rt === "fetch" || rt === "image";
}

export function isConsentHost(host: string): boolean {
  const v = detectHost(host);
  return v === "OneTrust" || v === "Cookiebot" || v === "Usercentrics" || v === "Didomi";
}

export function isEssentialCookie(name: string): boolean {
  const n = name.toLowerCase();
  return ["session", "csrf", "xsrf", "auth", "token", "consent", "optanon", "onetrust", "cookie"].some((k) => n.includes(k));
}

export function nonEssentialCookies(cookies: Cookie[]): Cookie[] {
  return cookies.filter((c) => !isEssentialCookie(c.name) && (!c.firstParty || detectHost(c.domain) !== ""));
}

interface TagSignature {
  id: string;
  vendor: string;
  name: string;
  category: string;
  domains: string[];
  snippets: string[];
}

const DEFAULT_SIGNATURES: TagSignature[] = [
  { id: "google-analytics-4", vendor: "Google", name: "Google Analytics 4", category: "analytics", domains: ["google-analytics.com", "analytics.google.com", "googletagmanager.com"], snippets: ["gtag(", "googletagmanager.com/gtag/js", "/g/collect"] },
  { id: "google-tag-manager", vendor: "Google", name: "Google Tag Manager", category: "tag_manager", domains: ["googletagmanager.com"], snippets: ["googletagmanager.com/gtm.js", "dataLayer"] },
  { id: "google-ads", vendor: "Google", name: "Google Ads / DoubleClick", category: "advertising", domains: ["doubleclick.net", "googleadservices.com", "googlesyndication.com"], snippets: [] },
  { id: "meta-pixel", vendor: "Meta", name: "Meta Pixel", category: "advertising", domains: ["connect.facebook.net", "facebook.com/tr"], snippets: ["fbq(", "connect.facebook.net/en_US/fbevents.js"] },
  { id: "hotjar", vendor: "Hotjar", name: "Hotjar", category: "analytics", domains: ["hotjar.com", "hotjar.io"], snippets: ["hj(", "_hjsettings"] },
  { id: "segment", vendor: "Twilio", name: "Segment", category: "cdp", domains: ["segment.io", "segment.com", "cdn.segment.com"], snippets: ["analytics.load(", "analytics.track("] },
  { id: "mixpanel", vendor: "Mixpanel", name: "Mixpanel", category: "analytics", domains: ["mixpanel.com", "mxpanel.com"], snippets: ["mixpanel.init("] },
  { id: "linkedin-insight", vendor: "LinkedIn", name: "LinkedIn Insight Tag", category: "advertising", domains: ["snap.licdn.com", "px.ads.linkedin.com"], snippets: ["_linkedin_partner_id"] },
  { id: "tiktok-pixel", vendor: "TikTok", name: "TikTok Pixel", category: "advertising", domains: ["analytics.tiktok.com"], snippets: ["ttq.load("] },
  { id: "adobe-analytics", vendor: "Adobe", name: "Adobe Analytics", category: "analytics", domains: ["omtrdc.net", "adobedtm.com", "2o7.net"], snippets: ["s.t(", "adobe_datalayer"] },
  { id: "onetrust", vendor: "OneTrust", name: "OneTrust Consent", category: "consent", domains: ["cookielaw.org", "onetrust.com"], snippets: ["otconsent", "onetrust"] },
  { id: "hubspot", vendor: "HubSpot", name: "HubSpot", category: "analytics", domains: ["hs-scripts.com", "hubspot.com", "hs-analytics.net"], snippets: ["_hsq"] },
  { id: "cloudflare-insights", vendor: "Cloudflare", name: "Cloudflare Web Analytics", category: "analytics", domains: ["cloudflareinsights.com"], snippets: [] },
  { id: "sentry", vendor: "Sentry", name: "Sentry", category: "monitoring", domains: ["sentry-cdn.com", "sentry.io"], snippets: ["sentry.init(", "sentry_dsn"] },
  { id: "newrelic", vendor: "New Relic", name: "New Relic Browser", category: "monitoring", domains: ["nr-data.net", "js-agent.newrelic.com"], snippets: ["newrelic"] },
  { id: "microsoft-clarity", vendor: "Microsoft", name: "Microsoft Clarity", category: "analytics", domains: ["clarity.ms"], snippets: ["clarity("] },
  { id: "heap", vendor: "Heap", name: "Heap", category: "analytics", domains: ["heap.io", "heapanalytics.com"], snippets: ["heap.load("] },
  { id: "amplitude", vendor: "Amplitude", name: "Amplitude", category: "analytics", domains: ["amplitude.com"], snippets: ["amplitude.init("] },
  { id: "fullstory", vendor: "FullStory", name: "FullStory", category: "analytics", domains: ["fullstory.com", "fs.fullstory.com"], snippets: ["fullstory"] },
  { id: "logrocket", vendor: "LogRocket", name: "LogRocket", category: "monitoring", domains: ["logrocket.com", "lr-ingest.com"], snippets: ["logrocket"] },
  { id: "contentsquare", vendor: "Contentsquare", name: "Contentsquare", category: "analytics", domains: ["contentsquare.net"], snippets: ["contentsquare"] },
  { id: "quantcast", vendor: "Quantcast", name: "Quantcast", category: "advertising", domains: ["quantserve.com", "quantcast.com"], snippets: ["quantserve"] },
  { id: "comscore", vendor: "Comscore", name: "Comscore", category: "analytics", domains: ["scorecardresearch.com", "comscore.com"], snippets: ["scorecardresearch"] },
  { id: "tealium", vendor: "Tealium", name: "Tealium iQ", category: "tag_manager", domains: ["tealiumiq.com", "tags.tiqcdn.com"], snippets: ["utag.js"] },
  { id: "optimizely", vendor: "Optimizely", name: "Optimizely", category: "analytics", domains: ["optimizely.com"], snippets: ["optimizely"] },
  { id: "vwo", vendor: "VWO", name: "VWO", category: "analytics", domains: ["visualwebsiteoptimizer.com", "vwo.com"], snippets: ["vwo"] },
  { id: "ab-tasty", vendor: "AB Tasty", name: "AB Tasty", category: "analytics", domains: ["abtasty.com"], snippets: ["abtasty"] },
  { id: "braze", vendor: "Braze", name: "Braze", category: "cdp", domains: ["braze.com", "appboy.com"], snippets: ["appboy"] },
  { id: "klaviyo", vendor: "Klaviyo", name: "Klaviyo", category: "cdp", domains: ["klaviyo.com", "static.klaviyo.com"], snippets: ["klaviyo"] },
  { id: "mailchimp", vendor: "Mailchimp", name: "Mailchimp", category: "cdp", domains: ["mailchimp.com", "chimpstatic.com"], snippets: ["mailchimp"] },
  { id: "bing-ads", vendor: "Microsoft", name: "Microsoft Advertising", category: "advertising", domains: ["bat.bing.com"], snippets: ["bat.bing.com"] },
  { id: "pinterest-tag", vendor: "Pinterest", name: "Pinterest Tag", category: "advertising", domains: ["ct.pinterest.com"], snippets: ["pintrk("] },
  { id: "snap-pixel", vendor: "Snap", name: "Snap Pixel", category: "advertising", domains: ["sc-static.net", "tr.snapchat.com"], snippets: ["snaptr("] },
  { id: "reddit-pixel", vendor: "Reddit", name: "Reddit Pixel", category: "advertising", domains: ["redditstatic.com", "alb.reddit.com"], snippets: ["rdt("] },
  { id: "twitter-pixel", vendor: "X", name: "X Pixel", category: "advertising", domains: ["static.ads-twitter.com", "analytics.twitter.com"], snippets: ["twq("] },
  { id: "amazon-ads", vendor: "Amazon", name: "Amazon Ads", category: "advertising", domains: ["amazon-adsystem.com", "assoc-amazon.com"], snippets: ["amazon-adsystem"] },
  { id: "criteo", vendor: "Criteo", name: "Criteo", category: "advertising", domains: ["criteo.com", "criteo.net"], snippets: ["criteo"] },
  { id: "taboola", vendor: "Taboola", name: "Taboola", category: "advertising", domains: ["taboola.com"], snippets: ["taboola"] },
  { id: "outbrain", vendor: "Outbrain", name: "Outbrain", category: "advertising", domains: ["outbrain.com"], snippets: ["outbrain"] },
  { id: "cookiebot", vendor: "Cookiebot", name: "Cookiebot", category: "consent", domains: ["cookiebot.com", "cookiebot.eu"], snippets: ["cookiebot"] },
  { id: "usercentrics", vendor: "Usercentrics", name: "Usercentrics", category: "consent", domains: ["usercentrics.eu", "usercentrics.com"], snippets: ["usercentrics"] },
  { id: "didomi", vendor: "Didomi", name: "Didomi", category: "consent", domains: ["didomi.io"], snippets: ["didomi"] },
  { id: "intercom", vendor: "Intercom", name: "Intercom", category: "social", domains: ["intercom.io", "intercomcdn.com", "intercom.com"], snippets: ["intercom"] },
  { id: "zendesk", vendor: "Zendesk", name: "Zendesk", category: "social", domains: ["zendesk.com", "zdassets.com"], snippets: ["zendesk"] },
  { id: "snowplow", vendor: "Snowplow", name: "Snowplow", category: "analytics", domains: ["snowplow.io", "snowplowanalytics.com"], snippets: ["snowplow"] },
  { id: "rudderstack", vendor: "RudderStack", name: "RudderStack", category: "cdp", domains: ["rudderstack.com", "rudderlabs.com"], snippets: ["rudderanalytics"] },
  { id: "mparticle", vendor: "mParticle", name: "mParticle", category: "cdp", domains: ["mparticle.com"], snippets: ["mparticle"] },
];

export function detectTags(html: string, requests: NetworkRequest[]): Tag[] {
  const htmlLower = html.toLowerCase();
  const hosts = requests.map((r) => (r.host || hostOfURL(r.url)).toLowerCase());
  const byId = new Map<string, Tag>();

  for (const sig of DEFAULT_SIGNATURES) {
    let evidence = "";
    let confidence = 0;

    for (const dom of sig.domains) {
      const matchedHost = hosts.find((h) => h.includes(dom));
      if (matchedHost) {
        evidence = `request host ${matchedHost}`;
        confidence = 0.95;
        break;
      }
    }

    if (confidence === 0) {
      for (const snip of sig.snippets) {
        if (htmlLower.includes(snip.toLowerCase())) {
          evidence = `page source contains ${snip}`;
          confidence = 0.6;
          break;
        }
      }
    }

    if (confidence === 0) continue;
    const tag: Tag = {
      id: sig.id,
      vendor: sig.vendor,
      name: sig.name,
      category: sig.category,
      evidence,
      confidence,
    };
    const existing = byId.get(sig.id);
    if (!existing || tag.confidence > existing.confidence) {
      byId.set(sig.id, tag);
    }
  }

  return [...byId.values()].sort((a, b) => (b.confidence !== a.confidence ? b.confidence - a.confidence : a.id.localeCompare(b.id)));
}

function attrMatches(html: string, tag: string, attr: string): string[] {
  const re = new RegExp(`<${tag}\\b[^>]*?\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "gi");
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const val = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (val) out.push(val);
  }
  return out;
}

function resolveHttpRef(base: string, ref: string): string | null {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  const low = trimmed.toLowerCase();
  if (["javascript:", "mailto:", "tel:", "data:", "blob:", "about:"].some((p) => low.startsWith(p))) {
    return null;
  }
  try {
    const u = new URL(trimmed, base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.hash = "";
    return u.toString();
  } catch {
    return null;
  }
}

export interface ExtractedLinks {
  documents: string[];
  stylesheets: string[];
  scripts: string[];
  images: string[];
  iframes: string[];
  all: string[];
}

export function extractLinks(baseUrl: string, html: string): ExtractedLinks {
  const resolveList = (refs: string[]) =>
    refs.map((r) => resolveHttpRef(baseUrl, r)).filter((u): u is string => u !== null);

  const documents = resolveList(attrMatches(html, "a", "href"));
  const stylesheets = resolveList(attrMatches(html, "link", "href"));
  const scripts = resolveList(attrMatches(html, "script", "src"));
  const images = resolveList(attrMatches(html, "img", "src"));
  const iframes = resolveList(attrMatches(html, "iframe", "src"));
  const all = [...new Set([...documents, ...stylesheets, ...scripts, ...images, ...iframes])];
  return { documents, stylesheets, scripts, images, iframes, all };
}

export function extractTitle(html: string): string {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return m ? m[1].replace(/\s+/g, " ").trim() : "";
}

export function extractMetaDescription(html: string): string {
  const m = /<meta\b[^>]*\bname\s*=\s*["']description["'][^>]*\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(html);
  return m ? (m[1] ?? m[2] ?? m[3] ?? "").trim() : "";
}
