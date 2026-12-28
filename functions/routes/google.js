const express = require("express");
const jwt = require("jsonwebtoken");
const functions = require("firebase-functions");
const identity = require("../services/googleIdentity");
const {limitGoogleRequest} = require("../services/requestLimit");
const {authenticateToken} = require("../middlewares");

const router = express.Router();

function failure(res, error) {
  if (error instanceof identity.IdentityError) {
    return res.status(error.status).json({error: {message: error.message}});
  }
  functions.logger.error("Google authentication failed", {name: error.name});
  return res.status(503).json({error: {message: "Google sign-in is unavailable"}});
}

function requireWebOrigin(req, res, next) {
  // Comma-separated list, one entry per public website domain.
  const origins = (process.env.GOOGLE_WEB_ORIGIN || "").split(",")
      .map((origin) => origin.trim()).filter(Boolean);
  if (!origins.includes(req.get("Origin")) ||
      // Not "X-Google-*": Google's frontend strips those from requests.
      req.get("X-Signin-Client") !== "web") {
    return res.status(403).json({error: {message: "Invalid request origin"}});
  }
  return next();
}

router.post("/challenge", limitGoogleRequest, async (req, res) => {
  try {
    if (!process.env.GOOGLE_WEB_CLIENT_ID) {
      throw new identity.IdentityError(503, "Google sign-in is not configured");
    }
    await identity.requireIndexesOnce();
    const nonce = await identity.createChallenge();
    res.set("Cache-Control", "no-store");
    return res.json({nonce});
  } catch (error) {
    return failure(res, error);
  }
});

router.post("/mobile/sign-in", async (req, res) => {
  try {
    const payload = await identity.verifyCredential(req.body?.credential, req.body?.nonce);
    const user = await identity.signIn(payload);
    if (!process.env.ACCESS_TOKEN_SECRET) throw new Error("Missing token secret");
    const token = jwt.sign(
        {data: {email: user.email, userId: user._id}},
        process.env.ACCESS_TOKEN_SECRET, {expiresIn: "10d"});
    const response = user.toObject();
    response._id = String(user._id);
    delete response.password;
    delete response.googleSubject;
    delete response.__v;
    res.set("Cache-Control", "no-store");
    return res.json({token, user: response});
  } catch (error) {
    return failure(res, error);
  }
});

router.post("/mobile/link", authenticateToken, async (req, res) => {
  try {
    const payload = await identity.verifyCredential(req.body?.credential, req.body?.nonce);
    await identity.link(req.user.userId, payload);
    return res.status(204).end();
  } catch (error) {
    return failure(res, error);
  }
});

router.post("/web/sign-in", requireWebOrigin, async (req, res) => {
  try {
    const payload = await identity.verifyCredential(req.body?.credential, req.body?.nonce);
    const user = await identity.signIn(payload);
    return req.session.regenerate((error) => {
      if (error) return failure(res, error);
      req.session.userId = user._id;
      req.session.username = user.username;
      return req.session.save((saveError) => {
        if (saveError) return failure(res, saveError);
        return res.json({redirect: "/"});
      });
    });
  } catch (error) {
    return failure(res, error);
  }
});

router.post("/web/link", requireWebOrigin, async (req, res) => {
  if (!req.session?.userId) {
    return res.status(401).json({error: {message: "Sign in before linking Google"}});
  }
  try {
    const payload = await identity.verifyCredential(req.body?.credential, req.body?.nonce);
    await identity.link(req.session.userId, payload);
    return res.json({redirect: "/"});
  } catch (error) {
    return failure(res, error);
  }
});

module.exports = router;
