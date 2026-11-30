package io.github.exchangeor;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.webkit.WebViewAssetLoader;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Shows the Exchangeor web UI (packaged from ../static) in a WebView and gives
 * it a native HTTP bridge, so it can fetch Yahoo/Google Finance directly
 * (a browser page can't, because of CORS). See static/live.js.
 */
public class MainActivity extends Activity {

    private static final String START_URL = "https://appassets.androidplatform.net/assets/index.html";
    private static final String USER_AGENT =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                    + "(KHTML, like Gecko) Chrome/124.0 Safari/537.36";
    private static final int TIMEOUT_MS = 10_000;
    private static final int MAX_BYTES = 8 * 1024 * 1024;

    private WebView web;
    private final ExecutorService pool = Executors.newFixedThreadPool(8);
    private final Map<String, String> results = new ConcurrentHashMap<>();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        final WebViewAssetLoader loader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        web = new WebView(this);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);

        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return loader.shouldInterceptRequest(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if ("appassets.androidplatform.net".equals(url.getHost())) {
                    return false;
                }
                // Any other link opens in the phone's browser.
                startActivity(new Intent(Intent.ACTION_VIEW, url));
                return true;
            }
        });

        web.addJavascriptInterface(new Bridge(), "ExchangeorNative");
        setContentView(web);
        web.loadUrl(START_URL);
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) {
            web.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        pool.shutdownNow();
        web.destroy();
        super.onDestroy();
    }

    /** Only the quote providers may be fetched through the bridge. */
    static boolean allowed(URL url) {
        if (!"https".equals(url.getProtocol())) return false;
        String host = url.getHost();
        return host.equals("query1.finance.yahoo.com")
                || host.equals("query2.finance.yahoo.com")
                || host.equals("www.google.com");
    }

    private class Bridge {
        /** Starts a GET; calls window.__exchangeorNativeDone(id) when done. */
        @JavascriptInterface
        public void get(final String id, final String url, final String headersJson) {
            pool.execute(() -> {
                JSONObject out = new JSONObject();
                try {
                    out.put("ok", true).put("body", fetch(url, headersJson));
                } catch (Exception e) {
                    try {
                        out.put("ok", false).put("error", e.getMessage() == null ? e.toString() : e.getMessage());
                    } catch (JSONException ignored) {
                        // put() with a String key and value does not throw in practice
                    }
                }
                results.put(id, out.toString());
                web.post(() -> web.evaluateJavascript(
                        "window.__exchangeorNativeDone(" + JSONObject.quote(id) + ")", null));
            });
        }

        /** Returns (and forgets) the JSON result of a finished get(). */
        @JavascriptInterface
        public String take(String id) {
            String r = results.remove(id);
            return r != null ? r : "{\"ok\":false,\"error\":\"no result\"}";
        }
    }

    private static String fetch(String address, String headersJson) throws Exception {
        URL url = new URL(address);
        if (!allowed(url)) {
            throw new SecurityException("host not allowed: " + url.getHost());
        }
        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
        try {
            conn.setConnectTimeout(TIMEOUT_MS);
            conn.setReadTimeout(TIMEOUT_MS);
            conn.setRequestProperty("User-Agent", USER_AGENT);
            if (headersJson != null && !headersJson.isEmpty()) {
                JSONObject headers = new JSONObject(headersJson);
                for (Iterator<String> it = headers.keys(); it.hasNext(); ) {
                    String key = it.next();
                    conn.setRequestProperty(key, headers.getString(key));
                }
            }
            int code = conn.getResponseCode();
            if (code >= 400) {
                throw new Exception("HTTP " + code);
            }
            try (InputStream in = conn.getInputStream()) {
                ByteArrayOutputStream buf = new ByteArrayOutputStream();
                byte[] chunk = new byte[16384];
                int n;
                while ((n = in.read(chunk)) != -1) {
                    buf.write(chunk, 0, n);
                    if (buf.size() > MAX_BYTES) throw new Exception("response too large");
                }
                return new String(buf.toByteArray(), StandardCharsets.UTF_8);
            }
        } finally {
            conn.disconnect();
        }
    }
}
