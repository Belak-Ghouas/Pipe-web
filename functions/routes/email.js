const crypto = require("crypto");
const express = require("express");
const ejs = require("ejs");
const axios = require("axios");
const nodemailer = require("nodemailer");
const mongoose = require("mongoose");
const functions = require("firebase-functions");
const User = require("../models/user");
const {authenticateToken} = require("../middlewares");
const {reserveEmailQuota} = require("../services/emailQuota");
const {limitRequest} = require("../services/requestLimit");

const router = express.Router();
const CODE_LIFETIME_MS = 15 * 60 * 1000;
const RESEND_DELAY_MS = 60 * 1000;
const MAX_ATTEMPTS = 5;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const VERIFICATION_EMAIL = "sms.transfer.pipe@gmail.com";

function hashCode(userId, email, code) {
  return crypto.createHmac("sha256", process.env.ACCESS_TOKEN_SECRET)
      .update(`${userId}\n${email}\n${code}`).digest("hex");
}

function sendEmail(message, requestId) {
  return axios.post("https://api.resend.com/emails", message, {
    headers: {
      "Authorization": `Bearer ${process.env.RESEND_API_KEY}`,
      "Idempotency-Key": requestId,
    },
    timeout: 10000,
    validateStatus: () => true,
  });
}

function emailHtml(content, footerText) {
  return `<div style="font-family:Arial,sans-serif;color:#222">
    <div style="white-space:pre-wrap">${ejs.escapeXML(content)}</div>
    <div style="margin-top:24px;padding-top:16px;border-top:1px solid #ddd">
      <a href="https://sms-pipe-web.web.app/">
        <img src="https://sms-pipe-web.web.app/img/sms-forwarder-logo.png"
          alt="SMS Transfer" width="64" height="64"
          style="display:block;border:0;border-radius:12px">
      </a>
      <p style="font-size:12px;color:#666">${ejs.escapeXML(footerText)}</p>
    </div>
  </div>`;
}

async function clearPendingVerification(userId, codeHash) {
  await User.updateOne(
      {"_id": userId, "emailVerification.pendingCodeHash": codeHash},
      {$unset: {
        "emailVerification.pendingCodeHash": "",
      }},
  );
}

router.get("/verification", authenticateToken, async (req, res) => {
  const userId = req.user?.userId;
  if (!mongoose.isValidObjectId(userId)) {
    return res.status(401).json({error: "Invalid account"});
  }
  try {
    const user = await User.findById(userId).select("email verifiedEmail");
    if (!user) return res.status(401).json({error: "Account not found"});
    return res.status(200).json({verified: user.verifiedEmail === user.email});
  } catch (error) {
    functions.logger.error("Failed to check email verification", {
      name: error.name,
    });
    return res.status(503).json({error: "Could not check verification"});
  }
});

