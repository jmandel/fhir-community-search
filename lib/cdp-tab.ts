/**
 * Run same-origin GET requests inside a dedicated tab of a running Chromium,
 * over the DevTools protocol.
 *
 * Some sites (confluence.hl7.org behind AWS WAF) answer requests from outside
 * a browser with a human-verification page even when the session cookie is
 * valid. This transport opens its own tab, navigates it to the site once, and
 * then issues `fetch()` calls from that page with the browser's own session.
 * It only issues GETs, never touches the user's other tabs, and closes its tab
 * on exit. No cookie leaves the browser.
 */

export interface TabResponse {
  status: number;
  contentType: string;
  retryAfter: string | null;
  text: string;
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

export class CdpTab {
  private ws!: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private targetId = "";
  private sessionId = "";
  private loadWaiters: Array<() => void> = [];
  private browserContextId = "";

  private constructor(private endpoint: string, private origin: string, private anonymous: boolean) {}

  /**
   * Open a tab. With `anonymous`, the tab lives in a fresh, cookie-less
   * browser context (like a new incognito window) that is disposed on close:
   * use it to check what a signed-out visitor can read.
   */
  static async open(endpoint: string, siteUrl: string, startPath = "/", anonymous = false): Promise<CdpTab> {
    const tab = new CdpTab(endpoint, new URL(siteUrl).origin, anonymous);
    await tab.connect();
    await tab.createTab(startPath);
    return tab;
  }

  private async connect() {
    this.ws = new WebSocket(await browserWebSocketUrl(this.endpoint));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP WebSocket connect timed out")), 10_000);
      this.ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      this.ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error(`CDP WebSocket error at ${this.endpoint}`)); }, { once: true });
    });
    this.ws.addEventListener("message", event => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      } else if (msg.method === "Page.loadEventFired" && msg.sessionId === this.sessionId) {
        const waiters = this.loadWaiters;
        this.loadWaiters = [];
        for (const w of waiters) w();
      }
    });
  }

  private call(method: string, params: Record<string, unknown> = {}, session = true, timeoutMs = 120_000): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: v => { clearTimeout(timer); resolve(v); },
        reject: e => { clearTimeout(timer); reject(new Error(`CDP ${method}: ${e.message}`)); },
      });
      this.ws.send(JSON.stringify({ id, method, params, ...(session && this.sessionId ? { sessionId: this.sessionId } : {}) }));
    });
  }

  private async createTab(startPath: string) {
    // Open in the background so the user's focused tab stays focused.
    if (this.anonymous) {
      const { browserContextId } = await this.call("Target.createBrowserContext", { disposeOnDetach: true }, false);
      this.browserContextId = browserContextId;
    }
    const { targetId } = await this.call("Target.createTarget", {
      url: "about:blank",
      background: true,
      ...(this.browserContextId ? { browserContextId: this.browserContextId } : {}),
    }, false);
    this.targetId = targetId;
    const { sessionId } = await this.call("Target.attachToTarget", { targetId, flatten: true }, false);
    this.sessionId = sessionId;
    await this.call("Page.enable");
    await this.navigate(startPath);
  }

  async navigate(path: string) {
    const loaded = new Promise<void>(resolve => this.loadWaiters.push(resolve));
    await this.call("Page.navigate", { url: `${this.origin}${path}` });
    await Promise.race([loaded, Bun.sleep(30_000)]);
  }

  /** The current document's text (e.g. a JSON body the tab navigated to). */
  async documentText(): Promise<string> {
    const result = await this.call("Runtime.evaluate", { expression: "document.body ? document.body.innerText : ''", returnByValue: true });
    return String(result.result?.value ?? "");
  }

  async location(): Promise<string> {
    const result = await this.call("Runtime.evaluate", { expression: "location.href", returnByValue: true });
    return String(result.result?.value ?? "");
  }

  async documentTitle(): Promise<string> {
    const result = await this.call("Runtime.evaluate", { expression: "document.title", returnByValue: true });
    return String(result.result?.value ?? "");
  }

  /** GET a same-origin path from inside the tab. */
  async get(pathAndQuery: string, accept = "application/json"): Promise<TabResponse> {
    const expression = `(async () => {
      const r = await fetch(${JSON.stringify(pathAndQuery)}, { method: "GET", credentials: "same-origin", headers: { Accept: ${JSON.stringify(accept)} } });
      return JSON.stringify({ status: r.status, contentType: r.headers.get("content-type") || "", retryAfter: r.headers.get("retry-after"), text: await r.text() });
    })()`;
    const result = await this.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) {
      throw new Error(`in-tab fetch failed: ${result.exceptionDetails.exception?.description || result.exceptionDetails.text}`);
    }
    return JSON.parse(result.result.value) as TabResponse;
  }

  async close() {
    try {
      if (this.targetId) await this.call("Target.closeTarget", { targetId: this.targetId }, false, 10_000);
      if (this.browserContextId) await this.call("Target.disposeBrowserContext", { browserContextId: this.browserContextId }, false, 10_000);
    } catch {
      // Best effort.
    }
    this.ws.close();
  }
}
