#!/bin/sh
# Builds and checks the Android app in the pinned image (android/Dockerfile),
# the same way locally and in CI. With no arguments: unit tests, lint and an
# unsigned release APK in android/app/build/outputs/apk/release/.
#
#   tools/android/build.sh [gradle tasks...]
#
# The Gradle cache lives in ~/.cache/enil-gradle (ENIL_GRADLE_CACHE) so a
# second run does not download everything again.
set -eu
root=$(cd "$(dirname "$0")/../.." && pwd)
image=enil-android-build
cache=${ENIL_GRADLE_CACHE:-$HOME/.cache/enil-gradle}
[ $# -gt 0 ] || set -- testDebugUnitTest lintDebug assembleRelease
docker build -q -t "$image" "$root/android" > /dev/null
mkdir -p "$cache"
exec docker run --rm \
  --user "$(id -u):$(id -g)" \
  -e HOME=/gradle -e GRADLE_USER_HOME=/gradle -e ANDROID_USER_HOME=/gradle/android \
  -v "$cache:/gradle" -v "$root/android:/src" -w /src \
  "$image" ./gradlew --no-daemon "$@"
