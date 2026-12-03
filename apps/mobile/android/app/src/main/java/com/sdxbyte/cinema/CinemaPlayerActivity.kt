package com.sdxbyte.cinema

import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.media.AudioAttributes
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import androidx.annotation.OptIn
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.media3.common.AudioAttributes as Media3AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.session.MediaSession
import androidx.media3.ui.PlayerView
import org.json.JSONArray

@OptIn(UnstableApi::class)
class CinemaPlayerActivity : AppCompatActivity() {

    private var player: ExoPlayer? = null
    private var mediaSession: MediaSession? = null
    private lateinit var playerView: PlayerView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.BLACK
        window.navigationBarColor = Color.BLACK
        WindowInsetsControllerCompat(window, window.decorView).apply {
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            hide(WindowInsetsCompat.Type.systemBars())
        }

        playerView = PlayerView(this).apply {
            setBackgroundColor(Color.BLACK)
            useController = true
            controllerAutoShow = true
            controllerShowTimeoutMs = 3000
            setShowSubtitleButton(true)
            setShowNextButton(false)
        }
        setContentView(playerView)

        val streamUrl = intent.getStringExtra(EXTRA_STREAM_URL) ?: return finish()
        val format = intent.getStringExtra(EXTRA_FORMAT) ?: "mp4"
        val startMs = (intent.getDoubleExtra(EXTRA_START_SECONDS, 0.0) * 1000.0).toLong()

        val cacheDataSourceFactory = CinemaDownloadStore.getCacheDataSourceFactory(this)
        val exoPlayer = ExoPlayer.Builder(this)
            .setMediaSourceFactory(DefaultMediaSourceFactory(cacheDataSourceFactory))
            .setAudioAttributes(
                Media3AudioAttributes.Builder()
                    .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
                    .setUsage(C.USAGE_MEDIA)
                    .build(),
                true
            )
            .setHandleAudioBecomingNoisy(true)
            .build()

        val mimeType = when (format.lowercase()) {
            "hls" -> MimeTypes.APPLICATION_M3U8
            "dash" -> MimeTypes.APPLICATION_MPD
            "webm" -> MimeTypes.VIDEO_WEBM
            else -> MimeTypes.VIDEO_MP4
        }

        val mediaItemBuilder = MediaItem.Builder()
            .setUri(Uri.parse(streamUrl))
            .setMimeType(mimeType)

        val subsRaw = intent.getStringExtra(EXTRA_SUBTITLES_JSON)
        if (!subsRaw.isNullOrBlank()) {
            try {
                val subsArray = JSONArray(subsRaw)
                val configs = mutableListOf<MediaItem.SubtitleConfiguration>()
                for (i in 0 until subsArray.length()) {
                    val obj = subsArray.optJSONObject(i) ?: continue
                    val subUrl = obj.optString("url")
                    if (subUrl.isBlank()) continue
                    val lang = obj.optString("languageCode", "en")
                    val label = obj.optString("label", lang)
                    val isSrt = subUrl.lowercase().contains(".srt")
                    val subMime = if (isSrt) MimeTypes.APPLICATION_SUBRIP else MimeTypes.TEXT_VTT
                    configs.add(
                        MediaItem.SubtitleConfiguration.Builder(Uri.parse(subUrl))
                            .setMimeType(subMime)
                            .setLanguage(lang)
                            .setLabel(label)
                            .setSelectionFlags(if (i == 0) C.SELECTION_FLAG_DEFAULT else 0)
                            .build()
                    )
                }
                if (configs.isNotEmpty()) {
                    mediaItemBuilder.setSubtitleConfigurations(configs)
                }
            } catch (_: Exception) {
            }
        }

        val mediaItem = mediaItemBuilder.build()

        exoPlayer.setMediaItem(mediaItem)
        if (startMs > 0) exoPlayer.seekTo(startMs)
        exoPlayer.prepare()
        exoPlayer.playWhenReady = true

        player = exoPlayer
        playerView.player = exoPlayer
        mediaSession = MediaSession.Builder(this, exoPlayer).build()
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)
        ) {
            enterPictureInPictureMode()
        }
    }

    override fun onPictureInPictureModeChanged(isInPictureInPictureMode: Boolean, newConfig: Configuration) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        playerView.useController = !isInPictureInPictureMode
    }

    override fun onStop() {
        super.onStop()
        if (!isInPictureInPictureMode) {
            player?.pause()
        }
    }

    override fun finish() {
        val currentSec = (player?.currentPosition ?: 0L) / 1000.0
        val durationSec = (player?.duration ?: 0L) / 1000.0
        val completed = durationSec > 0 && (currentSec / durationSec) >= 0.92
        val result = Intent().apply {
            putExtra(RESULT_POSITION_SECONDS, currentSec)
            putExtra(RESULT_COMPLETED, completed)
        }
        setResult(Activity.RESULT_OK, result)
        super.finish()
    }

    override fun onDestroy() {
        mediaSession?.release()
        mediaSession = null
        player?.release()
        player = null
        super.onDestroy()
    }

    companion object {
        const val EXTRA_STREAM_URL = "streamUrl"
        const val EXTRA_FORMAT = "format"
        const val EXTRA_START_SECONDS = "startSeconds"
        const val EXTRA_SUBTITLES_JSON = "subtitlesJson"
        const val RESULT_POSITION_SECONDS = "lastPositionSeconds"
        const val RESULT_COMPLETED = "completed"
    }
}
