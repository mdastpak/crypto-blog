# News collection

The work of [#14](https://github.com/mdastpak/crypto-blog/issues/14). `apps/news-worker` is a background worker that collects crypto news from many sources into a PostgreSQL store. With the CMS configured, it also drafts news from the stories it collects and posts published news to channels ([#15](https://github.com/mdastpak/crypto-blog/issues/15), [Editorial workflow](#editorial-workflow)).

## Run it locally

```sh
createuser -P news && createdb -O news news
cp apps/news-worker/.env.example apps/news-worker/.env          # set DATABASE_URL, NEWS_BOT_INFO_URL
cp apps/news-worker/sources.example.json apps/news-worker/sources.json   # list real sources
pnpm --filter news-worker migrate
pnpm dev:news                                                     # health on http://localhost:3002/health/ready
```

## Sources

Sources are listed in a JSON file (`NEWS_SOURCES_FILE`, `sources.example.json`), reviewed like code. At start-up every node syncs the file into the `news_sources` table. A source removed from the file is disabled, not deleted, so its items keep their attribution.

| Field              | Meaning                                                                                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`               | A stable id: lowercase letters, digits, dashes                                                                                                                           |
| `name`, `homepage` | Shown as the attribution of its items                                                                                                                                    |
| `kind`             | `rss` (RSS 2.0, RSS 1.0, and Atom). A JSON news API is another provider behind the same interface (`src/providers.ts`)                                                   |
| `url`              | The feed                                                                                                                                                                 |
| `language`         | `fa` or `en`, the default when an item's own text does not say                                                                                                           |
| `region`           | `ir` or `global`. Iranian sources are collected only by an `ir` release (`DEPLOYMENT_REGION`)                                                                            |
| `license`          | `headline` (the default) keeps the title, a summary of at most 300 characters, the link, and metadata. `full` also keeps the text, only for sources whose terms allow it |
| `intervalMinutes`  | How often to poll, default 15                                                                                                                                            |
| `enabled`          | Default true                                                                                                                                                             |

## Being a good citizen

- **User-Agent**: `CryptoBlogNewsBot/0.1 (+NEWS_BOT_INFO_URL)`, so a source's owner can see who we are and reach us.
- **robots.txt** is honored per host, matched for our product token or `*`, and cached a day. A host whose robots.txt answers 5xx or cannot be reached is not fetched for 15 minutes.
- **Conditional requests**: the `ETag` and `Last-Modified` of each feed are kept and sent back, so an unchanged feed costs a `304`.
- **Rate limits**: at least `HOST_MIN_INTERVAL_MS` (2 s) between two requests to one host from a node. A `429` or `503` with `Retry-After` is waited out. A failing source backs off, its interval doubled per failure in a row up to 6 hours.
- **Limits**: a 15 s timeout and a 5 MB body limit per fetch, and at most 200 entries per feed.
- **Attribution**: the original link and the source are always kept, and the original link is what any page shows.
- **Egress**: redirects are followed manually, at most 3. A redirect from `https` to `http` is refused. The resolved IP of every redirect target is checked: loopback, private (RFC 1918), link-local, CGNAT (`100.64.0.0/10`), ULA (`fc00::/7`), and cloud metadata (`169.254.169.254`) addresses are refused. The same check is applied to the initial source URL unless `allowPrivate` is set (tests only). The custom Agent pins the resolved address for the connection, so DNS rebinding cannot bypass the check. robots.txt is checked for each redirect target's origin.

## Egress

A feed host that is compromised or misconfigured must not be able to aim the worker at the internal network. So:

- **Public addresses only.** Every request, the first and each redirect, goes only to a host whose addresses are all public. Refused: loopback (`127.0.0.0/8`, `::1`), private (RFC 1918, `fc00::/7`), link-local and cloud metadata (`169.254.0.0/16`, `fe80::/10`), CGNAT (`100.64.0.0/10`), unspecified, multicast, reserved, and documentation ranges, and IPv6 addresses that carry one of those IPv4 addresses (mapped, NAT64, 6to4). A name with one such address among public ones is refused too (`src/egress.ts`).
- **No DNS rebinding.** On a direct node, the socket dials through a `lookup` that applies the same check, so the address checked is the address dialed: a name that resolves public first and private later does not reach the private address. Through `NEWS_HTTP_PROXY` the proxy resolves names; the worker still checks each host before the request, but the proxy should enforce its own egress rules.
- **Redirects are followed by hand**, at most 3 for a feed (5 for robots.txt, as RFC 9309 asks). Each target is checked like the first URL: a public host, never from `https` down to `http`, and its own robots.txt. A refused redirect is an `error` of the source (`last_error`); a target disallowed by its robots.txt is `blocked`.
- **Moved feeds.** When a feed answers with a permanent redirect (`301` or `308`), the worker logs `feed moved permanently` and records the target in `news_sources.moved_to`, so an operator can update the sources file. The note is cleared when the file's URL changes.
- **The sources file** is checked at start-up: a feed URL that is an IP literal, or a name that resolves, to a non-public address stops the worker with an error naming every such source. A name that does not resolve at that moment is let through; each fetch checks it again.

## Egress

A feed host that is compromised or misconfigured must not be able to aim the worker at the internal network. So:

- **Public addresses only.** Every request, the first and each redirect, goes only to a host whose addresses are all public. Refused: loopback (`127.0.0.0/8`, `::1`), private (RFC 1918, `fc00::/7`), link-local and cloud metadata (`169.254.0.0/16`, `fe80::/10`), CGNAT (`100.64.0.0/10`), unspecified, multicast, reserved, and documentation ranges, and IPv6 addresses that carry one of those IPv4 addresses (mapped, NAT64, 6to4). A name with one such address among public ones is refused too (`src/egress.ts`).
- **No DNS rebinding.** On a direct node, the socket dials through a `lookup` that applies the same check, so the address checked is the address dialed: a name that resolves public first and private later does not reach the private address. Through `NEWS_HTTP_PROXY` the proxy resolves names; the worker still checks each host before the request, but the proxy should enforce its own egress rules.
- **Redirects are followed by hand**, at most 3 for a feed (5 for robots.txt, as RFC 9309 asks). Each target is checked like the first URL: a public host, never from `https` down to `http`, and its own robots.txt. A refused redirect is an `error` of the source (`last_error`); a target disallowed by its robots.txt is `blocked`.
- **Moved feeds.** When a feed answers with a permanent redirect (`301` or `308`), the worker logs `feed moved permanently` and records the target in `news_sources.moved_to`, so an operator can update the sources file. The note is cleared when the file's URL changes.
- **The sources file** is checked at start-up: a feed URL that is an IP literal, or a name that resolves, to a non-public address stops the worker with an error naming every such source. A name that does not resolve at that moment is let through; each fetch checks it again.

## What an item holds

| Step          | Rule                                                                                                                                                                          |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Link          | The entry's link (or a URL guid), resolved against the feed                                                                                                                   |
| Canonical URL | https or http as given, host in lowercase without `www.`, no fragment, no tracking parameters (`utm_*`, `fbclid`, `gclid`, …), the other parameters sorted, no trailing slash |
| Text          | Tags, scripts, and styles removed, entities decoded, spaces collapsed. Persian text uses the Persian `ی` and `ک`                                                              |
| Language      | Persian when most letters are in the Arabic script, English otherwise, the source's language for very short text                                                              |
| Published     | The entry's time in UTC. Missing or unreadable: the time it was fetched. More than an hour in the future: now                                                                 |
| Image         | The enclosure, `media:content`, or `media:thumbnail` image                                                                                                                    |
| Coins         | Catalog coins it mentions (below)                                                                                                                                             |

## Coins

The worker loads the market data catalog's top 1,000 assets from `BACKEND_API_URL` every 6 hours (without it, items get no coins) and matches with rules against false hits:

- A **name** matches as a whole word in any case ("bitcoin", "Ethereum"). A name that is an everyday word ("Gas", "Sun") matches only next to its symbol in capitals.
- A **symbol** matches only in capitals, as a whole word of at least three letters, and not when it is an acronym of news (`SEC`, `ETF`, `CEO`, `USD`, …), unless it is written `$SYMBOL`.
- A symbol several coins share matches only the coin whose name is also present.
- Persian names of the top coins (بیت‌کوین, اتریوم, تتر, …) match in Persian text, with or without the half-space.

## Duplicates and stories

- **Exact duplicates** are skipped: the same canonical URL, or the same normalized title and summary under another URL.
- **Stories**: an item joins the most similar story of the last `CLUSTER_WINDOW_HOURS` (48) in its language when their titles' word sets are at least 60% alike (Dice coefficient, without stop words). Otherwise it starts a new story. One story reported by ten sources is one cluster with ten items, and the coins of all of them.

## Store

| Table           | Holds                                                                                                                                                                |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `news_sources`  | The sources and their fetch state: validators, next fetch, lease, failures, last error                                                                               |
| `news_items`    | One row per article: source, story, canonical and original URL, title, summary, text (with a `full` license), image, author, language, region, published time, coins |
| `news_clusters` | One row per story: title, language, coins, item count, first and last seen                                                                                           |

Schema changes are SQL files in `src/migrations`, applied once per release by `pnpm --filter news-worker migrate` (or the image with `node --import tsx src/migrate.ts`) under an advisory lock. The worker refuses to start while a migration is pending.

## Several nodes

- **Leases**: a source row is also its fetch job. A worker leases due sources with `UPDATE … WHERE id IN (SELECT … FOR UPDATE SKIP LOCKED)`, so any number of workers claim at once without fetching a source twice or waiting on each other. A lease lasts `LEASE_SECONDS` (120). A worker that dies leaves leases that expire and are taken by another, and its late writes are ignored.
- **Stories** are formed under a per-language transaction lock, so two workers saving one story at once make one cluster.
- **Egress** is per node: direct, or through `NEWS_HTTP_PROXY` (an http(s) proxy, or the local end of a VPN), like the backend's market worker. Iranian and international nodes can use different routes.
- The per-host interval is per node. With several nodes, a host gets at most one request per interval per node. Keep the number of nodes small, or raise the interval.
- **Shutdown**: on `SIGTERM` a worker stops claiming, finishes the sources in hand, and releases its leases. Readiness answers `503` meanwhile.

## Health and metrics

- `GET /health/live`: the process is up.
- `GET /health/ready`: `503` while PostgreSQL does not answer or the worker is stopping.
- `GET /metrics` (Prometheus): `news_fetches_total{source,result}` (`ok`, `not_modified`, `blocked`, `error`), `news_items_total{source,outcome}` (`new_story`, `joined_story`, `duplicate`, `invalid`), `news_drafts_total{language,result}` (`pushed`, `published`, `skipped`, `retry`, `failed`, `lost`), and `news_posts_total{channel,result}` (`sent`, `retry`, `failed`, `lost`).

Editors see drafted stories in the CMS admin panel (news articles with a `generatedBy` value, and their sources). The state of each source (`last_status`, `last_error`, `consecutive_failures`) and of each draft and post (`status`, `last_error`) is in the news store's tables; alert on `failed` drafts and posts.

## Settings

| Variable               | Default        | Meaning                                                                    |
| ---------------------- | -------------- | -------------------------------------------------------------------------- |
| `DATABASE_URL`         |                | The news store                                                             |
| `DEPLOYMENT_REGION`    | `ir`           | `ir` collects Iranian and global sources, `international` only global ones |
| `NEWS_SOURCES_FILE`    | `sources.json` | The sources                                                                |
| `NEWS_BOT_INFO_URL`    |                | A page about the bot, named in the User-Agent                              |
| `BACKEND_API_URL`      |                | The market data catalog, for coins                                         |
| `NEWS_HTTP_PROXY`      |                | This node's egress proxy                                                   |
| `CONCURRENCY`          | 4              | Sources fetched at once per node                                           |
| `POLL_SECONDS`         | 10             | How often to look for due sources                                          |
| `LEASE_SECONDS`        | 120            | How long a lease lasts                                                     |
| `HOST_MIN_INTERVAL_MS` | 2000           | Minimum time between requests to one host, per node                        |
| `FETCH_TIMEOUT_MS`     | 15000          | Timeout of one fetch                                                       |
| `MAX_FEED_BYTES`       | 5000000        | Largest feed read                                                          |
| `CLUSTER_WINDOW_HOURS` | 48             | How far back a story can be joined                                         |
| `PORT`                 | 3002           | Health and metrics                                                         |
| `WORKER_ID`            | host and pid   | The lease owner's name                                                     |

Drafting and channels ([Editorial workflow](#editorial-workflow)):

| Variable                                 | Default    | Meaning                                                                             |
| ---------------------------------------- | ---------- | ----------------------------------------------------------------------------------- |
| `CMS_API_URL`, `CMS_API_KEY`             |            | The CMS and the API key of its `newsbot` user; drafting is off without them         |
| `NEWS_WRITER`                            | `template` | The writer; an LLM writer will be another value                                     |
| `NEWS_DRAFT_LANGUAGES`                   | `fa,en`    | The languages drafted in; the template writer keeps each story's own                |
| `NEWS_DRAFT_MIN_SOURCES`                 | 2          | Distinct sources a story needs before it is drafted                                 |
| `NEWS_DRAFT_SETTLE_MINUTES`              | 20         | How long after a story first appears it is drafted, so more sources can join        |
| `NEWS_DRAFT_MAX_AGE_HOURS`               | 24         | Older stories are not drafted                                                       |
| `NEWS_DRAFT_REQUIRE_COINS`               | `true`     | Only stories about a catalog coin                                                   |
| `NEWS_AUTO_PUBLISH_MIN_SOURCES`          | 0          | 0: every draft waits for an editor; N: a story from N sources is published, labeled |
| `BLOG_PUBLIC_URL`                        |            | The blog's public address, for links in posts                                       |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` |            | A Telegram channel (`@name` or numeric id) whose admin is the bot                   |
| `TELEGRAM_LOCALE`                        | `fa`       | The language posted there                                                           |
| `X_ACCESS_TOKEN`                         |            | An X user-context OAuth 2 token with `tweet.write`; rotate it in the secret store   |
| `X_LOCALE`                               | `en`       | The language posted there                                                           |
| `CHANNEL_LOOKBACK_HOURS`                 | 24         | How far back published news is looked for                                           |

Every invalid value is reported at once at start-up, and the worker exits; so is half a pair (a URL without its key) or a channel without the CMS or `BLOG_PUBLIC_URL`.

## Editorial workflow

```
stories ──► draft jobs ──► writer ──► CMS article (draft) ──► editor reviews, publishes
                                         │                        │
                                         └── policy: published ───┤
                                             (labeled)            ▼
                                                    blog revalidated; outbox ──► Telegram, X
```

1. **Ready stories.** Once a minute (one node, through `news_schedules`) stories that are reported by `NEWS_DRAFT_MIN_SOURCES` distinct sources, are older than the settle time and younger than the maximum age, and mention a coin get a draft job per language in `news_drafts`. A story is queued once.
2. **Drafting.** Workers lease draft jobs (`FOR UPDATE SKIP LOCKED`). The writer is an interface (`src/writer.ts`): the template writer, the one there is now, writes a roundup in the story's language, with the first headline, a summary naming the sources, and every report linked. It copies no source text beyond headlines. An LLM writer can take its place behind `NEWS_WRITER` and an API key, and translate into the other languages.
3. **Into the CMS.** The draft becomes a `news` article through the CMS's REST API, as the `newsbot` user ([cms.md](cms.md#roles)): title, excerpt, body, coins, sources with their headlines, `generatedBy`, and `externalId`, the story's id. `externalId` is unique in the CMS, and the worker looks it up first, so a push retried after a crash finds the article instead of making a second. A story with only Iranian reports gets the region `ir`, so an international release does not show it. Another language of the same story is added as a draft locale of the same article.
4. **Review.** By default every draft waits: an editor or reviewer edits it in the admin panel and publishes it, now or scheduled. With `NEWS_AUTO_PUBLISH_MIN_SOURCES` set, a story from that many distinct sources is published at once with `autoPublished` set; the newsbot can publish nothing else. Only the newsbot (and admins) set `externalId`, `generatedBy`, and `autoPublished`.
5. **On the page.** Publishing revalidates the blog's pages through the CMS webhook. Generated news shows an editorial note (reviewed by an editor, or published automatically), an "Automated" label when auto-published, its sources with their headlines, and its updates and corrections. Editors add those in the article's `corrections` (time, update or correction, a note per language); earlier versions stay in the CMS's version history.
6. **Channels.** Once a minute one node reads news published in the CMS and queues a post per channel in `news_outbox`: in the channel's language only, for articles shown in this release's region, and only for news published after the channel was first configured (`news_channels`), so turning a channel on does not post the past day. The unique key (channel, article, language) makes queuing idempotent. Workers lease posts and send them through this node's egress (`NEWS_HTTP_PROXY`). A network error, `5xx`, or rate limit is retried with backoff (from a minute, doubling, up to 6 hours, or the time the channel asks); a rejection (bad token or chat) fails at once; after 8 tries a post is `failed`. Delivery is at least once: a node that dies between sending and recording sends again after its lease ends.

Retried drafts follow the same backoff and fail after 8 tries.

## Tests

`pnpm --filter news-worker test` runs the unit tests (feeds, normalization, coins, stories, robots.txt, the polite HTTP client, its egress rules: redirects, private addresses, `https` to `http`, robots.txt of a redirect target, at most 3 redirects, and DNS rebinding against a local server, settings) on recorded feeds in `src/fixtures`, with no network. With `TEST_DATABASE_URL` set to an empty database, integration tests run against PostgreSQL: migrations run once from two jobs, source sync, leases shared by two workers and taken back after a crash, regions, deduplication, one story from two workers at once, a whole fetch then a `304`, backoff, and a refused and a permanent redirect; and for the editorial workflow, which stories are queued, periodic jobs on one node, drafting once despite a retried push, the review policy and regions, draft retries, idempotent post queuing, post retries and rejections, and the whole desk from draft to post, with the CMS replaced by an in-memory one. Unit tests cover the template writer, the policy, the CMS client, and the channels' formats and errors. CI runs both.
