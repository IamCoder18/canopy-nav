package com.canopy.nav;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import androidx.activity.OnBackPressedCallback;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;

import org.json.JSONException;
import org.json.JSONObject;

/**
 * Hosts the WebView for a car head unit.
 *
 * The activity is immersive: the status and navigation bars are hidden and the
 * app owns the whole display. That is not just cosmetic — Android Auto and
 * Automotive OS both run their apps distraction-free, and a navigation app has no
 * useful content for a status bar. It also removes the edge-to-edge overlap that
 * Android 15 introduces, where the bars are drawn over the WebView and CSS
 * `env(safe-area-inset-*)` reports nothing, leaving the app bar behind the clock.
 *
 * Transient bars are allowed to reappear on a swipe and auto-hide again, so the
 * driver is never trapped.
 */
public class MainActivity extends BridgeActivity {

    private String pendingGeoUrl = null;
    private String pendingInsetsJs = null;
    private boolean webViewPageLoaded = false;
    private CanopyAudioHelper audioHelper;
    private final NavForegroundService.LocationCallback navLocationCallback =
            (lat, lon, heading, speed, accuracy, ts) -> dispatchNativeLocation(lat, lon, heading, speed, accuracy, ts);

    public final class CanopyBridge {
        @JavascriptInterface
        public void setKeepScreenOn(final boolean on) {
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed() || getWindow() == null) {
                    return;
                }
                if (on) {
                    getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                } else {
                    getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                }
            });
        }

        @JavascriptInterface
        public void minimizeApp() {
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed()) {
                    return;
                }
                moveTaskToBack(true);
            });
        }

        /** Returns whether the foreground service actually started (false = platform refused). */
        @JavascriptInterface
        public boolean startNavService(final String title, final String body) {
            return NavForegroundService.start(getApplicationContext(), title, body);
        }

        @JavascriptInterface
        public void updateNavNotification(final String title, final String body) {
            NavForegroundService.update(getApplicationContext(), title, body);
        }

        @JavascriptInterface
        public void stopNavService() {
            NavForegroundService.stop(getApplicationContext());
        }

        @JavascriptInterface
        public boolean requestAudioFocus(final boolean sco) {
            return audioHelper != null && audioHelper.requestAudioFocus(sco);
        }

        @JavascriptInterface
        public void abandonAudioFocus() {
            if (audioHelper != null) {
                audioHelper.abandonAudioFocus();
            }
        }
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(PackFilesPlugin.class);
        registerPlugin(PackSearchPlugin.class);
        super.onCreate(savedInstanceState);
        audioHelper = new CanopyAudioHelper(getApplicationContext());
        applyImmersiveMode();

        if (getBridge() != null) {
            WebView webView = getBridge().getWebView();
            if (webView != null) {
                webView.addJavascriptInterface(new CanopyBridge(), "CanopyNative");
            }
            getBridge().addWebViewListener(new WebViewListener() {
                @Override
                public void onPageLoaded(WebView webView) {
                    webViewPageLoaded = true;
                    if (pendingInsetsJs != null) {
                        webView.evaluateJavascript(pendingInsetsJs, null);
                    }
                    if (pendingGeoUrl != null) {
                        dispatchGeoUrl(webView, pendingGeoUrl);
                        pendingGeoUrl = null;
                    }
                }
            });
        }

        attachWindowInsetsBridge();
        requestAppRuntimePermissions();
        NavForegroundService.addLocationCallback(navLocationCallback);

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                if (webView == null) {
                    moveTaskToBack(true);
                    return;
                }
                webView.evaluateJavascript(
                        "window.__canopyBack ? String(window.__canopyBack()) : 'false'",
                        value -> {
                            if (!"\"true\"".equals(value)) {
                                runOnUiThread(() -> {
                                    if (isFinishing() || isDestroyed()) {
                                        return;
                                    }
                                    moveTaskToBack(true);
                                });
                            }
                        });
            }
        });

        handleGeoIntent(getIntent());
    }

    @Override
    public void onDestroy() {
        NavForegroundService.removeLocationCallback(navLocationCallback);
        // The activity is going away for good (config changes are handled by
        // android:configChanges, so this is not rotation): stop the service
        // instead of leaving a foreground location service running orphaned.
        NavForegroundService.stop(getApplicationContext());
        if (audioHelper != null) {
            audioHelper.abandonAudioFocus();
        }
        super.onDestroy();
    }

    private static final int RUNTIME_PERMS_REQUEST = 4102;

    /** Request the runtime permissions nothing else in the app asks for. */
    private void requestAppRuntimePermissions() {
        java.util.ArrayList<String> missing = new java.util.ArrayList<>();
        if (Build.VERSION.SDK_INT >= 33
                && ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                        != PackageManager.PERMISSION_GRANTED) {
            missing.add(Manifest.permission.POST_NOTIFICATIONS);
        }
        if (Build.VERSION.SDK_INT >= 31
                && ContextCompat.checkSelfPermission(this, Manifest.permission.BLUETOOTH_CONNECT)
                        != PackageManager.PERMISSION_GRANTED) {
            missing.add(Manifest.permission.BLUETOOTH_CONNECT);
        }
        if (!missing.isEmpty()) {
            ActivityCompat.requestPermissions(
                    this, missing.toArray(new String[0]), RUNTIME_PERMS_REQUEST);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != RUNTIME_PERMS_REQUEST) return;
        // A location permission granted elsewhere (system settings, the
        // WebView prompt) mid-trip: re-drive registration on the service.
        NavForegroundService.refreshLocationRegistration(getApplicationContext());
    }

    @Override
    public void onResume() {
        super.onResume();
        // Covers "granted in Settings, came back": if navigation wants the
        // service, location registration is rechecked now.
        NavForegroundService.refreshLocationRegistration(getApplicationContext());
    }

    private void attachWindowInsetsBridge() {
        if (getWindow() == null) {
            return;
        }
        ViewCompat.setOnApplyWindowInsetsListener(getWindow().getDecorView(), (view, windowInsets) -> {
            Insets insets = windowInsets.getInsets(
                    WindowInsetsCompat.Type.displayCutout() | WindowInsetsCompat.Type.systemBars());
            float density = getResources().getDisplayMetrics().density;
            if (density <= 0f) {
                density = 1f;
            }
            int top = Math.round(insets.top / density);
            int right = Math.round(insets.right / density);
            int bottom = Math.round(insets.bottom / density);
            int left = Math.round(insets.left / density);

            String js = "document.documentElement.style.setProperty('--inset-top','" + top + "px');"
                    + "document.documentElement.style.setProperty('--inset-right','" + right + "px');"
                    + "document.documentElement.style.setProperty('--inset-bottom','" + bottom + "px');"
                    + "document.documentElement.style.setProperty('--inset-left','" + left + "px');";
            pendingInsetsJs = js;

            if (!isFinishing() && !isDestroyed() && webViewPageLoaded && getBridge() != null) {
                WebView webView = getBridge().getWebView();
                if (webView != null) {
                    webView.evaluateJavascript(js, null);
                }
            }
            return ViewCompat.onApplyWindowInsets(view, windowInsets);
        });
        ViewCompat.requestApplyInsets(getWindow().getDecorView());
    }

    private void dispatchNativeLocation(
            final double lat,
            final double lon,
            final float heading,
            final float speed,
            final float accuracy,
            final long ts) {
        if (!Double.isFinite(lat) || !Double.isFinite(lon)) {
            return;
        }
        final JSONObject detail = new JSONObject();
        try {
            detail.put("lat", lat);
            detail.put("lon", lon);
            detail.put("heading", Float.isFinite(heading) ? heading : 0.0);
            detail.put("speed", Float.isFinite(speed) ? speed : 0.0);
            detail.put("accuracy", Float.isFinite(accuracy) ? accuracy : 0.0);
            detail.put("ts", ts);
        } catch (JSONException e) {
            return;
        }
        final String js = "window.dispatchEvent(new CustomEvent('canopy:location', { detail: "
                + detail.toString() + " }));";
        runOnUiThread(() -> {
            if (isFinishing() || isDestroyed() || !webViewPageLoaded || getBridge() == null) {
                return;
            }
            WebView webView = getBridge().getWebView();
            if (webView != null) {
                webView.evaluateJavascript(js, null);
            }
        });
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleGeoIntent(intent);
    }

    private void handleGeoIntent(Intent intent) {
        if (intent == null || (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) {
            return;
        }
        String data = intent.getDataString();
        if (data == null || !data.regionMatches(true, 0, "geo:", 0, 4)) {
            return;
        }
        pendingGeoUrl = data;
        if (webViewPageLoaded && getBridge() != null && getBridge().getWebView() != null) {
            dispatchGeoUrl(getBridge().getWebView(), data);
            pendingGeoUrl = null;
        }
    }

    private void dispatchGeoUrl(final WebView webView, final String url) {
        final String quoted = JSONObject.quote(url);
        final String js = "window.__canopyPendingUrl = " + quoted + ";"
                + "window.dispatchEvent(new CustomEvent('canopy:openurl', { detail: " + quoted + " }));";
        runOnUiThread(() -> {
            if (isFinishing() || isDestroyed()) {
                return;
            }
            webView.evaluateJavascript(js, null);
        });
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        // The system restores the bars after dialogs, recents and rotation;
        // re-assert immersive mode whenever we regain focus.
        if (hasFocus) {
            applyImmersiveMode();
        }
    }

    private void applyImmersiveMode() {
        if (getWindow() == null) {
            return;
        }
        // Draw behind the system bars so the map fills the display.
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);

        WindowInsetsControllerCompat controller =
                WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (controller == null) {
            return;
        }
        controller.hide(WindowInsetsCompat.Type.systemBars());
        controller.setSystemBarsBehavior(
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            // Belt and braces: the platform API as well as the compat wrapper.
            getWindow().setDecorFitsSystemWindows(false);
            WindowInsetsController c = getWindow().getInsetsController();
            if (c != null) {
                c.hide(WindowInsets.Type.systemBars());
                c.setSystemBarsBehavior(
                        WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            }
        }
    }
}
