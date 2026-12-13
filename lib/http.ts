/**
 * Shared polite HTTP client for the HL7 loaders.
 *
 * - Two transports: plain `fetch` with a Cookie header (from a file or read
 *   from a running Chromium over CDP), or GETs issued from a dedicated tab of
 *   that Chromium (`CdpTab`), for sites whose WAF rejects non-browser clients.
 * - A request pool: at most N requests in flight, a minimum gap between
 *   request starts, exponential backoff on 429/5xx, request counting.
 * - WAF detection: the first AWS WAF "Human Verification" (or any HTML answer
 *   to a JSON request) throws `WafError`, and the pool refuses further
 *   requests, so a crawl stops at the first challenge.
 *
 * Cookies are held in memory only and are never logged.
 */

import { CdpTab } from "./cdp-tab";
import { cookieHeaderFromCdp } from "./cdp-cookies";

export interface HttpResponse {
  status: number;
  contentType: string;
  retryAfter: string | null;
  text: string;
}

export interface Transport {
  readonly description: string;
  get(url: URL, accept: string): Promise<HttpResponse>;
  close(): Promise<void>;
}

export class WafError extends Error {}
export class HttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

const WAF_MARKERS = [/<title>\s*Human Verification\s*<\/title>/i, /awsWafCookieDomainList/, /gokuProps/, /challenge\.js/];

export function isWafResponse(response: HttpResponse): boolean {
  if (response.status === 202 && /x-amzn-waf/i.test(response.contentType)) return true;
  if (!/text\/html/i.test(response.contentType) && !/^\s*<!doctype html/i.test(response.text)) return false;
  return WAF_MARKERS.some(marker => marker.test(response.text));
}

export class FetchTransport implements Transport {
  readonly description: string;

  constructor(private cookies: string | undefined, private userAgent: string, source: string) {
    this.description = cookies ? `fetch with cookies from ${source}` : "fetch without cookies";
  }

  async get(url: URL, accept: string): Promise<HttpResponse> {
    const response = await fetch(url.toString(), {
      headers: {
        Accept: accept,
        ...(this.cookies ? { Cookie: this.cookies } : {}),
        "User-Agent": this.userAgent,
      },
      redirect: "manual",
    });
    return {
      status: response.status,
      contentType: response.headers.get("content-type") || "",
      retryAfter: response.headers.get("retry-after"),
      text: await response.text(),
    };
  }

  async close() {}
}

export class CdpTabTransport implements Transport {
  readonly description: string;

  private constructor(private tab: CdpTab, private origin: string, endpoint: string) {
    this.description = `GETs from a dedicated browser tab via CDP at ${endpoint}`;
  }

  static async open(endpoint: string, siteUrl: string, startPath: string): Promise<CdpTabTransport> {
    const tab = await CdpTab.open(endpoint, siteUrl, startPath);
    return new CdpTabTransport(tab, new URL(siteUrl).origin, endpoint);
  }

  async get(url: URL, accept: string): Promise<HttpResponse> {
    if (url.origin !== this.origin) throw new Error(`CDP tab transport only serves ${this.origin}, not ${url.origin}`);
    return this.tab.get(`${url.pathname}${url.search}`, accept);
  }

  async close() {
    await this.tab.close();
  }
}

export interface PoolOptions {
  concurrency: number;
  minGapMs: number;
  maxAttempts?: number;
}

export class RequestPool {
  requests = 0;
  retries = 0;
  readonly startedAt = Date.now();
  private inFlight = 0;
  private waiters: Array<() => void> = [];
  private lastStart = 0;
  private stopped: Error | null = null;

  constructor(readonly transport: Transport, private options: PoolOptions) {}

  private async acquire() {
    while (this.inFlight >= this.options.concurrency) {
      await new Promise<void>(resolve => this.waiters.push(resolve));
    }
    this.inFlight++;
    const wait = this.lastStart + this.options.minGapMs - Date.now();
    this.lastStart = Math.max(Date.now(), this.lastStart + this.options.minGapMs);
    if (wait > 0) await Bun.sleep(wait);
  }

  private release() {
    this.inFlight--;
    this.waiters.shift()?.();
  }

  /** GET and parse JSON, with backoff on 429/5xx and a hard stop on WAF. */
  async getJson(url: URL): Promise<any> {
    const maxAttempts = this.options.maxAttempts ?? 5;
    let lastError = "";
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (this.stopped) throw this.stopped;
      await this.acquire();
      let response: HttpResponse;
      try {
        this.requests++;
        response = await this.transport.get(url, "application/json");
      } finally {
        this.release();
      }

      if (isWafResponse(response)) {
        this.stopped = new WafError(
          `Stopped: ${url.host} answered ${url.pathname} with an AWS WAF human-verification page (HTTP ${response.status}). ` +
          `No further requests will be made. Open the site in the browser, complete the check, and re-run later` +
          (this.transport instanceof FetchTransport ? "; or use --via-cdp so requests come from a browser tab." : "."),
        );
        throw this.stopped;
      }
      if (response.status >= 200 && response.status < 300) {
        if (!/json/i.test(response.contentType)) {
          this.stopped = new WafError(`Stopped: expected JSON from ${url.pathname}, got ${response.contentType || "no content type"} (HTTP ${response.status}).`);
          throw this.stopped;
        }
        return JSON.parse(response.text);
      }
      if (response.status >= 300 && response.status < 400) {
        this.stopped = new HttpError(`Stopped: ${url.pathname} redirected (HTTP ${response.status}); the session is probably signed out.`, response.status);
        throw this.stopped;
      }

      lastError = `HTTP ${response.status}: ${response.text.slice(0, 300)}`;
      if (![429, 500, 502, 503, 504].includes(response.status)) {
        throw new HttpError(lastError, response.status);
      }
      this.retries++;
      const retryAfter = Number(response.retryAfter);
      const delay = Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter * 1000
        : Math.min(30_000, 1000 * 2 ** attempt) + Math.floor(Math.random() * 500);
      console.warn(`  ${response.status} on ${url.pathname}; retrying in ${Math.round(delay / 1000)}s`);
      await Bun.sleep(delay);
    }
    throw new HttpError(lastError, 0);
  }

  summary(): string {
    const secs = (Date.now() - this.startedAt) / 1000;
    const mins = Math.floor(secs / 60);
    return `${this.requests} HTTP request(s) (${this.retries} retries) in ${mins}m${String(Math.round(secs % 60)).padStart(2, "0")}s via ${this.transport.description}`;
  }
}

export interface AuthSourceOptions {
  siteUrl: string;
  cookieFromCdp?: string;
  viaCdp?: string;
  cookies?: string;
  cookieSource?: string;
  userAgent: string;
  /** Path the CDP tab first navigates to (same origin). */
  tabStartPath?: string;
}

/** Build the transport the CLI flags ask for. */
export async function openTransport(options: AuthSourceOptions): Promise<Transport> {
  if (options.viaCdp) {
    return CdpTabTransport.open(options.viaCdp, options.siteUrl, options.tabStartPath || "/");
  }
  if (options.cookieFromCdp) {
    const cookies = await cookieHeaderFromCdp(options.cookieFromCdp, options.siteUrl);
    return new FetchTransport(cookies, options.userAgent, `the browser at ${options.cookieFromCdp} (in memory)`);
  }
  return new FetchTransport(options.cookies, options.userAgent, options.cookieSource || "cookie file");
}
