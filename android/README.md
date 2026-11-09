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

Dependencies are checked against `gradle/verification-metadata.xml`. After
changing `gradle/libs.versions.toml`, regenerate it from an empty cache so
nothing already downloaded is skipped:

    ENIL_GRADLE_CACHE=$(mktemp -d) tools/android/build.sh \
      --write-verification-metadata sha256 testDebugUnitTest lintDebug assembleRelease
