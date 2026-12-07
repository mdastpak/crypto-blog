import { describe, expect, it, vi } from "vitest";
import { PoliteHttp, type FetchFn, type FetchOutcome } from "./http.ts";

function assertError(outcome: FetchOutcome): asserts outcome is Extract<FetchOutcome, { kind: "error" }> {
  if (outcome.kind !== "error") throw new Error("Expected error outcome");
}

function assertOk(outcome: FetchOutcome): asserts outcome is Extract<FetchOutcome, { kind: "ok" }> {
  if (outcome.kind !== "ok") throw new Error("Expected ok outcome");
}

function assertBlocked(outcome: FetchOutcome): asserts outcome is Extract<FetchOutcome, { kind: "blocked" }> {
  if (outcome.kind !== "blocked") throw new Error("Expected blocked outcome");
}

function assertNotModified(outcome: FetchOutcome): asserts outcome is Extract<FetchOutcome, { kind: "not_modified" }> {
  if (outcome.kind !== "not_modified") throw new Error("Expected not_modified outcome");
}

function http(
  routes: Record<string, () => Response>,
  extra: Partial<ConstructorParameters<typeof PoliteHttp>[0]> = {},
) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetchMock: FetchFn = async (url, init) => {
    calls.push({ url, headers: init.headers });
    const route = routes[url];
    if (!route) return new Response("", { status: 404 });
    return route();
  };
  const client = new PoliteHttp({
    userAgent: "CryptoBlogNewsBot/0.1 (+https://blog.example.com/bot)",
    timeoutMs: 1000,
    maxBytes: 1000,
    hostMinIntervalMs: 0,
    fetch: fetchMock,
    ...extra,
  });
  return { client, calls };
}

describe("polite fetching", () => {
  it("names itself, sends validators, and reads 304 as not modified", async () => {
    const { client, calls } = http({
      "https://a.example/feed": () => new Response(null, { status: 304 }),
    });
    const outcome = await client.fetchFeed("https://a.example/feed", {
      etag: '"v1"',
      lastModified: "Mon, 09 Nov 2026 08:00:00 GMT",
    });
    expect(outcome.kind).toBe("not_modified");
    assertNotModified(outcome);
    const feedCall = calls.find((c) => c.url.endsWith("/feed"))!;
    expect(feedCall.headers["User-Agent"]).toContain("CryptoBlogNewsBot");
    expect(feedCall.headers["If-None-Match"]).toBe('"v1"');
    expect(feedCall.headers["If-Modified-Since"]).toBe("Mon, 09 Nov 2026 08:00:00 GMT");
  });

  it("keeps the new validators of a fresh answer", async () => {
    const { client } = http({
      "https://a.example/feed": () =>
        new Response("<rss/>", {
          headers: { etag: '"v2"', "last-modified": "Tue, 10 Nov 2026 08:00:00 GMT" },
        }),
    });
    const outcome = await client.fetchFeed("https://a.example/feed");
    expect(outcome.kind).toBe("ok");
    assertOk(outcome);
    expect(outcome.body).toBe("<rss/>");
    expect(outcome.etag).toBe('"v2"');
  });

  it("honors robots.txt, asked once per host", async () => {
    const { client, calls } = http({
      "https://b.example/robots.txt": () => new Response("User-agent: *\nDisallow: /private"),
      "https://b.example/rss": () => new Response("<rss/>"),
    });
    const blocked = await client.fetchFeed("https://b.example/private/feed");
    expect(blocked.kind).toBe("blocked");
    assertBlocked(blocked);
    const ok = await client.fetchFeed("https://b.example/rss");
    expect(ok.kind).toBe("ok");
    assertOk(ok);
    expect(calls.filter((c) => c.url.endsWith("robots.txt"))).toHaveLength(1);
  });

  it("does not fetch while the host's robots.txt fails with 5xx", async () => {
    const { client, calls } = http({
      "https://c.example/robots.txt": () => new Response("", { status: 503 }),
    });
    const outcome = await client.fetchFeed("https://c.example/rss");
    expect(outcome.kind).toBe("blocked");
    assertBlocked(outcome);
    expect(calls.map((c) => c.url)).toEqual(["https://c.example/robots.txt"]);
  });

  it("refuses a body over the size limit, and reports Retry-After", async () => {
    const { client } = http({
      "https://d.example/big": () => new Response("x".repeat(2000)),
      "https://d.example/busy": () =>
        new Response("", { status: 429, headers: { "retry-after": "120" } }),
    });
    const big = await client.fetchFeed("https://d.example/big");
    expect(big.kind).toBe("error");
    assertError(big);
    expect(big.reason).toContain("larger");
    const busy = await client.fetchFeed("https://d.example/busy");
    expect(busy.kind).toBe("error");
    assertError(busy);
    expect(busy.status).toBe(429);
    expect(busy.retryAfterSeconds).toBe(120);
  });

  it("spaces requests to one host", async () => {
    let clock = 0;
    const sleep = vi.fn(async (ms: number) => {
      clock += ms;
    });
    const { client } = http(
      {
        "https://e.example/a": () => new Response("<rss/>"),
        "https://e.example/b": () => new Response("<rss/>"),
      },
      { hostMinIntervalMs: 2000, now: () => clock, sleep },
    );
    await client.fetchFeed("https://e.example/a");
    await client.fetchFeed("https://e.example/b");
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([2000, 2000]);
  });
});

