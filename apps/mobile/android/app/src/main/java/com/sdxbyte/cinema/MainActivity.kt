package com.sdxbyte.cinema

import android.graphics.Color
import android.os.Bundle
import android.webkit.JavascriptInterface
import androidx.activity.OnBackPressedCallback
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.getcapacitor.BridgeActivity

class MainActivity : BridgeActivity() {

    @Volatile
    private var hasWebBackLayer = false

    private inner class CinemaBackBridge {
        @JavascriptInterface
        fun setHasBackLayer(active: Boolean) {
            hasWebBackLayer = active
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        registerPlugin(CinemaMedia3Plugin::class.java)
        super.onCreate(savedInstanceState)

        WindowCompat.setDecorFitsSystemWindows(window, true)
        window.statusBarColor = Color.parseColor("#141414")
        window.navigationBarColor = Color.parseColor("#141414")
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.isAppearanceLightStatusBars = false
        controller.isAppearanceLightNavigationBars = false

        bridge?.webView?.addJavascriptInterface(CinemaBackBridge(), "CinemaBackBridge")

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
}
