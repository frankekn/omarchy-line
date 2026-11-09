# Android app

A WebView shell around the web page plus a notification service. The plan,
the acceptance numbers and the order of work are in
[docs/android-shell-plan.zh-TW.md](../docs/android-shell-plan.zh-TW.md).

Build and check it in the pinned image (needs only Docker):

    tools/android/build.sh

That runs the unit tests, lint (warnings fail the build) and an unsigned
release APK. The daemon the app talks to is fixed at build time; the default
is production:

    tools/android/build.sh -Penil.origin=http://100.64.0.1:3440 assembleRelease

To install it, sign with the app's one key. Every install must use the same
key, or `adb install -r` refuses and only uninstalling (which wipes the app's
state) gets past it. The key is not in the repo; there is a copy on the Mac
mini at the same path. When `~/.config/enil/android.keystore` exists, the
script signs with it (alias `enil`, password in `android.keystore.pass`) and
writes `app-release.apk` instead of the unsigned one:

    tools/android/build.sh assembleRelease
    adb install -r android/app/build/outputs/apk/release/app-release.apk

Dependencies are checked against `gradle/verification-metadata.xml`. After
changing `gradle/libs.versions.toml`, regenerate it from an empty cache so
nothing already downloaded is skipped:

    ENIL_GRADLE_CACHE=$(mktemp -d) tools/android/build.sh \
      --write-verification-metadata sha256 testDebugUnitTest lintDebug assembleRelease
