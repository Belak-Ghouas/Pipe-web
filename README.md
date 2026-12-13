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

New accounts verify their email on the website before signing in. Existing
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

Registration and verification-code requests share a limit of 10 requests per IP
per UTC hour. IP addresses are stored as keyed hashes, not plaintext, in
short-lived quota records. The limiter uses the rightmost `X-Forwarded-For`
address supplied by the ingress; verify this is the client address for both
Firebase Hosting and direct function traffic before deploying. A proxy or load
balancer address in that position can cause unrelated users to share a limit.
IP limits do not prevent abuse distributed across multiple addresses.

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
