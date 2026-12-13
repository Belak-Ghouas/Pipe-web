const assert = require("node:assert/strict");
const {test} = require("node:test");
const express = require("express");
const axios = require("axios");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const User = require("../models/user");
const {router} = require("../routes/email");

test("forwarded SMS includes plain text and a safe logo footer", async (t) => {
  const previousKey = process.env.RESEND_API_KEY;
  const previousSecret = process.env.ACCESS_TOKEN_SECRET;
  process.env.RESEND_API_KEY = "test-resend-key";
  process.env.ACCESS_TOKEN_SECRET = "test-secret";
  t.after(() => {
    if (previousKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = previousKey;
    if (previousSecret === undefined) delete process.env.ACCESS_TOKEN_SECRET;
    else process.env.ACCESS_TOKEN_SECRET = previousSecret;
  });

  const userId = "0123456789abcdef01234567";
  const email = "user@example.com";
  t.mock.method(User, "findById", () => ({
    select: async () => ({_id: userId, email, verifiedEmail: email}),
  }));
  t.mock.method(mongoose.connection, "collection", () => ({
    findOne: async () => null,
    updateOne: async () => ({modifiedCount: 1}),
    insertOne: async () => ({}),
  }));
  t.mock.method(mongoose.connection, "startSession", async () => ({
    withTransaction: async (callback) => callback(),
    endSession: async () => {},
  }));
  let message;
  let providerRequest;
  t.mock.method(axios, "post", async (url, body, options) => {
    assert.equal(url, "https://api.resend.com/emails");
    message = body;
    providerRequest = options;
    return {status: 200, data: {id: "test-email"}};
  });

  const app = express();
  app.use(express.json());
  app.use("/mobile/email", router);
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const content = "First line\n  <script>alert('SMS')</script> & \"text\"\n";
  const requestId = "01234567-89ab-cdef-0123-456789abcdef";
  const token = jwt.sign({data: {userId}}, process.env.ACCESS_TOKEN_SECRET);
  const response = await fetch(
      `http://127.0.0.1:${server.address().port}/mobile/email/forward`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${token}`,
        },
        body: JSON.stringify({
          content, requestId, createdAt: Date.now(), ownerEmail: email,
        }),
      });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {accepted: true});
  assert.equal(message.text, content);
  assert.deepEqual(message.to, [email]);
  assert.match(message.html, /white-space:pre-wrap/);
  assert.match(message.html, /First line\n {2}&lt;script&gt;/);
  assert.match(message.html, /&amp; (?:&quot;|&#34;)text(?:&quot;|&#34;)\n/);
  assert.doesNotMatch(message.html, /<script>/);
  const logo = message.html.match(/<img src="([^"]+)"/);
  assert.equal(logo?.[1],
      "https://sms-pipe-web.web.app/img/sms-forwarder-logo.png");
  assert.ok(message.html.indexOf("<img") > message.html.indexOf("First line"));
  assert.equal(providerRequest.headers["Idempotency-Key"],
      `sms/${userId}/${requestId}`);
});
