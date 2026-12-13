const assert = require("node:assert/strict");
const {test} = require("node:test");
const express = require("express");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const nodemailer = require("nodemailer");
const functions = require("firebase-functions");
const User = require("../models/user");
const authController = require("../controllers/authController");
const auth = require("../routes/auth");
const {router: email} = require("../routes/email");

test("Android verifies signup without sign-in access early", async (t) => {
  const previousSecret = process.env.ACCESS_TOKEN_SECRET;
  const previousPassword = process.env.GMAIL_APP_PASSWORD;
  process.env.ACCESS_TOKEN_SECRET = "test-secret";
  process.env.GMAIL_APP_PASSWORD = "test-app-password";
  t.after(() => {
    if (previousSecret === undefined) delete process.env.ACCESS_TOKEN_SECRET;
    else process.env.ACCESS_TOKEN_SECRET = previousSecret;
    if (previousPassword === undefined) delete process.env.GMAIL_APP_PASSWORD;
    else process.env.GMAIL_APP_PASSWORD = previousPassword;
  });
  const userId = "0123456789abcdef01234567";
  const account = {
    _id: userId, email: "owner@example.com", username: "original-name",
    password: "stored-hash", requiresEmailVerification: true,
    toObject() {
      return {...this};
    },
  };
  t.mock.method(User, "findOne", async () => account);
  t.mock.method(User, "findById", (id) => {
    assert.equal(String(id), userId);
    return {select: async () => account};
  });
  t.mock.method(bcrypt, "hash", (password, rounds, callback) => {
    callback(null, "unused-new-hash");
  });
  t.mock.method(bcrypt, "compare", (password, hash, callback) => {
    const match = password === "correct-password";
    if (callback) callback(null, match);
    else return Promise.resolve(match);
  });
  t.mock.method(functions.logger, "info", () => {});
  const verification = {};
  t.mock.method(User, "updateOne", async (filter, update) => {
    assert.equal(String(filter._id), userId);
    if (filter["emailVerification.codeHash"] &&
        filter["emailVerification.codeHash"] !== verification.codeHash) {
      return {modifiedCount: 0};
    }
    for (const [key, value] of Object.entries(update.$set || {})) {
      if (key.startsWith("emailVerification.")) {
        verification[key.slice("emailVerification.".length)] = value;
      } else {
        account[key] = value;
      }
    }
    return {modifiedCount: 1};
  });
  t.mock.method(mongoose.connection, "collection", () => ({
    updateOne: async () => ({modifiedCount: 1}),
    findOne: async () => null,
    insertOne: async () => ({}),
  }));
  t.mock.method(mongoose.connection, "startSession", async () => ({
    withTransaction: async (callback) => callback(),
    endSession: async () => {},
  }));
  let message;
  t.mock.method(nodemailer, "createTransport", () => ({
    sendMail: async (mail) => {
      message = mail;
      return {accepted: [account.email]};
    },
  }));

  const app = express();
  app.use(express.json());
  app.use("/api/auth", auth);
  app.use("/mobile/email", email);
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, token, headers = {}) => fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? {Authorization: `Bearer ${token}`} : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });

  await assert.rejects(authController.login(account.email, "correct-password"),
      (error) => error === 2003);
  const denied = await post("/api/auth/mobile/verify/start", {
    email: account.email, password: "wrong-password",
  });
  assert.equal(denied.status, 401);
  const resumed = await post("/api/auth/mobile/verify/start", {
    email: account.email, password: "correct-password",
  });
  assert.equal(resumed.status, 200);
  const {verificationToken} = await resumed.json();
  const payload = jwt.verify(verificationToken, "test-secret");
  assert.equal(payload.userId, userId);
  assert.equal(payload.data, undefined);
  assert.equal(payload.purpose, "registration_verification");

  const retried = await post("/api/auth/register", {
    email: account.email,
    username: "different-name",
    password: "correct-password",
  }, null, {"X-Registration-Client": "android"});
  assert.equal(retried.status, 200);
  assert.equal((await retried.json()).verificationRequired, true);
  assert.equal(account.username, "original-name");
  assert.equal(account.password, "stored-hash");

  const confirm = (token, code = "123456") =>
    post("/api/auth/mobile/verify/confirm", {code}, token);
  const signInToken = jwt.sign({data: {userId}}, "test-secret");
  const expired = jwt.sign({
    purpose: "registration_verification", userId,
  }, "test-secret", {expiresIn: -1});
  const forged = jwt.sign({
    purpose: "registration_verification", userId,
  }, "wrong-secret");
  for (const token of [null, signInToken, expired, forged]) {
    assert.equal((await confirm(token)).status, 401);
  }
  const unauthorized = await fetch(`${base}/mobile/email/verification`, {
    headers: {Authorization: `Bearer ${verificationToken}`},
  });
  assert.equal(unauthorized.status, 401);

  const sent = await post(
      "/api/auth/mobile/verify/send", {}, verificationToken);
  assert.equal(sent.status, 200);
  assert.deepEqual(await sent.json(), {verified: false});
  assert.equal(message.to, account.email);
  const code = message.text.match(/verification code is (\d{6})/)[1];
  const wrongCode = code === "111111" ? "222222" : "111111";
  assert.equal((await confirm(verificationToken, wrongCode)).status, 400);
  assert.equal(account.requiresEmailVerification, true);
  assert.equal((await confirm(verificationToken, code)).status, 200);
  assert.equal(account.verifiedEmail, account.email);
  assert.equal(account.requiresEmailVerification, false);
  const signedIn = await authController.login(
      account.email, "correct-password");
  assert.equal(jwt.verify(signedIn.token, "test-secret").data.userId, userId);
});
