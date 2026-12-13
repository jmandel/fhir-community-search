/**
 * Pure text helpers for Confluence storage-format bodies: plain-text
 * projection, page-kind classification, and reference extraction.
 */

import { createHash } from "crypto";

export const BASE_URL = "https://confluence.hl7.org";

export interface ApiUser {
  type?: string;
  username?: string;
  userKey?: string;
  displayName?: string;
}

export interface ApiPage {
  id: string;
  title: string;
  status?: string;
  type?: string;
  space?: { key?: string; name?: string };
  version?: { number?: number; when?: string; message?: string; minorEdit?: boolean; by?: ApiUser };
  history?: { createdBy?: ApiUser; createdDate?: string };
  ancestors?: Array<{ id: string; title: string; type?: string }>;
  extensions?: { position?: number | string | null; location?: string; resolution?: any; inlineProperties?: any; mediaType?: string; fileSize?: number; comment?: string };
  metadata?: { labels?: { results?: Array<{ name?: string; label?: string; prefix?: string }> }; mediaType?: string; comment?: string };
  body?: { storage?: { value?: string }; export_view?: { value?: string } };
  container?: { id: string; type?: string; title?: string };
  restrictions?: { read?: { restrictions?: { user?: { results?: any[] }; group?: { results?: Array<{ name?: string }> } } } };
  _links?: { webui?: string; download?: string };
}

export interface RefRow {
  type: string;
  value: string;
  url: string;
  context: string;
}

export function labelsFor(page: ApiPage): string[] {
  return (page.metadata?.labels?.results || [])
    .map(label => label.name || label.label)
    .filter((label): label is string => Boolean(label));
}

export function ancestorsFor(page: ApiPage): Array<{ id: string; title: string }> {
  return page.ancestors || [];
}

export function decodeEntities(text: string): string {
  const named: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
  };

  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&([a-z]+);/gi, (match, name) => named[name.toLowerCase()] ?? match);
}

function stripMarkup(fragment: string): string {
  return decodeEntities(fragment)
    .replace(/<ri:page\b[^>]*\bri:content-title="([^"]+)"[^>]*\/?>/gi, " $1 ")
    .replace(/<ri:url\b[^>]*\bri:value="([^"]+)"[^>]*\/?>/gi, " $1 ")
    .replace(/<a\b[^>]*\bhref="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, " $2 $1 ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function macroParams(body: string): Map<string, string> {
  const params = new Map<string, string>();
  body.replace(/<ac:parameter\b[^>]*\bac:name="([^"]+)"[^>]*>([\s\S]*?)<\/ac:parameter>/gi, (_, name, value) => {
    params.set(String(name).toLowerCase(), stripMarkup(value));
    return "";
  });
  return params;
}

function simplifyTaskMacro(body: string): string {
  const status = stripMarkup(body.match(/<ac:task-status\b[^>]*>([\s\S]*?)<\/ac:task-status>/i)?.[1] || "");
  const taskBody = stripMarkup(body.match(/<ac:task-body\b[^>]*>([\s\S]*?)<\/ac:task-body>/i)?.[1] || body);
  const token = status ? `[task:${status}]` : "[task]";
  return ` ${token} ${taskBody} `;
}

