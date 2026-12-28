const assert = require("node:assert/strict");
const {test} = require("node:test");
const {
  EMAIL_COLLATION, EMAIL_INDEX_NAME, GOOGLE_INDEX_NAME, inspectEmails, createEmailIndex,
} = require("../services/accountEmailIndex");

function collection(invalid = 0, duplicateGroups = 0) {
  return {
    created: [],
    async countDocuments() {
      return invalid;
    },
    aggregate(pipeline, options) {
      assert.deepEqual(options.collation, EMAIL_COLLATION);
      return {toArray: async () => duplicateGroups ? [{count: duplicateGroups}] : []};
    },
    async createIndex(key, options) {
      assert.equal(options.unique, true);
      if (options.name === EMAIL_INDEX_NAME) {
        assert.deepEqual(key, {email: 1});
        assert.deepEqual(options.collation, EMAIL_COLLATION);
      } else {
        assert.equal(options.name, GOOGLE_INDEX_NAME);
        assert.deepEqual(key, {googleSubject: 1});
        assert.deepEqual(options.partialFilterExpression, {googleSubject: {$type: "string"}});
      }
      this.created.push(options.name);
    },
  };
}

test("email index audit reports invalid and case-insensitive duplicate groups", async () => {
  assert.deepEqual(await inspectEmails(collection(2, 1)), {
    invalid: 2, duplicateGroups: 1,
  });
});

test("email index creation refuses invalid or duplicate accounts", async () => {
  for (const data of [collection(1, 0), collection(0, 1)]) {
    await assert.rejects(createEmailIndex(data), /Cannot create index/);
    assert.deepEqual(data.created, []);
  }
});

test("email index creation uses a unique case-insensitive index", async () => {
  const data = collection();
  await createEmailIndex(data);
  assert.deepEqual(data.created, [EMAIL_INDEX_NAME, GOOGLE_INDEX_NAME]);
});