async function sendVerification(req, res) {
  const userId = req.user?.userId;
  if (!mongoose.isValidObjectId(userId)) {
    return res.status(401).json({error: "Invalid account"});
  }
  if (!process.env.GMAIL_APP_PASSWORD || !process.env.ACCESS_TOKEN_SECRET) {
    return res.status(503).json({error: "Email service is not configured"});
  }

  try {
    const user = await User.findById(userId).select("email verifiedEmail");
    if (!user) return res.status(401).json({error: "Account not found"});
    if (user.verifiedEmail === user.email && req.verificationRecovery) {
      return res.status(409).json({error: "Account is already verified"});
    }
    if (user.verifiedEmail === user.email) {
      return res.status(200).json({verified: true});
    }

    const now = new Date();
    const code = crypto.randomInt(100000, 1000000).toString();
    const codeHash = hashCode(String(user._id), user.email, code);
    const claimed = await User.updateOne({
      _id: user._id,
      email: user.email,
      $or: [
        {"emailVerification.requestedAt": {$exists: false}},
        {"emailVerification.requestedAt": {
          $lte: new Date(now.getTime() - RESEND_DELAY_MS),
        }},
      ],
    }, {
      $set: {
        "emailVerification.pendingCodeHash": codeHash,
        "emailVerification.requestedAt": now,
      },
    });
    if (claimed.modifiedCount !== 1) {
      return res.status(429).json({
        error: "Please wait before requesting another code",
      });
    }

    try {
      const requestId = crypto.randomUUID();
      const reservation = await reserveEmailQuota(
          mongoose.connection.collection("email_quotas"),
          {
            userId: String(user._id),
            requestId,
            kind: "verification",
            payload: codeHash,
            now,
          },
      );
      if (reservation !== "reserved") {
        await clearPendingVerification(user._id, codeHash);
        return res.status(429).json({error: "Daily email limit reached"});
      }

      const transport = nodemailer.createTransport({
        service: "gmail",
        auth: {
          user: VERIFICATION_EMAIL,
          pass: process.env.GMAIL_APP_PASSWORD,
        },
        connectionTimeout: 10000,
        greetingTimeout: 10000,
        socketTimeout: 20000,
      });
      const text = `Your verification code is ${code}. It expires in 15 minutes.`;
      const result = await transport.sendMail({
        from: `SMS Transfer <${VERIFICATION_EMAIL}>`,
        to: user.email,
        subject: "Verify your SMS Transfer email",
        text,
        html: emailHtml(text, "SMS Transfer"),
      });
      if (!result.accepted.some((address) =>
        address.toLowerCase() === user.email.toLowerCase())) {
        throw new Error("Verification recipient was not accepted");
      }
      const saved = await User.updateOne({
        _id: user._id,
        email: user.email,
        verifiedEmail: {$ne: user.email},
        "emailVerification.pendingCodeHash": codeHash,
      }, {
        $set: {
          "emailVerification.codeHash": codeHash,
          "emailVerification.expiresAt":
            new Date(now.getTime() + CODE_LIFETIME_MS),
          "emailVerification.attempts": 0,
        },
        $unset: {
          "emailVerification.pendingCodeHash": "",
        },
      });
      if (saved.modifiedCount !== 1) {
        const current = await User.findById(userId).select("email verifiedEmail");
        if (current && current.verifiedEmail === current.email &&
            !req.verificationRecovery) {
          return res.status(200).json({verified: true});
        }
        throw new Error("Could not activate verification code");
      }
    } catch (error) {
      await clearPendingVerification(user._id, codeHash);
      throw error;
    }
    return res.status(200).json({verified: false});
  } catch (error) {
    functions.logger.error("Failed to request email verification", {
      name: error.name,
    });
    return res.status(503).json({error: "Could not send verification email"});
  }
}

async function confirmVerification(req, res) {
  const userId = req.user?.userId;
  const code = req.body?.code;
  if (!mongoose.isValidObjectId(userId) || typeof code !== "string" ||
      !/^\d{6}$/.test(code)) {
    return res.status(400).json({error: "Invalid verification request"});
  }
  if (!process.env.ACCESS_TOKEN_SECRET) {
    return res.status(503).json({error: "Email service is not configured"});
  }

  try {
    const user = await User.findById(userId).select("email verifiedEmail");
    if (!user) return res.status(401).json({error: "Account not found"});
    if (user.verifiedEmail === user.email && req.verificationRecovery) {
      return res.status(409).json({error: "Account is already verified"});
    }
    if (user.verifiedEmail === user.email) {
      return res.status(200).json({verified: true});
    }
    const now = new Date();
    const validCode = {
      "_id": user._id,
      "email": user.email,
      "emailVerification.expiresAt": {$gt: now},
      "emailVerification.attempts": {$lt: MAX_ATTEMPTS},
    };
    const recovery = req.verificationRecovery;
    const result = await User.updateOne({
      ...validCode,
      ...(recovery ? {
        requiresEmailVerification: true,
        verifiedEmail: {$ne: user.email},
      } : {}),
      "emailVerification.codeHash":
        hashCode(String(user._id), user.email, code),
    }, {
      $set: {
        verifiedEmail: user.email,
        requiresEmailVerification: false,
        ...(recovery ? {
          password: recovery.password,
          username: recovery.username,
        } : {}),
      },
      $unset: {emailVerification: ""},
    });
    if (result.modifiedCount === 1) {
      return res.status(200).json({verified: true});
    }

    await User.updateOne(validCode, {$inc: {"emailVerification.attempts": 1}});
    return res.status(400).json({error: "Code is invalid or expired"});
  } catch (error) {
    functions.logger.error("Failed to confirm email verification", {
      name: error.name,
    });
    return res.status(503).json({error: "Could not verify email"});
  }
}

