const crypto = require("crypto");
const mongoose = require("mongoose");

const DAILY_TOTAL_LIMIT = 100;
const DAILY_FORWARD_LIMIT = 4;
const DAILY_VERIFICATION_LIMIT = 3;

function requestKey(userId, requestId) {
  return crypto.createHash("sha256")
      .update(`${userId}:${requestId}`).digest("hex");
}

function payloadHash(payload) {
  return crypto.createHash("sha256").update(payload).digest("hex");
}

async function reserveEmailQuota(
    collection, {userId, requestId, kind, payload, now = new Date()},
) {
  if (!/^[a-f\d]{24}$/i.test(userId) ||
      !/^[a-zA-Z0-9_-]{1,100}$/.test(requestId) ||
      !["forward", "verification"].includes(kind) ||
      typeof payload !== "string" || Number.isNaN(now.getTime())) {
    throw new TypeError("Invalid email quota reservation");
  }

  const day = now.toISOString().slice(0, 10);
  const expiresAt = new Date(Date.parse(`${day}T00:00:00.000Z`) +
    7 * 24 * 60 * 60 * 1000);
  const key = requestKey(userId, requestId);
  const requestField = `requests.${key}`;
  const countField = `users.${userId}.${kind}`;
  const totalField = kind === "forward" ? "total" : "verificationTotal";
  const limit = kind === "forward" ?
    DAILY_FORWARD_LIMIT : DAILY_VERIFICATION_LIMIT;
  const fingerprint = payloadHash(payload);

  const requestIdKey = `request:${key}`;
  const classify = (previous) =>
    previous.kind === kind && previous.fingerprint === fingerprint ?
      "existing" : "conflict";
  const session = await mongoose.connection.startSession();
  try {
    let outcome;
    await session.withTransaction(async () => {
      const previous = await collection.findOne({_id: requestIdKey}, {session});
      if (previous) {
        outcome = classify(previous);
        return;
      }

      const yesterday = new Date(Date.parse(`${day}T00:00:00.000Z`) -
        24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      for (const legacyDay of [day, yesterday]) {
        const legacy = await collection.findOne(
            {_id: legacyDay}, {projection: {[requestField]: 1}, session});
        if (legacy?.requests?.[key]) {
          outcome = classify(legacy.requests[key]);
          return;
        }
      }

      await collection.updateOne(
          {_id: day},
          {$setOnInsert: {total: 0, expiresAt}},
          {upsert: true, session},
      );
      const result = await collection.updateOne(
          {
            _id: day,
            $and: [
              {$or: [
                {[totalField]: {$exists: false}},
                {[totalField]: {$lt: DAILY_TOTAL_LIMIT}},
              ]},
            ],
            $or: [
              {[countField]: {$exists: false}},
              {[countField]: {$lt: limit}},
            ],
          },
          {$inc: {[totalField]: 1, [countField]: 1}},
          {session},
      );
      if (result.modifiedCount !== 1) {
        outcome = "limit";
        return;
      }
      await collection.insertOne(
          {_id: requestIdKey, kind, fingerprint, expiresAt}, {session});
      outcome = "reserved";
    });
    return outcome;
  } catch (error) {
    if (error.code === 11000) {
      const previous = await collection.findOne({_id: requestIdKey});
      if (previous) return classify(previous);
    }
    throw error;
  } finally {
    await session.endSession();
  }
}

module.exports = {
  reserveEmailQuota,
  DAILY_TOTAL_LIMIT,
  DAILY_FORWARD_LIMIT,
  DAILY_VERIFICATION_LIMIT,
};
