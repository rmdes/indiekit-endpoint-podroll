import { promisify } from "node:util";
import { parseString } from "xml2js";

const parseXml = promisify(parseString);

const asArray = (value) => (value === undefined ? [] : [value].flat());

/**
 * Get the podcasts under an outline. Folders can hold folders; a podcast gets
 * the name of the innermost one as its category.
 * @param {object} parent - `body`, or an outline
 * @param {string} category - Name of the folder
 * @returns {object[]} Podcasts
 */
const getPodcasts = (parent, category) =>
  asArray(parent?.outline).flatMap((outline) => {
    const { text, title, xmlUrl, htmlUrl, type } = outline?.$ ?? {};
    const name = text || title;
    return [
      ...(xmlUrl
        ? [{ title: name || "Unknown", xmlUrl, htmlUrl: htmlUrl || "", type: type || "rss", category }]
        : []),
      ...getPodcasts(outline, xmlUrl ? category : name || category),
    ];
  });

/**
 * Read the podcasts in an OPML list
 * @param {string} xml - OPML
 * @returns {Promise<object[]>} Podcasts, each once, in the order of the list
 */
export async function parseOpml(xml) {
  const result = await parseXml(xml, { explicitArray: false }).catch(() => {});
  if (!result?.opml) throw new Error("not an OPML list");

  const podcasts = new Map();
  for (const podcast of getPodcasts(result.opml.body, "")) {
    if (!podcasts.has(podcast.xmlUrl)) podcasts.set(podcast.xmlUrl, podcast);
  }
  return [...podcasts.values()];
}
