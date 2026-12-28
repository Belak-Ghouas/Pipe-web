const crypto = require("crypto");
const bcrypt = require("bcrypt");
const {OAuth2Client} = require("google-auth-library");
const functions = require("firebase-functions");
const mongoose = require("mongoose");
const User = require("../models/user");
const {EMAIL_COLLATION, EMAIL_INDEX_NAME, GOOGLE_INDEX_NAME} = require("./accountEmailIndex");

const client = new OAuth2Client();
const CHALLENGE_LIFETIME = 5 * 60 * 1000;

class IdentityError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function createChallenge() {
  const nonce = crypto.randomBytes(32).toString("hex");
  await mongoose.connection.collection("google_challenges").insertOne({
    _id: nonce, expiresAt: new Date(Date.now() + CHALLENGE_LIFETIME),
  });
  return nonce;
}

async function verifyCredential(credential, nonce) {
  const clientId = process.env.GOOGLE_WEB_CLIENT_ID;
  if (!clientId) throw new IdentityError(503, "Google sign-in is not configured");
  if (typeof credential !== "string" || credential.length > 10000 ||
      typeof nonce !== "string" || !/^[a-f0-9]{64}$/.test(nonce)) {
    throw new IdentityError(400, "Invalid Google sign-in request");
  }
  const challenge = await mongoose.connection.collection("google_challenges").findOneAndDelete({
    _id: nonce, expiresAt: {$gt: new Date()},
  });
  if (!challenge.value) throw new IdentityError(400, "Google sign-in request expired");

  let payload;
  try {
    const ticket = await client.verifyIdToken({idToken: credential, audience: clientId});
    payload = ticket.getPayload();
  } catch (error) {
    functions.logger.warn("Google identity token verification failed", {name: error.name});
    throw new IdentityError(400, "Could not verify Google sign-in");
  }
  if (!payload || payload.nonce !== nonce || typeof payload.sub !== "string" ||
      typeof payload.email !== "string" || payload.email_verified !== true ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.email)) {
    throw new IdentityError(400, "Google account could not be verified");
  }
  return payload;
}

async function requireIndexes() {
  const indexes = await User.collection.indexes();
  const challengeIndexes = await mongoose.connection.collection("google_challenges").indexes();
  const email = indexes.find((index) => index.name === EMAIL_INDEX_NAME);
  const google = indexes.find((index) => index.name === GOOGLE_INDEX_NAME);
  if (!email?.unique || email.key?.email !== 1 ||
      email.collation?.locale !== "en" || email.collation?.strength !== 2 ||
      !google?.unique || google.key?.googleSubject !== 1 ||
      google.partialFilterExpression?.googleSubject?.$type !== "string" ||
      !challengeIndexes.some((index) =>
        index.key?.expiresAt === 1 && index.expireAfterSeconds === 0)) {
    throw new IdentityError(503, "Google sign-in is not ready");
  }
}

let indexesReady = false;

// For the challenge only: account writes must keep checking the indexes live.
async function requireIndexesOnce() {
  if (indexesReady) return;
  await requireIndexes();
  indexesReady = true;
}

async function signIn(payload) {
  await requireIndexes();
  const linked = await User.findOne({googleSubject: payload.sub});
  if (linked) return linked;
  const existing = await User.findOne(
      {email: payload.email}, null, {collation: EMAIL_COLLATION});
  if (existing) {
    throw new IdentityError(409, "Sign in to your existing account and link Google first");
  }
  const authoritativeEmail = payload.email.toLowerCase().endsWith("@gmail.com") ||
    (typeof payload.hd === "string" && payload.hd.length > 0);
  if (!authoritativeEmail) {
    throw new IdentityError(
        409, "Register and verify your email first, then link Google to your account");
  }
  const password = await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 10);
  const email = payload.email;
  const user = new User({
    email,
    username: (typeof payload.name === "string" && payload.name.trim().slice(0, 30)) ||
      "Google user",
    password,
    googleSubject: payload.sub,
    verifiedEmail: email,
    requiresEmailVerification: false,
  });
  try {
    return await user.save();
  } catch (error) {
    if (error.code === 11000) {
      throw new IdentityError(409, "Account already exists; sign in and link Google");
    }
    throw error;
  }
}

async function link(userId, payload) {
  await requireIndexes();
  try {
    const user = await User.findOneAndUpdate(
        {_id: userId, $or: [
          {googleSubject: {$exists: false}}, {googleSubject: payload.sub},
        ]},
        {$set: {googleSubject: payload.sub}}, {new: true},
    );
    if (!user) throw new IdentityError(409, "Account already has a Google login");
    return user;
  } catch (error) {
    if (error.code === 11000) {
      throw new IdentityError(409, "Google account is linked to another account");
    }
    throw error;
  }
}

module.exports = {
  IdentityError, requireIndexesOnce, createChallenge, verifyCredential, signIn, link,
};