function simplifyStructuredMacro(match: string, attrs: string, body: string): string {
  const macroName = attrs.match(/\bac:name="([^"]+)"/i)?.[1]?.toLowerCase() || "unknown";
  const params = macroParams(body);
  const bodyWithoutParams = body.replace(/<ac:parameter\b[^>]*\bac:name="([^"]+)"[^>]*>[\s\S]*?<\/ac:parameter>/gi, " ");
  const bodyText = stripMarkup(bodyWithoutParams);

  if (macroName === "jira") {
    const keys = new Set<string>();
    for (const value of [params.get("key"), params.get("keys"), bodyText]) {
      for (const key of (value || "").match(/\b[A-Z][A-Z0-9]+-\d+\b/g) || []) {
        keys.add(key.toUpperCase());
      }
    }
    return keys.size ? ` ${[...keys].map(key => `jira:${key}`).join(" ")} ` : " [macro:jira] ";
  }

  if (macroName === "jiraissues") {
    const jql = params.get("jqlquery") || params.get("jql") || "";
    const keys = [...new Set((jql.match(/\b[A-Z][A-Z0-9]+-\d+\b/g) || []).map(key => key.toUpperCase()))];
    return keys.length ? ` ${keys.map(key => `jira:${key}`).join(" ")} ` : " [macro:jiraissues] ";
  }

  if (macroName === "status") {
    const title = params.get("title") || bodyText;
    return title ? ` [status:${title}] ` : " [status] ";
  }

  if (["attachments", "children", "contentbylabel", "pagetree", "recently-updated", "toc", "view-file"].includes(macroName)) {
    return ` [macro:${macroName}] `;
  }

  if (["info", "note", "panel", "tip", "warning"].includes(macroName)) {
    const title = params.get("title");
    return ` ${title ? `[${macroName}:${title}] ` : `[${macroName}] `}${bodyText} `;
  }

  const meaningfulParams = [...params.entries()]
    .filter(([name, value]) => value && !["server", "serverid"].includes(name))
    .map(([name, value]) => `${name}: ${value}`);
  const text = [...meaningfulParams, bodyText].filter(Boolean).join(" ");
  return ` [macro:${macroName}] ${text} `;
}

export function normalizeBody(storageHtml: string): string {
  return storageHtml
    .replace(/<ac:task\b[^>]*>([\s\S]*?)<\/ac:task>/gi, (_, body) => simplifyTaskMacro(body))
    .replace(/<ac:structured-macro\b([^>]*)>([\s\S]*?)<\/ac:structured-macro>/gi, simplifyStructuredMacro)
    .replace(/<ac:parameter\b[^>]*\bac:name="([^"]+)"[^>]*>([\s\S]*?)<\/ac:parameter>/gi, " $2 ")
    .replace(/<ri:page\b[^>]*\bri:content-title="([^"]+)"[^>]*\/?>/gi, " $1 ")
    .replace(/<ri:url\b[^>]*\bri:value="([^"]+)"[^>]*\/?>/gi, " $1 ")
    .replace(/<a\b[^>]*\bhref="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, " $2 $1 ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&([a-z]+);/gi, (match, name) => ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " }[String(name).toLowerCase()] ?? match))
    .replace(/\s+/g, " ")
    .trim();
}

export function classifyPage(title: string, labels: string[], ancestors: Array<{ title: string }>): string {
  const haystack = `${title} ${labels.join(" ")} ${ancestors.map(a => a.title).join(" ")}`.toLowerCase();

  if (haystack.includes("publication request") || haystack.includes("publication-requests")) {
    return "publication-request";
  }
  if (/\b(minutes?|agenda\s*\/\s*minutes?|conference call|wgm minutes?)\b/.test(haystack)) {
    return "minutes";
  }
  if (/\b(agenda|wgm)\b/.test(haystack)) {
    return "agenda";
  }
  if (/\b(charter|policy|process|governance|voting|mission)\b/.test(haystack)) {
    return "policy";
  }
  if (/\b(project|proposal|design|mapping|workflow|questionnaire|profile|implementation guide)\b/.test(haystack)) {
    return "project";
  }

  return "other";
}

export function hashContent(...parts: Array<string | undefined>): string {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part || "");
  return hash.digest("hex");
}

function contextFor(text: string, start: number, length: number): string {
  const left = Math.max(0, start - 90);
  const right = Math.min(text.length, start + length + 90);
  return text.slice(left, right).replace(/\s+/g, " ").trim();
}

function addMatches(refs: Map<string, RefRow>, text: string, type: string, regex: RegExp, valueTransform = (v: string) => v) {
  for (const match of text.matchAll(regex)) {
    const raw = match[0].replace(/[),.;\]]+$/, "");
    const value = valueTransform(raw);
    const key = `${type}\0${value}\0${type === "jira" || type === "package" ? "" : raw}`;
    if (!refs.has(key)) {
      refs.set(key, {
        type,
        value,
        url: type === "jira" ? `https://jira.hl7.org/browse/${value}` : type === "package" ? "" : raw,
        context: contextFor(text, match.index || 0, raw.length),
      });
    }
  }
}

