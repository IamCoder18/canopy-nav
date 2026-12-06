package com.canopy.nav;

import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import androidx.activity.OnBackPressedCallback;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;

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
    private boolean webViewPageLoaded = false;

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
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(PackFilesPlugin.class);
        super.onCreate(savedInstanceState);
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
                    if (pendingGeoUrl != null) {
                        dispatchGeoUrl(webView, pendingGeoUrl);
                        pendingGeoUrl = null;
                    }
                }
            });
        }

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
