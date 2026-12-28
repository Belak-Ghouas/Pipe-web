# Pipe-web
Back end implementation for the web app https://sms-pipe-web.web.app/
and in the same time for the android application available now on the Google Play Store! : https://play.google.com/store/apps/details?id=com.sms.pipe

## Returning from Slack

After Slack authorization, the success page attempts to open the Android app.
If the app is unavailable or the browser blocks automatic opening, users can
remain on the website or tap the open-app button. The return link contains no
account credentials. This requires an Android version that handles the
`smstransfer://slack-connected` link; test the complete flow in a browser on
an Android device with and without that version installed.

## Email forwarding and verification

Forwarded SMS messages are sent from `forward@send.smstransfert.fr` through Resend. Configure the
Firebase Functions secret `RESEND_API_KEY` using
`firebase functions:secrets:set RESEND_API_KEY --project sms-pipe-web` before
deploying the function; never put the key in the Android app or source control.
The sending domain must be verified in Resend. The backend project is
`sms-pipe-web`, distinct from the Android Firebase project.

Verification codes are sent separately from `sms.transfer.pipe@gmail.com` using
Gmail SMTP. Enable two-step verification for that Google account, create a Gmail
app password, and configure the Firebase Functions secret with
`firebase functions:secrets:set GMAIL_APP_PASSWORD --project sms-pipe-web`.
Never put the app password in the app or source control. Gmail has its own sending
limits and may reject automated mail; check availability for the account before
deployment.

Password-based accounts verify their email on the website before signing in. Existing
accounts can continue using their current features and verify their account email
when configuring an email rule. Email forwarding only sends to that verified
account address.

To recover an unverified registration, register again with that email and the
desired new username and password. Those details replace the old ones only
after the email verification code is confirmed. Verified accounts cannot be
reclaimed this way.
Android registration identifies itself using `X-Registration-Client: android`;
new registrations receive HTTP 201, while existing unverified registrations
receive error code 2003 so the app can direct the owner to website recovery.
Deploy this backend support before the updated Android app.

### Email uniqueness preparation

Google sign-in requires unique account emails regardless of case.
Before creating the index, back up the database and run the audit against the
intended database from `functions/` with `MONGODB_URI` set in the environment:

```
node scripts/account-email-index.js
```

The audit reports counts, not email addresses. If it reports invalid addresses
or case-insensitive duplicates, resolve them with an account owner-aware
procedure and run it again. The script does not merge or modify accounts.
During a maintenance window, after deploying the registration conflict
handling and preventing older writers from creating accounts, create the
index explicitly:

```
node scripts/account-email-index.js --apply
```

The apply operation repeats the audit and refuses to create the indexes if
conflicts remain. MongoDB also rejects index creation if a duplicate is written
between the audit and index build. It creates unique indexes on email and Google
subject, and a TTL index for one-time Google sign-in challenges. Index creation
can partially succeed; rerun the audit and apply after correcting any error.
The connection string must select the application database; do not put it in
source control. Google sign-in remains unavailable until all indexes exist.

### Google sign-in setup

1. Use the Android Firebase project's web OAuth client as the shared client.
   In Google Cloud, configure the OAuth consent screen and add the website's
   HTTPS origin to its authorized JavaScript origins. Configure Android OAuth
   clients for package `com.sms.pipe` with the debug, release and Play App
   Signing SHA-1 fingerprints as applicable. Refresh the Android project's
   `google-services.json` if its client configuration changes.
2. Set `GOOGLE_WEB_CLIENT_ID` in the backend Functions environment to that
   web client ID, and `GOOGLE_WEB_ORIGIN` to the exact public website origins,
   comma-separated
   (for example `https://sms-pipe-web.web.app,https://smstransfert.fr`). Each
   must also be an authorized JavaScript origin. Use a separate configuration
   for local or staging origins. Neither value is an OAuth client secret.
3. Complete the index preparation above, then deploy the backend and website
   before releasing the Android app. No production migration or deployment
   is performed by the source changes.
4. On a real Android device and the deployed website, test new sign-up,
   returning sign-in, cancellation, expired sessions, and linking an existing
   account. A matching email is never linked automatically. Sign in with the
   existing account and use **Link Google**; the Google email may be different
   and does not replace the forwarding email. A Google account already linked
   elsewhere cannot be linked again.

Automatic Google account creation requires a Gmail or Google Workspace address
that Google can authoritatively verify. Other Google accounts can be linked
after the user creates and verifies a password-based account. Google-only
accounts sign in with Google; this implementation does not provide unlinking
or password creation for those accounts. Review the privacy policy and Play
Data safety disclosures before release.

Registration and verification-code requests share a limit of 10 requests per IP
per UTC hour. IP addresses are stored as keyed hashes, not plaintext, in
short-lived quota records. The limiter uses the rightmost `X-Forwarded-For`
address supplied by the ingress; verify this is the client address for both
Firebase Hosting and direct function traffic before deploying. A proxy or load
balancer address in that position can cause unrelated users to share a limit.
IP limits do not prevent abuse distributed across multiple addresses.
Google sign-in challenge requests use a separate limit of 30 per IP per UTC
hour and the same IP identification and storage approach.

The backend reserves up to four forwarding attempts per account per UTC day
and up to three verification emails per account per UTC day. Forwarding and
verification each have a separate 100-attempt daily cap. Reservations include
attempts that later fail, and other use of the same provider account can exhaust
its quota earlier. On the deployment day, earlier verification reservations may
still count against the forwarding cap until the next UTC day. An accepted
send does not guarantee inbox delivery. Quota records are configured to expire
after seven days. Android retries temporary failures and shows failures in
Notifications; access tokens currently expire after ten days.
The quota reservation uses MongoDB transactions, so the database must support
transactions (for example, an Atlas replica set).

Deploy the backend and updated Android app together: older app versions cannot
guide newly registered users through the website verification flow. Before a
public launch, verify the flows and proxy IP handling against the deployed
database, Gmail account, and Resend account.
