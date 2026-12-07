import { Agent, ProxyAgent, fetch as undiciFetch, type Dispatcher } from "undici";
import { ALLOW_ALL, DISALLOW_ALL, parseRobots, type Robots } from "./robots.ts";
import { isPrivateAddress, resolveAndCheck } from "./ip-guard.ts";

export type FetchFn = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal; dispatcher?: Dispatcher; redirect?: "manual" | "error" | "follow" },
) => Promise<Response>;

export interface HttpOptions {
  userAgent: string;
  timeoutMs: number;
  maxBytes: number;
  /** Minimum time between two requests to one host from this node. */
  hostMinIntervalMs: number;
  proxy?: string;
  fetch?: FetchFn;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Allow private addresses (for tests only) */
  allowPrivate?: boolean;
}

export interface Validators {
  etag?: string | null;
  lastModified?: string | null;
}

export type FetchOutcome =
  | { kind: "ok"; body: string; etag?: string; lastModified?: string; finalUrl: string; redirected?: boolean }
  | { kind: "not_modified" }
  | { kind: "blocked"; reason: string }
  | { kind: "error"; status?: number; reason: string; retryAfterSeconds?: number };

const ROBOTS_TTL_MS = 24 * 3600_000;
const MAX_REDIRECTS = 3;

function createDispatcher(proxy?: string, allowPrivate = false): Dispatcher {
  if (proxy) return new ProxyAgent(proxy);
  const lookup = async (host: string, _opts: { family?: number | "IPv4" | "IPv6" }, callback: (err: Error | null, address: string, family: 4 | 6) => void) => {
    try {
      const result = await resolveAndCheck(host, allowPrivate);
      callback(null, result.address, result.family);
    } catch (error) {
      callback(error instanceof Error ? error : new Error(String(error)), "", 4);
    }
  };
  return new Agent({
    connections: 8,
    keepAliveTimeout: 30_000,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    connect: { lookup: lookup as any },
  });
}

/**
 * Fetches feeds politely: a descriptive User-Agent, conditional requests,
 * robots.txt, a minimum interval per host, a timeout, and a size limit.
 * Requests leave through this node's egress (direct, or NEWS_HTTP_PROXY).
 * Redirects are followed manually (max 3) with validation:
 * - no scheme downgrade (https -> http)
 * - no private, loopback, link-local, CGNAT, ULA, or metadata IPs
 * - DNS rebinding protection via pinned resolved addresses
 * - robots.txt checked for each redirect target
 */
export class PoliteHttp {
  private readonly dispatcher: Dispatcher;
  private readonly fetchFn: FetchFn;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly nextSlot = new Map<string, number>();
  private readonly robots = new Map<string, { robots: Robots; until: number }>();
  private readonly allowPrivate: boolean;

