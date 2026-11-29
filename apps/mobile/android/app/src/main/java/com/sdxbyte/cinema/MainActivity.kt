package com.sdxbyte.cinema

import android.os.Bundle
import com.getcapacitor.BridgeActivity

class MainActivity : BridgeActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        registerPlugin(CinemaMedia3Plugin::class.java)
        super.onCreate(savedInstanceState)
    }
}
