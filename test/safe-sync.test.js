import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, beforeEach, describe, it, mock } from "node:test";

import { dashboardController } from "../lib/controllers/dashboard.js";
import { parseOpml } from "../lib/opml.js";
import { runSync, startAgain } from "../lib/sync.js";
import { createDatabase } from "./support/database.js";

const item = (n) =>
  `<item><title>E${n}</title><guid>ep-${n}</guid><pubDate>${new Date(Date.UTC(2026, 0, n)).toUTCString()}</pubDate></item>`;
const feed = (...numbers) => `<rss version="2.0"><channel><title>Pod</title>${numbers.map(item).join("")}</channel></rss>`;
const fresh = (...numbers) =>
  JSON.stringify({ items: numbers.map((n) => ({ id: `f${n}`, guid: `fresh-${n}`, title: `F${n}`, published: 1767225600 + n })) });

let server, base, pages, requests, db;
const options = (extra) => ({ episodesUrl: "", opmlUrl: "", opmlUpload: "", fetchTimeout: 2000, maxEpisodes: 200, fetchCount: 200, ...extra });
const opml = (...paths) =>
  `<opml version="2.0"><body>${paths.map((path) => `<outline text="Pod ${path}" xmlUrl="${base}${path}"/>`).join("")}</body></opml>`;
const guids = () => db.collection("podrollEpisodes").docs.map(({ guid }) => guid).sort();
const podcasts = () => db.collection("podrollSources").docs.map(({ xmlUrl }) => xmlUrl.replace(base, ""));