  constructor(private readonly options: HttpOptions) {
    this.allowPrivate = options.allowPrivate ?? false;
    this.dispatcher = createDispatcher(options.proxy, this.allowPrivate);
    this.fetchFn = options.fetch ?? (undiciFetch as unknown as FetchFn);
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** This node's egress, for other outbound calls such as channel posts. */
  get egress(): Dispatcher {
    return this.dispatcher;
  }

  /** The product token robots.txt groups are matched against. */
  get productToken(): string {
    return this.options.userAgent.split("/")[0]!;
  }

  private async slot(host: string): Promise<void> {
    const now = this.now();
    const at = Math.max(now, this.nextSlot.get(host) ?? 0);
    this.nextSlot.set(host, at + this.options.hostMinIntervalMs);
    if (at > now) await this.sleep(at - now);
  }

  private async request(
    url: string,
    headers: Record<string, string>,
    redirectMode: "manual" | "error" = "manual",
  ) {
    await this.slot(new URL(url).host);
    return this.fetchFn(url, {
      headers: { "User-Agent": this.options.userAgent, ...headers },
      signal: AbortSignal.timeout(this.options.timeoutMs),
      dispatcher: this.dispatcher,
      redirect: redirectMode,
    });
  }

  /** The host's robots.txt, cached a day. Unreachable or 5xx: nothing is allowed for now. */
  async robotsFor(url: URL): Promise<Robots> {
    const key = url.origin;
    const cached = this.robots.get(key);
    if (cached && cached.until > this.now()) return cached.robots;
    let robots: Robots;
    let ttl = ROBOTS_TTL_MS;
    try {
      const response = await this.request(`${key}/robots.txt`, { Accept: "text/plain" }, "error");
      if (response.ok)
        robots = parseRobots(await readLimited(response, 500_000), this.productToken);
      else if (response.status >= 500) {
        robots = DISALLOW_ALL;
        ttl = 15 * 60_000;
      } else robots = ALLOW_ALL;
    } catch {
      robots = DISALLOW_ALL;
      ttl = 15 * 60_000;
    }
    this.robots.set(key, { robots, until: this.now() + ttl });
    return robots;
  }

  private validateRedirectTarget(host: string): { ok: boolean; reason?: string } {
    if (this.allowPrivate) return { ok: true };
    try {
      const url = new URL(`http://${host}`);
      const hostname = url.hostname.replace(/^\[|\]$/g, "");
      if (isPrivateAddress(hostname)) {
        return { ok: false, reason: `redirect to private address ${hostname}` };
      }
    } catch {
      // If we can't parse, let the DNS lookup handle it
    }
    return { ok: true };
  }

  private validateRedirect(
    fromUrl: URL,
    toUrl: URL,
    redirectCount: number,
  ): { ok: boolean; reason?: string } {
    if (redirectCount >= MAX_REDIRECTS) {
      return { ok: false, reason: `too many redirects (max ${MAX_REDIRECTS})` };
    }
    if (fromUrl.protocol === "https:" && toUrl.protocol === "http:") {
      return { ok: false, reason: "scheme downgrade from https to http" };
    }
    const hostCheck = this.validateRedirectTarget(toUrl.host);
    if (!hostCheck.ok) return hostCheck;
    return { ok: true };
  }

  async fetchFeed(url: string, validators: Validators = {}): Promise<FetchOutcome> {
    let currentUrl = url;
    let redirectCount = 0;
    let redirected = false;
    let finalUrl = url;

    const headers: Record<string, string> = {
      Accept:
        "application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.1",
    };
    if (validators.etag) headers["If-None-Match"] = validators.etag;
    if (validators.lastModified) headers["If-Modified-Since"] = validators.lastModified;

    for (;;) {
      const target = new URL(currentUrl);
      const robots = await this.robotsFor(target);
      if (!robots.allows(target.pathname + target.search)) {
        return { kind: "blocked", reason: "disallowed by robots.txt" };
      }

      let response: Response;
      try {
        response = await this.request(currentUrl, headers);
      } catch (error) {
        const timedOut = error instanceof DOMException && error.name === "TimeoutError";
        return { kind: "error", reason: timedOut ? "timeout" : `network: ${message(error)}` };
      }

      if (response.status === 304) return { kind: "not_modified" };

      const isRedirect = response.status >= 300 && response.status < 400 && response.headers.has("location");
      if (isRedirect) {
        if (redirectCount >= MAX_REDIRECTS) {
          return { kind: "error", reason: `too many redirects (max ${MAX_REDIRECTS})` };
        }
        const location = response.headers.get("location")!;
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          return { kind: "error", reason: `invalid redirect location: ${location}` };
        }

        const validation = this.validateRedirect(target, nextUrl, redirectCount);
        if (!validation.ok) {
          return { kind: "error", reason: validation.reason! };
        }

        redirectCount++;
        redirected = true;
        currentUrl = nextUrl.toString();
        finalUrl = currentUrl;
        continue;
      }

      if (!response.ok) {
        const retryAfter = Number(response.headers.get("retry-after"));
        return {
          kind: "error",
          status: response.status,
          reason: `HTTP ${response.status}`,
          retryAfterSeconds: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
        };
      }

      try {
        const body = await readLimited(response, this.options.maxBytes);
        return {
          kind: "ok",
          body,
          etag: response.headers.get("etag") ?? undefined,
          lastModified: response.headers.get("last-modified") ?? undefined,
          finalUrl,
          redirected,
        };
      } catch (error) {
        return { kind: "error", reason: message(error) };
      }
    }
  }

  async close(): Promise<void> {
    await this.dispatcher.close();
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Reads a body as UTF-8 text, refusing one larger than `max` bytes. */
export async function readLimited(response: Response, max: number): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) throw new Error(`body larger than ${max} bytes`);
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw new Error(`body larger than ${max} bytes`);
    }
    chunks.push(value);
  }
  return new TextDecoder("utf-8").decode(Buffer.concat(chunks));
}