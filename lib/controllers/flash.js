/**
 * Keep a message for the next page
 * @param {object} request - Request
 * @param {string} type - `success` or `error`
 * @param {string} key - Key of the text
 * @param {object} [values] - Values in the text
 */
export const setMessage = (request, type, key, values) => {
  request.session.messages = [
    { type, content: request.__(`podroll.${key}`, values ?? {}) },
  ];
};

/**
 * Get the message kept for this page, for Indiekit’s notification banner
 * @param {object} request - Request
 * @returns {{success?: string, error?: string}} Message
 */
export const getMessage = (request) => {
  const [message] = request.session?.messages ?? [];
  if (!message) return {};
  request.session.messages = null;
  return { [message.type === "success" ? "success" : "error"]: message.content };
};
