# Marginalia as an Android app

The app is the live site, full screen, with its own icon. It uses the phone's Chrome to show it (a "Trusted Web
Activity"), so it looks and works exactly like the site, and gets every site update by itself. Needs Android 8 or newer
with Chrome installed.

## Install it on your phone

1. Copy `Marginalia.apk` (project folder) to the phone: USB cable, Google Drive, or send it to yourself.
2. Tap the file. Android asks once to allow installing apps from that place; allow it, then **Install**.
   Play Protect may say it doesn't know the developer, because the app is not from the Play Store.
3. Open Marginalia once with internet. After that it opens offline, with the books you have downloaded.
4. **Connect your GitHub library** and paste the setup code from your PC (GitHub library settings > Copy setup code).

If you add a book from a file, Chrome may ask to use the camera, because Android's file picker can also take photos.
Marginalia doesn't need it: choose "Don't allow" and the picker still opens.

Books, highlights and words are kept in the phone's Chrome, shared with the site if you open it in Chrome there.
Clearing Chrome's site data deletes them, so use "Save a backup file" now and then.

If an address bar shows at the top, the phone could not confirm that the site and the app belong together: check that
`https://marginalia-five-zeta.vercel.app/.well-known/assetlinks.json` opens, then close and reopen the app with internet.

## Build it again

Only needed when the icon, the name or the site's address changes, not for changes to the site.
Raise `versionCode` in `android/app/build.gradle`, then run `tools\build_android.ps1`.
A new site address must be changed in `android/app/build.gradle` and `android/app/src/main/res/values/values.xml`.

**Keep a copy of `android/signing/` somewhere private.** It holds the key that proves an update comes from you. It is not
on GitHub. Without it, a new version can't replace the installed app: you would have to uninstall and install again,
with a new fingerprint in `frontend/public/.well-known/assetlinks.json`.
