/**
 * Read a site's cookies from a running Chromium via the DevTools protocol.
 *
 * Uses the browser-level target (Storage.getCookies), so it opens no tab and
 * touches none. The returned Cookie header lives in memory only: callers must
 * never write it to disk or logs.
 */

interface CdpCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  secure: boolean;
}

function domainMatches(cookieDomain: string, host: string): boolean {
  const domain = cookieDomain.replace(/^\./, "").toLowerCase();
  const h = host.toLowerCase();
  return h === domain || h.endsWith(`.${domain}`);
}

async function browserWebSocketUrl(endpoint: string): Promise<string> {
  if (/^wss?:\/\//.test(endpoint)) return endpoint;
  const base = endpoint.replace(/\/+$/, "");
  const response = await fetch(`${base}/json/version`);
  if (!response.ok) throw new Error(`CDP ${base}/json/version: HTTP ${response.status}`);
  const info = await response.json() as { webSocketDebuggerUrl?: string };
  if (!info.webSocketDebuggerUrl) throw new Error(`CDP ${base} did not report a browser WebSocket URL`);
  return info.webSocketDebuggerUrl;
}

function cdpCall(ws: WebSocket, id: number, method: string, params: Record<string, unknown> = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`CDP ${method} timed out`)), 10_000);
    const onMessage = (event: MessageEvent) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id !== id) return;
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      if (msg.error) reject(new Error(`CDP ${method}: ${msg.error.message}`));
      else resolve(msg.result);
    };
    ws.addEventListener("message", onMessage);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

/**
 * Return a Cookie header value for `siteUrl` (e.g. https://confluence.hl7.org),
 * built from the browser's cookie jar. Throws if no cookies match.
 */
export async function cookieHeaderFromCdp(endpoint: string, siteUrl: string): Promise<string> {
  const host = new URL(siteUrl).hostname;
  const wsUrl = await browserWebSocketUrl(endpoint);
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("CDP WebSocket connect timed out")), 10_000);
    ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error(`CDP WebSocket error at ${endpoint}`)); }, { once: true });
  });

  try {
    const result = await cdpCall(ws, 1, "Storage.getCookies");
    const now = Date.now() / 1000;
    const cookies = ((result?.cookies || []) as CdpCookie[])
      .filter(c => domainMatches(c.domain, host))
      .filter(c => c.expires <= 0 || c.expires > now)
      // Longer paths first, as browsers send them.
      .sort((a, b) => b.path.length - a.path.length);
    if (cookies.length === 0) {
      throw new Error(`No ${host} cookies in the browser at ${endpoint}; sign in there first.`);
    }
    const seen = new Set<string>();
    const pairs: string[] = [];
    for (const c of cookies) {
      if (seen.has(c.name)) continue;
      seen.add(c.name);
      pairs.push(`${c.name}=${c.value}`);
    }
    return pairs.join("; ");
  } finally {
    ws.close();
  }
}

/** Cookie names only (safe to print). */
export function cookieNames(header: string): string[] {
  return header.split(/;\s*/).map(pair => pair.split("=")[0]).filter(Boolean);
}
