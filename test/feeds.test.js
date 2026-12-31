import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, beforeEach, describe, it } from "node:test";

import { parseFeed } from "../lib/feeds.js";
import { runSync } from "../lib/sync.js";
import { createDatabase } from "./support/database.js";

const item = (n, extra = "") => `<item>
  <title>Episode ${n} &amp; more</title>
  <link>https://pod.example/${n}</link>
  <guid isPermaLink="false">ep-${n}</guid>
  <pubDate>${new Date(Date.UTC(2026, 0, n)).toUTCString()}</pubDate>
  <description>Plain ${n}</description>
  <enclosure url="https://cdn.example/${n}.mp3?a=1&amp;b=2" type="audio/mpeg" length="1234"/>
  ${extra}
</item>`;
const feed = (items, title = "Pod") => `<?xml version="1.0"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
<channel><title>${title}</title><link>https://pod.example</link>${items.join("")}</channel></rss>`;
const source = { title: "Pod", xmlUrl: "https://pod.example/feed", htmlUrl: "https://pod.example" };

describe("parseFeed", () => {
  it("reads an episode", async () => {
    const [episode] = await parseFeed(
      feed([item(3, "<content:encoded><![CDATA[<p>Rich</p>]]></content:encoded><itunes:author>Ann</itunes:author>")]),
      source,
    );
    assert.equal(episode.title, "Episode 3 & more");
    assert.equal(episode.url, "https://pod.example/3");
    assert.equal(episode.guid, "ep-3");
    assert.equal(episode.published, "2026-01-03T00:00:00.000Z");
    assert.equal(episode.content, "<p>Rich</p>");
    assert.equal(episode.author, "Ann");
    assert.deepEqual(episode.enclosure, { url: "https://cdn.example/3.mp3?a=1&b=2", type: "audio/mpeg", length: 1234 });
    assert.equal(episode.origin.title, "Pod");
    assert.equal(episode.origin.feedUrl, source.xmlUrl);
    assert.match(episode.id, /^[\da-f]+$/);
  });

  it("keeps the newest 10, whatever the order of the feed", async () => {
    const episodes = await parseFeed(feed(Array.from({ length: 15 }, (_, i) => item(i + 1))), source);
    assert.equal(episodes.length, 10);
    assert.equal(episodes[0].guid, "ep-15");
    assert.equal(episodes[9].guid, "ep-6");
  });

  it("skips an item without a usable date, and accepts a feed without items", async () => {
    assert.deepEqual(await parseFeed(feed(["<item><title>x</title><pubDate>soon</pubDate></item>"]), source), []);
    assert.deepEqual(await parseFeed(feed([]), source), []);
  });

  it("gives the same guid in two podcasts two ids", async () => {
    const [a] = await parseFeed(feed([item(1)]), source);
    const [b] = await parseFeed(feed([item(1)]), { ...source, xmlUrl: "https://other.example/feed" });
    assert.notEqual(a.id, b.id);
  });

  it("rejects something that is not a feed", async () => {
    await assert.rejects(parseFeed("<html><body>Hello</body></html>", source), /not an RSS feed/);
  });
});

describe("sync without FreshRSS", () => {
  let server, base, feeds, requests, db;
  before(async () => {
    server = createServer((request, response) => {
      requests.push(request);
      // Some servers refuse a request that does not accept just anything
      if (!request.headers.accept.includes("*/*")) return response.writeHead(406).end();
      const body = feeds[request.url];
      if (!body) return response.writeHead(500).end();
      if (request.headers["if-none-match"] === `"${body.length}"`) return response.writeHead(304).end();
      response.writeHead(200, { etag: `"${body.length}"` }).end(body);
    }).listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => server.close());
  beforeEach(() => {
    requests = [];
    feeds = { "/a": feed([item(1), item(2)], "A"), "/b": feed([item(3)], "B") };
    db = createDatabase();
  });

  const opml = (...paths) =>
    `<opml version="2.0"><body>${paths.map((p) => `<outline text="${p}" type="rss" xmlUrl="${base}${p}"/>`).join("")}</body></opml>`;
  const sync = (paths, options) =>
    runSync(db, { episodesUrl: "", opmlUpload: opml(...paths), fetchTimeout: 2000, maxEpisodes: 200, fetchCount: 200, ...options });
  const guids = () => db.collection("podrollEpisodes").docs.map((d) => d.guid).sort();

  it("reads every podcast in the OPML list on the first run", async () => {
    const result = await sync(["/a", "/b"]);
    assert.equal(result.error, undefined);
    assert.deepEqual(guids(), ["ep-1", "ep-2", "ep-3"]);
    assert.ok((await db.collection("podrollMeta").findOne({ key: "lastEpisodesSync" })).timestamp);
  });

  it("keeps the episodes of a feed that fails, and still reads the others", async () => {
    await sync(["/a", "/b"]);
    delete feeds["/a"];
    feeds["/b"] = feed([item(3), item(4)], "B");
    const result = await sync(["/a", "/b"]);
    assert.equal(result.failed.length, 1);
    assert.deepEqual(guids(), ["ep-1", "ep-2", "ep-3", "ep-4"]);
  });

  it("does not download an unchanged feed again", async () => {
    await sync(["/a"]);
    await sync(["/a"]);
    assert.ok(requests[1].headers["if-none-match"]);
    assert.deepEqual(guids(), ["ep-1", "ep-2"]);
  });

  it("drops a podcast taken off the list, and reads it again when it returns", async () => {
    await sync(["/a", "/b"]);
    await sync(["/b"]);
    assert.deepEqual(guids(), ["ep-3"]);
    await sync(["/a", "/b"]);
    assert.deepEqual(guids(), ["ep-1", "ep-2", "ep-3"]);
  });

  it("keeps the list and its episodes when the OPML comes back empty", async () => {
    await sync(["/a", "/b"]);
    const result = await sync([]);
    assert.match(result.error, /^OPML/);
    assert.equal(db.collection("podrollSources").docs.length, 2);
    assert.deepEqual(guids(), ["ep-1", "ep-2", "ep-3"]);
  });

  it("keeps only the newest maxEpisodes", async () => {
    await sync(["/a", "/b"], { maxEpisodes: 2 });
    assert.deepEqual(guids(), ["ep-2", "ep-3"]);
  });

  it("never removes episodes that came from FreshRSS", async () => {
    await db.collection("podrollEpisodes").insertMany([
      { id: "1", guid: "old", published: "2020-01-01T00:00:00.000Z", origin: { feedUrl: "https://gone.example" } },
    ]);
    await sync(["/b"], { maxEpisodes: 1 });
    assert.deepEqual(guids(), ["ep-3", "old"]);
  });

  it("uses FreshRSS when it is configured, and does not read the feeds", async () => {
    feeds["/fresh?x=1&nb=200"] = JSON.stringify({ items: [{ id: "f1", guid: "fresh", title: "F", published: 1767225600 }] });
    await sync(["/a"]);
    requests = [];
    await sync(["/a"], { episodesUrl: `${base}/fresh?x=1` });
    assert.deepEqual(requests.map((r) => r.url), ["/fresh?x=1&nb=200"]);
    assert.deepEqual(guids(), ["fresh"]);
  });
});
