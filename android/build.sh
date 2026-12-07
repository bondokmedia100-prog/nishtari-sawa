#!/usr/bin/env bash
# Builds and signs the نشتري سوا Android APK without Gradle.
# Needs: JDK 11+, curl, unzip, zip, and ~120 MB of downloads on first run.
# Usage: ./build.sh            (downloads SDK bits into .sdk if ANDROID_SDK_ROOT is unset)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
SDK="${ANDROID_SDK_ROOT:-$ROOT/.sdk}"
BT="$(ls -d "$SDK"/build-tools/* 2>/dev/null | head -1)"
ANDROID_JAR="$SDK/platforms/android-34/android.jar"

if [ -z "${BT:-}" ] || [ ! -f "$ANDROID_JAR" ]; then
  echo "== fetching Android build-tools 35 + platform 34 into $SDK"
  mkdir -p "$SDK/dl"
  [ -f "$SDK/dl/bt.zip" ]   || curl -sSL -o "$SDK/dl/bt.zip"   https://dl.google.com/android/repository/build-tools_r35_linux.zip
  [ -f "$SDK/dl/plat.zip" ] || curl -sSL -o "$SDK/dl/plat.zip" https://dl.google.com/android/repository/platform-34-ext7_r03.zip
  unzip -q -o "$SDK/dl/bt.zip" -d "$SDK/build-tools"
  unzip -q -o "$SDK/dl/plat.zip" -d "$SDK/platforms"
  BT="$(ls -d "$SDK"/build-tools/* | head -1)"
  ANDROID_JAR="$SDK/platforms/android-34/android.jar"
fi

OUT="$ROOT/build"
rm -rf "$OUT"
mkdir -p "$OUT/classes"

echo "== resources"
"$BT/aapt2" compile --dir "$ROOT/src/main/res" -o "$OUT/res.zip"
"$BT/aapt2" link \
  -o "$OUT/base.apk" \
  -I "$ANDROID_JAR" \
  --manifest "$ROOT/src/main/AndroidManifest.xml" \
  -R "$OUT/res.zip" \
  --auto-add-overlay \
  --min-sdk-version 23 \
  --target-sdk-version 34

echo "== java"
find "$ROOT/src/main/java" -name '*.java' > "$OUT/sources.txt"
javac -source 8 -target 8 -bootclasspath "$ANDROID_JAR" -encoding UTF-8 \
  -d "$OUT/classes" @"$OUT/sources.txt" 2>&1 | grep -v 'obsolete\|bootstrap class path' || true
if [ ! -f "$OUT/classes/com/bondok/nishtarisawa/MainActivity.class" ]; then
  echo "javac failed"; exit 1
fi

echo "== dex"
"$BT/d8" --release --min-api 23 --lib "$ANDROID_JAR" --output "$OUT" \
  $(find "$OUT/classes" -name '*.class')

echo "== package"
cp "$OUT/base.apk" "$OUT/unsigned.apk"
(cd "$OUT" && zip -q -j unsigned.apk classes.dex)
"$BT/zipalign" -f -p 4 "$OUT/unsigned.apk" "$OUT/aligned.apk"

echo "== sign"
KS="$ROOT/keystore/nishtari-release.jks"
if [ ! -f "$KS" ]; then
  echo "missing keystore at $KS"
  echo "the release key is a repository secret: restore it from ANDROID_KEYSTORE_BASE64"
  echo "a new key here would sign an APK that cannot install over the released one"
  exit 1
fi
"$BT/apksigner" sign --ks "$KS" --ks-key-alias nishtari \
  --ks-pass "pass:$NISHTARI_KS_PASS" --key-pass "pass:$NISHTARI_KS_PASS" \
  --out "$ROOT/NishtariSawa-1.0.apk" "$OUT/aligned.apk"
"$BT/apksigner" verify --print-certs "$ROOT/NishtariSawa-1.0.apk"
echo "== built: $ROOT/NishtariSawa-1.0.apk"
