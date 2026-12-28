const crypto = require("crypto");
const net = require("net");
const mongoose = require("mongoose");
const functions = require("firebase-functions");

const WINDOW_MS = 60 * 60 * 1000;
const LIMIT = 10;

async function limitRequest(req, res, next) {
  return applyLimit(req, res, next, "", LIMIT);
}

async function limitGoogleRequest(req, res, next) {
  return applyLimit(req, res, next, "google:", 30);
}

async function applyLimit(req, res, next, scope, limit) {
  const forwarded = req.get("X-Forwarded-For");
  const ip = forwarded ? forwarded.split(",").pop().trim() : req.ip;
  if (!net.isIP(ip) || !process.env.ACCESS_TOKEN_SECRET) {
    functions.logger.error("Cannot identify request for rate limiting");
    return res.status(503).json({error: "Request limit unavailable"});
  }
  const now = Date.now();
  const window = Math.floor(now / WINDOW_MS);
  const key = crypto.createHmac("sha256", process.env.ACCESS_TOKEN_SECRET)
      .update(`${ip}:${window}`).digest("hex");
  try {
    await mongoose.connection.collection("email_quotas").updateOne(
        {_id: `rate:${scope}${key}`, count: {$lt: limit}},
        {
          $inc: {count: 1},
          $setOnInsert: {expiresAt: new Date((window + 2) * WINDOW_MS)},
        },
        {upsert: true},
    );
    return next();
  } catch (error) {
    if (error.code === 11000) {
      return res.status(429).json({
        error: "Too many requests. Try again later.",
      });
    }
    functions.logger.error("Failed to apply request limit", {name: error.name});
    return res.status(503).json({error: "Request limit unavailable"});
  }
}

module.exports = {limitRequest, limitGoogleRequest};
