package com.sdxbyte.cinema

import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebSettings
import androidx.activity.OnBackPressedCallback
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.getcapacitor.BridgeActivity
import org.json.JSONObject

class MainActivity : BridgeActivity() {

    @Volatile
    private var hasWebBackLayer = false

    private inner class CinemaBackBridge {
        @JavascriptInterface
        fun setHasBackLayer(active: Boolean) {
            hasWebBackLayer = active
        }
    }

    /**
     * Native Android SharedPreferences persistence mirror for user data (My List, Favorites,
     * Watch Progress, and Playback/Language preferences) so library state survives WebView
     * cache resets and in-app APK upgrades reliably.
     */
    private inner class CinemaStateBridge(private val appContext: Context) {
        private val prefs by lazy {
            appContext.getSharedPreferences("cinema_user_state_v1", Context.MODE_PRIVATE)
        }
        private val allowedKeys = setOf(
            "cinema_guest_watchlist_v1",
            "cinema_guest_favorites_v1",
            "cinema_guest_progress_v1",
            "cinema_guest_recommendations_v1",
            "cinema_subtitle_lang_v1",
            "cinema_subtitle_size_v1",
            "cinema_audio_lang_v1",
            "cinema_preferred_quality_v1",
            "cinema_autoplay_next_v1",
            "cinema_smart_downloads_v1",
            "cinema_wifi_only_downloads_v1",
            "cinema_download_quality_v1",
            "cinema_download_audio_mode_v1",
            "cinema_active_profile_v1",
            "cinema_profiles_v1",
            "cinema_server_url",
            "cinema_standalone_scrape_meta_v1"
        )

        @JavascriptInterface
        fun getItem(key: String?): String? {
            if (key == null || !allowedKeys.contains(key)) return null
            return prefs.getString(key, null)
        }

        @JavascriptInterface
        fun setItem(key: String?, value: String?) {
            if (key == null || value == null || !allowedKeys.contains(key)) return
            if (value.length > 512_000) return
            prefs.edit().putString(key, value).apply()
        }

        @JavascriptInterface
        fun removeItem(key: String?) {
            if (key == null || !allowedKeys.contains(key)) return
            prefs.edit().remove(key).apply()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        CinemaUpdater.prepareBootWebBundle(applicationContext)
        registerPlugin(CinemaMedia3Plugin::class.java)
        super.onCreate(savedInstanceState)

        WindowCompat.setDecorFitsSystemWindows(window, true)
        window.statusBarColor = Color.parseColor("#141414")
        window.navigationBarColor = Color.parseColor("#141414")
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.isAppearanceLightStatusBars = false
        controller.isAppearanceLightNavigationBars = false

        CinemaDownloadStore.ensureSilentNotificationChannel(this)

        bridge?.webView?.apply {
            setBackgroundColor(Color.parseColor("#141414"))
            overScrollMode = View.OVER_SCROLL_NEVER
            setLayerType(View.LAYER_TYPE_HARDWARE, null)
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.cacheMode = WebSettings.LOAD_DEFAULT
            settings.mediaPlaybackRequiresUserGesture = false
            addJavascriptInterface(CinemaBackBridge(), "CinemaBackBridge")
            addJavascriptInterface(CinemaStateBridge(applicationContext), "CinemaStateBridge")
        }

        handleInstallerCallbackIntent(intent)
        dispatchIncomingDeepLink(intent)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val webView = bridge?.webView
                if (hasWebBackLayer && webView != null) {
                    webView.post {
                        webView.evaluateJavascript(
                            "window.dispatchEvent(new CustomEvent('cinema:native-back'));",
                            null
                        )
                    }
                } else if (webView != null && webView.canGoBack()) {
                    webView.goBack()
                } else {
                    moveTaskToBack(true)
                }
            }
        })
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleInstallerCallbackIntent(intent)
        dispatchIncomingDeepLink(intent)
    }

    private fun handleInstallerCallbackIntent(incoming: Intent?) {
        if (incoming == null) return
        val (handled, errMsg) = CinemaUpdater.handlePackageInstallerResult(this, incoming)
        if (handled && !errMsg.isNullOrBlank()) {
            val quotedErr = JSONObject.quote(errMsg)
            bridge?.webView?.post {
                bridge?.webView?.evaluateJavascript(
                    "window.dispatchEvent(new CustomEvent('cinema:install-result', { detail: { ok: false, message: $quotedErr } }));",
                    null
                )
            }
        }
    }

    private fun dispatchIncomingDeepLink(incoming: Intent?) {
        val dataUrl = incoming?.dataString?.trim() ?: return
        if (!dataUrl.startsWith("https://") && !dataUrl.startsWith("http://")) return
        val quotedUrl = JSONObject.quote(dataUrl)
        val js = """
            (function(){
              var u = $quotedUrl;
              window.__cinemaPendingDeepLinkUrl = u;
              window.dispatchEvent(new CustomEvent('cinema:deep-link', { detail: { url: u } }));
            })();
        """.trimIndent()
        bridge?.webView?.post {
            bridge?.webView?.evaluateJavascript(js, null)
        }
    }

    override fun onResume() {
        super.onResume()
        CinemaUpdater.retryPendingInstallIfPermitted(this, this)
        bridge?.webView?.post {
            bridge?.webView?.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('cinema:app-resume'));",
                null
            )
        }
    }

    override fun onPause() {
        bridge?.webView?.post {
            bridge?.webView?.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('cinema:app-pause'));",
                null
            )
        }
        super.onPause()
    }
}
