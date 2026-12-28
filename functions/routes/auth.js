const express = require("express");
const router = express.Router();
const User = require("../models/user");
const bcrypt = require("bcrypt");
const crypto = require("crypto");
const emailVerification = require("./email");
const {limitRequest} = require("../services/requestLimit");
const {EMAIL_COLLATION} = require("../services/accountEmailIndex");
const rounds = 10;

const jwt = require("jsonwebtoken");
const functions = require("firebase-functions");
const authController = require('../controllers/authController')

router.post("/login", (req, res) => {
  User.findOne({ email: req.body.email })
    .then((user) => {
      if (!user) {
        req.flash(
          "error_msg",
          "Incorrect email or password! Please check and try again."
        );
        return res.redirect("/login");
      } else {
        bcrypt.compare(req.body.password, user.password, (error, match) => {
          if (error) return res.status(500).json(error);

          if (match) {
            if (user.requiresEmailVerification && user.verifiedEmail !== user.email) {
              return startEmailVerification(req, res, user);
            }
            const token = generateToken({ email: user.email, userId: user._id });
            res.set({
              "Authorization": "bearer " + token,
            });


            res.status(200);
            res.body = { token: token };
            req.session.userId = user._id;
            req.session.username = user.username;
            delete req.session.pendingVerificationUserId;
            delete req.session.verificationCsrf;
            delete req.session.verificationRecovery;
            functions.logger.info("logged in successfully try to redirect to '/' with the session " + req.session.userId + " " + req.session.username)
            return res.redirect("/");
          } else {
            req.flash(
              "error_msg",
              "Incorrect email or password! Please check and try again."
            );
            functions.logger.error("Failed to logged in try to redirect to '/login'")
            return res.redirect("/login");
          }
        });
      }
    })
    .catch((error) => {
      functions.logger.info("error database =" + error);
      req.flash(
        "error_msg",
        "Internal errors ; please try after"
      );
      return res.redirect("/login");
    });
});

router.post("/register", limitRequest, (req, res) => {
  const person = { username: req.body.username, email: req.body.email, password: req.body.password };
  if (areFieldsCorrect(person)) {
    bcrypt.hash(person.password, rounds, (error, hash) => {
      if (error) return res.status(500).json({
        error: {errorCode: 1000, message: "Could not create account"}
      });

      User.findOne({ email: req.body.email }, null, {collation: EMAIL_COLLATION})
        .then((user) => {
          if (user == null) {
            const newUser = User({
              email: person.email,
              password: hash,
              username: person.username,
              requiresEmailVerification: true,
            });
            newUser.save()
              .then((user) => {
                if (req.get("X-Registration-Client") === "android") {
                  return res.status(201).json(registrationVerification(user));
                }
                return startEmailVerification(req, res, user);
              })
              .catch((error) => {
                if (error.code === 11000) {
                  return res.status(409).json({
                    error: {errorCode: 2004, message: "An account already exists"}
                  });
                }
                functions.logger.error("Could not save registration", {name: error.name});
                return res.status(500).json({
                  error: {errorCode: 1000, message: "Could not create account"}
                });
              });
          } else if (user.requiresEmailVerification &&
              user.verifiedEmail !== user.email) {
            if (req.get("X-Registration-Client") === "android") {
              return bcrypt.compare(person.password, user.password, (error, match) => {
                if (error) {
                  functions.logger.error("Could not resume registration", {name: error.name});
                  return res.status(503).json({
                    error: {errorCode: 1000, message: "Could not check account"},
                  });
                }
                if (match) {
                  return res.status(200).json(registrationVerification(user));
                }
                return res.status(409).json({
                  error: {
                    errorCode: 2003,
                    message: "Recover this unverified account on the website",
                  },
                });
              });
            }
            return startEmailVerification(req, res, user, {
              password: hash,
              username: person.username,
            });
          } else {
            return res.status(409).json({
              error: {errorCode: 2004, message: "An account already exists"}
            });
          }
        })
        .catch((error) => {
          functions.logger.error("Could not check registration", {name: error.name});
          return res.status(503).json({
            error: {errorCode: 1000, message: "Could not create account"}
          });
        });
    });
  } else {
    return res.status(400).json({
      error: {errorCode: 2000, message: "Invalid registration details"}
    });
  }
});

function registrationVerification(user) {
  return {
    verificationRequired: true,
    verificationToken: jwt.sign({
      purpose: "registration_verification",
      userId: String(user._id),
    }, process.env.ACCESS_TOKEN_SECRET, {expiresIn: "30m"}),
  };
}

