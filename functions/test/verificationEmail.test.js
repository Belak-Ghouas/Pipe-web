const assert = require("node:assert/strict");
const {test} = require("node:test");
const axios = require("axios");
const mongoose = require("mongoose");
const nodemailer = require("nodemailer");
const User = require("../models/user");
const {sendVerification} = require("../routes/email");

const userId = "0123456789abcdef01234567";

function response() {
  return {
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

function setup(t, sendMail, {quotaLimit = false} = {}) {
  const previousPassword = process.env.GMAIL_APP_PASSWORD;
  const previousSecret = process.env.ACCESS_TOKEN_SECRET;
  process.env.GMAIL_APP_PASSWORD = "test-app-password";
  process.env.ACCESS_TOKEN_SECRET = "test-secret";
  t.after(() => {
    if (previousPassword === undefined) delete process.env.GMAIL_APP_PASSWORD;
    else process.env.GMAIL_APP_PASSWORD = previousPassword;
    if (previousSecret === undefined) delete process.env.ACCESS_TOKEN_SECRET;
    else process.env.ACCESS_TOKEN_SECRET = previousSecret;
  });

  t.mock.method(User, "findById", () => ({
    select: async () => ({_id: userId, email: "user@example.com"}),
  }));
  const updates = [];
  const state = {codeHash: "previous-code", attempts: 2};
  t.mock.method(User, "updateOne", async (filter, update) => {
    updates.push({filter, update});
    for (const [path, value] of Object.entries(update.$set || {})) {
      state[path.replace("emailVerification.", "")] = value;
    }
    for (const path of Object.keys(update.$unset || {})) {
      delete state[path.replace("emailVerification.", "")];
    }
    return {modifiedCount: 1};
  });
  t.mock.method(mongoose.connection, "collection", () => ({
    updateOne: async (filter, update, options) => ({
      modifiedCount: options?.upsert || !quotaLimit ? 1 : 0,
    }),
    findOne: async () => null,
    insertOne: async () => ({}),
  }));
  t.mock.method(mongoose.connection, "startSession", async () => ({
    withTransaction: async (callback) => callback(),
    endSession: async () => {},
  }));
  const transports = [];
  t.mock.method(nodemailer, "createTransport", (config) => {
    transports.push(config);
    return {sendMail};
  });
  t.mock.method(axios, "post", () => {
    throw new Error("Verification must not use Resend");
  });
  return {updates, transports, state};
}

test("verification sends the code using Gmail, not Resend", async (t) => {
  let message;
  const {transports} = setup(t, async (mail) => {
    message = mail;
    return {accepted: ["user@example.com"]};
  });
  const res = response();
  await sendVerification({user: {userId}}, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, {verified: false});
  assert.equal(transports[0].service, "gmail");
  assert.equal(transports[0].auth.user, "sms.transfer.pipe@gmail.com");
  assert.equal(message.to, "user@example.com");
  assert.match(message.text, /verification code is \d{6}/);
  assert.ok(message.html.includes(message.text));
  const logo = message.html.match(/<img src="([^"]+)"/);
  assert.equal(logo?.[1],
      "https://sms-pipe-web.web.app/img/sms-forwarder-logo.png");
  assert.ok(message.html.indexOf("<img") > message.html.indexOf(message.text));
  assert.doesNotMatch(message.html, /Forwarded by/);
});

test("Gmail failure clears the code and reports an error", async (t) => {
  const {updates, state} = setup(t, async () => {
    throw new Error("SMTP failure");
  });
  const res = response();
  await sendVerification({user: {userId}}, res);

  assert.equal(res.statusCode, 503);
  assert.equal(res.body.error, "Could not send verification email");
  const cleared = updates[1].update.$unset;
  assert.equal(cleared["emailVerification.pendingCodeHash"], "");
  assert.equal(cleared["emailVerification.codeHash"], undefined);
  assert.equal(state.codeHash, "previous-code");
  assert.equal(state.attempts, 2);
});

test("reaching the daily quota preserves the previous code", async (t) => {
  const {state} = setup(t, async () => {
    assert.fail("should not send");
  }, {quotaLimit: true});
  const res = response();
  await sendVerification({user: {userId}}, res);

  assert.equal(res.statusCode, 429);
  assert.equal(state.codeHash, "previous-code");
  assert.equal(state.attempts, 2);
});

test("verification fails if Gmail did not accept the recipient", async (t) => {
  const {updates} = setup(t, async () => ({accepted: []}));
  const res = response();
  await sendVerification({user: {userId}}, res);

  assert.equal(res.statusCode, 503);
  const cleared = updates[1].update.$unset;
  assert.equal(cleared["emailVerification.pendingCodeHash"], "");
  assert.equal(cleared["emailVerification.codeHash"], undefined);
});

test("verification reports missing Gmail configuration", async (t) => {
  setup(t, async () => {
    throw new Error("Should not send");
  });
  delete process.env.GMAIL_APP_PASSWORD;
  const res = response();
  await sendVerification({user: {userId}}, res);

  assert.equal(res.statusCode, 503);
  assert.equal(res.body.error, "Email service is not configured");
});
