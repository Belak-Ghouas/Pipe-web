const assert = require("node:assert/strict");
const {test} = require("node:test");
const mongoose = require("mongoose");
const {limitRequest, limitGoogleRequest} = require("../services/requestLimit");

test("registration and verification share a limit per IP", async (t) => {
  const previous = process.env.ACCESS_TOKEN_SECRET;
  process.env.ACCESS_TOKEN_SECRET = "test-secret";
  t.after(() => {
    if (previous === undefined) delete process.env.ACCESS_TOKEN_SECRET;
    else process.env.ACCESS_TOKEN_SECRET = previous;
  });
  const counts = new Map();
  t.mock.method(mongoose.connection, "collection", () => ({
    updateOne: async (filter) => {
      const count = counts.get(filter._id) || 0;
      if (count >= filter.count.$lt) {
        const error = new Error("duplicate key");
        error.code = 11000;
        throw error;
      }
      counts.set(filter._id, count + 1);
    },
  }));
  const req = {
    get: () => "192.0.2.1, 198.51.100.2",
    ip: "127.0.0.1",
  };
  const res = {
    status(code) {
      this.code = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  let allowed = 0;
  for (let i = 0; i < 11; i++) {
    await limitRequest(req, res, () => allowed++);
  }
  assert.equal(allowed, 10);
  assert.equal(res.code, 429);
  assert.equal(counts.size, 1);
  assert.ok(![...counts.keys()][0].includes("198.51.100.2"));
  let googleAllowed = 0;
  for (let i = 0; i < 31; i++) {
    await limitGoogleRequest(req, res, () => googleAllowed++);
  }
  assert.equal(googleAllowed, 30);
  assert.equal(res.code, 429);
  assert.equal(counts.size, 2);
});

test("rate limiting fails closed if the database is unavailable", async (t) => {
  const previous = process.env.ACCESS_TOKEN_SECRET;
  process.env.ACCESS_TOKEN_SECRET = "test-secret";
  t.after(() => {
    if (previous === undefined) delete process.env.ACCESS_TOKEN_SECRET;
    else process.env.ACCESS_TOKEN_SECRET = previous;
  });
  t.mock.method(mongoose.connection, "collection", () => ({
    updateOne: async () => {
      throw new Error("Database unavailable");
    },
  }));
  const res = {
    status(code) {
      this.code = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  await limitRequest({get: () => undefined, ip: "127.0.0.1"}, res, () => {
    assert.fail("request should not be allowed");
  });
  assert.equal(res.code, 503);
});