before(async () => {
  mock.method(console, "log", () => {});
  mock.method(console, "warn", () => {});
  mock.method(console, "error", () => {});
  server = createServer(async (request, response) => {
    requests.push(request.url);
    let body = pages[request.url];
    if (typeof body === "function") body = await body();
    if (body === undefined) return response.writeHead(503).end();
    if (request.headers["if-none-match"] === `"${body.length}"`) return response.writeHead(304).end();
    response.writeHead(200, { etag: `"${body.length}"` }).end(body);
  }).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => {
  requests = [];
  pages = { "/a": feed(1, 2), "/b": feed(3) };
  db = createDatabase();
});

describe("OPML", () => {
  const list = async (body) =>
    (await parseOpml(`<opml version="2.0"><head/><body>${body}</body></opml>`)).map(({ title, category }) => [title, category]);
  const podcast = (name) => `<outline text="${name}" xmlUrl="https://${name}.example/feed"/>`;

  it("reads folders inside folders, and gives a podcast its innermost folder", async () => {
    assert.deepEqual(
      await list(
        `${podcast("a")}<outline text="News">${podcast("b")}<outline text="Law">${podcast("c")}<outline title="Deep">${podcast("d")}</outline></outline>${podcast("e")}</outline>`,
      ),
      [["a", ""], ["b", "News"], ["e", "News"], ["c", "Law"], ["d", "Deep"]].toSorted((x, y) => x[0].localeCompare(y[0])),
    );
  });

  it("lists a podcast once, and takes an empty list for what it is", async () => {
    assert.deepEqual(await list(`${podcast("a")}<outline text="Again">${podcast("a")}</outline>`), [["a", ""]]);
    assert.deepEqual(await list(""), []);
    await assert.rejects(parseOpml("<html></html>"), /not an OPML/);
  });
});

describe("one sync at a time", () => {
  it("never lists a podcast twice, nor empties the list on the way", async () => {
    const seen = new Set();
    pages["/a"] = async () => {
      seen.add((await db.collection("podrollSources").countDocuments()));
      return feed(1);
    };
    const list = options({ opmlUpload: opml("/a", "/b") });
    await Promise.all([runSync(db, list), runSync(db, list), runSync(db, list)]);
    assert.deepEqual(podcasts(), ["/a", "/b"]);
    assert.deepEqual([...seen], [2]);
  });

  it("repairs a list that has podcasts twice, and keeps the order of the file", async () => {
    const twice = { title: "Old", xmlUrl: `${base}/a`, order: 0 };
    await db.collection("podrollSources").insertMany([twice, { ...twice }]);
    await runSync(db, options({ opmlUpload: opml("/b", "/a") }));
    assert.deepEqual(db.collection("podrollSources").docs.toSorted((x, y) => x.order - y.order).map(({ title }) => title), ["Pod /b", "Pod /a"]);
  });

  it("goes on after a sync that broke", async () => {
    const broken = { collection: () => { throw new Error("database is gone"); } };
    await assert.rejects(runSync(broken, options()));
    await runSync(db, options({ opmlUpload: opml("/a") }));
    assert.deepEqual(podcasts(), ["/a"]);
  });
});

describe("the result of a sync", () => {
  it("counts new episodes, and names the podcasts that failed", async () => {
    pages["/c"] = undefined;
    const result = await runSync(db, options({ opmlUpload: opml("/a", "/b", "/c") }));
    assert.equal(result.inserted, 3);
    assert.deepEqual(result.failed, [{ title: "Pod /c", error: "HTTP 503" }]);
    assert.equal(result.error, undefined);
    pages["/b"] = feed(3, 4, 5);
    assert.equal((await runSync(db, options({ opmlUpload: opml("/a", "/b") }))).inserted, 2);
  });

  it("says what is wrong with the list or FreshRSS, and remembers it for the page", async () => {
    const { error } = await runSync(db, options({ opmlUrl: `${base}/gone.opml`, episodesUrl: `${base}/gone.json?x=1` }));
    assert.match(error, /HTTP 503/);
    assert.equal((await db.collection("podrollMeta").findOne({ key: "lastSync" })).error, error);
    assert.equal((await runSync(db, options())).empty, true);
  });

  it("keeps the episodes read from feeds when FreshRSS has none to give", async () => {
    await runSync(db, options({ opmlUpload: opml("/a") }));
    pages["/fresh?x=1&nb=200"] = fresh();
    await runSync(db, options({ opmlUpload: opml("/a"), episodesUrl: `${base}/fresh?x=1` }));
    assert.deepEqual(guids(), ["ep-1", "ep-2"]);
  });
});

describe("starting again", () => {
  const old = (n) => ({ id: `old${n}`, guid: `old-${n}`, published: "2015-01-01T00:00:00.000Z", fetchedAt: "2020-01-01T00:00:00.000Z", origin: { feedUrl: "x" } });

  it("deletes nothing when FreshRSS does not answer, or has nothing", async () => {
    await db.collection("podrollEpisodes").insertMany([old(1), old(2)]);
    const freshRss = options({ episodesUrl: `${base}/fresh?x=1` });
    assert.match((await startAgain(db, freshRss)).error, /503/);
    pages["/fresh?x=1&nb=200"] = fresh();
    await startAgain(db, freshRss);
    assert.deepEqual(guids(), ["old-1", "old-2"]);
  });

  it("replaces the episodes once the new ones are there", async () => {
    await db.collection("podrollEpisodes").insertMany([old(1), old(2)]);
    pages["/fresh?x=1&nb=200"] = fresh(1, 2);
    const result = await startAgain(db, options({ episodesUrl: `${base}/fresh?x=1` }));
    assert.equal(result.error, undefined);
    assert.deepEqual(guids(), ["fresh-1", "fresh-2"]);
  });

  it("reads every feed in full, and keeps the episodes of those that fail", async () => {
    const list = options({ opmlUpload: opml("/a", "/b") });
    await runSync(db, list);
    await db.collection("podrollEpisodes").insertMany([old(1)]);
    for (const doc of db.collection("podrollEpisodes").docs) doc.fetchedAt = "2020-01-01T00:00:00.000Z";
    delete pages["/b"];
    const result = await startAgain(db, list);
    assert.equal(result.failed.length, 1);
    assert.deepEqual(guids(), ["ep-1", "ep-2", "ep-3"]);
  });

  it("deletes nothing when every feed fails, or there is no podcast", async () => {
    await db.collection("podrollEpisodes").insertMany([old(1)]);
    await startAgain(db, options());
    pages = {};
    await startAgain(db, options({ opmlUpload: opml("/a") }));
    assert.deepEqual(guids(), ["old-1"]);
  });
});

describe("the page", () => {
  const call = async (name, { body = {}, files, config } = {}) => {
    const request = {
      baseUrl: "/podrollapi",
      body,
      files,
      session: {},
      __: (key, values) => (values ? `${key} ${JSON.stringify(values)}` : key),
      app: { locals: { application: { getPodrollDb: () => db, podrollConfig: options(config) } } },
    };
    let rendered;
    const response = {
      __: request.__,
      status() { return this; },
      json() {},
      redirect() {},
      render(view, locals) { rendered = locals; },
    };
    await dashboardController[name](request, response);
    return { message: request.session.messages?.[0], rendered };
  };
  const file = (text) => ({ opmlFile: { name: "x.opml", mimetype: "text/xml", size: text.length, data: Buffer.from(text) } });

  it("says a sync failed when it did", async () => {
    const list = await call("sync", { config: { opmlUrl: `${base}/gone.opml` } });
    assert.equal(list.message.type, "error");
    assert.match(list.message.content, /HTTP 503/);
    const feeds = await call("sync", { config: { opmlUpload: opml("/a", "/gone") } });
    assert.equal(feeds.message.type, "error");
    assert.match(feeds.message.content, /Pod \/gone \(HTTP 503\)/);
    const fine = await call("sync", { config: { opmlUpload: opml("/a") } });
    assert.equal(fine.message.type, "success");
    db = createDatabase();
    assert.equal((await call("sync")).message.type, "error", "nothing to sync");
  });

  it("starts a sync when the settings are saved", async () => {
    const { message } = await call("saveSettings", { files: file(opml("/a")) });
    assert.equal(message.type, "success");
    // Waits for the one that was started
    await runSync(db, options());
    assert.deepEqual(podcasts(), ["/a"]);
    assert.deepEqual(guids(), ["ep-1", "ep-2"]);
  });

  it("refuses a file without podcasts, and keeps the one there", async () => {
    await call("saveSettings", { files: file(opml("/a")) });
    for (const text of [`<opml version="2.0"><body/></opml>`, "<opml", "hello"]) {
      assert.equal((await call("saveSettings", { files: file(text) })).message.type, "error", text);
    }
    assert.match((await db.collection("podrollMeta").findOne({ key: "settings" })).opmlUpload, /\/a/);
  });

  it("shows what went wrong last time, also when the timer ran it", async () => {
    await runSync(db, options({ opmlUpload: opml("/a", "/gone") }));
    const { rendered } = await call("get");
    assert.deepEqual(rendered.lastSync.failed, [{ title: "Pod /gone", error: "HTTP 503" }]);
    assert.equal(rendered.stats.episodeCount, 2);
  });
});
