package io.github.tuvalo.bluoscompanion

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import android.os.Bundle
import android.view.KeyEvent
import android.view.WindowManager
import android.view.inputmethod.InputMethodManager
import android.webkit.ConsoleMessage
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject
import java.net.Inet4Address
import java.net.NetworkInterface

/**
 * Thin full-screen WebView host for TV Companion for BluOS on Google TV / Android TV (API 29+).
 *
 * Serves the bundled web app via WebViewAssetLoader over http://localhost/ so:
 *  - LAN HTTP polling to BluOS players (:11000) encounters zero Mixed Content or PNA blocks.
 *  - localStorage and IndexedDB persist on a stable origin across upgrades.
 *  - No embedded HTTP socket or background server is needed.
 */
class MainActivity : ComponentActivity() {

    private lateinit var webView: WebView
    private lateinit var assetLoader: WebViewAssetLoader
    private var imeVisible = false

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        window.decorView.setBackgroundColor(Color.BLACK)
        applyImmersiveFullscreen()

        assetLoader = WebViewAssetLoader.Builder()
            .setDomain("localhost")
            .setHttpAllowed(true)
            .addPathHandler("/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView = WebView(this).apply {
            setBackgroundColor(Color.BLACK)
            isFocusable = true
            isFocusableInTouchMode = true
            overScrollMode = WebView.OVER_SCROLL_NEVER
            isVerticalScrollBarEnabled = false
            isHorizontalScrollBarEnabled = false

            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                mediaPlaybackRequiresUserGesture = false
                mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
                useWideViewPort = true
                loadWithOverviewMode = true
                setSupportZoom(false)
                builtInZoomControls = false
                displayZoomControls = false
                textZoom = 100
                allowFileAccess = false
                allowContentAccess = false
                userAgentString = "$userAgentString BluOSAndroidTV/1.0"
            }

            addJavascriptInterface(AndroidTvBridge(), "AndroidTV")

            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(
                    view: WebView,
                    request: WebResourceRequest
                ): WebResourceResponse? {
                    return assetLoader.shouldInterceptRequest(request.url)
                }

