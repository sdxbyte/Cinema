package com.sdxbyte.cinema

import android.app.Activity
import android.app.PictureInPictureParams
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.TextUtils
import android.util.TypedValue
import android.view.GestureDetector
import android.view.Gravity
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.SeekBar
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.annotation.OptIn
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.media3.common.AudioAttributes as Media3AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.Tracks
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.session.MediaSession
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.CaptionStyleCompat
import androidx.media3.ui.PlayerView
import org.json.JSONArray
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

@OptIn(UnstableApi::class)
class CinemaPlayerActivity : AppCompatActivity() {

    private var player: ExoPlayer? = null
    private var mediaSession: MediaSession? = null
    private lateinit var playerView: PlayerView
    private lateinit var rootLayout: FrameLayout

    private lateinit var hudOverlay: FrameLayout
    private lateinit var lockBar: LinearLayout
    private lateinit var bufferingSpinner: ProgressBar
    private lateinit var osdBadge: TextView
    private lateinit var edgeGaugeWrap: LinearLayout
    private lateinit var edgeGaugePctTv: TextView
    private lateinit var edgeGaugeFill: View
    private lateinit var edgeGaugeLabelTv: TextView
    private lateinit var playPauseBtn: ImageButton
    private lateinit var seekBar: SeekBar
    private lateinit var timeCurrentTv: TextView
    private lateinit var timeRemainingTv: TextView
    private lateinit var subtitleStatusTv: TextView
    private lateinit var speedBtn: TextView
    private lateinit var aspectBtn: TextView
    private lateinit var qualityBtn: TextView
    private lateinit var skipIntroBtn: TextView
    private lateinit var upNextCard: LinearLayout
    private lateinit var upNextCountdownTv: TextView
    private lateinit var modalContainer: FrameLayout

    private val handler = Handler(Looper.getMainLooper())
    private var hudVisible = true
    private var isLocked = false
    private var isFillMode = false
    private var showRemainingTime = true
    private var isScrubbing = false
    private var currentSpeed = 1.0f
    private var skipIntroDismissed = false
    private var selectedEpisodeResultId: String? = null
    private var upNextSeconds = -1
    private var nextEpisodeId = ""
    private var nextEpisodeTitle = ""
    private var contentType = "movie"
    private var currentContentId = ""
    private var currentStreamUrl = ""
    private var currentFormat = "mp4"
    private var currentCacheKey = ""
    private var fallbackStreamUrl = ""
    private var fallbackFormat = "mp4"
    private var fallbackQualityLabel = "HD"
    private var triedMkvFallback = false
    private var remuxBaseOffsetMs = 0L
    private var currentQualityLabel = "HD"
    private var primaryAudioLanguage = "en"
    private var audioTracksJson = "[]"
    private var availableStreamsJson = "[]"
    private var subsRawJson = "[]"
    private var preferredSubLang = "en"
    private var preferredSubSize = "medium"
    private var preferredSubStyle = "classic"
    private var subtitleOffsetMs = 0L
    private val cachedSubTextByUrl = mutableMapOf<String, String>()
    private var manualSubChoiceMade = false
    private var reappliedInitialSubPref = false
    private var selectedMaxHeight = -1
    private var episodesJson = "[]"
    private var selectedSeasonFilter = -1
    private var brightnessLevel = 0.7f
    private var doubleTapAccumSide = 0
    private var doubleTapAccumSeconds = 0

    private fun isRemuxStreamUrl(url: String): Boolean = url.contains("/api/media/remux")

    private fun stripRemuxStartParam(url: String): String {
        return url
            .replace(Regex("""([?&])start=[^&]*"""), "$1")
            .replace(Regex("""[?&]+$"""), "")
            .replace("?&", "?")
    }

    private fun parseRemuxStartMs(url: String): Long {
        val m = Regex("""[?&]start=(\d+(?:\.\d+)?)""").find(url) ?: return 0L
        val sec = m.groupValues.getOrNull(1)?.toDoubleOrNull() ?: 0.0
        return max(0L, (sec * 1000.0).toLong())
    }

    private fun withRemuxStartSeconds(url: String, startMs: Long): String {
        val clampedSec = max(0L, startMs / 1000L)
        val clean = stripRemuxStartParam(url)
        if (clampedSec <= 0L) return clean
        val sep = if (clean.contains("?")) "&" else "?"
        return "$clean${sep}start=$clampedSec"
    }

    private val hideOsdRunnable = Runnable {
        osdBadge.visibility = View.GONE
    }

    private val hideEdgeGaugeRunnable = Runnable {
        edgeGaugeWrap.visibility = View.GONE
    }

    private val resetDoubleTapRunnable = Runnable {
        doubleTapAccumSide = 0
        doubleTapAccumSeconds = 0
    }

    private val hideHudRunnable = Runnable {
        if (player?.isPlaying == true && modalContainer.visibility != View.VISIBLE && !isScrubbing) {
            setHudVisibility(false)
        }
    }

    private val tickRunnable = object : Runnable {
        override fun run() {
            updateProgressUi()
            handler.postDelayed(this, 500)
        }
    }