export function extractRefs(page: ApiPage, plainText: string): RefRow[] {
  const refs = new Map<string, RefRow>();
  const text = [
    page.title,
    page._links?.webui ? `${BASE_URL}${page._links.webui}` : "",
    plainText,
    page.body?.storage?.value || "",
    page.body?.export_view?.value || "",
  ].join("\n");

  addMatches(refs, text, "jira", /\b(?!(?:UTF|ISO|SHA|RFC|HTTP|TLS|XML|JSON|HTML|ASCII|URL)-)[A-Z][A-Z0-9]+-\d+\b/g, value => value.toUpperCase());
  addMatches(refs, text, "zulip", /https?:\/\/chat\.fhir\.org\/[^\s<>"')]+/g);
  addMatches(refs, text, "github", /https?:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:pull|issues|commit|compare)\/[^\s<>"')]+/g);
  addMatches(refs, text, "fhir-url", /https?:\/\/(?:www\.)?(?:hl7\.org\/fhir|build\.fhir\.org)[^\s<>"')]+/g);
  addMatches(refs, text, "confluence", /https?:\/\/confluence\.hl7\.org\/[^\s<>"')]+/g);
  addMatches(refs, text, "package", /\bhl7\.(?!org\b)[a-z0-9]+(?:\.[a-z0-9][a-z0-9-]+){2,}\b/gi, value => value.toLowerCase());

  return [...refs.values()];
}

export interface MacroUse {
  seq: number;
  name: string;
  params: Record<string, string>;
  parentSeq: number | null;
  hasBody: boolean;
}

/**
 * Every structured macro in a storage body, in document order, with its own
 * parameters (not those of nested macros) and its enclosing macro, plus a count
 * of each ac:/ri:/at: element type. Values of parameters that hold markup
 * (e.g. ri:page references) are kept as their inner XML.
 */
export function extractMacros(storage: string): { macros: MacroUse[]; elements: Map<string, number> } {
  const macros: MacroUse[] = [];
  const stack: Array<{ seq: number; name: string; contentStart: number; parentSeq: number | null; children: Array<[number, number]>; openStart: number }> = [];
  const token = /<ac:structured-macro\b([^>]*?)(\/?)>|<\/ac:structured-macro\s*>/g;
  let seq = 0;
  for (const m of storage.matchAll(token)) {
    const at = m.index ?? 0;
    if (m[0].startsWith("</")) {
      const frame = stack.pop();
      if (!frame) continue;
      let own = "";
      let cursor = frame.contentStart;
      for (const [start, end] of frame.children) {
        own += storage.slice(cursor, start);
        cursor = end;
      }
      own += storage.slice(cursor, at);
      const params: Record<string, string> = {};
      for (const p of own.matchAll(/<ac:parameter\b[^>]*\bac:name="([^"]*)"[^>]*>([\s\S]*?)<\/ac:parameter>/g)) {
        const inner = p[2].trim();
        params[p[1]] = (inner.includes("<") ? inner : decodeEntities(inner)).slice(0, 2000);
      }
      for (const p of own.matchAll(/<ac:parameter\b[^>]*\bac:name="([^"]*)"[^>]*\/>/g)) params[p[1]] ??= "";
      macros[frame.seq].params = params;
      macros[frame.seq].hasBody = /<ac:(?:rich-text-body|plain-text-body)\b/.test(own);
      const end = at + m[0].length;
      stack[stack.length - 1]?.children.push([frame.openStart, end]);
      continue;
    }
    const name = m[1].match(/\bac:name="([^"]*)"/)?.[1] || "unknown";
    const parentSeq = stack.length ? stack[stack.length - 1].seq : null;
    macros.push({ seq, name, params: {}, parentSeq, hasBody: false });
    if (m[2] === "/") {
      // Self-closing macro: no parameters or body.
    } else {
      stack.push({ seq, name, contentStart: at + m[0].length, parentSeq, children: [], openStart: at });
    }
    seq++;
  }

  const elements = new Map<string, number>();
  for (const e of storage.matchAll(/<((?:ac|ri|at):[A-Za-z-]+)/g)) {
    elements.set(e[1], (elements.get(e[1]) ?? 0) + 1);
  }
  return { macros, elements };
}
