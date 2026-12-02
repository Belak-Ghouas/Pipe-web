# Pipe-web
Back end implementation for the web app https://sms-pipe-web.web.app/
and in the same time for the android application available now on the Google Play Store! : https://play.google.com/store/apps/details?id=com.sms.pipe

## AdMob publisher verification

[public/app-ads.txt](public/app-ads.txt) contains the authorized AdMob publisher
record. Deploy it with `firebase deploy --only hosting --project sms-pipe-web`.
After deployment, verify https://sms-pipe-web.web.app/app-ads.txt returns that
record. Set https://sms-pipe-web.web.app/ as the developer website in the Google
Play listing so AdMob can discover it, then check verification in AdMob.
