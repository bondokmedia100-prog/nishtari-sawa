package com.bondok.nishtarisawa;

import android.Manifest;
import android.app.Activity;
import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.drawable.Drawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.webkit.CookieManager;
import android.webkit.GeolocationPermissions;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

public class MainActivity extends Activity {

    private static final String HOME_URL = "https://nishtari-sawa.onrender.com/";
    private static final String APP_HOST = "nishtari-sawa.onrender.com";
    private static final int REQ_FILE = 1001;
    private static final int REQ_GEO = 1002;
    private static final long BACK_EXIT_WINDOW_MS = 2000L;
    private static final long SLOW_HINT_MS = 6000L;

    private WebView web;
    private FrameLayout root;
    private LinearLayout splash;
    private TextView splashStatus;
    private LinearLayout errorBox;

    private ValueCallback<Uri[]> pendingFileCallback;
    private GeolocationPermissions.Callback pendingGeoCallback;
    private String pendingGeoOrigin;

    private long lastBackPress = 0L;
    private boolean firstPageShown = false;
    private int retries = 0;
    private static final int MAX_RETRIES = 12;
    private static final long RETRY_DELAY_MS = 4000L;
    private final Handler ui = new Handler(Looper.getMainLooper());

    private final Runnable retryRunnable = new Runnable() {
        @Override public void run() {
            if (!firstPageShown) web.loadUrl(HOME_URL);
        }
    };

