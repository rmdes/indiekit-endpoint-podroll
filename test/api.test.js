import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import { episodesController } from "../lib/controllers/episodes.js";
import { sourcesController } from "../lib/controllers/sources.js";
import { createDatabase } from "./support/database.js";

describe("JSON API used by existing themes", () => {
  let db;
  beforeEach(async () => {
    db = createDatabase();
    await db.collection("podrollSources").insertMany([
      { title: "Lawfare", xmlUrl: "a", category: "News", order: 0 },
      { title: "Law (and) more", xmlUrl: "b", category: "Fun", order: 1 },
    ]);
    await db.collection("podrollEpisodes").insertMany(
      [1, 2, 3, 4, 5].map((n) => ({
        id: String(n),
        title: `E${n}`,
        published: `2026-01-0${n}T00:00:00.000Z`,
        origin: { title: n % 2 ? "Lawfare" : "Law (and) more" },
      })),
    );
  });

  const call = async (handler, query) => {
    let result;
    await handler(
      { query, app: { locals: { application: { getPodrollDb: () => db } } } },
      { json: (body) => (result = body), status: (code) => ({ json: (body) => (result = { code, ...body }) }) },
    );
    return result;
  };
  const ids = ({ items }) => items.map(({ id }) => id);

  it("pages through episodes, newest first", async () => {
    const page = await call(episodesController.list, { limit: "2", offset: "2" });
    assert.deepEqual(ids(page), ["3", "2"]);
    assert.equal(page.total, 5);
    assert.equal(page.hasMore, true);
  });

  it("filters episodes by part of a podcast's name, in any case", async () => {
    const page = await call(episodesController.list, { source: "lawFARE" });
    assert.deepEqual(ids(page), ["5", "3", "1"]);
    assert.equal(page.total, 3);
    assert.deepEqual(ids(await call(episodesController.list, { source: "(and)" })), ["4", "2"]);
    assert.deepEqual(ids(await call(episodesController.list, { source: "nobody" })), []);
  });

  it("filters podcasts by category", async () => {
    const { items } = await call(sourcesController.list, { category: "new" });
    assert.deepEqual(items.map(({ title }) => title), ["Lawfare"]);
  });
});
