/**
 * Indiekit's Collection API, in memory: the part this plug-in uses. Anything
 * outside that API throws, as it does on SQLite.
 * @see {@link https://getindiekit.com/api/add-collection}
 */
const get = (doc, key) => key.split(".").reduce((o, k) => o?.[k], doc);
const matches = (doc, query) =>
  Object.entries(query).every(([key, want]) => {
    const value = get(doc, key);
    if (want === null || typeof want !== "object") return value === want;
    return Object.entries(want).every(([operator, operand]) => {
      if (operator === "$in") return operand.includes(value);
      if (operator === "$ne") return value !== operand;
      if (operator === "$lt") return typeof value === typeof operand && value < operand;
      throw new Error(`${operator} is not in the Collection API`);
    });
  });

class Collection {
  docs = [];
  async findOne(query) {
    return this.docs.find((doc) => matches(doc, query)) ?? null;
  }
  async countDocuments(query = {}) {
    return this.docs.filter((doc) => matches(doc, query)).length;
  }
  find(query = {}) {
    let docs = this.docs.filter((doc) => matches(doc, query));
    const cursor = {
      sort(spec) {
        docs = docs.toSorted((a, b) => {
          for (const [key, direction] of Object.entries(spec)) {
            if (a[key] < b[key]) return -direction;
            if (a[key] > b[key]) return direction;
          }
          return 0;
        });
        return cursor;
      },
      limit: (n) => ((docs = docs.slice(0, n)), cursor),
      toArray: async () => docs.map((doc) => ({ ...doc })),
    };
    return cursor;
  }
  async replaceOne(query, replacement, { upsert } = {}) {
    const index = this.docs.findIndex((doc) => matches(doc, query));
    if (index >= 0) this.docs[index] = replacement;
    else if (upsert) this.docs.push(replacement);
  }
  async insertMany(docs) {
    this.docs.push(...docs);
  }
  async deleteMany(query) {
    this.docs = this.docs.filter((doc) => !matches(doc, query));
  }
}

export const createDatabase = () => {
  const collections = {};
  return { collection: (name) => (collections[name] ??= new Collection()) };
};
