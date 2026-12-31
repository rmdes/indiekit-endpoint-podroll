import { readFeed } from "./feeds.js";
import { request } from "./request.js";

const decode = (value) =>
  value.replaceAll("&amp;", "&").replaceAll("&#38;", "&");

/**
 * Get the feeds a web page announces
 * @param {string} html - Page
 * @param {string} url - Address of the page
 * @returns {string[]} Addresses
 */
const getFeedUrls = (html, url) =>
  [...html.matchAll(/<link\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi)].flatMap(([tag]) => {
    const get = (name) =>
      tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"))
        ?.slice(1).find((value) => value !== undefined) ?? "";
    const isFeed =
      /\balternate\b/i.test(get("rel")) && /^application\/rss\+xml/i.test(get("type"));
    const href = isFeed && URL.parse(decode(get("href")), url)?.href;
    return href ? [href] : [];
  });

/**
 * Find a podcast, from the address of its feed or of its website
 * @param {string} url - Address
 * @param {number} timeout - Milliseconds to wait for an answer
 * @returns {Promise<object|undefined>} Podcast, if there is a feed
 * @throws {Error} When the address does not answer
 */
export async function findPodcast(url, timeout) {
  const get = async (address) => {
    const response = await request(address, timeout);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return { text: await response.text(), address: response.url };
  };
  const read = ({ text }, xmlUrl) =>
    readFeed(text)
      .then(({ title, htmlUrl, hasAudio }) => ({ title: title || xmlUrl, xmlUrl, htmlUrl, hasAudio }))
      .catch(() => {});

  const page = await get(url);
  const podcast = await read(page, url);
  if (podcast) return podcast;

  // A website often has a feed for its articles as well
  const found = [];
  for (const feedUrl of getFeedUrls(page.text, page.address).slice(0, 5)) {
    const feed = await get(feedUrl).catch(() => {});
    if (feed) found.push(await read(feed, feedUrl));
  }
  const feeds = found.filter(Boolean);
  return feeds.find(({ hasAudio }) => hasAudio) ?? feeds[0];
}
