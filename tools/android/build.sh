#!/bin/sh
# Builds and checks the Android app in the pinned image (android/Dockerfile),
# the same way locally and in CI. With no arguments: unit tests, lint and an
# unsigned release APK in android/app/build/outputs/apk/release/.
#
#   tools/android/build.sh [gradle tasks...]
#
# The Gradle cache lives in ~/.cache/enil-gradle (ENIL_GRADLE_CACHE) so a
# second run does not download everything again.
#
# With ~/.config/enil/android.keystore (ENIL_KEYS for the directory) and its
# password in android.keystore.pass, the release APK is signed with it
# instead: app-release.apk, installable over the last one with adb install -r.
set -eu
root=$(cd "$(dirname "$0")/../.." && pwd)
image=enil-android-build
cache=${ENIL_GRADLE_CACHE:-$HOME/.cache/enil-gradle}
[ $# -gt 0 ] || set -- testDebugUnitTest lintDebug assembleRelease
docker build -q -t "$image" "$root/android" > /dev/null
keys=${ENIL_KEYS:-$HOME/.config/enil}
mkdir -p "$cache"
mount=
if [ -f "$keys/android.keystore" ]; then
  mount="-v $keys:/keys:ro"
  set -- -Penil.keystore=/keys/android.keystore "$@"
fi
# $mount unquoted on purpose: empty, or the two words of one -v.
# shellcheck disable=SC2086
exec docker run --rm \
  --user "$(id -u):$(id -g)" \
  -e HOME=/gradle -e GRADLE_USER_HOME=/gradle -e ANDROID_USER_HOME=/gradle/android \
  -v "$cache:/gradle" -v "$root/android:/src" $mount -w /src \
  "$image" ./gradlew --no-daemon "$@"
