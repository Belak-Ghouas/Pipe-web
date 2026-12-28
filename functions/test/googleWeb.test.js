const assert = require("node:assert/strict");
const {test} = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ejs = require("ejs");

test("website login renders a Google button only when configured", async () => {
  const file = path.join(__dirname, "../public/pages/login.ejs");
  const locals = {success_msg: [], error_msg: [], error: [], loggedIn: false};
  const enabled = await ejs.renderFile(file, {...locals, googleClientId: "client-id"});
  assert.match(enabled, /data-client-id="client-id"/);
  assert.match(enabled, /data-action="sign-in"/);
  const disabled = await ejs.renderFile(file, {...locals, googleClientId: ""});
  assert.doesNotMatch(disabled, /class="google-signin"/);
});

test("website sends the one-time nonce with its Google credential", async () => {
  const source = fs.readFileSync(
      path.join(__dirname, "../public/js/google-signin.js"), "utf8");
  const error = {textContent: ""};
  const button = {};
  const container = {
    dataset: {clientId: "client-id", action: "link"},
    querySelector: (selector) => selector === ".google-error" ? error : button,
  };
  let libraryLoaded;
  let configuration;
  let redirect;
  let rendered;
  const calls = [];
  const script = {
    addEventListener: (event, callback) => {
      if (event === "load") libraryLoaded = callback;
    },
  };
  const window = {
    addEventListener: () => {},
    location: {assign: (url) => {
      redirect = url;
    }},
  };
  const fetch = async (url, options) => {
    calls.push({url, options});
    return {
      ok: true,
      json: async () => url.endsWith("challenge") ? {nonce: "nonce"} : {redirect: "/"},
    };
  };
  vm.runInNewContext(source, {
    window, fetch, document: {
      querySelector: (selector) => selector === ".google-signin" ? container : script,
    },
  });
  // The nonce is requested without waiting for Google's library.
  assert.equal(calls[0].url, "/api/google/challenge");
  window.google = {accounts: {id: {
    initialize: (options) => {
      configuration = options;
    },
    renderButton: (element) => {
      rendered = element;
    },
  }}};
  libraryLoaded();
  await new Promise(setImmediate);
  assert.equal(rendered, button);
  assert.equal(configuration.nonce, "nonce");
  await configuration.callback({credential: "token"});
  assert.equal(calls[1].url, "/api/google/web/link");
  assert.deepEqual(JSON.parse(calls[1].options.body), {
    credential: "token", nonce: "nonce",
  });
  assert.equal(calls[1].options.headers["X-Signin-Client"], "web");
  assert.equal(redirect, "/");
  assert.equal(error.textContent, "");
});