    private final Runnable slowHint = new Runnable() {
        @Override public void run() {
            if (!firstPageShown && splashStatus != null) {
                splashStatus.setText("الموقع بيصحى من النوم، ممكن ياخد لحد نص دقيقة…");
            }
        }
    };

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);

        Window w = getWindow();
        w.setStatusBarColor(Color.parseColor("#173E31"));
        w.setNavigationBarColor(Color.parseColor("#173E31"));

        root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#173E31"));

        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#F8F7F2"));
        root.addView(web, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        splash = buildSplash();
        root.addView(splash, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        errorBox = buildErrorBox();
        errorBox.setVisibility(View.GONE);
        root.addView(errorBox, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        setContentView(root);

        configureWebView();
        web.loadUrl(HOME_URL);
        ui.postDelayed(slowHint, SLOW_HINT_MS);
    }

    private LinearLayout buildSplash() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setBackgroundColor(Color.parseColor("#173E31"));
        box.setPadding(dp(24), dp(24), dp(24), dp(24));

        ImageView icon = new ImageView(this);
        try {
            Drawable d = getPackageManager().getApplicationIcon(getPackageName());
            icon.setImageDrawable(d);
        } catch (Exception ignored) { }
        LinearLayout.LayoutParams ip = new LinearLayout.LayoutParams(dp(96), dp(96));
        ip.bottomMargin = dp(18);
        box.addView(icon, ip);

        TextView name = new TextView(this);
        name.setText("نشتري سوا");
        name.setTextColor(Color.WHITE);
        name.setTextSize(24f);
        name.setGravity(Gravity.CENTER);
        box.addView(name);

        TextView tag = new TextView(this);
        tag.setText("اشتري قطاعي بسعر الجملة");
        tag.setTextColor(Color.parseColor("#C9DCD2"));
        tag.setTextSize(14f);
        tag.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams tp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        tp.topMargin = dp(6);
        box.addView(tag, tp);

        ProgressBar bar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        bar.setIndeterminate(true);
        LinearLayout.LayoutParams bp = new LinearLayout.LayoutParams(dp(150), dp(4));
        bp.topMargin = dp(24);
        box.addView(bar, bp);

        splashStatus = new TextView(this);
        splashStatus.setText("جاري التشغيل…");
        splashStatus.setTextColor(Color.parseColor("#E8F1EC"));
        splashStatus.setTextSize(13f);
        splashStatus.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams sp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        sp.topMargin = dp(12);
        box.addView(splashStatus, sp);

        return box;
    }

    private LinearLayout buildErrorBox() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setBackgroundColor(Color.parseColor("#F8F7F2"));
        box.setPadding(dp(28), dp(28), dp(28), dp(28));

        TextView title = new TextView(this);
        title.setText("مش قادر أوصل للموقع");
        title.setTextColor(Color.parseColor("#1C2420"));
        title.setTextSize(20f);
        title.setGravity(Gravity.CENTER);
        box.addView(title);

        TextView hint = new TextView(this);
        hint.setText("اتأكد من النت وجرب تاني. أول فتحة بعد فترة سكون بتاخد وقت أطول.");
        hint.setTextColor(Color.parseColor("#66726B"));
        hint.setTextSize(14f);
        hint.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams hp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        hp.topMargin = dp(10);
        box.addView(hint, hp);

        Button retry = new Button(this);
        retry.setText("حاول تاني");
        retry.setTextColor(Color.WHITE);
        retry.setBackgroundColor(Color.parseColor("#173E31"));
        LinearLayout.LayoutParams rp = new LinearLayout.LayoutParams(dp(180), dp(46));
        rp.topMargin = dp(20);
        box.addView(retry, rp);
        retry.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { retryLoad(); }
        });

        return box;
    }

    private void retryLoad() {
        errorBox.setVisibility(View.GONE);
        firstPageShown = false;
        retries = 0;
        splash.setVisibility(View.VISIBLE);
        splash.setAlpha(1f);
        if (splashStatus != null) splashStatus.setText("جاري التشغيل…");
        ui.removeCallbacks(slowHint);
        ui.postDelayed(slowHint, SLOW_HINT_MS);
        web.loadUrl(HOME_URL);
    }

    private void scheduleRetry() {
        if (firstPageShown) return;
        ui.removeCallbacks(retryRunnable);
        if (retries >= MAX_RETRIES) {
            showError();
            return;
        }
        retries++;
        if (splashStatus != null) {
            splashStatus.setText("الموقع بيصحى من النوم… (" + retries + ")");
        }
        ui.postDelayed(retryRunnable, RETRY_DELAY_MS);
    }

    private void configureWebView() {
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setJavaScriptCanOpenWindowsAutomatically(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setUserAgentString(s.getUserAgentString() + " NishtariSawaApp/1.0");

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(web, true);

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return handleUri(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return handleUri(Uri.parse(url));
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (firstPageShown || url == null || !url.startsWith("http")) return;
                // Render's free tier answers with a short "waking up" page while the
                // service boots, so the splash stays until the real app is on screen.
                String js = "(function(){try{"
                        + "if(document.querySelector('header.top'))return 'ok';"
                        + "var t=document.body?document.body.innerText:'';"
                        + "if(t.length>400)return 'ok';"
                        + "return 'wake';}catch(e){return 'wake';}})()";
                view.evaluateJavascript(js, new ValueCallback<String>() {
                    @Override public void onReceiveValue(String value) {
                        if (value != null && value.contains("ok")) {
                            hideSplash();
                        } else {
                            scheduleRetry();
                        }
                    }
                });
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) {
                    scheduleRetry();
                }
            }

            @Override
            public void onReceivedError(WebView view, int errorCode, String description, String failingUrl) {
                if (failingUrl != null && failingUrl.startsWith("http")) {
                    scheduleRetry();
                }
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (pendingFileCallback != null) {
                    pendingFileCallback.onReceiveValue(null);
                }
                pendingFileCallback = callback;
                try {
                    Intent intent = params.createIntent();
                    startActivityForResult(intent, REQ_FILE);
                    return true;
                } catch (Exception e) {
                    pendingFileCallback = null;
                    Toast.makeText(MainActivity.this, "مش قادر أفتح اختيار الملفات", Toast.LENGTH_SHORT).show();
                    return false;
                }
            }

            @Override
            public void onGeolocationPermissionsShowPrompt(String origin,
                                                           GeolocationPermissions.Callback callback) {
                if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)
                        == PackageManager.PERMISSION_GRANTED) {
                    callback.invoke(origin, true, false);
                } else {
                    pendingGeoCallback = callback;
                    pendingGeoOrigin = origin;
                    requestPermissions(new String[]{Manifest.permission.ACCESS_FINE_LOCATION}, REQ_GEO);
                }
            }
        });

        web.setDownloadListener(new android.webkit.DownloadListener() {
            @Override
            public void onDownloadStart(String url, String userAgent, String contentDisposition,
                                        String mimeType, long contentLength) {
                try {
                    DownloadManager.Request r = new DownloadManager.Request(Uri.parse(url));
                    r.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                    r.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS,
                            URLUtil.guessFileName(url, contentDisposition, mimeType));
                    DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                    if (dm != null) dm.enqueue(r);
                    Toast.makeText(MainActivity.this, "جاري التحميل…", Toast.LENGTH_SHORT).show();
                } catch (Exception e) {
                    openExternally(Uri.parse(url));
                }
            }
        });
    }

    private boolean handleUri(Uri uri) {
        if (uri == null) return false;
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase();
        String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase();

        if (scheme.equals("http") || scheme.equals("https")) {
            if (host.equals(APP_HOST)) return false;
            openExternally(uri);
            return true;
        }
        openExternally(uri);
        return true;
    }

    private void openExternally(Uri uri) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (ActivityNotFoundException e) {
            Toast.makeText(this, "مفيش تطبيق يفتح اللينك ده", Toast.LENGTH_SHORT).show();
        }
    }

    private void hideSplash() {
        if (firstPageShown) return;
        firstPageShown = true;
        ui.removeCallbacks(slowHint);
        splash.animate().alpha(0f).setDuration(220).withEndAction(new Runnable() {
            @Override public void run() {
                splash.setVisibility(View.GONE);
                splash.setAlpha(1f);
            }
        });
    }

    private void showError() {
        if (firstPageShown) return;
        ui.removeCallbacks(slowHint);
        ui.removeCallbacks(retryRunnable);
        splash.setVisibility(View.GONE);
        errorBox.setVisibility(View.VISIBLE);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_FILE) {
            if (pendingFileCallback != null) {
                Uri[] result = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
                pendingFileCallback.onReceiveValue(result);
                pendingFileCallback = null;
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        if (requestCode == REQ_GEO && pendingGeoCallback != null) {
            boolean granted = grantResults.length > 0
                    && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            pendingGeoCallback.invoke(pendingGeoOrigin, granted, false);
            pendingGeoCallback = null;
            pendingGeoOrigin = null;
            return;
        }
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            if (web.canGoBack()) {
                web.goBack();
                return true;
            }
            long now = System.currentTimeMillis();
            if (now - lastBackPress < BACK_EXIT_WINDOW_MS) {
                finish();
            } else {
                lastBackPress = now;
                Toast.makeText(this, "دوس رجوع تاني عشان تقفل التطبيق", Toast.LENGTH_SHORT).show();
            }
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (web != null) web.onResume();
    }

    @Override
    protected void onPause() {
        if (web != null) web.onPause();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        ui.removeCallbacks(slowHint);
        ui.removeCallbacks(retryRunnable);
        if (web != null) {
            web.loadUrl("about:blank");
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
