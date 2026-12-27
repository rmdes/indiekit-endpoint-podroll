/** The few MongoDB operations this plugin uses, in memory. */
const get = (doc, key) => key.split(".").reduce((o, k) => o?.[k], doc);
const matches = (doc, query) =>
  Object.entries(query).every(([key, want]) => {
    const value = get(doc, key);
    if (want?.$in) return want.$in.includes(value);
    if (want?.$nin) return !want.$nin.includes(value);
    return value === want;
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
      skip: (n) => ((docs = docs.slice(n)), cursor),
      limit: (n) => ((docs = docs.slice(0, n)), cursor),
      toArray: async () => docs,
    };
    return cursor;
  }
  async updateOne(query, { $set }, { upsert } = {}) {
    const doc = await this.findOne(query);
    if (doc) {
      Object.assign(doc, $set);
      return { upsertedCount: 0, modifiedCount: 1 };
    }
    if (upsert) this.docs.push({ ...query, ...$set });
    return { upsertedCount: upsert ? 1 : 0, modifiedCount: 0 };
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
