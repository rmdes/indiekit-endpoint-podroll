import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseStringPromise } from "xml2js";

import { jsonFeed, opml } from "../lib/open-formats.js";

const episode = {
  id: 42,
  title: "One",
  url: "https://pod.example/1",
  published: "2026-01-01T00:00:00.000Z",
  content: '<p onclick="x()">Hi<script>alert(1)</script> <a href="javascript:x()">a</a></p>',
  enclosure: { url: "https://cdn.example/1.mp3", type: "audio/mpeg", length: 9 },
  origin: { title: "Pod", htmlUrl: "https://pod.example" },
};
const meta = { title: "Podroll", feedUrl: "https://me.example/podrollapi/feed.json", homePageUrl: "https://me.example" };

describe("jsonFeed", () => {
  it("is JSON Feed 1.1 with the podcast as author and the audio attached", () => {
    const feed = jsonFeed([episode], meta);
    assert.equal(feed.version, "https://jsonfeed.org/version/1.1");
    assert.equal(feed.feed_url, meta.feedUrl);
    const [item] = feed.items;
    assert.equal(item.id, "42");
    assert.deepEqual(item.authors, [{ name: "Pod", url: "https://pod.example/" }]);
    assert.deepEqual(item.attachments, [{ url: "https://cdn.example/1.mp3", mime_type: "audio/mpeg", size_in_bytes: 9 }]);
  });

  it("removes scripts from other people's HTML", () => {
    const [{ content_html: html }] = jsonFeed([episode], meta).items;
    assert.match(html, /^<p>Hi/);
    assert.doesNotMatch(html, /script|onclick|alert/);
  });

  it("only links to web addresses, and always has content", () => {
    const [item] = jsonFeed(
      [{ ...episode, content: "", url: "javascript:x()", enclosure: { url: "file:///etc/passwd" }, origin: { title: "Pod", htmlUrl: "" } }],
      meta,
    ).items;
    assert.equal(item.url, undefined);
    assert.equal(item.attachments, undefined);
    assert.deepEqual(item.authors, [{ name: "Pod" }]);
    assert.equal(item.content_text, "One");
  });
});

describe("addresses", () => {
  it("cannot break out of a link in a theme that does not escape them", () => {
    const [item] = jsonFeed([{ ...episode, url: 'https://pod.example/"onclick="x()' }], meta).items;
    assert.equal(item.url, "https://pod.example/%22onclick=%22x()");
  });
});

describe("opml", () => {
  it("lists podcasts, grouped by category, with special characters intact", async () => {
    const xml = opml(
      [
        { title: 'A & "B"', xmlUrl: "https://a.example/f?x=1&y=2", htmlUrl: "https://a.example", category: "" },
        { title: "C", xmlUrl: "https://c.example/f", htmlUrl: "", category: "News" },
      ],
      { title: "Podroll" },
    );
    const { opml: root } = await parseStringPromise(xml);
    assert.equal(root.$.version, "2.0");
    const [first, group] = root.body[0].outline;
    assert.deepEqual({ ...first.$ }, { text: 'A & "B"', type: "rss", xmlUrl: "https://a.example/f?x=1&y=2", htmlUrl: "https://a.example" });
    assert.equal(group.$.text, "News");
    assert.equal(group.outline[0].$.text, "C");
  });
});
