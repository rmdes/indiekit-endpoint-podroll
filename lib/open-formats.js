import sanitizeHtml from "sanitize-html";
import { Builder } from "xml2js";

/**
 * Feeds are written by other people: only a web address may become a link, and
 * parsing it encodes any quote that could end an HTML attribute
 */
const webUrl = (url) =>
  /^https?:\/\//i.test(url ?? "") ? URL.parse(url)?.href : undefined;

/**
 * Episodes as JSON Feed
 * @param {Array} episodes - Episodes from podrollEpisodes
 * @param {object} meta - Title, feedUrl, homePageUrl, and getImage for the
 *   picture of an episode
 * @returns {object} JSON Feed
 * @see {@link https://jsonfeed.org/version/1.1}
 */
export const jsonFeed = (episodes, { title, feedUrl, homePageUrl, getImage = () => {} }) => ({
  version: "https://jsonfeed.org/version/1.1",
  title,
  home_page_url: homePageUrl,
  feed_url: feedUrl,
  items: episodes.map((episode) => {
    const { id, url, title, published, content, enclosure, origin, duration } = episode;
    const image = webUrl(getImage(episode));
    const audio = webUrl(enclosure?.url);
    const podcastUrl = webUrl(origin?.htmlUrl);
    const html = sanitizeHtml(content ?? "").trim();
    return {
      id: String(id),
      url: webUrl(url),
      title,
      date_published: published,
      ...(image && { image }),
      ...(html ? { content_html: html } : { content_text: title }),
      ...(origin?.title && {
        authors: [
          {
            name: origin.title,
            ...(podcastUrl && { url: podcastUrl }),
          },
        ],
      }),
      ...(audio && {
        attachments: [
          {
            url: audio,
            mime_type: enclosure.type,
            ...(enclosure.length > 0 && { size_in_bytes: enclosure.length }),
            ...(duration && { duration_in_seconds: duration }),
          },
        ],
      }),
    };
  }),
});

/**
 * Podcasts as an OPML subscription list
 * @param {Array} sources - Podcasts from podrollSources, sorted by category
 * @param {object} meta - Title
 * @returns {string} OPML
 * @see {@link https://opml.org/spec2.opml}
 */
export const opml = (sources, { title }) => {
  const outline = ({ title, xmlUrl, htmlUrl }) => ({
    $: { text: title, type: "rss", xmlUrl, ...(htmlUrl && { htmlUrl }) },
  });
  const groups = Map.groupBy(sources, ({ category }) => category || "");

  return new Builder().buildObject({
    opml: {
      $: { version: "2.0" },
      head: { title },
      body: {
        outline: [...groups].flatMap(([category, items]) =>
          category
            ? { $: { text: category }, outline: items.map(outline) }
            : items.map(outline),
        ),
      },
    },
  });
};
