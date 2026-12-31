/**
 * Fetch an address
 * @param {string} url - Address
 * @param {number} timeout - Milliseconds to wait for an answer
 * @param {object} [headers] - Request headers
 * @returns {Promise<Response>} Response, also when it is an error
 */
export const request = (url, timeout, headers) =>
  fetch(url, {
    signal: AbortSignal.timeout(timeout),
    headers: { "User-Agent": "Indiekit-Podroll/1.0", ...headers },
  });

/**
 * Get a web address, written as a browser would
 * @param {unknown} url - What someone filled in
 * @returns {string|undefined} Address, if it is one
 */
export const getWebUrl = (url) =>
  typeof url === "string" && /^https?:\/\//i.test(url.trim())
    ? URL.parse(url.trim())?.href
    : undefined;