router.post("/mobile/verify/start", limitRequest, async (req, res) => {
  const {email, password} = req.body || {};
  if (typeof email !== "string" || typeof password !== "string" ||
      !email.trim() || !password) {
    return res.status(400).json({
      error: {errorCode: 2000, message: "Email and password are required"},
    });
  }
  try {
    const user = await User.findOne({email});
    if (!user || !await bcrypt.compare(password, user.password)) {
      return res.status(401).json({
        error: {errorCode: 2001, message: "Incorrect email or password"},
      });
    }
    if (!user.requiresEmailVerification || user.verifiedEmail === user.email) {
      return res.status(409).json({
        error: {errorCode: 2004, message: "Account is already verified. Sign in"},
      });
    }
    return res.status(200).json(registrationVerification(user));
  } catch (error) {
    functions.logger.error("Could not resume verification", {name: error.name});
    return res.status(503).json({
      error: {errorCode: 1000, message: "Could not resume verification"},
    });
  }
});

function requireRegistrationVerification(req, res, next) {
  const token = req.get("Authorization")?.match(/^Bearer (.+)$/i)?.[1];
  if (!token) {
    return res.status(401).json({error: "Verification session required"});
  }
  jwt.verify(token, process.env.ACCESS_TOKEN_SECRET, {algorithms: ["HS256"]},
      (error, payload) => {
        if (error || payload?.purpose !== "registration_verification" ||
            typeof payload.userId !== "string") {
          return res.status(401).json({error: "Verification session expired"});
        }
        req.user = {userId: payload.userId};
        return next();
      });
}

router.post("/mobile/verify/send", limitRequest, requireRegistrationVerification,
    emailVerification.sendVerification);
router.post("/mobile/verify/confirm", requireRegistrationVerification,
    emailVerification.confirmVerification);

function startEmailVerification(req, res, user, recovery) {
  delete req.session.userId;
  delete req.session.username;
  req.session.pendingVerificationUserId = String(user._id);
  req.session.verificationCsrf = crypto.randomBytes(32).toString("hex");
  if (recovery) req.session.verificationRecovery = recovery;
  else delete req.session.verificationRecovery;
  return res.redirect("/api/auth/verify");
}


router.get("/logout", (req, res) => {
  if (req.session) {
    delete req.session.userId;
    delete req.session.pendingVerificationUserId;
    delete req.session.verificationCsrf;
    delete req.session.verificationRecovery;
  }
  req.flash("success_msg", "Your are logged out successfully");
  res.redirect("/login");
});

function requirePendingVerification(req, res, next) {
  const userId = req.session.pendingVerificationUserId;
  const expected = req.session.verificationCsrf;
  const provided = req.get("X-Verification-CSRF");
  if (!userId || !expected || typeof provided !== "string" ||
      !/^[a-f0-9]{64}$/.test(provided) ||
      !crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected))) {
    return res.status(403).json({error: "Verification session expired"});
  }
  req.user = {userId};
  req.verificationRecovery = req.session.verificationRecovery;
  return next();
}

router.get("/verify", (req, res) => {
  if (!req.session.pendingVerificationUserId || !req.session.verificationCsrf) {
    return res.redirect("/login");
  }
  return res.render("pages/verify-email", {csrf: req.session.verificationCsrf});
});
router.post("/verify/send", limitRequest, requirePendingVerification, emailVerification.sendVerification);
router.post("/verify/confirm", requirePendingVerification, emailVerification.confirmVerification);

router.post("/register", (req, res) => {
  // res.redirect('/register')
});

router.post("/delete", (req, res) => {
  authController.deleteUser(req.session.userId).then((response) => {
    functions.logger.info('Deleted document:', response);
    delete req.session.userId;
    return res.redirect("/api/auth/logout")
  }).catch((error) => {

    req.flash(
      "error_msg",
      "user not found internal error"
    );
    res.redirect("/")
  });
});


function generateToken(user) {
  return jwt.sign({ data: user }, process.env.ACCESS_TOKEN_SECRET, { expiresIn: "15m" });
}


function areFieldsCorrect(newUser) {
  return [newUser.username, newUser.email, newUser.password]
    .every((value) => typeof value === "string" && value.trim().length > 0) &&
    newUser.email.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(newUser.email);
}


module.exports = router;
