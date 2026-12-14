const assert = require("node:assert/strict");
const {test} = require("node:test");
const express = require("express");
const jwt = require("jsonwebtoken");
const User = require("../models/user");
const {authenticateToken} = require("../middlewares");
const {mobileUser} = require("../controllers/authController");

test("mobile user refresh returns token and current user", async (t) => {
  const previousSecret = process.env.ACCESS_TOKEN_SECRET;
  process.env.ACCESS_TOKEN_SECRET = "test-secret";
  t.after(() => {
    if (previousSecret === undefined) delete process.env.ACCESS_TOKEN_SECRET;
    else process.env.ACCESS_TOKEN_SECRET = previousSecret;
  });

  const userId = "0123456789abcdef01234567";
  let account = {
    _id: userId,
    toObject: () => ({
      _id: userId, email: "user@example.com", password: "hash", __v: 0,
      slack_access_token: "slack-token",
    }),
  };
  t.mock.method(User, "findOne", async (query) => {
    assert.equal(query._id, userId);
    return account;
  });

  const app = express();
  app.get("/mobile/user", authenticateToken, mobileUser);
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/mobile/user`;
  const token = jwt.sign({data: {userId}}, process.env.ACCESS_TOKEN_SECRET);
  const request = (value) => fetch(url, {
    headers: value ? {Authorization: `Bearer ${value}`} : {},
  });

  const response = await request(token);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), {
    token,
    user: {
      _id: userId, email: "user@example.com", slack_access_token: "slack-token",
    },
  });
  assert.equal((await request()).status, 403);
  const forged = jwt.sign({data: {userId}}, "wrong-secret");
  assert.equal((await request(forged)).status, 401);
  const expired = jwt.sign({data: {userId}}, process.env.ACCESS_TOKEN_SECRET,
      {expiresIn: -1});
  assert.equal((await request(expired)).status, 401);
  const verification = jwt.sign({purpose: "registration_verification", userId},
      process.env.ACCESS_TOKEN_SECRET);
  assert.equal((await request(verification)).status, 401);
  account = null;
  assert.equal((await request(token)).status, 401);
});