router.post("/verification/send", limitRequest, authenticateToken, sendVerification);
router.post("/verification/confirm", authenticateToken, confirmVerification);

router.post("/forward", authenticateToken, async (req, res) => {
  const userId = req.user?.userId;
  const {content, requestId, createdAt, ownerEmail} = req.body || {};
  const now = Date.now();
  if (!mongoose.isValidObjectId(userId) || typeof content !== "string" ||
      !content.trim() || content.length > 4096 ||
      typeof ownerEmail !== "string" || typeof requestId !== "string" ||
      !/^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(requestId) ||
      !Number.isSafeInteger(createdAt) || createdAt > now + MAX_CLOCK_SKEW_MS ||
      now - createdAt >= MAX_AGE_MS) {
    return res.status(400).json({error: "Invalid or expired email request"});
  }
  if (!process.env.RESEND_API_KEY || !process.env.ACCESS_TOKEN_SECRET) {
    return res.status(503).json({error: "Email service is not configured"});
  }

  try {
    const user = await User.findById(userId).select("email verifiedEmail");
    if (!user) return res.status(401).json({error: "Account not found"});
    if (user.email !== ownerEmail) {
      return res.status(403).json({error: "Account changed"});
    }
    if (!user.verifiedEmail || user.verifiedEmail !== user.email) {
      return res.status(403).json({error: "Verify your account email first"});
    }
    const reservation = await reserveEmailQuota(
        mongoose.connection.collection("email_quotas"),
        {
          userId: String(user._id),
          requestId,
          kind: "forward",
          payload: crypto.createHmac("sha256", process.env.ACCESS_TOKEN_SECRET)
              .update(JSON.stringify([user.email, content, createdAt]))
              .digest("hex"),
        },
    );
    if (reservation === "limit") {
      return res.status(429).json({error: "Daily email limit reached"});
    }
    if (reservation === "conflict") {
      return res.status(409).json({error: "Email request does not match"});
    }

    const response = await sendEmail({
      from: "SMS Transfer <forward@send.smstransfert.fr>",
      to: [user.email],
      subject: "Forwarded SMS",
      text: content,
      html: emailHtml(content, "Forwarded by SMS Transfer"),
    }, `sms/${user._id}/${requestId}`);
    if (response.status >= 200 && response.status < 300 &&
        typeof response.data?.id === "string" && response.data.id) {
      return res.status(200).json({accepted: true});
    }
    if (response.status >= 200 && response.status < 300) {
      return res.status(503).json({error: "Could not confirm email delivery"});
    }
    functions.logger.error("Forwarded email rejected", {status: response.status});
    if (response.status === 429 &&
        ["daily_quota_exceeded", "monthly_quota_exceeded"]
            .includes(response.data?.name)) {
      return res.status(429).json({error: "Daily email limit reached"});
    }
    if (response.status >= 500 || response.status === 429 ||
        response.status === 409) {
      return res.status(503).json({error: "Email service is temporarily unavailable"});
    }
    return res.status(502).json({error: "Email service rejected the message"});
  } catch (error) {
    functions.logger.error("Failed to forward email", {name: error.name});
    return res.status(503).json({error: "Could not forward email"});
  }
});

module.exports = {router, sendVerification, confirmVerification};