describe("redirect validation", () => {
  it("refuses redirect to private RFC 1918 address", async () => {
    const { client } = http({
      "https://feed.example/robots.txt": () => new Response("User-agent: *\nAllow: /"),
      "https://feed.example/feed": () =>
        new Response("", { status: 302, headers: { Location: "https://10.0.0.1/feed" } }),
      "https://10.0.0.1/robots.txt": () => new Response("User-agent: *\nAllow: /"),
      "https://10.0.0.1/feed": () => new Response("<rss/>"),
    });
    const outcome = await client.fetchFeed("https://feed.example/feed");
    expect(outcome.kind).toBe("error");
    assertError(outcome);
    expect(outcome.reason).toContain("private");
  });

  it("refuses redirect to loopback address", async () => {
    const { client } = http({
      "https://feed.example/robots.txt": () => new Response("User-agent: *\nAllow: /"),
      "https://feed.example/feed": () =>
        new Response("", { status: 302, headers: { Location: "https://127.0.0.1/feed" } }),
      "https://127.0.0.1/robots.txt": () => new Response("User-agent: *\nAllow: /"),
      "https://127.0.0.1/feed": () => new Response("<rss/>"),
    });
    const outcome = await client.fetchFeed("https://feed.example/feed");
    expect(outcome.kind).toBe("error");
    assertError(outcome);
    expect(outcome.reason).toContain("private");
  });

  it("refuses redirect to cloud metadata endpoint", async () => {
    const { client } = http({
      "https://feed.example/robots.txt": () => new Response("User-agent: *\nAllow: /"),
      "https://feed.example/feed": () =>
        new Response("", { status: 302, headers: { Location: "https://169.254.169.254/latest/meta-data" } }),
      "https://169.254.169.254/robots.txt": () => new Response("User-agent: *\nAllow: /"),
      "https://169.254.169.254/latest/meta-data": () => new Response("{}"),
    });
    const outcome = await client.fetchFeed("https://feed.example/feed");
    expect(outcome.kind).toBe("error");
    assertError(outcome);
    expect(outcome.reason).toContain("private");
  });

  it("refuses scheme downgrade from https to http", async () => {
    const { client } = http({
      "https://feed.example/robots.txt": () => new Response("User-agent: *\nAllow: /"),
      "https://feed.example/feed": () =>
        new Response("", { status: 301, headers: { Location: "http://feed.example/feed" } }),
      "http://feed.example/robots.txt": () => new Response("User-agent: *\nAllow: /"),
      "http://feed.example/feed": () => new Response("<rss/>"),
    });
    const outcome = await client.fetchFeed("https://feed.example/feed");
    expect(outcome.kind).toBe("error");
    assertError(outcome);
    expect(outcome.reason).toContain("scheme downgrade");
  });

  it("checks robots.txt for redirect target", async () => {
    const { client } = http({
      "https://feed.example/robots.txt": () => new Response("User-agent: *\nAllow: /"),
      "https://feed.example/feed": () =>
        new Response("", { status: 302, headers: { Location: "https://other.example/feed" } }),
      "https://other.example/robots.txt": () => new Response("User-agent: *\nDisallow: /"),
      "https://other.example/feed": () => new Response("<rss/>"),
    });
    const outcome = await client.fetchFeed("https://feed.example/feed");
    expect(outcome.kind).toBe("blocked");
    assertBlocked(outcome);
    expect(outcome.reason).toBe("disallowed by robots.txt");
  });

  it("refuses chain of 4 redirects (max 3)", async () => {
    const { client } = http({
      "https://a.example/robots.txt": () => new Response("User-agent: *\nAllow: /"),
      "https://a.example/feed": () =>
        new Response("", { status: 302, headers: { Location: "https://b.example/feed" } }),
      "https://b.example/robots.txt": () => new Response("User-agent: *\nAllow: /"),
      "https://b.example/feed": () =>
        new Response("", { status: 302, headers: { Location: "https://c.example/feed" } }),
      "https://c.example/robots.txt": () => new Response("User-agent: *\nAllow: /"),
      "https://c.example/feed": () =>
        new Response("", { status: 302, headers: { Location: "https://d.example/feed" } }),
      "https://d.example/robots.txt": () => new Response("User-agent: *\nAllow: /"),
      "https://d.example/feed": () =>
        new Response("", { status: 302, headers: { Location: "https://e.example/feed" } }),
      "https://e.example/robots.txt": () => new Response("User-agent: *\nAllow: /"),
      "https://e.example/feed": () => new Response("<rss/>"),
    });
    const outcome = await client.fetchFeed("https://a.example/feed");
    expect(outcome.kind).toBe("error");
    assertError(outcome);
    expect(outcome.reason).toContain("too many redirects");
  });

  it("follows valid redirect (302) and returns final content", async () => {
    const { client } = http({
      "https://feed.example/robots.txt": () => new Response("User-agent: *\nAllow: /"),
      "https://feed.example/feed": () =>
        new Response("", { status: 302, headers: { Location: "https://feed.example/new-feed" } }),
      "https://feed.example/new-feed": () => new Response("<rss><item/></rss>"),
    });
    const outcome = await client.fetchFeed("https://feed.example/feed");
    expect(outcome.kind).toBe("ok");
    assertOk(outcome);
    expect(outcome.body).toBe("<rss><item/></rss>");
    expect(outcome.redirected).toBe(true);
    expect(outcome.finalUrl).toBe("https://feed.example/new-feed");
  });

  it("follows valid permanent redirect (301) and returns final content", async () => {
    const { client } = http({
      "https://feed.example/robots.txt": () => new Response("User-agent: *\nAllow: /"),
      "https://feed.example/feed": () =>
        new Response("", { status: 301, headers: { Location: "https://feed.example/new-feed" } }),
      "https://feed.example/new-feed": () => new Response("<rss><item/></rss>"),
    });
    const outcome = await client.fetchFeed("https://feed.example/feed");
    expect(outcome.kind).toBe("ok");
    assertOk(outcome);
    expect(outcome.redirected).toBe(true);
    expect(outcome.finalUrl).toBe("https://feed.example/new-feed");
  });

  it("allows private addresses when allowPrivate is true", async () => {
    const { client } = http(
      {
        "https://feed.example/robots.txt": () => new Response("User-agent: *\nAllow: /"),
        "https://feed.example/feed": () =>
          new Response("", { status: 302, headers: { Location: "https://10.0.0.1/feed" } }),
        "https://10.0.0.1/robots.txt": () => new Response("User-agent: *\nAllow: /"),
        "https://10.0.0.1/feed": () => new Response("<rss/>"),
      },
      { allowPrivate: true },
    );
    const outcome = await client.fetchFeed("https://feed.example/feed");
    expect(outcome.kind).toBe("ok");
    assertOk(outcome);
    expect(outcome.body).toBe("<rss/>");
  });

  it("refuses redirect to link-local IPv6 address", async () => {
    const { client } = http({
      "https://feed.example/robots.txt": () => new Response("User-agent: *\nAllow: /"),
      "https://feed.example/feed": () =>
        new Response("", { status: 302, headers: { Location: "https://[fe80::1]/feed" } }),
      "https://[fe80::1]/robots.txt": () => new Response("User-agent: *\nAllow: /"),
      "https://[fe80::1]/feed": () => new Response("<rss/>"),
    });
    const outcome = await client.fetchFeed("https://feed.example/feed");
    expect(outcome.kind).toBe("error");
    assertError(outcome);
    expect(outcome.reason).toContain("private");
  });

  it("refuses redirect to CGNAT address", async () => {
    const { client } = http({
      "https://feed.example/robots.txt": () => new Response("User-agent: *\nAllow: /"),
      "https://feed.example/feed": () =>
        new Response("", { status: 302, headers: { Location: "https://100.64.0.1/feed" } }),
      "https://100.64.0.1/robots.txt": () => new Response("User-agent: *\nAllow: /"),
      "https://100.64.0.1/feed": () => new Response("<rss/>"),
    });
    const outcome = await client.fetchFeed("https://feed.example/feed");
    expect(outcome.kind).toBe("error");
    assertError(outcome);
    expect(outcome.reason).toContain("private");
  });

  it("refuses redirect to ULA IPv6 address", async () => {
    const { client } = http({
      "https://feed.example/robots.txt": () => new Response("User-agent: *\nAllow: /"),
      "https://feed.example/feed": () =>
        new Response("", { status: 302, headers: { Location: "https://[fc00::1]/feed" } }),
      "https://[fc00::1]/robots.txt": () => new Response("User-agent: *\nAllow: /"),
      "https://[fc00::1]/feed": () => new Response("<rss/>"),
    });
    const outcome = await client.fetchFeed("https://feed.example/feed");
    expect(outcome.kind).toBe("error");
    assertError(outcome);
    expect(outcome.reason).toContain("private");
  });
});