const assert = require("node:assert/strict");
const {test, before, after} = require("node:test");
const mongoose = require("mongoose");
const {reserveEmailQuota} = require("../services/emailQuota");

class FakeCollection {
  constructor() {
    this.days = new Map();
    this.requests = new Map();
  }

  async updateOne(filter, update, options) {
    if (options?.upsert) {
      if (!this.days.has(filter._id)) this.days.set(filter._id, {total: 0});
      return {modifiedCount: 0};
    }

    const doc = this.days.get(filter._id);
    const countField = Object.keys(update.$inc)
        .find((key) => key.startsWith("users."));
    const totalField = Object.keys(update.$inc)
        .find((key) => !key.startsWith("users."));
    const count = get(doc, countField) || 0;
    const limit = filter.$or[1][countField].$lt;
    const totalLimit = filter.$and[0].$or[1][totalField].$lt;
    if ((doc[totalField] || 0) >= totalLimit || count >= limit) {
      return {modifiedCount: 0};
    }
    doc[totalField] = (doc[totalField] || 0) + 1;
    set(doc, countField, count + 1);
    return {modifiedCount: 1};
  }

  async findOne(filter) {
    return this.days.get(filter._id) || this.requests.get(filter._id);
  }

  async insertOne(doc) {
    this.requests.set(doc._id, doc);
  }
}

const startSession = mongoose.connection.startSession;
before(() => {
  mongoose.connection.startSession = async () => ({
    withTransaction: async (callback) => callback(),
    endSession: async () => {},
  });
});
after(() => {
  mongoose.connection.startSession = startSession;
});

function get(object, path) {
  return path.split(".").reduce((value, part) => value?.[part], object);
}

function set(object, path, value) {
  const parts = path.split(".");
  const last = parts.pop();
  for (const part of parts) object = object[part] ||= {};
  object[last] = value;
}

const userId = "0123456789abcdef01234567";
const now = new Date("2026-12-04T12:00:00Z");
function reservation(requestId, overrides = {}) {
  return {
    userId, requestId, kind: "forward", payload: "example", now, ...overrides,
  };
}

test("forwarding is limited to four requests per user per day", async () => {
  const collection = new FakeCollection();
  for (let i = 0; i < 4; i++) {
    const request = reservation(`request-${i}`);
    const result = await reserveEmailQuota(collection, request);
    assert.equal(result, "reserved");
  }
  const extra = reservation("request-4");
  assert.equal(await reserveEmailQuota(collection, extra), "limit");
  const nextDay = reservation("request-5", {
    now: new Date("2026-12-05T00:00:00Z"),
  });
  assert.equal(await reserveEmailQuota(collection, nextDay), "reserved");
});

test("retries preserve quota and reject conflicting payloads", async () => {
  const collection = new FakeCollection();
  const request = reservation("request-1");
  assert.equal(await reserveEmailQuota(collection, request), "reserved");
  assert.equal(await reserveEmailQuota(collection, request), "existing");
  assert.equal(await reserveEmailQuota(collection, reservation("request-1", {
    payload: "different",
  })), "conflict");
  assert.equal(collection.days.get("2026-12-04").total, 1);
});

test("retries across midnight do not consume new quota", async () => {
  const collection = new FakeCollection();
  const request = reservation("request-midnight", {
    now: new Date("2026-12-04T23:59:59Z"),
  });
  assert.equal(await reserveEmailQuota(collection, request), "reserved");
  const retry = {...request, now: new Date("2026-12-05T00:00:01Z")};
  assert.equal(await reserveEmailQuota(collection, retry), "existing");
  assert.equal(await reserveEmailQuota(collection, {
    ...retry, payload: "different",
  }), "conflict");
  assert.equal(collection.days.has("2026-12-05"), false);
});

test("verification sends have their own per-user limit", async () => {
  const collection = new FakeCollection();
  for (let i = 0; i < 3; i++) {
    const request = reservation(`verify-${i}`, {kind: "verification"});
    assert.equal(await reserveEmailQuota(collection, request), "reserved");
  }
  assert.equal(await reserveEmailQuota(collection, reservation("verify-3", {
    kind: "verification",
  })), "limit");
});

test("verification and forwarding have separate daily limits", async () => {
  const collection = new FakeCollection();
  for (let i = 0; i < 100; i++) {
    const request = reservation(`request-${i}`, {
      userId: i.toString(16).padStart(24, "0"),
      kind: "verification",
    });
    assert.equal(await reserveEmailQuota(collection, request), "reserved");
  }
  assert.equal(await reserveEmailQuota(collection, reservation("verify-extra", {
    kind: "verification",
  })), "limit");
  for (let i = 0; i < 100; i++) {
    const request = reservation(`forward-${i}`, {
      userId: i.toString(16).padStart(24, "0"),
    });
    assert.equal(await reserveEmailQuota(collection, request), "reserved");
  }
  const extra = reservation("forward-extra");
  assert.equal(await reserveEmailQuota(collection, extra), "limit");
});