                override fun shouldOverrideUrlLoading(
                    view: WebView,
                    request: WebResourceRequest
                ): Boolean {
                    // Keep app navigation self-contained inside the WebView.
                    return false
                }
            }

            webChromeClient = object : WebChromeClient() {
                override fun onConsoleMessage(consoleMessage: ConsoleMessage?): Boolean {
                    return super.onConsoleMessage(consoleMessage)
                }
            }
        }

        if (BuildConfig.DEBUG) {
            WebView.setWebContentsDebuggingEnabled(true)
        }

        setContentView(webView)
        webView.requestFocus()

        ViewCompat.setOnApplyWindowInsetsListener(window.decorView) { v, insets ->
            val nowVisible = insets.isVisible(WindowInsetsCompat.Type.ime())
            if (imeVisible && !nowVisible) {
                webView.evaluateJavascript(
                    "window.dispatchEvent(new CustomEvent('bluos-ime-hidden'));",
                    null
                )
            }
            imeVisible = nowVisible
            ViewCompat.onApplyWindowInsets(v, insets)
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                dispatchSyntheticKeyToWeb("GoBack", "BrowserBack", 461)
            }
        })

        if (savedInstanceState == null) {
            webView.loadUrl("http://localhost/index.html")
        } else {
            webView.restoreState(savedInstanceState)
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        webView.saveState(outState)
    }

    override fun onResume() {
        super.onResume()
        applyImmersiveFullscreen()
        webView.onResume()
        webView.resumeTimers()
    }

    override fun onPause() {
        webView.onPause()
        super.onPause()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) {
            applyImmersiveFullscreen()
        }
    }

    override fun onDestroy() {
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        webView.removeJavascriptInterface("AndroidTV")
        webView.destroy()
        super.onDestroy()
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (event.action == KeyEvent.ACTION_DOWN) {
            val mapped = when (event.keyCode) {
                KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> Triple("MediaPlayPause", "MediaPlayPause", 10252)
                KeyEvent.KEYCODE_MEDIA_PLAY -> Triple("MediaPlay", "MediaPlay", 415)
                KeyEvent.KEYCODE_MEDIA_PAUSE -> Triple("MediaPause", "MediaPause", 19)
                KeyEvent.KEYCODE_MEDIA_STOP -> Triple("MediaStop", "MediaStop", 413)
                KeyEvent.KEYCODE_MEDIA_NEXT -> Triple("MediaTrackNext", "MediaTrackNext", 10233)
                KeyEvent.KEYCODE_MEDIA_PREVIOUS -> Triple("MediaTrackPrevious", "MediaTrackPrevious", 10232)
                KeyEvent.KEYCODE_MEDIA_FAST_FORWARD -> Triple("MediaFastForward", "MediaFastForward", 417)
                KeyEvent.KEYCODE_MEDIA_REWIND -> Triple("MediaRewind", "MediaRewind", 412)
                else -> null
            }
            if (mapped != null) {
                dispatchSyntheticKeyToWeb(mapped.first, mapped.second, mapped.third)
                return true
            }
        }
        return super.dispatchKeyEvent(event)
    }

    private fun applyImmersiveFullscreen() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.systemBarsBehavior =
            WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        controller.hide(WindowInsetsCompat.Type.systemBars())
    }

    private fun dispatchSyntheticKeyToWeb(key: String, code: String, keyCode: Int) {
        val safeKey = JSONObject.quote(key)
        val safeCode = JSONObject.quote(code)
        val script = """
            (function () {
              try {
                var target = document.activeElement || document;
                var ev = new KeyboardEvent('keydown', {
                  key: $safeKey,
                  code: $safeCode,
                  bubbles: true,
                  cancelable: true
                });
                try {
                  Object.defineProperty(ev, 'keyCode', { value: $keyCode });
                  Object.defineProperty(ev, 'which', { value: $keyCode });
                } catch (_err) {}
                target.dispatchEvent(ev);
              } catch (_err2) {}
            })();
        """.trimIndent()
        webView.evaluateJavascript(script, null)
    }

    private fun findLocalIpv4Address(): String {
        try {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            val activeNetwork = cm?.activeNetwork
            val caps = activeNetwork?.let { cm.getNetworkCapabilities(it) }
            val hasTransport = caps != null && (
                caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) ||
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                )
            if (activeNetwork != null && (hasTransport || caps != null)) {
                val linkProps = cm.getLinkProperties(activeNetwork)
                val addrs = linkProps?.linkAddresses?.mapNotNull { it.address } ?: emptyList()
                pickPreferredIpv4(addrs)?.let { return it }
            }
        } catch (_err: Exception) {
            // Fall through to NetworkInterface enumeration
        }

        return try {
            val allAddrs = mutableListOf<java.net.InetAddress>()
            val ifaces = NetworkInterface.getNetworkInterfaces()
            while (ifaces != null && ifaces.hasMoreElements()) {
                val iface = ifaces.nextElement()
                if (!iface.isUp || iface.isLoopback) continue
                val addrs = iface.inetAddresses
                while (addrs.hasMoreElements()) {
                    allAddrs.add(addrs.nextElement())
                }
            }
            pickPreferredIpv4(allAddrs) ?: ""
        } catch (_err: Exception) {
            ""
        }
    }

    private fun pickPreferredIpv4(addresses: List<java.net.InetAddress>): String? {
        val candidates = addresses.filterIsInstance<Inet4Address>()
            .filter { !it.isLoopbackAddress && !it.isLinkLocalAddress }
            .mapNotNull { it.hostAddress }
        return candidates.firstOrNull { isPrivateLanIpv4(it) } ?: candidates.firstOrNull()
    }

    private fun isPrivateLanIpv4(ip: String): Boolean {
        return ip.startsWith("192.168.") ||
            ip.startsWith("10.") ||
            Regex("""^172\.(1[6-9]|2\d|3[01])\.""").containsMatchIn(ip)
    }

    private inner class AndroidTvBridge {
        @JavascriptInterface
        fun getLocalIp(): String = findLocalIpv4Address()

        @JavascriptInterface
        fun setKeepScreenOn(keepOn: Boolean) {
            runOnUiThread {
                if (keepOn) {
                    window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                } else {
                    window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                }
            }
        }

        @JavascriptInterface
        fun exitApp() {
            runOnUiThread {
                finish()
            }
        }

        @JavascriptInterface
        fun showKeyboard() {
            runOnUiThread {
                webView.requestFocus()
                val imm = getSystemService(InputMethodManager::class.java)
                imm?.showSoftInput(webView, InputMethodManager.SHOW_IMPLICIT)
            }
        }

        @JavascriptInterface
        fun hideKeyboard() {
            runOnUiThread {
                val imm = getSystemService(InputMethodManager::class.java)
                imm?.hideSoftInputFromWindow(webView.windowToken, 0)
            }
        }

        @JavascriptInterface
        fun getPlatformInfo(): String {
            return JSONObject().apply {
                put("sdkInt", Build.VERSION.SDK_INT)
                put("model", Build.MODEL ?: "")
                put("manufacturer", Build.MANUFACTURER ?: "")
            }.toString()
        }
    }
}
