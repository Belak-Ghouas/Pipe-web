const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const {test} = require("node:test");
const express = require("express");
const bcrypt = require("bcrypt");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const User = require("../models/user");
const auth = require("../routes/auth");
const {EMAIL_COLLATION} = require("../services/accountEmailIndex");

test("an email owner can reclaim only an unverified account", async (t) => {
  const previousSecret = process.env.ACCESS_TOKEN_SECRET;
  process.env.ACCESS_TOKEN_SECRET = "test-secret";
  t.after(() => {
    if (previousSecret === undefined) delete process.env.ACCESS_TOKEN_SECRET;
    else process.env.ACCESS_TOKEN_SECRET = previousSecret;
  });
  const id = "0123456789abcdef01234567";
  const email = "owner@example.com";
  const user = {
    _id: id,
    email,
    password: "old-hash",
    username: "old-name",
    requiresEmailVerification: true,
  };
  const codeHash = crypto.createHmac("sha256", "test-secret")
      .update(`${id}\n${email}\n123456`).digest("hex");
  t.mock.method(mongoose.connection, "collection", () => ({
    updateOne: async () => ({modifiedCount: 1}),
  }));
  t.mock.method(bcrypt, "hash", (password, rounds, callback) => {
    callback(null, `hash:${password}`);
  });
  let existing = user;
  t.mock.method(User, "findOne", async (query, projection, options) => {
    assert.deepEqual(options.collation, EMAIL_COLLATION);
    return existing;
  });
  let duplicateOnSave = false;
  t.mock.method(User.prototype, "save", async function() {
    if (duplicateOnSave) {
      const error = new Error("duplicate");
      error.code = 11000;
      throw error;
    }
    return this;
  });
  t.mock.method(User, "findById", () => ({select: async () => user}));
  t.mock.method(User, "updateOne", async (filter, update) => {
    if (filter["emailVerification.codeHash"] !== codeHash ||
        !user.requiresEmailVerification) {
      return {modifiedCount: 0};
    }
    Object.assign(user, update.$set);
    return {modifiedCount: 1};
  });
  const session = {};
  const app = express();
  app.use(express.json(), express.urlencoded({extended: false}));
  app.use((req, res, next) => {
    req.session = session;
    next();
  });
  app.use("/api/auth", auth);
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/auth`;

  const credentials = {
    username: "new-name", email, password: "new-password",
  };
  const mobileRegistration = () => fetch(`${base}/register`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "Content-Type": "application/json",
      "X-Registration-Client": "android",
    },
    body: JSON.stringify(credentials),
  });
  const mobileRecovery = await mobileRegistration();
  assert.equal(mobileRecovery.status, 409);
  assert.equal((await mobileRecovery.json()).error.errorCode, 2003);
  assert.deepEqual(session, {});
  assert.equal(user.password, "old-hash");

  const registration = await fetch(`${base}/register`, {
    method: "POST",
    redirect: "manual",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify(credentials),
  });
  assert.equal(registration.status, 302);
  assert.equal(user.password, "old-hash");

  const confirm = (code) => fetch(`${base}/verify/confirm`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Verification-CSRF": session.verificationCsrf,
    },
    body: JSON.stringify({code}),
  });
  assert.equal((await confirm("111111")).status, 400);
  assert.equal(user.password, "old-hash");
  assert.equal((await confirm("123456")).status, 200);
  assert.equal(user.password, "hash:new-password");
  assert.equal(user.username, "new-name");
  assert.equal(user.verifiedEmail, email);
  assert.equal((await confirm("123456")).status, 409);
  const verifiedRegistration = await mobileRegistration();
  assert.equal(verifiedRegistration.status, 409);
  assert.equal((await verifiedRegistration.json()).error.errorCode, 2004);

  existing = null;
  const newRegistration = await mobileRegistration();
  assert.equal(newRegistration.status, 201);
  const pending = await newRegistration.json();
  assert.equal(pending.verificationRequired, true);
  const payload = jwt.verify(pending.verificationToken, "test-secret");
  assert.equal(payload.purpose, "registration_verification");
  assert.equal(typeof payload.userId, "string");
  assert.equal(payload.exp - payload.iat, 30 * 60);
  assert.equal(payload.data, undefined);

  duplicateOnSave = true;
  const concurrentRegistration = await mobileRegistration();
  assert.equal(concurrentRegistration.status, 409);
  assert.equal((await concurrentRegistration.json()).error.errorCode, 2004);
});
