import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, beforeEach, describe, it, mock } from "node:test";

import { episodesController } from "../lib/controllers/episodes.js";
import { openFormatsController } from "../lib/controllers/open-formats.js";
import { podcastsController } from "../lib/controllers/podcasts.js";
import { sourcesController } from "../lib/controllers/sources.js";
import { getId } from "../lib/podcasts.js";
import { runSync, startAgain } from "../lib/sync.js";
import { createDatabase } from "./support/database.js";

const item = (n) =>
  `<item><title>E${n}</title><guid>ep-${n}</guid><link>https://x.example/${n}</link><pubDate>${new Date(Date.UTC(2026, 0, n)).toUTCString()}</pubDate><enclosure url="https://x.example/${n}.mp3" type="audio/mpeg"/></item>`;
const feed = (title, ...numbers) => `<rss version="2.0"><channel><title>${title}</title><link>https://${title.toLowerCase()}.example/</link>${numbers.map(item).join("")}</channel></rss>`;

let server, base, pages, types, db, config;
const outline = (path, title = `Pod ${path}`) => `<outline text="${title}" xmlUrl="${base}${path}" htmlUrl="https://site.example${path}"/>`;
const opml = (...outlines) => `<opml version="2.0"><body>${outlines.join("")}</body></opml>`;
const fresh = (...episodes) =>
  JSON.stringify({ items: episodes.map(([n, path, title = `Pod ${path}`]) => ({ id: `f${n}`, guid: `fresh-${n}`, title: `F${n}`, published: 1767225600 + n, origin: { title, feedUrl: path && base + path } })) });
const docs = (name) => db.collection(name).docs;
const podcast = (path) => docs("podrollSources").find(({ xmlUrl }) => xmlUrl === base + path);
const list = () => docs("podrollSources").map(({ xmlUrl, from }) => `${xmlUrl.replace(base, "")} ${from}`).sort();
const guids = () => docs("podrollEpisodes").map(({ guid }) => guid).sort();
const sync = () => runSync(db, config);
const freshRss = () => Object.assign(config, { opmlUrl: `${base}/list.opml`, episodesUrl: `${base}/fresh?x=1` });

const call = async (handler, { params = {}, query = {}, body = {}, files } = {}) => {
  const result = { status: 200 };
  const request = {
    baseUrl: "/podrollapi", params, query, body, files, session: {},
    __: (key, values) => (values ? `${key} ${JSON.stringify(values)}` : key),
    app: { locals: { application: { url: "https://me.example", getPodrollDb: () => db, podrollConfig: config } } },
  };
  const response = {
    __: request.__, locals: { __: request.__ },
    status(code) { result.status = code; return response; },
    json(value) { result.body = value; },
    type() { return response; },
    send(value) { result.body = value; },
    redirect(to) { result.to = to; },
    render(view, locals) { Object.assign(result, { view, ...locals }); },
  };
  await handler(request, response, (error) => { if (error) throw error; result.status = 404; });
  return { ...result, message: request.session.messages?.[0] };
};
const act = (name, path, body) => call(podcastsController[name], { params: { id: getId(base + path) }, body });

