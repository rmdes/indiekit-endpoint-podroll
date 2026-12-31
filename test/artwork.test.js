import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, beforeEach, describe, it, mock } from "node:test";

import { episodesController } from "../lib/controllers/episodes.js";
import { openFormatsController } from "../lib/controllers/open-formats.js";
import { sourcesController } from "../lib/controllers/sources.js";
import { parseFeed } from "../lib/feeds.js";
import { addPodcasts } from "../lib/podcasts.js";
import { runSync } from "../lib/sync.js";
import { createCollections } from "./support/database.js";

const item = (n, extra = "") =>
  `<item><title>E${n}</title><guid>ep-${n}</guid><pubDate>${new Date(Date.UTC(2026, 0, n)).toUTCString()}</pubDate><enclosure url="https://x.example/${n}.mp3" type="audio/mpeg"/>${extra}</item>`;
const feed = (channel, ...items) => `<rss version="2.0" xmlns:itunes="x"><channel><title>Pod</title>${channel}${items.join("")}</channel></rss>`;
const art = (name) => `<itunes:image href="https://img.example/${name}.jpg"/>`;
const jpg = (name) => `https://img.example/${name}.jpg`;

describe("a feed", () => {
  const read = async (channel, extra) => (await parseFeed(feed(channel, item(1, extra)), { title: "Pod", xmlUrl: "x" }))[0];

  it("gives the length in seconds, however it is written", async () => {
    for (const [written, seconds] of [["1:02:03", 3723], ["62:03", 3723], ["3723", 3723], ["3723.6", 3724], [" 05:00 ", 300], ["", undefined], ["soon", undefined], ["1:xx", undefined], ["0", undefined], ["-5", undefined]]) {
      assert.equal((await read("", `<itunes:duration>${written}</itunes:duration>`)).duration, seconds, written);
    }
    assert.equal((await read("", "")).duration, undefined);
  });

  it("gives the picture of an episode, if it has one of its own", async () => {
    assert.equal((await read(art("show"), art("one"))).image, jpg("one"));
    assert.equal((await read(art("show"), "")).image, undefined);
    assert.equal((await read("", `<itunes:image href="javascript:x"/>`)).image, undefined);
  });
});

describe("artwork and length", () => {
  let server, base, pages, requests, db, config;
  before(async () => {
    for (const name of ["log", "error"]) mock.method(console, name, () => {});
    server = createServer((request, response) => {
      requests.push(request.url);
      const body = pages[request.url];
      if (body === undefined) return response.writeHead(404).end();
      if (request.headers["if-none-match"] === `"${body.length}"`) return response.writeHead(304).end();
      response.writeHead(200, { etag: `"${body.length}"` }).end(body);
    }).listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => server.close());
  beforeEach(() => {
    requests = [];
    pages = {};
    db = createCollections();
    config = { episodesUrl: "", opmlUrl: "", opmlUpload: "", fetchTimeout: 2000, maxEpisodes: 200, fetchCount: 200 };
  });

  const get = async (handler) => {
    let body;
    const response = { type: () => response, status: () => response, json: (value) => (body = value), send: (value) => (body = value) };
    await handler({ baseUrl: "/podrollapi", query: {}, params: {}, app: { locals: { application: { url: "https://me.example", collections: db } } } }, response);
    return typeof body === "string" && body.startsWith("{") ? JSON.parse(body) : body;
  };
  const podcast = (path) => db.get("podrollSources").docs.find(({ xmlUrl }) => xmlUrl === base + path);

  it("are published: the picture of the podcast when the episode has none", async () => {
    pages["/a"] = feed(art("show"), item(1, `${art("one")}<itunes:duration>10:00</itunes:duration>`), item(2));
    await addPodcasts(db, [{ title: "Pod", xmlUrl: `${base}/a` }]);
    await runSync(db, config);
    const [two, one] = (await get(openFormatsController.episodes)).items;
    assert.deepEqual([one.image, one.attachments[0].duration_in_seconds], [jpg("one"), 600]);
    assert.deepEqual([two.image, "duration_in_seconds" in two.attachments[0]], [jpg("show"), false]);
    const { items } = await get(episodesController.list);
    assert.deepEqual(items.map(({ image, duration }) => [image, duration]), [[jpg("show"), undefined], [jpg("one"), 600]]);
    assert.equal((await get(sourcesController.list)).items[0].image, jpg("show"));
  });

  it("are read once from feeds that did not change since an earlier version", async () => {
    pages["/a"] = feed("<image><url>https://img.example/plain.jpg</url></image>", item(1));
    await addPodcasts(db, [{ title: "Pod", xmlUrl: `${base}/a` }]);
    await db.get("podrollMeta").insertOne({ key: `feed:${base}/a`, type: "feed", feedUrl: `${base}/a`, etag: `"${pages["/a"].length}"` });
    await runSync(db, config);
    assert.equal(podcast("/a").image, jpg("plain"));
    pages["/b"] = feed("", item(1));
    await addPodcasts(db, [{ title: "None", xmlUrl: `${base}/b` }]);
    await runSync(db, config);
    assert.equal(podcast("/b").image, null, "a feed without a picture is not read in full every time");
  });

  it("come for FreshRSS from the feeds, a few at a time and not again soon", async () => {
    const paths = Array.from({ length: 7 }, (_, n) => `/f${n}`);
    for (const path of paths) pages[path] = feed(art(path.slice(1)), item(1));
    delete pages["/f3"];
    pages["/list"] = `<opml version="2.0"><body>${paths.map((path) => `<outline text="Pod ${path}" xmlUrl="${base}${path}"/>`).join("")}</body></opml>`;
    pages["/fresh?x=1&nb=200"] = JSON.stringify({ items: [{ id: "1", title: "F", published: 1767225600, origin: { title: "Pod /f0", feedUrl: "https://moved.example/" }, enclosure: [{ href: "https://x.example/f.mp3" }] }] });
    Object.assign(config, { opmlUrl: `${base}/list`, episodesUrl: `${base}/fresh?x=1` });
    const read = async () => {
      requests = [];
      await runSync(db, config);
      return requests.filter((url) => paths.includes(url));
    };
    assert.equal((await read()).length, 5);
    assert.equal((await read()).length, 2);
    assert.deepEqual(await read(), []);
    assert.deepEqual([podcast("/f0").image, podcast("/f3").image, podcast("/f3").lastError], [jpg("f0"), null, undefined]);
    assert.equal((await get(openFormatsController.episodes)).items[0].image, jpg("f0"), "matched by name");
  });
});
