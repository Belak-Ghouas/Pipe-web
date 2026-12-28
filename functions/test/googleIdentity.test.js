const assert = require("node:assert/strict");
const {test} = require("node:test");
const mongoose = require("mongoose");
const {OAuth2Client} = require("google-auth-library");
const User = require("../models/user");
const identity = require("../services/googleIdentity");
const {EMAIL_INDEX_NAME, GOOGLE_INDEX_NAME} = require("../services/accountEmailIndex");

const nonce = "a".repeat(64);
const payload = {
  nonce, sub: "google-subject", email: "person@gmail.com",
  email_verified: true, name: "Person",
};

function setup(t) {
  const previous = process.env.GOOGLE_WEB_CLIENT_ID;
  process.env.GOOGLE_WEB_CLIENT_ID = "test-client";
  t.after(() => {
    if (previous === undefined) delete process.env.GOOGLE_WEB_CLIENT_ID;
    else process.env.GOOGLE_WEB_CLIENT_ID = previous;
  });
  let challenge = {_id: nonce};
  t.mock.method(mongoose.connection, "collection", (name) => {
    assert.equal(name, "google_challenges");
    return {
      indexes: async () => [{key: {expiresAt: 1}, expireAfterSeconds: 0}],
      findOneAndDelete: async (filter) => {
        assert.equal(filter._id, nonce);
        const value = challenge;
        challenge = null;
        return {value};
      },
    };
  });
  t.mock.method(User.collection, "indexes", async () => [
    {name: EMAIL_INDEX_NAME, key: {email: 1}, unique: true,
      collation: {locale: "en", strength: 2}},
    {name: GOOGLE_INDEX_NAME, key: {googleSubject: 1}, unique: true,
      partialFilterExpression: {googleSubject: {$type: "string"}}},
  ]);
}

test("Google credentials require a verified token and a single-use nonce", async (t) => {
  setup(t);
  t.mock.method(OAuth2Client.prototype, "verifyIdToken", async (options) => {
    assert.equal(options.audience, "test-client");
    return {getPayload: () => payload};
  });
  assert.deepEqual(await identity.verifyCredential("token", nonce), payload);
  await assert.rejects(identity.verifyCredential("token", nonce), {status: 400});
});

test("Google credentials reject a nonce mismatch or unverified email", async (t) => {
  setup(t);
  t.mock.method(OAuth2Client.prototype, "verifyIdToken", async () => ({
    getPayload: () => ({...payload, nonce: "different", email_verified: false}),
  }));
  await assert.rejects(identity.verifyCredential("token", nonce), {status: 400});
});

test("matching email is never automatically linked to an existing account", async (t) => {
  setup(t);
  t.mock.method(User, "findOne", async (query, projection, options) => {
    if (query.googleSubject) return null;
    assert.equal(options.collation.strength, 2);
    return {email: "person@gmail.com"};
  });
  await assert.rejects(identity.signIn(payload), {status: 409});
});

test("Google sign-in fails closed when the uniqueness indexes are missing", async (t) => {
  setup(t);
  t.mock.method(User.collection, "indexes", async () => []);
  await assert.rejects(identity.signIn(payload), {status: 503});
});

test("an already linked Google subject signs in to its existing account", async (t) => {
  setup(t);
  const account = {email: "different@example.com"};
  t.mock.method(User, "findOne", async (query) => {
    assert.equal(query.googleSubject, payload.sub);
    return account;
  });
  assert.equal(await identity.signIn(payload), account);
});

test("a third-party email must be verified before linking Google", async (t) => {
  setup(t);
  t.mock.method(User, "findOne", async () => null);
  await assert.rejects(identity.signIn({...payload, email: "person@example.com"}),
      {status: 409});
});

test("a new Gmail account is created with the Google subject", async (t) => {
  setup(t);
  t.mock.method(User, "findOne", async () => null);
  t.mock.method(User.prototype, "save", async function() {
    return this;
  });
  const user = await identity.signIn(payload);
  assert.equal(user.googleSubject, payload.sub);
  assert.equal(user.verifiedEmail, payload.email);
  assert.notEqual(user.password, "");
});

test("linking rejects a Google identity used by another account", async (t) => {
  setup(t);
  t.mock.method(User, "findOneAndUpdate", async () => {
    const error = new Error("duplicate");
    error.code = 11000;
    throw error;
  });
  await assert.rejects(identity.link("0123456789abcdef01234567", payload), {status: 409});
});
