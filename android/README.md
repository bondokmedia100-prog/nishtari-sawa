# نشتري سوا — تطبيق الأندرويد

غلاف Android (WebView) لموقع https://nishtari-sawa.onrender.com. بيفتح الموقع
بملء الشاشة من غير شرايط المتصفح، وبيعرض شاشة تشغيل عربية لحد ما الموقع يصحى
من النوم على Render.

- **اسم الحزمة:** `com.bondok.nishtarisawa`
- **الإصدار:** 1.0 (versionCode 1)
- **minSdk 23** (أندرويد 6 وأحدث) / **targetSdk 34**
- **الرابط المدمج:** `https://nishtari-sawa.onrender.com/` في
  `src/main/java/com/bondok/nishtarisawa/MainActivity.java` (ثابت `HOME_URL`)

## البناء

مش محتاج Gradle ولا Android Studio. `build.sh` بينزّل build-tools 35 وplatform 34
من Google (حوالي 120 ميجا أول مرة) وبعدين بيبني ويوقّع الـ APK.

```bash
cd android
export NISHTARI_KS_PASS='<كلمة سر المفتاح>'
./build.sh
# الناتج: android/NishtariSawa-1.0.apk
```

محتاج JDK 17 (`javac`)، `curl`، `unzip`، `zip`. على GitHub Actions بيشتغل من
`.github/workflows/android-apk.yml` وينشر الـ APK على Release باسم `app-v1.0`.

## التوقيع

المفتاح مش في الريبو. الريبو عام، ومفتاح توقيع في ريبو عام معناه إن أي حد يقدر
يوقّع نسخة تتحسب تحديث للتطبيق.

المفتاح محفوظ في GitHub Secrets:

- `ANDROID_KEYSTORE_BASE64`: ملف `nishtari-release.jks` بترميز base64
- `ANDROID_KEYSTORE_PASSWORD`: كلمة سر المفتاح (alias: `nishtari`)

الـ workflow بيفك المفتاح وقت البناء بس، و`build.sh` بيقف بخطأ لو المفتاح مش
موجود بدل ما يعمل مفتاح جديد، لأن المفتاح الجديد بيعمل نسخة مش بتتثبت فوق
القديمة.

## إيه اللي شغال وإيه اللي لأ

شغال: فتح الموقع بملء الشاشة، الكوكيز وتسجيل الدخول بيفضلوا محفوظين، زرار
الرجوع جوه الموقع وبعدين خروج، رفع صورة الإيصال من ملفات الموبايل، تحميل
الملفات، اللينكات الخارجية (واتساب/تليفون/خرايط) بتفتح بره التطبيق، وإعادة
المحاولة تلقائيًا لحد 50 ثانية لو الموقع لسه بيصحى.

مش شغال: إشعارات الويب (WebView مش بيدعم Web Push)، فالإشعارات هتشتغل في
المتصفح بس مش جوه التطبيق. مفيش تحديث تلقائي للتطبيق نفسه — أي إصدار جديد
بيتثبت من اللينك.
