import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

import PodrollEndpoint from "../index.js";

const createIndiekit = () => ({
  addEndpoint() {},
  addCollection() {},
  collections: new Map(),
  config: { application: {} },
});

describe("background sync", () => {
  it("starts when the database connects after init, and stops on destroy", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    // Indiekit 1.0.0-beta.33: no application.mongodbUrl, database opened after init
    const Indiekit = createIndiekit();
    const find = mock.fn(() => {
      throw new Error("reached the database");
    });
    const plugin = new PodrollEndpoint();
    plugin.init(Indiekit);
    for (const name of ["podrollSources", "podrollEpisodes", "podrollMeta"]) {
      Indiekit.collections.set(name, { find, findOne: find });
    }

    t.mock.timers.tick(5000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(find.mock.callCount() > 0);

    plugin.destroy();
    const calls = find.mock.callCount();
    t.mock.timers.tick(3_600_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(find.mock.callCount(), calls);
  });
});
