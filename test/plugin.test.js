import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

import PodrollEndpoint from "../index.js";

const indiekit = (database) => ({
  addEndpoint() {},
  addCollection() {},
  config: { application: {} },
  database,
});

describe("background sync", () => {
  it("starts when the database connects after init, and stops on destroy", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    // Indiekit 1.0.0-beta.33: no application.mongodbUrl, database opened after init
    const Indiekit = indiekit(false);
    const collection = mock.fn(() => {
      throw new Error("reached the database");
    });
    const plugin = new PodrollEndpoint();
    plugin.init(Indiekit);
    Indiekit.database = { collection };

    t.mock.timers.tick(5000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(collection.mock.callCount() > 0);

    plugin.destroy();
    const calls = collection.mock.callCount();
    t.mock.timers.tick(3_600_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(collection.mock.callCount(), calls);
  });
});
