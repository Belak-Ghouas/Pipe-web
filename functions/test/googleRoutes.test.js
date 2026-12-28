const assert = require("node:assert/strict");
const {test} = require("node:test");
const express = require("express");
const jwt = require("jsonwebtoken");
const identity = require("../services/googleIdentity");
const google = require("../routes/google");

test("Google linking requires a trusted web origin or authenticated mobile account", async (t) => {
  const previousOrigin = process.env.GOOGLE_WEB_ORIGIN;
  const previousSecret = process.env.ACCESS_TOKEN_SECRET;
  process.env.GOOGLE_WEB_ORIGIN = "https://other.test, https://example.test";
  process.env.ACCESS_TOKEN_SECRET = "test-secret";
  t.after(() => {
    if (previousOrigin === undefined) delete process.env.GOOGLE_WEB_ORIGIN;
    else process.env.GOOGLE_WEB_ORIGIN = previousOrigin;
    if (previousSecret === undefined) delete process.env.ACCESS_TOKEN_SECRET;
    else process.env.ACCESS_TOKEN_SECRET = previousSecret;
  });
  let linkedUser;
  t.mock.method(identity, "verifyCredential", async () => ({sub: "google-id"}));
  t.mock.method(identity, "link", async (id) => {
    linkedUser = id;
  });
  const app = express();
  app.use(express.json(), (req, res, next) => {
    req.session = {};
    next();
  });
  app.use("/api/google", google);
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/google`;
  const post = (path, headers = {}) => fetch(base + path, {
    method: "POST",
    headers: {"Content-Type": "application/json", ...headers},
    body: JSON.stringify({credential: "token", nonce: "nonce"}),
  });
  assert.equal((await post("/web/link", {
    "Origin": "https://evil.test", "X-Signin-Client": "web",
  })).status, 403);
  assert.equal((await post("/web/link", {
    "Origin": "https://example.test", "X-Signin-Client": "web",
  })).status, 401);
  assert.equal((await post("/mobile/link")).status, 403);
  const token = jwt.sign({data: {userId: "0123456789abcdef01234567"}}, "test-secret");
  assert.equal((await post("/mobile/link", {Authorization: `Bearer ${token}`})).status, 204);
  assert.equal(linkedUser, "0123456789abcdef01234567");
});

test("Google website sign-in regenerates and saves the session", async (t) => {
  const previous = process.env.GOOGLE_WEB_ORIGIN;
  process.env.GOOGLE_WEB_ORIGIN = "https://example.test";
  t.after(() => {
    if (previous === undefined) delete process.env.GOOGLE_WEB_ORIGIN;
    else process.env.GOOGLE_WEB_ORIGIN = previous;
  });

  t.mock.method(identity, "verifyCredential", async () => ({sub: "google-id"}));
  t.mock.method(identity, "signIn", async () => ({_id: "user-id", username: "Alice"}));
  let savedSession;
  const app = express();
  app.use(express.json(), (req, res, next) => {
    req.session = {
      regenerate(callback) {
        req.session = {
          save(done) {
            savedSession = req.session;
            done();
          },
        };
        callback();
      },
    };
    next();
  });
  app.use("/api/google", google);
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(
      `http://127.0.0.1:${server.address().port}/api/google/web/sign-in`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Origin": "https://example.test",
          "X-Signin-Client": "web",
        },
        body: JSON.stringify({credential: "token", nonce: "nonce"}),
      });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {redirect: "/"});
  assert.equal(savedSession.userId, "user-id");
  assert.equal(savedSession.username, "Alice");
});

test("Google mobile sign-in returns an app token without identity secrets", async (t) => {
  const previous = process.env.ACCESS_TOKEN_SECRET;
  process.env.ACCESS_TOKEN_SECRET = "test-secret";
  t.after(() => {
    if (previous === undefined) delete process.env.ACCESS_TOKEN_SECRET;
    else process.env.ACCESS_TOKEN_SECRET = previous;
  });
  t.mock.method(identity, "verifyCredential", async () => ({sub: "google-id"}));
  t.mock.method(identity, "signIn", async () => ({
    _id: "user-id", email: "person@example.com",
    toObject: () => ({
      _id: "user-id", email: "person@example.com", password: "hash",
      googleSubject: "google-id", __v: 0,
    }),
  }));
  const app = express();
  app.use(express.json());
  app.use("/api/google", google);
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(
      `http://127.0.0.1:${server.address().port}/api/google/mobile/sign-in`, {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({credential: "token", nonce: "nonce"}),
      });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.user, {_id: "user-id", email: "person@example.com"});
  assert.equal(jwt.verify(body.token, "test-secret").data.userId, "user-id");
  assert.equal(response.headers.get("cache-control"), "no-store");
});