    private val upNextRunnable = object : Runnable {
        override fun run() {
            if (upNextSeconds > 0 && nextEpisodeId.isNotBlank()) {
                upNextCountdownTv.text = "Next Episode in ${upNextSeconds}s"
                upNextSeconds -= 1
                handler.postDelayed(this, 1000)
            } else if (upNextSeconds == 0 && nextEpisodeId.isNotBlank()) {
                selectedEpisodeResultId = nextEpisodeId
                finish()
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.BLACK
        window.navigationBarColor = Color.BLACK
        WindowInsetsControllerCompat(window, window.decorView).apply {
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            hide(WindowInsetsCompat.Type.systemBars())
        }

        currentStreamUrl = intent.getStringExtra(EXTRA_STREAM_URL) ?: return finish()
        currentFormat = intent.getStringExtra(EXTRA_FORMAT) ?: "mp4"
        currentCacheKey = intent.getStringExtra(EXTRA_CACHE_KEY) ?: ""
        fallbackStreamUrl = currentStreamUrl
        fallbackFormat = currentFormat
        val title = intent.getStringExtra(EXTRA_TITLE) ?: "CINEMA"
        val subtitleText = intent.getStringExtra(EXTRA_SUBTITLE_TEXT) ?: ""
        currentQualityLabel = intent.getStringExtra(EXTRA_QUALITY_LABEL) ?: "HD"
        fallbackQualityLabel = currentQualityLabel
        val startMs = (intent.getDoubleExtra(EXTRA_START_SECONDS, 0.0) * 1000.0).toLong()
        contentType = intent.getStringExtra(EXTRA_CONTENT_TYPE) ?: "movie"
        currentContentId = intent.getStringExtra(EXTRA_CONTENT_ID) ?: ""
        val rawAudioLang = intent.getStringExtra(EXTRA_AUDIO_LANGUAGE) ?: "en"
        primaryAudioLanguage = if (isEnglishOrHindi(rawAudioLang)) normalizeLangCode(rawAudioLang) else "en"
        audioTracksJson = intent.getStringExtra(EXTRA_AUDIO_TRACKS_JSON) ?: "[]"
        availableStreamsJson = intent.getStringExtra(EXTRA_AVAILABLE_STREAMS_JSON) ?: "[]"
        subsRawJson = intent.getStringExtra(EXTRA_SUBTITLES_JSON) ?: "[]"
        if ((subsRawJson.isBlank() || subsRawJson == "[]") && currentCacheKey.isNotBlank()) {
            val localSubs = CinemaDownloadStore.readOfflineSubtitles(this, currentCacheKey)
            if (localSubs.length() > 0) {
                subsRawJson = localSubs.toString()
            }
        }
        val rawSubPref = intent.getStringExtra(EXTRA_PREFERRED_SUB_LANG) ?: "en"
        preferredSubLang = if (rawSubPref.equals("off", ignoreCase = true)) {
            "off"
        } else if (isEnglishOrHindi(rawSubPref)) {
            normalizeLangCode(rawSubPref)
        } else {
            "en"
        }
        preferredSubSize = intent.getStringExtra(EXTRA_PREFERRED_SUB_SIZE) ?: "medium"
        selectedMaxHeight = parseQualityPreferenceHeight(intent.getStringExtra(EXTRA_PREFERRED_QUALITY))
        nextEpisodeId = intent.getStringExtra(EXTRA_NEXT_EPISODE_ID) ?: ""
        nextEpisodeTitle = intent.getStringExtra(EXTRA_NEXT_EPISODE_TITLE) ?: ""
        episodesJson = intent.getStringExtra(EXTRA_EPISODES_JSON) ?: "[]"

        // Switch to direct MKV in Media3 ExoPlayer only when MKV supplies multi-audio or preferred language not already on the initial MP4
        if (currentCacheKey.isBlank() &&
            !currentFormat.equals("mkv", ignoreCase = true) &&
            !isRemuxStreamUrl(currentStreamUrl) &&
            availableStreamsJson.isNotBlank()
        ) {
            try {
                val streams = JSONArray(availableStreamsJson)
                var currentMatchesPreferred = false
                for (i in 0 until streams.length()) {
                    val obj = streams.optJSONObject(i) ?: continue
                    val url = obj.optString("streamUrl", "")
                    val fmt = obj.optString("format", "")
                    if (!fmt.equals("mkv", ignoreCase = true) && stripRemuxStartParam(url) == stripRemuxStartParam(currentStreamUrl)) {
                        val langs = obj.optJSONArray("audioTracks")
                        if (langs != null) {
                            for (j in 0 until langs.length()) {
                                if (normalizeLangCode(langs.optString(j)) == primaryAudioLanguage) {
                                    currentMatchesPreferred = true
                                    break
                                }
                            }
                        }
                    }
                }
                for (i in 0 until streams.length()) {
                    val obj = streams.optJSONObject(i) ?: continue
                    val fmt = obj.optString("format", "")
                    val url = obj.optString("streamUrl", "")
                    if (fmt.equals("mkv", ignoreCase = true) && url.isNotBlank() && !isRemuxStreamUrl(url)) {
                        val langs = obj.optJSONArray("audioTracks")
                        val langCount = langs?.length() ?: 0
                        var mkvHasPref = false
                        if (langs != null) {
                            for (j in 0 until langs.length()) {
                                if (normalizeLangCode(langs.optString(j)) == primaryAudioLanguage) {
                                    mkvHasPref = true
                                    break
                                }
                            }
                        }
                        if (langCount > 1 || (!currentMatchesPreferred && mkvHasPref)) {
                            currentStreamUrl = url
                            currentFormat = "mkv"
                            val qLabel = obj.optString("qualityLabel", "")
                            if (qLabel.isNotBlank()) currentQualityLabel = qLabel
                            break
                        }
                    }
                }
            } catch (_: Exception) {
            }
        }

        if (isRemuxStreamUrl(currentStreamUrl) && startMs > 15_000L) {
            currentStreamUrl = withRemuxStartSeconds(currentStreamUrl, startMs)
        }
        remuxBaseOffsetMs = if (isRemuxStreamUrl(currentStreamUrl)) parseRemuxStartMs(currentStreamUrl) else 0L

        buildNetflixPlayerUi(title, subtitleText, currentQualityLabel)

        val cacheDataSourceFactory = CinemaDownloadStore.getCacheDataSourceFactory(this)
        val loadControl = DefaultLoadControl.Builder()
            .setBufferDurationsMs(15_000, 50_000, 900, 1_800)
            .setPrioritizeTimeOverSizeThresholds(true)
            .build()
        val exoPlayer = ExoPlayer.Builder(this)
            .setLoadControl(loadControl)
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

        applyAudioAndSubtitlePreferences(exoPlayer)

        exoPlayer.addListener(object : Player.Listener {
            override fun onPlaybackStateChanged(playbackState: Int) {
                bufferingSpinner.visibility =
                    if (playbackState == Player.STATE_BUFFERING) View.VISIBLE else View.GONE
                if (playbackState == Player.STATE_ENDED && nextEpisodeId.isNotBlank()) {
                    startUpNextCountdown()
                }
                updatePlayPauseIcon()
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) {
                updatePlayPauseIcon()
                if (isPlaying) {
                    scheduleHudAutoHide()
                } else {
                    setHudVisibility(true)
                }
            }

            override fun onTracksChanged(tracks: Tracks) {
                // Enforce spoken English / Hindi audio tracks on multi-audio MKV/MP4 containers
                val audioGroups = tracks.groups.filter { it.type == C.TRACK_TYPE_AUDIO }
                val selectedAudioFormat = audioGroups
                    .firstOrNull { it.isSelected }
                    ?.let { g -> (0 until g.length).firstOrNull { g.isTrackSelected(it) }?.let { g.getTrackFormat(it) } }
                val selectedAudioCode = normalizeLangCodeOrBlank(
                    selectedAudioFormat?.language?.takeIf { it.isNotBlank() } ?: selectedAudioFormat?.label
                )
                val selectedAudioIsForeign = selectedAudioCode.isNotBlank() && !isEnglishOrHindi(selectedAudioCode)

                var fallbackAudioGroup: Tracks.Group? = null
                var fallbackAudioTrackIdx = -1
                var preferredAudioGroup: Tracks.Group? = null
                var preferredAudioTrackIdx = -1
                for (group in audioGroups) {
                    for (idx in 0 until group.length) {
                        if (!group.isTrackSupported(idx)) continue
                        val fmt = group.getTrackFormat(idx)
                        val trackCode = normalizeLangCodeOrBlank(
                            fmt.language?.takeIf { it.isNotBlank() } ?: fmt.label
                        )
                        if (isEnglishOrHindi(trackCode)) {
                            if (fallbackAudioGroup == null) {
                                fallbackAudioGroup = group
                                fallbackAudioTrackIdx = idx
                            }
                            if (trackCode == primaryAudioLanguage && preferredAudioGroup == null) {
                                preferredAudioGroup = group
                                preferredAudioTrackIdx = idx
                            }
                        }
                    }
                }
                val targetAudioGroup = preferredAudioGroup ?: fallbackAudioGroup
                val targetAudioIdx = if (preferredAudioGroup != null) preferredAudioTrackIdx else fallbackAudioTrackIdx
                if (selectedAudioIsForeign && targetAudioGroup != null && targetAudioIdx >= 0) {
                    val chosenFmt = targetAudioGroup.getTrackFormat(targetAudioIdx)
                    val chosenCode = normalizeLangCodeOrBlank(
                        chosenFmt.language?.takeIf { it.isNotBlank() } ?: chosenFmt.label
                    )
                    if (isEnglishOrHindi(chosenCode)) {
                        primaryAudioLanguage = chosenCode
                    }
                    val audioCodes = if (primaryAudioLanguage == "hi") {
                        arrayOf("hi", "hin", "en", "eng")
                    } else {
                        arrayOf("en", "eng", "hi", "hin")
                    }
                    exoPlayer.trackSelectionParameters = exoPlayer.trackSelectionParameters
                        .buildUpon()
                        .clearOverridesOfType(C.TRACK_TYPE_AUDIO)
                        .setPreferredAudioLanguages(*audioCodes)
                        .setOverrideForType(TrackSelectionOverride(targetAudioGroup.mediaTrackGroup, targetAudioIdx))
                        .build()
                }

                // Restrict subtitle tracks to English / Hindi or Off
                val textGroups = tracks.groups.filter { it.type == C.TRACK_TYPE_TEXT }
                val textDisabled = exoPlayer.trackSelectionParameters.disabledTrackTypes.contains(C.TRACK_TYPE_TEXT)
                val selectedSubFormat = if (!textDisabled) {
                    textGroups
                        .firstOrNull { it.isSelected }
                        ?.let { g -> (0 until g.length).firstOrNull { g.isTrackSelected(it) }?.let { g.getTrackFormat(it) } }
                } else null
                val selectedSubCode = normalizeLangCodeOrBlank(
                    selectedSubFormat?.language?.takeIf { it.isNotBlank() } ?: selectedSubFormat?.label
                )
                if (!textDisabled && selectedSubCode.isNotBlank() && !isEnglishOrHindi(selectedSubCode)) {
                    var enHiSubGroup: Tracks.Group? = null
                    var enHiSubIdx = -1
                    for (group in textGroups) {
                        for (idx in 0 until group.length) {
                            val fmt = group.getTrackFormat(idx)
                            val code = normalizeLangCodeOrBlank(
                                fmt.language?.takeIf { it.isNotBlank() } ?: fmt.label
                            )
                            if (isEnglishOrHindi(code)) {
                                if (enHiSubGroup == null || code == preferredSubLang) {
                                    enHiSubGroup = group
                                    enHiSubIdx = idx
                                }
                            }
                        }
                    }
                    if (enHiSubGroup != null && enHiSubIdx >= 0) {
                        exoPlayer.trackSelectionParameters = exoPlayer.trackSelectionParameters
                            .buildUpon()
                            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false)
                            .clearOverridesOfType(C.TRACK_TYPE_TEXT)
                            .setPreferredTextLanguages("en", "eng", "hi", "hin")
                            .setOverrideForType(TrackSelectionOverride(enHiSubGroup.mediaTrackGroup, enHiSubIdx))
                            .build()
                    } else {
                        exoPlayer.trackSelectionParameters = exoPlayer.trackSelectionParameters
                            .buildUpon()
                            .clearOverridesOfType(C.TRACK_TYPE_TEXT)
                            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
                            .build()
                    }
                } else if (!manualSubChoiceMade && !reappliedInitialSubPref && preferredSubLang != "off") {
                    val hasSelectedText = textGroups.any { it.isSelected }
                    if (textGroups.isNotEmpty() && !hasSelectedText) {
                        reappliedInitialSubPref = true
                        applyAudioAndSubtitlePreferences(exoPlayer)
                    }
                }
                updateSubtitleStatusLabel(tracks)
            }

            override fun onPlayerError(error: PlaybackException) {
                if (!triedMkvFallback &&
                    (currentFormat.equals("mkv", ignoreCase = true) || isRemuxStreamUrl(currentStreamUrl)) &&
                    fallbackStreamUrl.isNotBlank() &&
                    stripRemuxStartParam(fallbackStreamUrl) != stripRemuxStartParam(currentStreamUrl)
                ) {
                    triedMkvFallback = true
                    val resumePos = remuxBaseOffsetMs + max(0L, exoPlayer.currentPosition)
                    currentQualityLabel = fallbackQualityLabel
                    qualityBtn.text = fallbackQualityLabel
                    showOsd("Switching to compatible stream...")
                    loadStreamMediaItem(fallbackStreamUrl, fallbackFormat, resumePos)
                } else {
                    bufferingSpinner.visibility = View.GONE
                    setHudVisibility(true)
                    showOsd("Stream unavailable (${error.errorCodeName})")
                }
            }
        })

        player = exoPlayer
        playerView.player = exoPlayer
        applyCaptionStyle()
        mediaSession = MediaSession.Builder(this, exoPlayer).build()

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                when {
                    modalContainer.visibility == View.VISIBLE -> closeModal()
                    isLocked -> {
                        lockBar.visibility = View.VISIBLE
                        showOsd("Tap Unlock Controls to exit")
                    }
                    else -> finish()
                }
            }
        })

        loadStreamMediaItem(currentStreamUrl, currentFormat, if (isRemuxStreamUrl(currentStreamUrl)) 0L else startMs)

        handler.post(tickRunnable)
        scheduleHudAutoHide()
    }

    private fun buildMediaItem(streamUrl: String, format: String): MediaItem {
        val mimeType = when (format.lowercase()) {
            "hls" -> MimeTypes.APPLICATION_M3U8
            "dash" -> MimeTypes.APPLICATION_MPD
            "webm" -> MimeTypes.VIDEO_WEBM
            "mkv" -> MimeTypes.VIDEO_MATROSKA
            else -> MimeTypes.VIDEO_MP4
        }
        val builder = MediaItem.Builder()
            .setUri(Uri.parse(streamUrl))
            .setMimeType(mimeType)
        if (currentCacheKey.isNotBlank() && !streamUrl.startsWith("file://")) {
            builder.setCustomCacheKey(currentCacheKey)
        }

        if (subsRawJson.isNotBlank()) {
            try {
                val subsArray = JSONArray(subsRawJson)
                val availLangs = mutableListOf<String>()
                for (i in 0 until subsArray.length()) {
                    val obj = subsArray.optJSONObject(i) ?: continue
                    val rawSubCode = obj.optString("languageCode", "en")
                    if (!isEnglishOrHindi(rawSubCode)) continue
                    val lang = normalizeLangCode(rawSubCode)
                    availLangs.add(lang)
                }
                val normPrefSub = normalizeLangCode(preferredSubLang)
                val targetDefaultLang = when {
                    preferredSubLang == "off" -> ""
                    availLangs.any { it == normPrefSub } -> normPrefSub
                    availLangs.any { it == "en" } -> "en"
                    availLangs.any { it == "hi" } -> "hi"
                    else -> availLangs.firstOrNull().orEmpty()
                }
                val configs = mutableListOf<MediaItem.SubtitleConfiguration>()
                for (i in 0 until subsArray.length()) {
                    val obj = subsArray.optJSONObject(i) ?: continue
                    val subUrl = obj.optString("url")
                    if (subUrl.isBlank()) continue
                    val lang = obj.optString("languageCode", "en")
                    if (!isEnglishOrHindi(lang)) continue
                    val normSubCode = normalizeLangCode(lang)
                    val label = obj.optString("label", languageDisplayName(lang))
                    val subPath = (Uri.parse(subUrl).path ?: subUrl).lowercase(Locale.US)
                    val isProxiedVtt = subPath.contains("/api/subtitles/") || subPath.endsWith(".vtt")
                    val isSrt = !isProxiedVtt && subPath.endsWith(".srt")
                    val subMime = if (isSrt) MimeTypes.APPLICATION_SUBRIP else MimeTypes.TEXT_VTT
                    val resolvedSubUri = resolveSubtitleUriWithOffset(subUrl, i, isSrt)
                    val subMatches = targetDefaultLang.isNotBlank() && normSubCode == targetDefaultLang
                    configs.add(
                        MediaItem.SubtitleConfiguration.Builder(resolvedSubUri)
                            .setMimeType(subMime)
                            .setLanguage(normSubCode)
                            .setLabel(label)
                            .setSelectionFlags(if (subMatches) C.SELECTION_FLAG_DEFAULT else 0)
                            .build()
                    )
                }
                if (configs.isNotEmpty()) {
                    builder.setSubtitleConfigurations(configs)
                }
            } catch (_: Exception) {
            }
        }
        return builder.build()
    }

    private fun shiftSubtitleTimestamps(rawText: String, offsetMs: Long): String {
        if (offsetMs == 0L) return rawText
        val tsRegex = Regex("""(?:(\d{1,2}):)?(\d{2}):(\d{2})([.,])(\d{3})""")
        return tsRegex.replace(rawText) { m ->
            val h = m.groupValues[1].toLongOrNull() ?: 0L
            val minVal = m.groupValues[2].toLongOrNull() ?: 0L
            val secVal = m.groupValues[3].toLongOrNull() ?: 0L
            val sep = m.groupValues[4].ifEmpty { "." }
            val msVal = m.groupValues[5].toLongOrNull() ?: 0L
            val totalMs = ((h * 3600L) + (minVal * 60L) + secVal) * 1000L + msVal
            val shifted = max(0L, totalMs + offsetMs)
            val nh = shifted / 3_600_000L
            val nm = (shifted % 3_600_000L) / 60_000L
            val ns = (shifted % 60_000L) / 1_000L
            val nms = shifted % 1_000L
            String.format(Locale.US, "%02d:%02d:%02d%s%03d", nh, nm, ns, sep, nms)
        }
    }

    private fun resolveSubtitleUriWithOffset(subUrl: String, index: Int, isSrt: Boolean): Uri {
        if (subtitleOffsetMs == 0L) return Uri.parse(subUrl)
        val rawText = try {
            when {
                cachedSubTextByUrl.containsKey(subUrl) -> cachedSubTextByUrl[subUrl]
                subUrl.startsWith("file://") -> {
                    val p = Uri.parse(subUrl).path
                    if (!p.isNullOrBlank() && File(p).exists()) File(p).readText(Charsets.UTF_8) else null
                }
                else -> null
            }
        } catch (_: Exception) {
            null
        } ?: return Uri.parse(subUrl)

        return try {
            val ext = if (isSrt) "srt" else "vtt"
            val outDir = File(cacheDir, "cinema_sub_sync").apply { mkdirs() }
            val outFile = File(outDir, "sub_${index}_${subtitleOffsetMs}.$ext")
            outFile.writeText(shiftSubtitleTimestamps(rawText, subtitleOffsetMs), Charsets.UTF_8)
            Uri.fromFile(outFile)
        } catch (_: Exception) {
            Uri.parse(subUrl)
        }
    }

    private fun applySubtitleSyncOffset(newOffsetMs: Long, reopenModal: Boolean = true) {
        val clamped = newOffsetMs.coerceIn(-10_000L, 10_000L)
        val exo = player ?: return
        val absPosMs = remuxBaseOffsetMs + max(0L, exo.currentPosition)
        val missingUrls = mutableListOf<String>()
        try {
            val arr = JSONArray(subsRawJson)
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val u = obj.optString("url")
                if (u.isNotBlank() && !u.startsWith("file://") && !cachedSubTextByUrl.containsKey(u)) {
                    missingUrls.add(u)
                }
            }
        } catch (_: Exception) {
        }

        val finishApply = {
            subtitleOffsetMs = clamped
            val secLabel = if (clamped > 0L) "+${clamped / 1000.0}s" else "${clamped / 1000.0}s"
            loadStreamMediaItem(currentStreamUrl, currentFormat, absPosMs)
            showOsd("Subtitle Sync: $secLabel")
            if (reopenModal) openAudioSubtitlesModal()
        }

        if (missingUrls.isEmpty() || clamped == 0L) {
            finishApply()
            return
        }

        showOsd("Adjusting subtitle timing...")
        Thread {
            for (u in missingUrls) {
                try {
                    val conn = (URL(u).openConnection() as HttpURLConnection).apply {
                        connectTimeout = 5000
                        readTimeout = 5000
                    }
                    if (conn.responseCode in 200..299) {
                        val txt = conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
                        if (txt.isNotBlank()) cachedSubTextByUrl[u] = txt
                    }
                    conn.disconnect()
                } catch (_: Exception) {
                }
            }
            runOnUiThread {
                if (!isFinishing && !isDestroyed) finishApply()
            }
        }.start()
    }

    private fun loadStreamMediaItem(streamUrl: String, format: String, positionMs: Long) {
        val exo = player ?: return
        val resolvedUrl: String
        val seekTargetMs: Long
        if (isRemuxStreamUrl(streamUrl)) {
            resolvedUrl = withRemuxStartSeconds(streamUrl, positionMs)
            remuxBaseOffsetMs = parseRemuxStartMs(resolvedUrl)
            seekTargetMs = 0L
        } else {
            resolvedUrl = streamUrl
            remuxBaseOffsetMs = 0L
            seekTargetMs = max(0L, positionMs)
        }
        reappliedInitialSubPref = false
        currentStreamUrl = resolvedUrl
        currentFormat = format
        exo.setMediaItem(buildMediaItem(resolvedUrl, format))
        if (seekTargetMs > 0) exo.seekTo(seekTargetMs)
        exo.prepare()
        exo.playWhenReady = true
    }

    private fun dp(v: Int): Int = TypedValue.applyDimension(
        TypedValue.COMPLEX_UNIT_DIP,
        v.toFloat(),
        resources.displayMetrics
    ).toInt()

    private fun buildNetflixPlayerUi(title: String, subtitleText: String, qualityLabel: String) {
        rootLayout = FrameLayout(this).apply {
            setBackgroundColor(Color.BLACK)
        }

        playerView = PlayerView(this).apply {
            setBackgroundColor(Color.BLACK)
            useController = false
            resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FIT
        }
        rootLayout.addView(
            playerView,
            FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
        )

        // Buffering Crimson Spinner
        bufferingSpinner = ProgressBar(this).apply {
            indeterminateTintList = ColorStateList.valueOf(Color.parseColor("#E50914"))
            visibility = View.VISIBLE
        }
        rootLayout.addView(
            bufferingSpinner,
            FrameLayout.LayoutParams(dp(52), dp(52), Gravity.CENTER)
        )

        // Center OSD Toast
        osdBadge = TextView(this).apply {
            setTextColor(Color.WHITE)
            textSize = 14f
            typeface = Typeface.DEFAULT_BOLD
            setPadding(dp(18), dp(10), dp(18), dp(10))
            background = GradientDrawable().apply {
                setColor(Color.argb(215, 20, 20, 20))
                cornerRadius = dp(20).toFloat()
                setStroke(dp(1), Color.argb(60, 255, 255, 255))
            }
            visibility = View.GONE
        }
        rootLayout.addView(
            osdBadge,
            FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.TOP or Gravity.CENTER_HORIZONTAL).apply {
                topMargin = dp(64)
            }
        )

        // Vertical Edge Brightness / Volume Gauge (Netflix Mobile Signature)
        edgeGaugeWrap = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(dp(10), dp(12), dp(10), dp(12))
            background = GradientDrawable().apply {
                setColor(Color.argb(205, 18, 18, 18))
                cornerRadius = dp(18).toFloat()
                setStroke(dp(1), Color.argb(55, 255, 255, 255))
            }
            visibility = View.GONE
        }
        edgeGaugePctTv = TextView(this).apply {
            setTextColor(Color.WHITE)
            textSize = 11f
            typeface = Typeface.DEFAULT_BOLD
        }
        val barContainer = FrameLayout(this).apply {
            background = pillDrawable(Color.argb(70, 255, 255, 255), dp(3))
        }
        edgeGaugeFill = View(this).apply {
            background = pillDrawable(Color.parseColor("#E50914"), dp(3))
        }
        barContainer.addView(
            edgeGaugeFill,
            FrameLayout.LayoutParams(dp(6), dp(55), Gravity.BOTTOM)
        )
        edgeGaugeLabelTv = TextView(this).apply {
            setTextColor(Color.parseColor("#B3B3B3"))
            textSize = 10f
            setPadding(0, dp(6), 0, 0)
        }
        edgeGaugeWrap.addView(edgeGaugePctTv)
        edgeGaugeWrap.addView(barContainer, LinearLayout.LayoutParams(dp(6), dp(110)).apply {
            topMargin = dp(6)
        })
        edgeGaugeWrap.addView(edgeGaugeLabelTv)
        rootLayout.addView(
            edgeGaugeWrap,
            FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.START or Gravity.CENTER_VERTICAL).apply {
                marginStart = dp(24)
                marginEnd = dp(24)
            }
        )

        // HUD Overlay
        hudOverlay = FrameLayout(this)

        // Top Bar
        val topBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(20), dp(18), dp(20), dp(18))
            background = GradientDrawable(
                GradientDrawable.Orientation.TOP_BOTTOM,
                intArrayOf(Color.argb(225, 0, 0, 0), Color.TRANSPARENT)
            )
        }

        val backBtn = ImageButton(this).apply {
            setImageResource(android.R.drawable.ic_media_previous)
            setColorFilter(Color.WHITE)
            background = pillDrawable(Color.argb(120, 0, 0, 0), dp(22))
            contentDescription = "Back"
            setOnClickListener { finish() }
        }
        topBar.addView(backBtn, LinearLayout.LayoutParams(dp(44), dp(44)))

        val titleCol = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(14), 0, dp(12), 0)
        }
        val titleTv = TextView(this).apply {
            text = if (subtitleText.isNotBlank()) "$title — $subtitleText" else title
            setTextColor(Color.WHITE)
            textSize = 16f
            typeface = Typeface.DEFAULT_BOLD
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        }
        subtitleStatusTv = TextView(this).apply {
            text = "$qualityLabel · ${languageDisplayName(primaryAudioLanguage)} [Original]"
            setTextColor(Color.parseColor("#B3B3B3"))
            textSize = 12f
            maxLines = 1
        }
        titleCol.addView(titleTv)
        titleCol.addView(subtitleStatusTv)
        topBar.addView(titleCol, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))

        qualityBtn = actionChip(formatQualityButtonBadge()) {
            openQualityModal()
        }
        topBar.addView(qualityBtn, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, dp(38)).apply {
            marginEnd = dp(6)
        })

        aspectBtn = actionChip("Fit") {
            toggleAspectMode()
        }
        topBar.addView(aspectBtn, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, dp(38)).apply {
            marginEnd = dp(6)
        })

        val castBtn = actionChip("Cast / App") {
            openInExternalPlayerOrCast()
        }
        topBar.addView(castBtn, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, dp(38)).apply {
            marginEnd = dp(6)
        })

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)
        ) {
            val pipBtn = actionChip("PiP") {
                enterPictureInPictureMode(PictureInPictureParams.Builder().build())
            }
            topBar.addView(pipBtn, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, dp(38)))
        }

        hudOverlay.addView(
            topBar,
            FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.TOP)
        )

        // Center Netflix Transport Triad (-10s | Play/Pause | +10s)
        val centerTriad = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
        }
        val rewBtn = actionChip("-10s") {
            seekRelative(-10_000L)
            showOsd("-10s")
        }
        playPauseBtn = ImageButton(this).apply {
            setImageResource(android.R.drawable.ic_media_pause)
            setColorFilter(Color.WHITE)
            scaleType = ImageView.ScaleType.CENTER_INSIDE
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.argb(150, 0, 0, 0))
                setStroke(dp(2), Color.argb(180, 255, 255, 255))
            }
            setOnClickListener {
                player?.let { p ->
                    if (p.isPlaying) p.pause() else p.play()
                }
            }
        }
        val fwdBtn = actionChip("+10s") {
            seekRelative(10_000L)
            showOsd("+10s")
        }

        centerTriad.addView(rewBtn, LinearLayout.LayoutParams(dp(64), dp(44)).apply { marginEnd = dp(28) })
        centerTriad.addView(playPauseBtn, LinearLayout.LayoutParams(dp(68), dp(68)))
        centerTriad.addView(fwdBtn, LinearLayout.LayoutParams(dp(64), dp(44)).apply { marginStart = dp(28) })

        hudOverlay.addView(
            centerTriad,
            FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.CENTER)
        )

        // Bottom Controls Bar
        val bottomWrap = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(14), dp(20), dp(18))
            background = GradientDrawable(
                GradientDrawable.Orientation.BOTTOM_TOP,
                intArrayOf(Color.argb(235, 0, 0, 0), Color.TRANSPARENT)
            )
        }

        val scrubRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        timeCurrentTv = TextView(this).apply {
            text = "0:00"
            setTextColor(Color.WHITE)
            textSize = 12f
            typeface = Typeface.MONOSPACE
        }
        seekBar = SeekBar(this).apply {
            max = 1000
            progressTintList = ColorStateList.valueOf(Color.parseColor("#E50914"))
            thumbTintList = ColorStateList.valueOf(Color.parseColor("#E50914"))
            progressBackgroundTintList = ColorStateList.valueOf(Color.argb(90, 255, 255, 255))
            setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                override fun onProgressChanged(sb: SeekBar?, progress: Int, fromUser: Boolean) {
                    if (fromUser) {
                        val rawDur = max(0L, player?.duration ?: 0L)
                        val dur = if (rawDur > 0L) remuxBaseOffsetMs + rawDur else 0L
                        if (dur > 0) {
                            val pos = (dur * progress) / 1000L
                            timeCurrentTv.text = formatClock(pos)
                        }
                    }
                }

                override fun onStartTrackingTouch(sb: SeekBar?) {
                    isScrubbing = true
                    handler.removeCallbacks(hideHudRunnable)
                }

                override fun onStopTrackingTouch(sb: SeekBar?) {
                    isScrubbing = false
                    val exo = player
                    val rawDur = max(0L, exo?.duration ?: 0L)
                    val dur = if (rawDur > 0L) remuxBaseOffsetMs + rawDur else 0L
                    if (exo != null && dur > 0 && sb != null) {
                        val targetAbsMs = (dur * sb.progress) / 1000L
                        if (isRemuxStreamUrl(currentStreamUrl)) {
                            val bufAbsMs = remuxBaseOffsetMs + max(0L, exo.bufferedPosition)
                            if (targetAbsMs in remuxBaseOffsetMs..bufAbsMs) {
                                exo.seekTo(targetAbsMs - remuxBaseOffsetMs)
                            } else {
                                loadStreamMediaItem(currentStreamUrl, currentFormat, targetAbsMs)
                            }
                        } else {
                            exo.seekTo(targetAbsMs)
                        }
                    }
                    scheduleHudAutoHide()
                }
            })
        }
        timeRemainingTv = TextView(this).apply {
            text = "-0:00"
            setTextColor(Color.WHITE)
            textSize = 12f
            typeface = Typeface.MONOSPACE
            setOnClickListener {
                showRemainingTime = !showRemainingTime
                updateProgressUi()
            }
        }
        scrubRow.addView(timeCurrentTv)
        scrubRow.addView(seekBar, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
            marginStart = dp(10)
            marginEnd = dp(10)
        })
        scrubRow.addView(timeRemainingTv)
        bottomWrap.addView(scrubRow)

        // Exact Netflix Mobile Action Bar: Speed · Lock · Episodes · Audio & Subtitles · Next Ep
        val actionsRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_HORIZONTAL or Gravity.CENTER_VERTICAL
            setPadding(0, dp(10), 0, 0)
        }

        speedBtn = actionChip("Speed 1x") { openSpeedModal() }
        val lockBtn = actionChip("Lock") { toggleLock(true) }
        val audioSubBtn = actionChip("Audio & Subtitles") { openAudioSubtitlesModal() }

        actionsRow.addView(speedBtn, chipParams())
        actionsRow.addView(lockBtn, chipParams())
        if (hasEpisodesList()) {
            val episodesBtn = actionChip("Episodes") { openEpisodesModal() }
            actionsRow.addView(episodesBtn, chipParams())
        }
        actionsRow.addView(audioSubBtn, chipParams())
        if (nextEpisodeId.isNotBlank()) {
            val nextBtn = actionChip("Next Ep") {
                selectedEpisodeResultId = nextEpisodeId
                finish()
            }
            actionsRow.addView(nextBtn, chipParams())
        }
        bottomWrap.addView(actionsRow)

        hudOverlay.addView(
            bottomWrap,
            FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM)
        )

        rootLayout.addView(
            hudOverlay,
            FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
        )

        // Skip Intro Floating Button
        skipIntroBtn = TextView(this).apply {
            text = "Skip Intro"
            setTextColor(Color.WHITE)
            textSize = 13f
            typeface = Typeface.DEFAULT_BOLD
            setPadding(dp(18), dp(10), dp(18), dp(10))
            background = GradientDrawable().apply {
                setColor(Color.argb(200, 15, 15, 15))
                cornerRadius = dp(6).toFloat()
                setStroke(dp(1), Color.argb(210, 255, 255, 255))
            }
            visibility = View.GONE
            setOnClickListener {
                player?.seekTo(90_000L)
                skipIntroDismissed = true
                visibility = View.GONE
            }
        }
        rootLayout.addView(
            skipIntroBtn,
            FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM or Gravity.END).apply {
                bottomMargin = dp(112)
                marginEnd = dp(24)
            }
        )

        // Up Next Card
        upNextCard = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(16), dp(14), dp(16), dp(14))
            background = GradientDrawable().apply {
                setColor(Color.argb(235, 24, 24, 24))
                cornerRadius = dp(10).toFloat()
                setStroke(dp(1), Color.argb(60, 255, 255, 255))
            }
            visibility = View.GONE
        }
        upNextCountdownTv = TextView(this).apply {
            text = "Next Episode in 5s"
            setTextColor(Color.parseColor("#B3B3B3"))
            textSize = 11f
        }
        val upNextTitleTv = TextView(this).apply {
            text = nextEpisodeTitle
            setTextColor(Color.WHITE)
            textSize = 14f
            typeface = Typeface.DEFAULT_BOLD
            setPadding(0, dp(4), 0, dp(10))
        }
        val upNextBtnRow = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        val playNextNow = actionChip("Play Next") {
            selectedEpisodeResultId = nextEpisodeId
            finish()
        }.apply {
            setBackgroundColor(Color.WHITE)
            setTextColor(Color.BLACK)
        }
        val watchCreditsBtn = actionChip("Watch Credits") {
            upNextSeconds = -1
            handler.removeCallbacks(upNextRunnable)
            upNextCard.visibility = View.GONE
        }
        upNextBtnRow.addView(playNextNow, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, dp(36)).apply { marginEnd = dp(8) })
        upNextBtnRow.addView(watchCreditsBtn, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, dp(36)))
        upNextCard.addView(upNextCountdownTv)
        upNextCard.addView(upNextTitleTv)
        upNextCard.addView(upNextBtnRow)
        rootLayout.addView(
            upNextCard,
            FrameLayout.LayoutParams(dp(270), FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM or Gravity.END).apply {
                bottomMargin = dp(110)
                marginEnd = dp(24)
            }
        )

        // Lock Unlock Pill
        lockBar = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            visibility = View.GONE
        }
        val unlockBtn = actionChip("Unlock Controls") { toggleLock(false) }
        lockBar.addView(unlockBtn)
        rootLayout.addView(
            lockBar,
            FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL).apply {
                bottomMargin = dp(32)
            }
        )

        // Modal Container
        modalContainer = FrameLayout(this).apply {
            setBackgroundColor(Color.argb(190, 0, 0, 0))
            visibility = View.GONE
            setOnClickListener { closeModal() }
        }
        rootLayout.addView(
            modalContainer,
            FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
        )

        setupTouchGestures()
        setContentView(rootLayout)
    }

    private fun openInExternalPlayerOrCast() {
        player?.pause()
        val shareUri: Uri = try {
            if (currentStreamUrl.startsWith("file://")) {
                val path = Uri.parse(currentStreamUrl).path ?: ""
                val localFile = File(path)
                if (!localFile.exists()) {
                    showOsd("Offline file unavailable")
                    return
                }
                FileProvider.getUriForFile(this, "$packageName.fileprovider", localFile)
            } else {
                Uri.parse(stripRemuxStartParam(currentStreamUrl))
            }
        } catch (_: Exception) {
            showOsd("Unable to prepare external stream")
            return
        }

        val viewIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(shareUri, "video/*")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        try {
            startActivity(Intent.createChooser(viewIntent, "Cast or Play with External App"))
        } catch (_: Exception) {
            showOsd("No compatible Cast or external player installed")
        }
    }

    private fun toggleAspectMode(explicitFill: Boolean? = null) {
        val next = explicitFill ?: !isFillMode
        if (next == isFillMode && explicitFill != null) return
        isFillMode = next
        playerView.resizeMode =
            if (isFillMode) AspectRatioFrameLayout.RESIZE_MODE_ZOOM else AspectRatioFrameLayout.RESIZE_MODE_FIT
        aspectBtn.text = if (isFillMode) "Zoom" else "Fit"
        showOsd(if (isFillMode) "Zoomed to Fill" else "Original Fit")
    }

    private fun setupTouchGestures() {
        val gestureDetector = GestureDetector(this, object : GestureDetector.SimpleOnGestureListener() {
            override fun onSingleTapConfirmed(e: MotionEvent): Boolean {
                if (modalContainer.visibility == View.VISIBLE) return false
                if (isLocked) {
                    lockBar.visibility = if (lockBar.visibility == View.VISIBLE) View.GONE else View.VISIBLE
                    return true
                }
                setHudVisibility(!hudVisible)
                return true
            }

            override fun onDoubleTap(e: MotionEvent): Boolean {
                if (isLocked || modalContainer.visibility == View.VISIBLE) return false
                val w = max(1, rootLayout.width)
                val ratio = e.x / w
                if (ratio < 0.35f) {
                    doubleTapAccumSeconds = if (doubleTapAccumSide == -1) doubleTapAccumSeconds + 10 else 10
                    doubleTapAccumSide = -1
                    seekRelative(-10_000L)
                    showOsd("-${doubleTapAccumSeconds}s")
                    handler.removeCallbacks(resetDoubleTapRunnable)
                    handler.postDelayed(resetDoubleTapRunnable, 900)
                    return true
                } else if (ratio > 0.65f) {
                    doubleTapAccumSeconds = if (doubleTapAccumSide == 1) doubleTapAccumSeconds + 10 else 10
                    doubleTapAccumSide = 1
                    seekRelative(10_000L)
                    showOsd("+${doubleTapAccumSeconds}s")
                    handler.removeCallbacks(resetDoubleTapRunnable)
                    handler.postDelayed(resetDoubleTapRunnable, 900)
                    return true
                }
                return false
            }
        })

        val scaleDetector = ScaleGestureDetector(this, object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
            override fun onScale(detector: ScaleGestureDetector): Boolean {
                if (isLocked || modalContainer.visibility == View.VISIBLE) return false
                if (detector.scaleFactor > 1.08f) {
                    toggleAspectMode(true)
                    return true
                } else if (detector.scaleFactor < 0.92f) {
                    toggleAspectMode(false)
                    return true
                }
                return false
            }
        })

        var touchMode = 0 // 0 none, 1 brightness, 2 volume
        var startY = 0f
        var startVal = 0f
        val audioManager = getSystemService(Context.AUDIO_SERVICE) as AudioManager
        val maxVol = max(1, audioManager.getStreamMaxVolume(AudioManager.STREAM_MUSIC))

        playerView.setOnTouchListener { _, event ->
            gestureDetector.onTouchEvent(event)
            scaleDetector.onTouchEvent(event)
            if (isLocked || modalContainer.visibility == View.VISIBLE) return@setOnTouchListener true
            if (event.pointerCount > 1) {
                touchMode = 0
                return@setOnTouchListener true
            }

            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    startY = event.y
                    val w = max(1, rootLayout.width)
                    val ratio = event.x / w
                    touchMode = if (ratio < 0.25f) {
                        startVal = brightnessLevel
                        1
                    } else if (ratio > 0.75f) {
                        startVal = audioManager.getStreamVolume(AudioManager.STREAM_MUSIC).toFloat() / maxVol
                        2
                    } else 0
                }
                MotionEvent.ACTION_MOVE -> {
                    val dy = startY - event.y
                    if (abs(dy) > dp(18) && touchMode != 0) {
                        val delta = dy / max(200f, rootLayout.height * 0.65f)
                        if (touchMode == 1) {
                            brightnessLevel = (startVal + delta).coerceIn(0.1f, 1.0f)
                            window.attributes = window.attributes.apply { screenBrightness = brightnessLevel }
                            showEdgeGauge(true, "Brightness", (brightnessLevel * 100).toInt())
                        } else if (touchMode == 2) {
                            val nextNorm = (startVal + delta).coerceIn(0f, 1f)
                            val targetVol = (nextNorm * maxVol).toInt()
                            audioManager.setStreamVolume(AudioManager.STREAM_MUSIC, targetVol, 0)
                            showEdgeGauge(false, "Volume", (nextNorm * 100).toInt())
                        }
                    }
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    touchMode = 0
                }
            }
            true
        }
    }

    private fun openAudioSubtitlesModal() {
        val exo = player ?: return
        handler.removeCallbacks(hideHudRunnable)
        modalContainer.removeAllViews()

        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(22), dp(18), dp(22), dp(18))
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#181818"))
                cornerRadius = dp(12).toFloat()
                setStroke(dp(1), Color.argb(45, 255, 255, 255))
            }
            setOnClickListener { }
        }

        val headerRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val titleTv = TextView(this).apply {
            text = "Audio & Subtitles"
            setTextColor(Color.WHITE)
            textSize = 17f
            typeface = Typeface.DEFAULT_BOLD
        }
        val closeBtn = actionChip("Close") { closeModal() }
        headerRow.addView(titleTv, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        headerRow.addView(closeBtn)
        card.addView(headerRow)

        val columns = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, dp(14), 0, dp(10))
        }

        val audioCol = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(0, 0, dp(10), 0) }
        val subCol = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(10), 0, 0, 0) }

        audioCol.addView(sectionHeaderTv("Audio"))
        subCol.addView(sectionHeaderTv("Subtitles"))

        val tracks = exo.currentTracks
        val audioGroups = tracks.groups.filter { it.type == C.TRACK_TYPE_AUDIO }
        val totalEmbeddedAudio = audioGroups.sumOf { it.length }
        val activeCleanUrl = stripRemuxStartParam(currentStreamUrl)
        val streamCandidates = parseStreamCandidates()
        val origAudioLang = normalizeLangCode(intent.getStringExtra(EXTRA_AUDIO_LANGUAGE) ?: "en")
        val activeSingleLang = resolveActiveCandidateLanguage(activeCleanUrl, streamCandidates)
        val hintTrackLangs = try {
            val arr = JSONArray(audioTracksJson)
            (0 until arr.length()).mapNotNull { idx ->
                arr.optString(idx).trim().takeIf { it.isNotBlank() && isEnglishOrHindi(it) }?.let { normalizeLangCode(it) }
            }
        } catch (_: Exception) {
            emptyList()
        }
        val hasNamedEnHiEmbedded = audioGroups.any { group ->
            (0 until group.length).any { idx ->
                val fmt = group.getTrackFormat(idx)
                isEnglishOrHindi(fmt.language?.takeIf { it.isNotBlank() } ?: fmt.label)
            }
        }
        val hasNamedEnHiStream = streamCandidates.any { cand ->
            cand.audioTracks.any { isEnglishOrHindi(it) }
        }
        val hasAnyNamedEnHiAudio = hasNamedEnHiEmbedded || hasNamedEnHiStream
        var audioOptionIdx = 0
        var hasActiveEmbedded = false
        val addedAudioCodes = mutableSetOf<String>()
        val addedAudioUrls = mutableSetOf<String>()
        val isOfflineMedia = currentStreamUrl.startsWith("file://") || currentCacheKey.isNotBlank()

        if (audioGroups.isNotEmpty()) {
            audioGroups.forEach { group ->
                for (trackIdx in 0 until group.length) {
                    if (!group.isTrackSupported(trackIdx)) continue
                    val fmt = group.getTrackFormat(trackIdx)
                    val rawLang = fmt.language?.trim().orEmpty()
                    val explicitLang = normalizeLangCodeOrBlank(rawLang.ifBlank { fmt.label })
                    if (explicitLang.isNotBlank() && !isEnglishOrHindi(explicitLang)) {
                        continue
                    }
                    val isUnknownLang = rawLang.isBlank() ||
                        rawLang.equals("und", ignoreCase = true) ||
                        rawLang.equals("unknown", ignoreCase = true)
                    val normCode = when {
                        totalEmbeddedAudio == 1 && !activeSingleLang.isNullOrBlank() && isEnglishOrHindi(activeSingleLang) -> activeSingleLang
                        !isUnknownLang && isEnglishOrHindi(rawLang) -> normalizeLangCode(rawLang)
                        totalEmbeddedAudio == 1 -> primaryAudioLanguage
                        audioOptionIdx < hintTrackLangs.size -> hintTrackLangs[audioOptionIdx]
                        else -> ""
                    }
                    if (normCode.isBlank() && hasAnyNamedEnHiAudio) {
                        continue
                    }
                    val baseDisplay = when {
                        normCode.isNotBlank() -> {
                            val role = if (normCode == origAudioLang) "[Original]" else "(Dubbed)"
                            "${languageDisplayName(normCode)} $role${if (isOfflineMedia) " · Offline" else ""}"
                        }
                        else -> fmt.label ?: "Audio Track ${audioOptionIdx + 1}"
                    }
                    val label = if (totalEmbeddedAudio > 1 && fmt.label != null && normCode.isBlank()) fmt.label!! else baseDisplay
                    val isSelected = group.isTrackSelected(trackIdx)
                    if (isSelected) hasActiveEmbedded = true
                    if (normCode.isNotBlank()) addedAudioCodes.add(normCode)
                    addedAudioUrls.add(activeCleanUrl)
                    audioOptionIdx += 1
                    val audioCodes = if (normCode.isNotBlank()) {
                        listOfNotNull(normCode, toIso639Two(normCode)).toTypedArray()
                    } else {
                        emptyArray()
                    }
                    audioCol.addView(optionRow(label, isSelected) {
                        if (normCode.isNotBlank()) primaryAudioLanguage = normCode
                        exo.trackSelectionParameters = exo.trackSelectionParameters
                            .buildUpon()
                            .clearOverridesOfType(C.TRACK_TYPE_AUDIO)
                            .apply {
                                if (audioCodes.isNotEmpty()) {
                                    setPreferredAudioLanguages(*audioCodes)
                                }
                            }
                            .setOverrideForType(TrackSelectionOverride(group.mediaTrackGroup, trackIdx))
                            .build()
                        updateSubtitleStatusLabel(exo.currentTracks)
                        showOsd("Audio: $label")
                        closeModal()
                    })
                }
            }
        }

        // Expose deduplicated Audio languages from availableStreamsJson (including dual-audio offline file:// variants)
        val langBuckets = linkedMapOf<String, MutableList<StreamCandidate>>()

        for (cand in streamCandidates) {
            if (cand.url.isBlank()) continue
            val cleanCand = stripRemuxStartParam(cand.url)
            if (cleanCand == activeCleanUrl && hasActiveEmbedded) continue

            val langs = if (cand.audioTracks.isEmpty()) listOf("und") else cand.audioTracks
            langs.forEachIndexed { j, rawLang ->
                val isUnknown = rawLang.isBlank() || rawLang.equals("und", ignoreCase = true) || rawLang.equals("unknown", ignoreCase = true)
                val code = if (isUnknown) "und" else normalizeLangCode(rawLang)
                if (code != "und" && !isEnglishOrHindi(code)) return@forEachIndexed
                if (code == "und" && hasAnyNamedEnHiAudio) return@forEachIndexed
                if (code != "und" && addedAudioCodes.contains(code)) return@forEachIndexed
                val bucketKey = if (cand.isRemux) {
                    "remux:$code:${cand.audioStreamIndex ?: j}"
                } else if (code == "und") {
                    "und:$cleanCand"
                } else {
                    "lang:$code"
                }
                langBuckets.getOrPut(bucketKey) { mutableListOf() }.add(cand)
            }
        }

        data class StreamAudioEntry(
            val rowLabel: String,
            val code: String,
            val cand: StreamCandidate,
            val isSelected: Boolean,
            val rank: Int
        )
        val entries = mutableListOf<StreamAudioEntry>()
        for ((bucketKey, bucketCands) in langBuckets) {
            val code = when {
                bucketKey.startsWith("lang:") -> bucketKey.removePrefix("lang:")
                bucketKey.startsWith("remux:") -> bucketKey.removePrefix("remux:").substringBefore(":")
                else -> "und"
            }
            if (code != "und" && !isEnglishOrHindi(code)) continue
            if (code == "und" && (hasAnyNamedEnHiAudio || addedAudioCodes.isNotEmpty())) continue
            if (code != "und" && addedAudioCodes.contains(code)) continue
            val best = selectBestStreamForAudioAndPixels(
                bucketCands,
                if (code == "und") null else code,
                selectedMaxHeight
            ) ?: bucketCands.firstOrNull() ?: continue
            val cleanBestUrl = stripRemuxStartParam(best.url)
            if (hasActiveEmbedded && addedAudioUrls.contains(cleanBestUrl)) continue

            val langDisplay = if (code == "und") "Audio Track ${audioOptionIdx + entries.size + 1}" else languageDisplayName(code)
            val isOrig = code != "und" && code == origAudioLang
            val offlineSuffix = if (best.url.startsWith("file://")) " · Offline" else ""
            val rowLabel = when {
                code == "und" -> langDisplay
                best.fmt.equals("mkv", ignoreCase = true) && !best.isRemux -> "$langDisplay (MKV)"
                isOrig -> "$langDisplay [Original]$offlineSuffix"
                else -> "$langDisplay (Dubbed)$offlineSuffix"
            }
            val isSelected = cleanBestUrl == activeCleanUrl && (code == "und" || primaryAudioLanguage == code)
            val focusRank = when (code) {
                "en" -> 0
                "hi" -> 1
                else -> 2
            }
            if (code != "und") addedAudioCodes.add(code)
            entries.add(StreamAudioEntry(rowLabel, code, best, isSelected, focusRank))
        }

        entries.sortedBy { it.rank }.forEach { entry ->
            audioOptionIdx += 1
            audioCol.addView(optionRow(entry.rowLabel, entry.isSelected) {
                if (entry.code != "und") primaryAudioLanguage = entry.code
                val bestForPixels = if (entry.code != "und") {
                    selectBestStreamForAudioAndPixels(streamCandidates, entry.code, selectedMaxHeight) ?: entry.cand
                } else {
                    entry.cand
                }
                val absPosMs = remuxBaseOffsetMs + max(0L, exo.currentPosition)
                if (!bestForPixels.fmt.equals("mkv", ignoreCase = true) && !isRemuxStreamUrl(bestForPixels.url)) {
                    fallbackStreamUrl = bestForPixels.url
                    fallbackFormat = bestForPixels.fmt
                    fallbackQualityLabel = bestForPixels.qLabel
                }
                triedMkvFallback = false
                val pxH = extractPixelHeight(bestForPixels.qLabel, bestForPixels.url)
                currentQualityLabel = if (selectedMaxHeight > 0) formatPixelTierLabel(selectedMaxHeight) else if (pxH > 0) formatPixelTierLabel(pxH) else bestForPixels.qLabel
                qualityBtn.text = formatQualityButtonBadge()
                applyAudioAndSubtitlePreferences(exo)
                loadStreamMediaItem(bestForPixels.url, bestForPixels.fmt, absPosMs)
                showOsd("Audio: ${entry.rowLabel}")
                closeModal()
            })
        }

        if (audioOptionIdx == 0) {
            audioCol.addView(optionRow("${languageDisplayName(primaryAudioLanguage)} [Original]", true) { closeModal() })
        }

        val textDisabled = exo.trackSelectionParameters.disabledTrackTypes.contains(C.TRACK_TYPE_TEXT)
        val textGroups = tracks.groups.filter { it.type == C.TRACK_TYPE_TEXT }
        val anySubSelected = !textDisabled && textGroups.any { it.isSelected }

        subCol.addView(optionRow("Off", !anySubSelected) {
            manualSubChoiceMade = true
            preferredSubLang = "off"
            exo.trackSelectionParameters = exo.trackSelectionParameters
                .buildUpon()
                .clearOverridesOfType(C.TRACK_TYPE_TEXT)
                .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
                .build()
            updateSubtitleStatusLabel(exo.currentTracks)
            showOsd("Subtitles: Off")
            closeModal()
        })

        data class SubTrackOption(
            val group: Tracks.Group,
            val trackIdx: Int,
            val code: String,
            val label: String,
            val isSelected: Boolean,
            val rank: Int
        )
        val subOptions = mutableListOf<SubTrackOption>()
        var subIdx = 0
        textGroups.forEach { group ->
            for (trackIdx in 0 until group.length) {
                val fmt = group.getTrackFormat(trackIdx)
                val rawLang = fmt.language?.trim().orEmpty()
                val explicitSub = normalizeLangCodeOrBlank(rawLang.ifBlank { fmt.label })
                if (explicitSub.isNotBlank() && !isEnglishOrHindi(explicitSub)) {
                    continue
                }
                val code = if (explicitSub.isNotBlank()) explicitSub else "en"
                val label = fmt.label ?: if (rawLang.isNotBlank()) languageDisplayName(code) else "Subtitle ${subIdx + 1}"
                subIdx += 1
                val isSelected = !textDisabled && group.isTrackSelected(trackIdx)
                val rank = when (code) {
                    "en" -> 0
                    "hi" -> 1
                    else -> 2
                }
                subOptions.add(SubTrackOption(group, trackIdx, code, label, isSelected, rank))
            }
        }
        subOptions.sortedBy { it.rank }.forEach { opt ->
            val subCodes = listOfNotNull(opt.code, toIso639Two(opt.code)).toTypedArray()
            subCol.addView(optionRow(opt.label, opt.isSelected) {
                manualSubChoiceMade = true
                preferredSubLang = opt.code
                exo.trackSelectionParameters = exo.trackSelectionParameters
                    .buildUpon()
                    .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false)
                    .clearOverridesOfType(C.TRACK_TYPE_TEXT)
                    .setPreferredTextLanguages(*subCodes)
                    .setOverrideForType(TrackSelectionOverride(opt.group.mediaTrackGroup, opt.trackIdx))
                    .build()
                updateSubtitleStatusLabel(exo.currentTracks)
                showOsd("Subtitles: ${opt.label}")
                closeModal()
            })
        }

        if (subIdx == 0) {
            subCol.addView(TextView(this).apply {
                text = "No subtitle tracks available"
                setTextColor(Color.parseColor("#888888"))
                textSize = 12f
                setPadding(dp(10), dp(8), dp(10), dp(6))
            })
        }

        val dm = resources.displayMetrics
        val modalWidth = min(dp(560), (dm.widthPixels * 0.90f).toInt())
        val listHeight = min(dp(190), max(dp(110), (dm.heightPixels * 0.40f).toInt()))

        val audioScroll = ScrollView(this).apply { addView(audioCol) }
        val subScroll = ScrollView(this).apply { addView(subCol) }
        columns.addView(audioScroll, LinearLayout.LayoutParams(0, listHeight, 1f))
        columns.addView(subScroll, LinearLayout.LayoutParams(0, listHeight, 1f))
        card.addView(columns)

        // Subtitle Size & Style Controls
        val sizeRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(6), 0, dp(4))
        }
        sizeRow.addView(TextView(this).apply {
            text = "Size "
            setTextColor(Color.parseColor("#B3B3B3"))
            textSize = 12f
        })
        listOf("small" to "Small", "medium" to "Medium", "large" to "Large").forEach { (key, label) ->
            sizeRow.addView(actionChip(label) {
                preferredSubSize = key
                applyCaptionStyle()
                openAudioSubtitlesModal()
            }.apply {
                setBackgroundColor(if (preferredSubSize == key) Color.WHITE else Color.argb(45, 255, 255, 255))
                setTextColor(if (preferredSubSize == key) Color.BLACK else Color.WHITE)
            }, chipParams())
        }
        card.addView(sizeRow)

        val styleRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(4), 0, 0)
        }
        styleRow.addView(TextView(this).apply {
            text = "Style "
            setTextColor(Color.parseColor("#B3B3B3"))
            textSize = 12f
        })
        listOf("classic" to "White", "yellow" to "Yellow", "box" to "Boxed").forEach { (key, label) ->
            styleRow.addView(actionChip(label) {
                preferredSubStyle = key
                applyCaptionStyle()
                openAudioSubtitlesModal()
            }.apply {
                setBackgroundColor(if (preferredSubStyle == key) Color.WHITE else Color.argb(45, 255, 255, 255))
                setTextColor(if (preferredSubStyle == key) Color.BLACK else Color.WHITE)
            }, chipParams())
        }
        card.addView(styleRow)

        val syncRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(4), 0, 0)
        }
        syncRow.addView(TextView(this).apply {
            text = "Sync  "
            setTextColor(Color.parseColor("#B3B3B3"))
            textSize = 12f
        })
        syncRow.addView(actionChip("-0.5s") {
            applySubtitleSyncOffset(subtitleOffsetMs - 500L)
        }, chipParams())
        val syncLabel = if (subtitleOffsetMs > 0L) "+${subtitleOffsetMs / 1000.0}s" else "${subtitleOffsetMs / 1000.0}s"
        syncRow.addView(actionChip(syncLabel) {
            applySubtitleSyncOffset(0L)
        }.apply {
            setBackgroundColor(if (subtitleOffsetMs != 0L) Color.WHITE else Color.argb(45, 255, 255, 255))
            setTextColor(if (subtitleOffsetMs != 0L) Color.BLACK else Color.WHITE)
        }, chipParams())
        syncRow.addView(actionChip("+0.5s") {
            applySubtitleSyncOffset(subtitleOffsetMs + 500L)
        }, chipParams())
        card.addView(syncRow)

        modalContainer.addView(
            card,
            FrameLayout.LayoutParams(modalWidth, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.CENTER)
        )
        modalContainer.visibility = View.VISIBLE
    }

    private fun openSpeedModal() {
        val exo = player ?: return
        handler.removeCallbacks(hideHudRunnable)
        modalContainer.removeAllViews()

        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(18), dp(20), dp(18))
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#181818"))
                cornerRadius = dp(12).toFloat()
                setStroke(dp(1), Color.argb(45, 255, 255, 255))
            }
            setOnClickListener { }
        }
        card.addView(sectionHeaderTv("Playback Speed"))

        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            setPadding(0, dp(10), 0, dp(4))
        }
        listOf(0.5f, 0.75f, 1.0f, 1.25f, 1.5f, 2.0f).forEach { rate ->
            val active = abs(currentSpeed - rate) < 0.01f
            val label = if (rate == 1.0f) "1x" else "${rate}x"
            row.addView(actionChip(label) {
                currentSpeed = rate
                exo.setPlaybackSpeed(rate)
                speedBtn.text = "Speed $label"
                closeModal()
            }.apply {
                setBackgroundColor(if (active) Color.parseColor("#E50914") else Color.argb(45, 255, 255, 255))
                setTextColor(Color.WHITE)
            }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, dp(40)).apply {
                marginStart = dp(4)
                marginEnd = dp(4)
            })
        }
        card.addView(row)

        modalContainer.addView(
            card,
            FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.CENTER)
        )
        modalContainer.visibility = View.VISIBLE
    }

    private fun openQualityModal() {
        val exo = player ?: return
        handler.removeCallbacks(hideHudRunnable)
        modalContainer.removeAllViews()

        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(18), dp(20), dp(18))
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#181818"))
                cornerRadius = dp(12).toFloat()
                setStroke(dp(1), Color.argb(45, 255, 255, 255))
            }
            setOnClickListener { }
        }
        val header = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        header.addView(sectionHeaderTv("Video Quality"), LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        header.addView(actionChip("Close") { closeModal() })
        card.addView(header)

        val candidates = parseStreamCandidates()
        val matchingAudioNonMkv = candidates.filter { !it.fmt.equals("mkv", true) && it.audioTracks.contains(primaryAudioLanguage) }
        val matchingAudioAny = candidates.filter { it.audioTracks.contains(primaryAudioLanguage) }
        val fallbackNonMkv = candidates.filter { !it.fmt.equals("mkv", true) }
        val pool = when {
            matchingAudioNonMkv.isNotEmpty() -> matchingAudioNonMkv
            matchingAudioAny.isNotEmpty() -> matchingAudioAny
            fallbackNonMkv.isNotEmpty() -> fallbackNonMkv
            else -> candidates
        }

        val distinctPixelHeights = pool
            .mapNotNull { cand -> extractPixelHeight(cand.qLabel, cand.url).takeIf { it > 0 } }
            .distinct()
            .sortedDescending()

        val pixelChoices: List<Pair<Int, String>> = if (distinctPixelHeights.size > 1) {
            listOf(-1 to "Auto (Best Available)") + distinctPixelHeights.map { h -> h to formatPixelTierLabel(h) }
        } else {
            listOf(
                -1 to "Auto (Best Available)",
                1080 to "1080p Full HD",
                720 to "720p HD",
                480 to "480p SD",
                360 to "360p"
            )
        }

        val activeCleanUrl = stripRemuxStartParam(currentStreamUrl)
        pixelChoices.forEach { (maxH, label) ->
            card.addView(optionRow(label, selectedMaxHeight == maxH) {
                selectedMaxHeight = maxH
                applyAudioAndSubtitlePreferences(exo)

                val matchedStream = if (distinctPixelHeights.size > 1) {
                    selectBestStreamForAudioAndPixels(candidates, primaryAudioLanguage, maxH)
                } else null

                if (matchedStream != null && stripRemuxStartParam(matchedStream.url) != activeCleanUrl) {
                    val absPosMs = remuxBaseOffsetMs + max(0L, exo.currentPosition)
                    currentQualityLabel = if (maxH > 0) formatPixelTierLabel(maxH) else label
                    qualityBtn.text = formatQualityButtonBadge()
                    loadStreamMediaItem(matchedStream.url, matchedStream.fmt, absPosMs)
                } else {
                    currentQualityLabel = if (maxH > 0) formatPixelTierLabel(maxH) else "Auto"
                    qualityBtn.text = formatQualityButtonBadge()
                    updateSubtitleStatusLabel(exo.currentTracks)
                }
                showOsd("Quality: $label")
                closeModal()
            })
        }

        modalContainer.addView(
            card,
            FrameLayout.LayoutParams(dp(360), FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.CENTER)
        )
        modalContainer.visibility = View.VISIBLE
    }

    private fun openEpisodesModal() {
        handler.removeCallbacks(hideHudRunnable)
        modalContainer.removeAllViews()

        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(18), dp(20), dp(18))
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#181818"))
                cornerRadius = dp(12).toFloat()
                setStroke(dp(1), Color.argb(45, 255, 255, 255))
            }
            setOnClickListener { }
        }
        val header = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        header.addView(sectionHeaderTv("Episodes"), LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        header.addView(actionChip("Close") { closeModal() })
        card.addView(header)

        val seasonsSet = linkedSetOf<Int>()
        try {
            val arr = JSONArray(episodesJson)
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                seasonsSet.add(obj.optInt("seasonNumber", 1))
                if (obj.optString("id") == currentContentId && selectedSeasonFilter == -1) {
                    selectedSeasonFilter = obj.optInt("seasonNumber", 1)
                }
            }
            if (selectedSeasonFilter == -1 && seasonsSet.isNotEmpty()) {
                selectedSeasonFilter = seasonsSet.first()
            }
            if (seasonsSet.size > 1) {
                val tabs = LinearLayout(this).apply {
                    orientation = LinearLayout.HORIZONTAL
                    setPadding(0, dp(6), 0, dp(6))
                }
                seasonsSet.forEach { sNum ->
                    tabs.addView(actionChip("Season $sNum") {
                        selectedSeasonFilter = sNum
                        openEpisodesModal()
                    }.apply {
                        setBackgroundColor(if (selectedSeasonFilter == sNum) Color.WHITE else Color.argb(45, 255, 255, 255))
                        setTextColor(if (selectedSeasonFilter == sNum) Color.BLACK else Color.WHITE)
                    }, chipParams())
                }
                card.addView(tabs)
            }
        } catch (_: Exception) {
        }

        val listCol = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(0, dp(8), 0, 0) }
        try {
            val arr = JSONArray(episodesJson)
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val epId = obj.optString("id")
                val sNum = obj.optInt("seasonNumber", 1)
                if (seasonsSet.size > 1 && sNum != selectedSeasonFilter) continue
                val eNum = obj.optInt("episodeNumber", i + 1)
                val epTitle = obj.optString("title", "Episode $eNum")
                val runtime = obj.optInt("runtimeMinutes", 0)
                val label = "S${sNum}E${eNum} · $epTitle${if (runtime > 0) " (${runtime}m)" else ""}"
                listCol.addView(optionRow(label, epId == currentContentId) {
                    if (epId.isNotBlank() && epId != currentContentId) {
                        selectedEpisodeResultId = epId
                        finish()
                    } else {
                        closeModal()
                    }
                })
            }
        } catch (_: Exception) {
        }

        val scroll = ScrollView(this).apply { addView(listCol) }
        card.addView(scroll, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(220)))

        modalContainer.addView(
            card,
            FrameLayout.LayoutParams(dp(500), FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.CENTER)
        )
        modalContainer.visibility = View.VISIBLE
    }

    private fun closeModal() {
        modalContainer.visibility = View.GONE
        scheduleHudAutoHide()
    }

    private fun applyAudioAndSubtitlePreferences(exo: ExoPlayer) {
        val disabled = preferredSubLang == "off"
        val normAudio = if (isEnglishOrHindi(primaryAudioLanguage)) normalizeLangCode(primaryAudioLanguage) else "en"
        val audioCodes = if (normAudio == "hi") {
            arrayOf("hi", "hin", "en", "eng")
        } else {
            arrayOf("en", "eng", "hi", "hin")
        }
        val normSub = if (isEnglishOrHindi(preferredSubLang)) normalizeLangCode(preferredSubLang) else "en"
        val subCodes = if (normSub == "hi") {
            arrayOf("hi", "hin", "en", "eng")
        } else {
            arrayOf("en", "eng", "hi", "hin")
        }

        val builder = exo.trackSelectionParameters
            .buildUpon()
            .clearOverridesOfType(C.TRACK_TYPE_AUDIO)
            .clearOverridesOfType(C.TRACK_TYPE_TEXT)
            .setPreferredAudioLanguages(*audioCodes)
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, disabled)
            .apply {
                if (!disabled && preferredSubLang.isNotBlank()) {
                    setPreferredTextLanguages(*subCodes)
                }
                if (selectedMaxHeight > 0) {
                    setMaxVideoSize(selectedMaxHeight * 16 / 9, selectedMaxHeight)
                } else {
                    clearVideoSizeConstraints()
                }
            }
        exo.trackSelectionParameters = builder.build()
    }

    private data class StreamCandidate(
        val url: String,
        val fmt: String,
        val qLabel: String,
        val fileSizeBytes: Long,
        val isRemux: Boolean,
        val audioStreamIndex: Int?,
        val audioTracks: List<String>
    )

    private fun extractPixelHeight(qLabel: String?, url: String?): Int {
        val combined = "${qLabel.orEmpty()} ${url.orEmpty()}".lowercase(Locale.US)
        return when {
            Regex("""(?:\b4k\b|2160p|3840x2160)""").containsMatchIn(combined) -> 2160
            Regex("""(?:1080p|1920x1080|\bfhd\b|full\s*hd)""").containsMatchIn(combined) -> 1080
            Regex("""(?:720p|1280x720)""").containsMatchIn(combined) -> 720
            Regex("""(?:480p|854x480|720x480|\bsd\b)""").containsMatchIn(combined) -> 480
            Regex("""(?:360p|640x360)""").containsMatchIn(combined) -> 360
            Regex("""240p""").containsMatchIn(combined) -> 240
            else -> 0
        }
    }

    private fun formatPixelTierLabel(height: Int): String = when {
        height <= 0 -> "Auto (Best Available)"
        height >= 2160 -> "4K (2160p)"
        height >= 1080 -> "1080p Full HD"
        height >= 720 -> "720p HD"
        height >= 480 -> "480p SD"
        else -> "${height}p"
    }

    private fun parseQualityPreferenceHeight(pref: String?): Int {
        val cleaned = pref?.trim()?.lowercase(Locale.US).orEmpty()
        if (cleaned.isBlank() || cleaned == "auto" || cleaned.startsWith("auto")) return -1
        val h = extractPixelHeight(cleaned, null)
        return if (h > 0) h else -1
    }

    private fun formatQualityButtonBadge(): String {
        if (selectedMaxHeight > 0) return if (selectedMaxHeight >= 2160) "4K" else "${selectedMaxHeight}p"
        val h = extractPixelHeight(currentQualityLabel, currentStreamUrl)
        if (h > 0) return if (h >= 2160) "4K" else "${h}p"
        return currentQualityLabel.ifBlank { "HD" }
    }

    private fun parseStreamCandidates(): List<StreamCandidate> {
        val list = mutableListOf<StreamCandidate>()
        try {
            val streams = JSONArray(availableStreamsJson)
            for (i in 0 until streams.length()) {
                val obj = streams.optJSONObject(i) ?: continue
                val url = obj.optString("streamUrl").trim()
                if (url.isBlank()) continue
                val fmt = obj.optString("format", "mp4")
                val qLabel = obj.optString("qualityLabel", "HD")
                val size = obj.optLong("fileSizeBytes", 0L)
                val isRemux = obj.optBoolean("isRemux", isRemuxStreamUrl(url))
                val audioIdx = if (obj.has("audioStreamIndex") && !obj.isNull("audioStreamIndex")) obj.optInt("audioStreamIndex") else null
                val langsArr = obj.optJSONArray("audioTracks")
                val langs = mutableListOf<String>()
                var hadDisallowedOnly = false
                if (langsArr != null && langsArr.length() > 0) {
                    for (j in 0 until langsArr.length()) {
                        val raw = langsArr.optString(j).trim()
                        if (raw.isNotBlank() && !raw.equals("und", true) && !raw.equals("unknown", true)) {
                            if (isEnglishOrHindi(raw)) {
                                langs.add(normalizeLangCode(raw))
                            }
                        }
                    }
                    if (langs.isEmpty()) {
                        hadDisallowedOnly = true
                    }
                }
                if (!hadDisallowedOnly) {
                    list.add(StreamCandidate(url, fmt, qLabel, size, isRemux, audioIdx, langs))
                }
            }
        } catch (_: Exception) {
        }
        return list
    }

    private fun selectBestStreamForAudioAndPixels(
        candidates: List<StreamCandidate>,
        targetAudio: String?,
        targetMaxHeight: Int
    ): StreamCandidate? {
        if (candidates.isEmpty()) return null
        val normAudio = targetAudio?.trim()?.takeIf { it.isNotBlank() && !it.equals("und", true) }?.let { normalizeLangCode(it) }
        val audioFiltered = if (normAudio != null) {
            candidates.filter { it.audioTracks.contains(normAudio) }
        } else emptyList()
        val pool = if (audioFiltered.isNotEmpty()) audioFiltered else candidates
        val nonMkv = pool.filter { !it.fmt.equals("mkv", ignoreCase = true) }
        val playable = if (nonMkv.isNotEmpty()) nonMkv else pool

        return playable.minWithOrNull { a, b ->
            val hA = extractPixelHeight(a.qLabel, a.url).let { if (it > 0) it else 720 }
            val hB = extractPixelHeight(b.qLabel, b.url).let { if (it > 0) it else 720 }
            if (targetMaxHeight > 0) {
                val exactDiff = (if (hA == targetMaxHeight) 0 else 1) - (if (hB == targetMaxHeight) 0 else 1)
                if (exactDiff != 0) return@minWithOrNull exactDiff
                val aUnder = if (hA <= targetMaxHeight) 0 else 1
                val bUnder = if (hB <= targetMaxHeight) 0 else 1
                if (aUnder != bUnder) return@minWithOrNull aUnder - bUnder
                if (hA != hB) return@minWithOrNull if (aUnder == 0) hB - hA else hA - hB
            } else if (hA != hB) {
                return@minWithOrNull hB - hA
            }
            b.fileSizeBytes.compareTo(a.fileSizeBytes)
        }
    }

    private fun applyCaptionStyle() {
        playerView.subtitleView?.apply {
            val fgColor = if (preferredSubStyle == "yellow") Color.YELLOW else Color.WHITE
            val bgColor = if (preferredSubStyle == "box") Color.argb(210, 0, 0, 0) else Color.TRANSPARENT
            setStyle(
                CaptionStyleCompat(
                    fgColor,
                    bgColor,
                    Color.TRANSPARENT,
                    CaptionStyleCompat.EDGE_TYPE_DROP_SHADOW,
                    Color.BLACK,
                    Typeface.DEFAULT_BOLD
                )
            )
            val fraction = when (preferredSubSize) {
                "small" -> 0.042f
                "large" -> 0.072f
                else -> 0.055f
            }
            setFractionalTextSize(fraction)
        }
    }

    private fun resolveActiveCandidateLanguage(
        activeCleanUrl: String,
        candidates: List<StreamCandidate>
    ): String? {
        val exact = candidates.firstOrNull { stripRemuxStartParam(it.url) == activeCleanUrl } ?: return null
        val distinct = exact.audioTracks.map { normalizeLangCode(it) }.distinct()
        return if (distinct.size == 1) distinct.first() else null
    }

    private fun updateSubtitleStatusLabel(tracks: Tracks) {
        val activeAudioGroup = tracks.groups.firstOrNull { it.type == C.TRACK_TYPE_AUDIO && it.isSelected }
        val activeAudioIdx = activeAudioGroup?.let { g -> (0 until g.length).firstOrNull { g.isTrackSelected(it) } ?: 0 } ?: 0
        val activeAudio = activeAudioGroup?.getTrackFormat(activeAudioIdx)
        val totalEmbedded = tracks.groups.filter { it.type == C.TRACK_TYPE_AUDIO }.sumOf { it.length }
        val activeCandLang = if (totalEmbedded <= 1) {
            resolveActiveCandidateLanguage(stripRemuxStartParam(currentStreamUrl), parseStreamCandidates())
        } else null
        val audioName = when {
            !activeCandLang.isNullOrBlank() -> languageDisplayName(activeCandLang)
            activeAudio?.label != null -> activeAudio.label!!
            !activeAudio?.language.isNullOrBlank() && !activeAudio!!.language.equals("und", true) -> languageDisplayName(activeAudio.language!!)
            else -> languageDisplayName(primaryAudioLanguage)
        }
        val textDisabled = player?.trackSelectionParameters?.disabledTrackTypes?.contains(C.TRACK_TYPE_TEXT) == true
        val activeSubGroup = if (!textDisabled) {
            tracks.groups.firstOrNull { it.type == C.TRACK_TYPE_TEXT && it.isSelected }
        } else null
        val activeSubIdx = activeSubGroup?.let { g -> (0 until g.length).firstOrNull { g.isTrackSelected(it) } ?: 0 } ?: 0
        val activeSub = activeSubGroup?.getTrackFormat(activeSubIdx)
        val subPart = activeSub?.let { " · ${it.label ?: languageDisplayName(it.language ?: "en")} Subtitles" } ?: ""
        val cleanPx = if (selectedMaxHeight > 0) formatPixelTierLabel(selectedMaxHeight) else formatPixelTierLabel(extractPixelHeight(currentQualityLabel, currentStreamUrl).let { if (it > 0) it else 720 })
        subtitleStatusTv.text = "$cleanPx · $audioName$subPart"
    }

    private fun toggleLock(lock: Boolean) {
        isLocked = lock
        if (lock) {
            hudOverlay.visibility = View.GONE
            lockBar.visibility = View.VISIBLE
            showOsd("Screen Locked")
        } else {
            lockBar.visibility = View.GONE
            setHudVisibility(true)
            showOsd("Controls Unlocked")
        }
    }

    private fun setHudVisibility(visible: Boolean) {
        if (isLocked) return
        hudVisible = visible
        hudOverlay.visibility = if (visible) View.VISIBLE else View.GONE
        if (visible) scheduleHudAutoHide()
    }

    private fun scheduleHudAutoHide() {
        handler.removeCallbacks(hideHudRunnable)
        handler.postDelayed(hideHudRunnable, 3200)
    }

    private fun seekRelative(deltaMs: Long) {
        val exo = player ?: return
        val rawDur = max(0L, exo.duration)
        val dur = if (rawDur > 0L) remuxBaseOffsetMs + rawDur else 0L
        val currentAbs = remuxBaseOffsetMs + max(0L, exo.currentPosition)
        val targetAbs = (currentAbs + deltaMs).coerceIn(0L, if (dur > 0L) dur else Long.MAX_VALUE)
        if (isRemuxStreamUrl(currentStreamUrl)) {
            val bufAbs = remuxBaseOffsetMs + max(0L, exo.bufferedPosition)
            if (targetAbs in remuxBaseOffsetMs..bufAbs) {
                exo.seekTo(targetAbs - remuxBaseOffsetMs)
            } else {
                loadStreamMediaItem(currentStreamUrl, currentFormat, targetAbs)
            }
        } else {
            exo.seekTo(targetAbs)
        }
        updateProgressUi()
    }

    private fun updatePlayPauseIcon() {
        val playing = player?.isPlaying == true
        playPauseBtn.setImageResource(
            if (playing) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play
        )
    }

    private fun updateProgressUi() {
        val exo = player ?: return
        val pos = remuxBaseOffsetMs + max(0L, exo.currentPosition)
        val rawDur = max(0L, exo.duration)
        val dur = if (rawDur > 0L) remuxBaseOffsetMs + rawDur else 0L
        if (!isScrubbing && dur > 0) {
            seekBar.progress = min(1000, ((pos * 1000L) / dur).toInt())
        }
        timeCurrentTv.text = formatClock(pos)
        timeRemainingTv.text = if (showRemainingTime && dur > 0) {
            "-${formatClock(max(0L, dur - pos))}"
        } else {
            formatClock(dur)
        }
        val showSkip = contentType == "episode" && !skipIntroDismissed && dur >= 300_000L && pos in 5_000L..85_000L
        skipIntroBtn.visibility = if (showSkip && !isLocked) View.VISIBLE else View.GONE
    }

    private fun showEdgeGauge(isLeft: Boolean, label: String, percent: Int) {
        val lp = edgeGaugeWrap.layoutParams as FrameLayout.LayoutParams
        lp.gravity = (if (isLeft) Gravity.START else Gravity.END) or Gravity.CENTER_VERTICAL
        edgeGaugeWrap.layoutParams = lp
        edgeGaugePctTv.text = "$percent%"
        edgeGaugeLabelTv.text = label
        val fillLp = edgeGaugeFill.layoutParams as FrameLayout.LayoutParams
        fillLp.height = max(dp(4), (dp(110) * percent) / 100)
        edgeGaugeFill.layoutParams = fillLp
        edgeGaugeFill.background = pillDrawable(
            if (isLeft) Color.parseColor("#FACC15") else Color.parseColor("#E50914"),
            dp(3)
        )
        edgeGaugeWrap.visibility = View.VISIBLE
        handler.removeCallbacks(hideEdgeGaugeRunnable)
        handler.postDelayed(hideEdgeGaugeRunnable, 1100)
    }

    private fun startUpNextCountdown() {
        if (upNextSeconds >= 0) return
        upNextSeconds = 5
        upNextCard.visibility = View.VISIBLE
        handler.post(upNextRunnable)
    }

    private fun showOsd(message: String) {
        osdBadge.text = message
        osdBadge.visibility = View.VISIBLE
        handler.removeCallbacks(hideOsdRunnable)
        handler.postDelayed(hideOsdRunnable, 1100)
    }

    private fun hasEpisodesList(): Boolean {
        return try {
            JSONArray(episodesJson).length() > 1
        } catch (_: Exception) {
            false
        }
    }

    private fun pillDrawable(color: Int, radiusPx: Int) = GradientDrawable().apply {
        setColor(color)
        cornerRadius = radiusPx.toFloat()
    }

    private fun actionChip(label: String, onClick: () -> Unit): TextView {
        return TextView(this).apply {
            text = label
            setTextColor(Color.WHITE)
            textSize = 12f
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            setPadding(dp(14), dp(8), dp(14), dp(8))
            background = GradientDrawable().apply {
                setColor(Color.argb(65, 255, 255, 255))
                cornerRadius = dp(6).toFloat()
            }
            setOnClickListener { onClick() }
        }
    }

    private fun sectionHeaderTv(label: String) = TextView(this).apply {
        text = label
        setTextColor(Color.parseColor("#B3B3B3"))
        textSize = 13f
        typeface = Typeface.DEFAULT_BOLD
        setPadding(0, 0, 0, dp(6))
    }

    private fun optionRow(label: String, selected: Boolean, onClick: () -> Unit): TextView {
        return TextView(this).apply {
            text = if (selected) "✓  $label" else "    $label"
            setTextColor(if (selected) Color.WHITE else Color.parseColor("#CCCCCC"))
            textSize = 13f
            typeface = if (selected) Typeface.DEFAULT_BOLD else Typeface.DEFAULT
            setPadding(dp(10), dp(10), dp(10), dp(10))
            if (selected) {
                background = pillDrawable(Color.argb(40, 255, 255, 255), dp(6))
            }
            setOnClickListener { onClick() }
        }
    }

    private fun chipParams() = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.WRAP_CONTENT,
        dp(38)
    ).apply {
        marginStart = dp(6)
        marginEnd = dp(6)
    }

    private fun formatClock(ms: Long): String {
        val total = ms / 1000L
        val h = total / 3600L
        val m = (total % 3600L) / 60L
        val s = total % 60L
        return if (h > 0) String.format(Locale.US, "%d:%02d:%02d", h, m, s)
        else String.format(Locale.US, "%d:%02d", m, s)
    }

    private fun normalizeLangCodeOrBlank(raw: String?): String {
        val clean = (raw ?: "").trim().lowercase(Locale.US)
        if (clean.isBlank() || clean == "und" || clean == "unknown") return ""
        return normalizeLangCode(clean)
    }

    private fun isEnglishOrHindi(raw: String?): Boolean {
        val code = normalizeLangCodeOrBlank(raw)
        return code == "en" || code == "hi"
    }

    private fun normalizeLangCode(raw: String?): String {
        val clean = (raw ?: "").trim().lowercase(Locale.US)
        if (clean.isBlank()) return "en"
        if (!clean.contains("sub") && !clean.contains("caption")) {
            if (Regex("""\b(?:english|eng)\b""").containsMatchIn(clean)) return "en"
            if (Regex("""\b(?:hindi|hin)\b""").containsMatchIn(clean)) return "hi"
        }
        val map = mapOf(
            "eng" to "en", "english" to "en",
            "hin" to "hi", "hindi" to "hi",
            "spa" to "es", "spanish" to "es",
            "fre" to "fr", "fra" to "fr", "french" to "fr",
            "ger" to "de", "deu" to "de", "german" to "de",
            "jpn" to "ja", "japanese" to "ja",
            "kor" to "ko", "korean" to "ko",
            "chi" to "zh", "zho" to "zh", "chinese" to "zh",
            "ita" to "it", "italian" to "it",
            "rus" to "ru", "russian" to "ru",
            "por" to "pt", "portuguese" to "pt",
            "vie" to "vi", "vietnamese" to "vi",
            "ara" to "ar", "arabic" to "ar",
            "mar" to "mr", "marathi" to "mr",
            "pan" to "pa", "punjabi" to "pa",
            "tha" to "th", "thai" to "th",
            "hun" to "hu", "hungarian" to "hu",
            "nor" to "no", "norwegian" to "no",
            "tam" to "ta", "tamil" to "ta",
            "tel" to "te", "telugu" to "te",
            "mal" to "ml", "malayalam" to "ml",
            "kan" to "kn", "kannada" to "kn",
            "ben" to "bn", "bengali" to "bn",
            "urd" to "ur", "urdu" to "ur"
        )
        val short = clean.substringBefore("-").substringBefore("_")
        return map[clean] ?: map[short] ?: short
    }

    private fun toIso639Two(raw: String?): String? {
        return when (normalizeLangCode(raw)) {
            "en" -> "eng"
            "hi" -> "hin"
            "es" -> "spa"
            "fr" -> "fra"
            "de" -> "deu"
            "ja" -> "jpn"
            "ko" -> "kor"
            "zh" -> "zho"
            "it" -> "ita"
            "ru" -> "rus"
            "pt" -> "por"
            "vi" -> "vie"
            "ar" -> "ara"
            "mr" -> "mar"
            "pa" -> "pan"
            "th" -> "tha"
            "hu" -> "hun"
            "no" -> "nor"
            "ta" -> "tam"
            "te" -> "tel"
            "ml" -> "mal"
            "kn" -> "kan"
            "bn" -> "ben"
            "ur" -> "urd"
            else -> null
        }
    }

    private fun languageDisplayName(code: String): String {
        return when (normalizeLangCode(code)) {
            "en" -> "English"
            "hi" -> "Hindi"
            "es" -> "Spanish"
            "fr" -> "French"
            "de" -> "German"
            "ja" -> "Japanese"
            "ko" -> "Korean"
            "zh" -> "Chinese"
            "it" -> "Italian"
            "ru" -> "Russian"
            "pt" -> "Portuguese"
            "vi" -> "Vietnamese"
            "ar" -> "Arabic"
            "mr" -> "Marathi"
            "pa" -> "Punjabi"
            "th" -> "Thai"
            "hu" -> "Hungarian"
            "no" -> "Norwegian"
            "ta" -> "Tamil"
            "te" -> "Telugu"
            "ml" -> "Malayalam"
            "kn" -> "Kannada"
            "bn" -> "Bengali"
            "ur" -> "Urdu"
            else -> code.uppercase()
        }
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)
        ) {
            enterPictureInPictureMode(PictureInPictureParams.Builder().build())
        }
    }

    override fun onPictureInPictureModeChanged(isInPictureInPictureMode: Boolean, newConfig: Configuration) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        hudOverlay.visibility = if (!isInPictureInPictureMode && hudVisible && !isLocked) View.VISIBLE else View.GONE
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        if (modalContainer.visibility == View.VISIBLE || isLocked) {
            return super.onKeyDown(keyCode, event)
        }
        return when (keyCode) {
            KeyEvent.KEYCODE_DPAD_CENTER,
            KeyEvent.KEYCODE_ENTER,
            KeyEvent.KEYCODE_SPACE,
            KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> {
                if (currentFocus == null || currentFocus === playerView || currentFocus === rootLayout) {
                    player?.let { p -> if (p.isPlaying) p.pause() else p.play() }
                    setHudVisibility(true)
                    true
                } else {
                    super.onKeyDown(keyCode, event)
                }
            }
            KeyEvent.KEYCODE_DPAD_LEFT,
            KeyEvent.KEYCODE_MEDIA_REWIND -> {
                if (currentFocus == null || currentFocus === playerView || currentFocus === rootLayout) {
                    seekRelative(-10_000L)
                    showOsd("-10s")
                    setHudVisibility(true)
                    true
                } else {
                    super.onKeyDown(keyCode, event)
                }
            }
            KeyEvent.KEYCODE_DPAD_RIGHT,
            KeyEvent.KEYCODE_MEDIA_FAST_FORWARD -> {
                if (currentFocus == null || currentFocus === playerView || currentFocus === rootLayout) {
                    seekRelative(10_000L)
                    showOsd("+10s")
                    setHudVisibility(true)
                    true
                } else {
                    super.onKeyDown(keyCode, event)
                }
            }
            KeyEvent.KEYCODE_DPAD_UP,
            KeyEvent.KEYCODE_DPAD_DOWN -> {
                setHudVisibility(true)
                super.onKeyDown(keyCode, event)
            }
            else -> super.onKeyDown(keyCode, event)
        }
    }

    override fun onStop() {
        super.onStop()
        if (!isInPictureInPictureMode) {
            player?.pause()
        }
    }

    override fun finish() {
        handler.removeCallbacksAndMessages(null)
        val currentSec = (remuxBaseOffsetMs + max(0L, player?.currentPosition ?: 0L)) / 1000.0
        val rawDur = max(0L, player?.duration ?: 0L)
        val durationSec = if (rawDur > 0L) (remuxBaseOffsetMs + rawDur) / 1000.0 else 0.0
        val completed = durationSec > 0 && (currentSec / durationSec) >= 0.92
        val result = Intent().apply {
            putExtra(RESULT_POSITION_SECONDS, currentSec)
            putExtra(RESULT_COMPLETED, completed)
            putExtra(RESULT_SELECTED_AUDIO_LANG, primaryAudioLanguage)
            putExtra(RESULT_SELECTED_SUB_LANG, preferredSubLang)
            putExtra(RESULT_SELECTED_SUB_SIZE, preferredSubSize)
            putExtra(RESULT_SELECTED_QUALITY, if (selectedMaxHeight > 0) "${selectedMaxHeight}p" else "auto")
            selectedEpisodeResultId?.let { putExtra(RESULT_SELECTED_EPISODE_ID, it) }
        }
        setResult(Activity.RESULT_OK, result)
        super.finish()
    }

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        mediaSession?.release()
        mediaSession = null
        player?.release()
        player = null
        super.onDestroy()
    }

    companion object {
        const val EXTRA_CONTENT_TYPE = "contentType"
        const val EXTRA_CONTENT_ID = "contentId"
        const val EXTRA_TITLE = "title"
        const val EXTRA_SUBTITLE_TEXT = "subtitleText"
        const val EXTRA_STREAM_URL = "streamUrl"
        const val EXTRA_CACHE_KEY = "cacheKey"
        const val EXTRA_FORMAT = "format"
        const val EXTRA_QUALITY_LABEL = "qualityLabel"
        const val EXTRA_AUDIO_LANGUAGE = "audioLanguage"
        const val EXTRA_AUDIO_TRACKS_JSON = "audioTracksJson"
        const val EXTRA_AVAILABLE_STREAMS_JSON = "availableStreamsJson"
        const val EXTRA_PREFERRED_SUB_LANG = "preferredSubtitleLanguage"
        const val EXTRA_PREFERRED_SUB_SIZE = "preferredSubtitleSize"
        const val EXTRA_PREFERRED_QUALITY = "preferredQuality"
        const val EXTRA_START_SECONDS = "startSeconds"
        const val EXTRA_SUBTITLES_JSON = "subtitlesJson"
        const val EXTRA_EPISODES_JSON = "episodesJson"
        const val EXTRA_NEXT_EPISODE_ID = "nextEpisodeId"
        const val EXTRA_NEXT_EPISODE_TITLE = "nextEpisodeTitle"
        const val RESULT_POSITION_SECONDS = "lastPositionSeconds"
        const val RESULT_COMPLETED = "completed"
        const val RESULT_SELECTED_EPISODE_ID = "selectedEpisodeId"
        const val RESULT_SELECTED_AUDIO_LANG = "selectedAudioLanguage"
        const val RESULT_SELECTED_SUB_LANG = "selectedSubtitleLanguage"
        const val RESULT_SELECTED_SUB_SIZE = "selectedSubtitleSize"
        const val RESULT_SELECTED_QUALITY = "selectedQualityPreference"
    }
}
