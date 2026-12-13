const assert = require("node:assert/strict");
const path = require("node:path");
const vm = require("node:vm");
const {test} = require("node:test");
const express = require("express");
const axios = require("axios");
const functions = require("firebase-functions");
const jwt = require("jsonwebtoken");
const User = require("../models/user");
const slack = require("../routes/slack");

test("Slack success opens the app with a safe browser fallback", async (t) => {
  const previousSecret = process.env.SESSION_SECRET;
  process.env.SESSION_SECRET = "test-session-secret";
  t.after(() => {
    if (previousSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = previousSecret;
  });
  let slackOk = true;
  t.mock.method(axios, "post", async () => ({
    data: slackOk ? {ok: true, access_token: "test-token"} :
      {ok: false, error: "access_denied"},
  }));
  t.mock.method(User, "updateOne", async () => ({matchedCount: 1}));
  t.mock.method(functions.logger, "info", () => {});
  t.mock.method(functions.logger, "error", () => {});

  const session = {userId: "0123456789abcdef01234567"};
  const app = express();
  app.set("views", path.join(__dirname, "../public"));
  app.set("view engine", "ejs");
  app.use((req, res, next) => {
    req.session = session;
    req.flash = () => {};
    next();
  });
  app.use("/slack", slack);
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const state = jwt.sign({
    purpose: "slack_oauth",
    userId: session.userId,
  }, process.env.SESSION_SECRET);
  const callback = `${base}/slack/authorization?code=test-code&state=${state}`;
  const success = await fetch(callback, {redirect: "manual"});
  assert.equal(success.status, 302);
  assert.equal(success.headers.get("location"), "/slack/connected");

  const page = await fetch(`${base}/slack/connected`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  const html = await page.text();
  assert.match(html, /Slack connected/);
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

  function runPage(userAgent, search) {
    const link = {href: ""};
    const section = {hidden: true};
    let destination;
    vm.runInNewContext(script, {
      navigator: {userAgent},
      window: {location: {
        origin: "https://sms-pipe-web.web.app",
        search,
        replace: (value) => {
          destination = value;
        },
      }},
      document: {getElementById: (id) => id === "open-app" ? link : section},
      URL,
      URLSearchParams,
      encodeURIComponent,
    });
    return {link, section, destination};
  }
  const android = runPage("Android", "");
  assert.equal(android.section.hidden, false);
  assert.match(android.destination, /^intent:\/\/slack-connected#Intent;/);
  assert.match(android.destination, /package=com\.sms\.pipe;/);
  assert.match(android.destination, /slack%2Fconnected%3Fmanual%3D1/);
  assert.doesNotMatch(android.destination, /test-code|test-token|state=/);
  const fallback = runPage("Android", "?manual=1");
  assert.equal(fallback.destination, undefined);
  assert.equal(fallback.section.hidden, false);
  assert.equal(runPage("Desktop", "").destination, undefined);

  delete session.userId;
  const withoutLoginSession = await fetch(callback, {redirect: "manual"});
  assert.equal(withoutLoginSession.headers.get("location"), "/slack/connected");
  assert.equal((await fetch(`${base}/slack/connected`)).status, 200);
  session.userId = "0123456789abcdef01234567";

  delete session.slackConnectedUntil;
  slackOk = false;
  const failed = await fetch(callback, {redirect: "manual"});
  assert.equal(failed.headers.get("location"), "/");
  assert.equal(session.slackConnectedUntil, undefined);
  const noSuccess = await fetch(`${base}/slack/connected`, {
    redirect: "manual",
  });
  assert.equal(noSuccess.headers.get("location"), "/");
  session.slackConnectedUntil = Date.now() - 1;
  const expired = await fetch(`${base}/slack/connected`, {redirect: "manual"});
  assert.equal(expired.headers.get("location"), "/");
});