before(async () => {
  for (const name of ["log", "warn", "error"]) mock.method(console, name, () => {});
  server = createServer((request, response) => {
    const body = pages[request.url];
    if (body === undefined) return response.writeHead(404).end("<html></html>");
    if (request.headers["if-none-match"] === `"${body.length}"`) return response.writeHead(304).end();
    response.writeHead(200, { etag: `"${body.length}"`, "content-type": types[request.url] ?? "text/xml" }).end(body);
  }).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => {
  types = {};
  pages = {
    "/a": feed("Alpha", 1, 2), "/b": feed("Beta", 3), "/c": feed("Gamma", 4),
    "/list.opml": opml(outline("/a"), outline("/b")),
    "/fresh?x=1&nb=200": fresh([1, "/a"], [2, "/b"]),
  };
  db = createDatabase();
  config = { episodesUrl: "", opmlUrl: "", opmlUpload: "", fetchTimeout: 2000, maxEpisodes: 200, fetchCount: 200, syncInterval: 900_000 };
});

describe("FreshRSS and a list of your own, together", () => {
  it("reads feeds only for podcasts that are not in FreshRSS", async () => {
    freshRss();
    await call(podcastsController.create, { body: { url: `${base}/c` } });
    await sync();
    assert.deepEqual(list(), ["/a list", "/b list", "/c own"]);
    assert.deepEqual(guids(), ["ep-4", "fresh-1", "fresh-2"]);
    await sync();
    assert.deepEqual(guids(), ["ep-4", "fresh-1", "fresh-2"]);
  });

  it("lists a podcast once: FreshRSS is in charge, and gives it back when it leaves", async () => {
    await call(podcastsController.create, { body: { url: `${base}/a` } });
    await act("update", "/a", { title: "My name for it", category: "Mine", htmlUrl: "" });
    freshRss();
    await sync();
    assert.deepEqual(list(), ["/a list", "/b list"]);
    assert.equal(podcast("/a").title, "Pod /a");
    assert.deepEqual(guids(), ["fresh-1", "fresh-2"]);

    pages["/list.opml"] = opml(outline("/b"));
    await sync();
    assert.deepEqual(list(), ["/a own", "/b list"]);
    assert.deepEqual([podcast("/a").title, podcast("/a").category], ["My name for it", "Mine"]);
    assert.ok(guids().includes("ep-1"), "its feed is read again");
  });

  it("forgets the error of a podcast that FreshRSS takes over", async () => {
    await call(podcastsController.create, { body: { url: `${base}/a` } });
    pages["/a"] = undefined;
    await sync();
    assert.equal(podcast("/a").lastError, "HTTP 404");
    freshRss();
    await sync();
    assert.equal(podcast("/a").lastError, null);
  });

  it("drops what came from the address when the address is taken away, and only that", async () => {
    freshRss();
    await call(podcastsController.create, { body: { url: `${base}/c` } });
    await sync();
    Object.assign(config, { opmlUrl: "", episodesUrl: "" });
    await sync();
    assert.deepEqual(list(), ["/c own"]);
    assert.ok(guids().includes("fresh-1"), "episodes from FreshRSS stay until you start again");
  });

  it("starting again keeps FreshRSS episodes when FreshRSS has none to give", async () => {
    freshRss();
    await call(podcastsController.create, { body: { url: `${base}/c` } });
    await sync();
    for (const doc of docs("podrollEpisodes")) doc.fetchedAt = "2020-01-01T00:00:00.000Z";
    pages["/fresh?x=1&nb=200"] = fresh();
    await startAgain(db, config);
    assert.deepEqual(guids(), ["ep-4", "fresh-1", "fresh-2"]);
  });
});

describe("sites that used an earlier version", () => {
  it("takes an uploaded file over once, into your own list", async () => {
    await db.collection("podrollMeta").insertOne({ key: "settings", episodesUrl: "", opmlUrl: "", opmlUpload: opml(outline("/a"), outline("/b")) });
    await db.collection("podrollSources").insertOne({ title: "Pod /a", xmlUrl: `${base}/a`, htmlUrl: "", category: "", order: 0 });
    await sync();
    assert.deepEqual(list(), ["/a own", "/b own"]);
    assert.equal((await db.collection("podrollMeta").findOne({ key: "settings" })).opmlUpload, "");
    await act("remove", "/a");
    await sync();
    assert.deepEqual(list(), ["/b own"], "the file does not bring it back");
  });

  it("keeps a list without any known origin", async () => {
    await db.collection("podrollSources").insertOne({ title: "Pod /a", xmlUrl: `${base}/a`, htmlUrl: "", category: "", order: 0 });
    await sync();
    assert.deepEqual(list(), ["/a own"]);
  });
});

describe("adding a podcast", () => {
  const add = (url) => call(podcastsController.create, { body: { url } });

  it("takes the address of a feed, with its name, website and episodes", async () => {
    const { message, to } = await add(` ${base}/a `);
    assert.equal(message.type, "success");
    assert.match(message.content, /Alpha/);
    assert.equal(to, "/podrollapi/");
    assert.deepEqual([podcast("/a").title, podcast("/a").htmlUrl], ["Alpha", "https://alpha.example/"]);
    assert.deepEqual(guids(), ["ep-1", "ep-2"]);
  });

  it("finds the feed of a website, and prefers one with audio", async () => {
    types["/site"] = "text/html";
    pages["/blog"] = `<rss version="2.0"><channel><title>Blog</title><item><title>x</title><pubDate>Thu, 01 Jan 2026 00:00:00 GMT</pubDate></item></channel></rss>`;
    pages["/site"] = `<html><head><link href="/blog" type="application/rss+xml" rel="alternate"><link rel='alternate' type='application/rss+xml' title="a > b" href='/b?x=1&amp;y=2'></head></html>`;
    pages["/b?x=1&y=2"] = pages["/b"];
    await add(`${base}/site`);
    assert.equal(docs("podrollSources")[0].xmlUrl, `${base}/b?x=1&y=2`);
  });

  it("says why it cannot add something, and adds nothing", async () => {
    types["/plain"] = "text/html";
    pages["/plain"] = "<html><p>Hello</p></html>";
    await add(`${base}/a`);
    for (const [url, reason] of [["", /addInvalid/], ["javascript:alert(1)", /addInvalid/], [`${base}/plain`, /addNoFeed/], [`${base}/gone`, /HTTP 404/], [`${base}/a`, /addKnown/]]) {
      const { message, view } = await add(url);
      assert.equal(message?.type, "error", url);
      assert.match(message.content, reason);
    }
    assert.equal(docs("podrollSources").length, 1);
  });

  it("imports a file: adds what is new, and leaves the rest alone", async () => {
    await add(`${base}/a`);
    await act("update", "/a", { title: "Mine", category: "", htmlUrl: "" });
    const text = opml(outline("/a"), outline("/b"), outline("/c"));
    const { message } = await call(podcastsController.importFile, { files: { opmlFile: { name: "x.opml", mimetype: "text/xml", size: text.length, data: Buffer.from(text) } } });
    assert.match(message.content, /"added":2,"known":1/);
    await sync();
    assert.deepEqual(list(), ["/a own", "/b own", "/c own"]);
    assert.equal(podcast("/a").title, "Mine");
    for (const files of [undefined, { opmlFile: { name: "x.opml", mimetype: "", size: 5, data: Buffer.from("hello") } }, { opmlFile: { name: "x.jpg", mimetype: "image/jpeg", size: 5, data: Buffer.from("hello") } }]) {
      assert.equal((await call(podcastsController.importFile, { files })).message.type, "error");
    }
  });
});

describe("managing a podcast", () => {
  beforeEach(async () => {
    freshRss();
    await call(podcastsController.create, { body: { url: `${base}/c` } });
    await sync();
  });

  it("edits your own, also on the episodes it has", async () => {
    await act("update", "/c", { title: " New ", category: "Science", htmlUrl: "https://new.example/" });
    assert.deepEqual([podcast("/c").title, podcast("/c").category, podcast("/c").htmlUrl], ["New", "Science", "https://new.example/"]);
    assert.equal(docs("podrollEpisodes").find(({ guid }) => guid === "ep-4").origin.title, "New");
    for (const body of [{ title: " " }, { title: "x", htmlUrl: "javascript:x" }, { title: ["x"], htmlUrl: "" }]) {
      assert.equal((await act("update", "/c", body)).message.type, "error");
    }
    assert.equal(podcast("/c").title, "New");
  });

  it("removes your own, with its episodes", async () => {
    await act("remove", "/c");
    assert.deepEqual(list(), ["/a list", "/b list"]);
    await sync();
    assert.deepEqual(guids(), ["fresh-1", "fresh-2"]);
  });

  it("does not let you edit or remove what FreshRSS manages", async () => {
    for (const name of ["update", "remove", "edit"]) assert.equal((await act(name, "/a", { title: "x" })).status, 404, name);
    assert.equal(podcast("/a").title, "Pod /a");
    assert.equal((await call(podcastsController.remove, { params: { id: "nope" } })).status, 404);
  });

  it("hides any podcast from everything public, also after a sync, and shows it again", async () => {
    // FreshRSS can know a podcast by an earlier address
    pages["/fresh?x=1&nb=200"] = fresh([1, "/old-address", "Pod /a"], [2, "/b"], [3, "/a"]);
    await sync();
    const seen = async () => ({
      feed: JSON.parse((await call(openFormatsController.episodes)).body).items.map(({ title }) => title).sort(),
      opml: (await call(openFormatsController.podcasts)).body.match(/text="[^"]*"/g).slice(0).sort(),
      episodes: (await call(episodesController.list)).body.total,
      sources: (await call(sourcesController.list)).body.total,
      one: (await call(episodesController.get, { params: { id: "f1" } })).status,
    });
    const all = await seen();
    assert.deepEqual([all.feed, all.episodes, all.sources, all.one], [["E4", "F1", "F2", "F3"], 4, 3, 200]);
    await act("hide", "/a");
    const hidden = { feed: ["E4", "F2"], opml: ['text="Gamma"', 'text="Pod /b"'], episodes: 2, sources: 2, one: 404 };
    assert.deepEqual(await seen(), hidden);
    pages["/fresh?x=1&nb=200"] = fresh([1, "/old-address", "Pod /a"], [2, "/b"], [3, "/a"], [5, "/a"]);
    await sync();
    assert.deepEqual(await seen(), hidden);
    await act("show", "/a");
    assert.equal((await seen()).episodes, 5);
  });

  it("refreshes one podcast, and keeps its last error until it works", async () => {
    pages["/c"] = undefined;
    const { message } = await act("refresh", "/c");
    assert.match(message.content, /HTTP 404/);
    assert.equal(podcast("/c").lastError, "HTTP 404");
    pages["/c"] = feed("Gamma", 4, 5);
    assert.equal((await act("refresh", "/c")).message.type, "success");
    assert.equal(podcast("/c").lastError, null);
    assert.ok(podcast("/c").lastCheckedAt);
    assert.ok(guids().includes("ep-5"));
  });
});

describe("the list", () => {
  const names = ({ podcasts }) => podcasts.map(({ title }) => title);
  const page = (query) => call(podcastsController.list, { query });

  it("shows every podcast by name, with its episodes and where it comes from", async () => {
    freshRss();
    await call(podcastsController.create, { body: { url: `${base}/c` } });
    pages["/fresh?x=1&nb=200"] = fresh([1, "/old-address", "Pod /a"], [2, "/b"], [3, "/a"]);
    await sync();
    const { podcasts, filters } = await page();
    assert.deepEqual(podcasts.map(({ title, from, count, latest }) => [title, from, count, latest?.title]), [["Gamma", "own", 1, "E4"], ["Pod /a", "list", 2, "F3"], ["Pod /b", "list", 1, "F2"]]);
    assert.deepEqual(filters.map(({ name, count }) => [name, count]), [["all", 3], ["list", 2], ["own", 1]]);
  });

  it("filters, searches and pages", async () => {
    await call(podcastsController.create, { body: { url: `${base}/c` } });
    pages["/list.opml"] = opml(...Array.from({ length: 25 }, (_, i) => outline(`/n${i}`, `N${String(i).padStart(2, "0")}`)));
    config.opmlUrl = `${base}/list.opml`;
    await sync();
    assert.equal(names(await page()).length, 20);
    assert.deepEqual(names(await page({ page: "2" })).length, 6);
    assert.deepEqual(names(await page({ status: "own" })), ["Gamma"]);
    assert.equal((await page({ status: "errors" })).filters.find(({ name }) => name === "errors").count, 25);
    assert.deepEqual(names(await page({ q: "n07" })), ["N07"]);
    assert.deepEqual(names(await page({ q: "zzz" })), []);
    await act("hide", "/c");
    assert.deepEqual(names(await page({ status: "hidden" })), ["Gamma"]);
    assert.equal((await page({ status: "toString", q: ["x"], page: "-1" })).podcasts.length, 20);
  });
});
