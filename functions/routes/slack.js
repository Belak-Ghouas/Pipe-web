const express = require('express')
const router = express.Router()
var axios = require('axios');
const { config } = require('dotenv');
const { data } = require('jquery');
const scope ='channels:read,chat:write:bot,groups:read'
const sessionMiddleWare = require('../sessionmiddleware')
const User = require('../models/user')
const functions = require("firebase-functions");
const jwt = require("jsonwebtoken");

const STATE_PURPOSE = "slack_oauth";
const CONNECTION_ERROR = "Technical problem , cannot retrieve connexion with slack , please retry after";
const CONNECTED_PAGE_LIFETIME_MS = 5 * 60 * 1000;

// The OAuth state is a short-lived signed token, so the callback can trust which user started the flow
// without relying on a user id that anyone could type into the URL.
function createState(userId) {
    return jwt.sign({ purpose: STATE_PURPOSE, userId: String(userId) }, process.env.SESSION_SECRET, { algorithm: "HS256", expiresIn: "10m" });
}

function userIdFromState(state) {
    if (typeof state !== "string") return null;
    try {
        const payload = jwt.verify(state, process.env.SESSION_SECRET, { algorithms: ["HS256"] });
        return payload.purpose === STATE_PURPOSE && typeof payload.userId === "string" ? payload.userId : null;
    } catch (err) {
        return null;
    }
}

router.get('/slackcode',sessionMiddleWare.sessionState, async(req, res) => {
    const data = { 'scope': scope, 'client_id': process.env.SLACK_CLIENT_ID, 'state': createState(req.session.userId) };
    const query = encodeQueryData(data);
   return res.redirect(process.env.SLACK_API_CODE+query)
});

router.get('/connected', (req, res) => {
    if (!req.session.slackConnectedUntil || req.session.slackConnectedUntil < Date.now()) {
        return res.redirect(req.session.userId ? "/" : "/login");
    }
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
    return res.render("pages/slack-connected");
});

router.get('/authorization', async(req, res) => {
    const tmpCode = req.query.code
    const userId = userIdFromState(req.query.state)
    const sessionUserId = req.session.userId ? String(req.session.userId) : null
    if (userId == null || (sessionUserId != null && sessionUserId !== userId)) {
        functions.logger.error("slack/authorization api , the state parameter is missing, invalid, expired or belongs to another user")

        return res.status(403).send({error:"Your are not authenticated"})
    }
    // The callback never logs anyone in: without an existing session the result is shown on the login page.
    const finish = (type, message) => {
        req.flash(type, message);
        res.redirect(sessionUserId != null ? '/' : '/login')
    }
    if (tmpCode == null) {
        functions.logger.error("emty code from slack")
        return finish("error_msg", CONNECTION_ERROR)
    }
    try {
        const value = await getTokenFromSlack(tmpCode)
        if (!value || value.ok !== true || !value.access_token) {
            functions.logger.error("slack refused the authorization code , error = " + (value && value.error))
            return finish("error_msg", CONNECTION_ERROR)
        }
        const result = await User.updateOne({ _id: userId }, { 
            slack_access_token: value.access_token,
            slack_token_type: value.token_type,
            scope: value.scope,
            bot_user_id: value.bot_user_id,
            app_id: value.app_id,
            team: {
                name: value.team?.name,
                id: value.team?.id
            },
            enterprise: {
                name: value.enterprise?.name,
                id: value.enterprise?.id
            },
            authed_user: {
                id: value.authed_user?.id,
                scope: value.authed_user?.scope,
                access_token: value.authed_user?.access_token,
                token_type: value.authed_user?.token_type,
            }

         })
        if (!result || result.matchedCount !== 1) {
            functions.logger.error("slack authorization succeeded but no user matches the state")
            return finish("error_msg", CONNECTION_ERROR)
        }
        functions.logger.info("successfully updating the user with slack informations")
        req.session.slackConnectedUntil = Date.now() + CONNECTED_PAGE_LIFETIME_MS;
        return res.redirect("/slack/connected");
    } catch (err) {
        functions.logger.error("failed to get slack token , the error is "+err)
        return finish("error_msg", CONNECTION_ERROR)
    }
});

const getTokenFromSlack = async(slackCode) => {
    const headers = {
        'content-type': 'application/x-www-form-urlencoded',
        };

    let res = await axios.post(process.env.SLACK_API_TOKEN,null, {
        headers: headers,
         params: {
            code: slackCode,
            client_id: process.env.SLACK_CLIENT_ID,
            client_secret: process.env.SLACK_CLIENT_SECRET
        }
    });
     functions.logger.info(res.data)
    return res.data
}

function encodeQueryData(data) {
    const ret = [];
    for (let d in data)
      ret.push(encodeURIComponent(d) + '=' + encodeURIComponent(data[d]));
    return "?"+ret.join('&');
 }



module.exports = router