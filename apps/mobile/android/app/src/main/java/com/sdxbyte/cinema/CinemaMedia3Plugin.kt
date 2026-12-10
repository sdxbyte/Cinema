package com.sdxbyte.cinema

import android.content.Intent
import android.os.StatFs
import androidx.activity.result.ActivityResult
import androidx.annotation.OptIn
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.offline.Download
import androidx.media3.exoplayer.offline.DownloadService
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONArray
import java.io.File
import java.util.concurrent.Executors

@OptIn(UnstableApi::class)
@CapacitorPlugin(name = "CinemaMedia3")
class CinemaMedia3Plugin : Plugin() {

    private val updaterExecutor = Executors.newSingleThreadExecutor()

    private fun normalizeEnHiLang(raw: String?): String? {
        val clean = (raw ?: "").trim().lowercase(java.util.Locale.US)
        if (clean.isBlank()) return null
        if (Regex("""\b(?:english|eng)\b""").containsMatchIn(clean) || clean == "en" || clean.startsWith("en-") || clean.startsWith("en_")) {
            return "en"
        }
        if (Regex("""\b(?:hindi|hin)\b""").containsMatchIn(clean) || clean == "hi" || clean.startsWith("hi-") || clean.startsWith("hi_")) {
            return "hi"
        }
        return null
    }

    override fun load() {
        super.load()
        updaterExecutor.execute {
            CinemaUpdater.cleanupInstalledUpdateApk(context)
            CinemaFastDownloader.recoverInterruptedDownloads(context)
        }
    }

    @PluginMethod
    fun playMedia(call: PluginCall) {
        val streamUrl = call.getString("streamUrl")
        if (streamUrl.isNullOrBlank()) {
            call.reject("streamUrl is required")
            return
        }
        val cacheKey = call.getString("cacheKey") ?: ""
        var subsJson = call.getArray("subtitles")?.toString() ?: "[]"
        if ((subsJson == "[]" || subsJson.isBlank()) && cacheKey.isNotBlank()) {
            val localSubs = CinemaDownloadStore.readOfflineSubtitles(context, cacheKey)
            if (localSubs.length() > 0) {
                subsJson = localSubs.toString()
            }
        }
        val episodesJson = call.getArray("episodes")?.toString() ?: "[]"
        val audioTracksJson = call.getArray("audioTracks")?.toString() ?: "[]"
        val availableStreamsJson = call.getArray("availableStreams")?.toString() ?: "[]"
        val nextEpObj = call.getObject("nextEpisode")

        val intent = Intent(context, CinemaPlayerActivity::class.java).apply {
            putExtra(CinemaPlayerActivity.EXTRA_CONTENT_TYPE, call.getString("contentType") ?: "movie")
            putExtra(CinemaPlayerActivity.EXTRA_CONTENT_ID, call.getString("contentId") ?: "")
            putExtra(CinemaPlayerActivity.EXTRA_TITLE, call.getString("title") ?: "CINEMA")
            putExtra(CinemaPlayerActivity.EXTRA_SUBTITLE_TEXT, call.getString("subtitleText") ?: "")
            putExtra(CinemaPlayerActivity.EXTRA_STREAM_URL, streamUrl)
            putExtra(CinemaPlayerActivity.EXTRA_CACHE_KEY, cacheKey)
            putExtra(CinemaPlayerActivity.EXTRA_FORMAT, call.getString("format") ?: "mp4")
            putExtra(CinemaPlayerActivity.EXTRA_QUALITY_LABEL, call.getString("qualityLabel") ?: "HD")
            putExtra(CinemaPlayerActivity.EXTRA_AUDIO_LANGUAGE, call.getString("audioLanguage") ?: "en")
            putExtra(CinemaPlayerActivity.EXTRA_AUDIO_TRACKS_JSON, audioTracksJson)
            putExtra(CinemaPlayerActivity.EXTRA_AVAILABLE_STREAMS_JSON, availableStreamsJson)
            putExtra(CinemaPlayerActivity.EXTRA_PREFERRED_SUB_LANG, call.getString("preferredSubtitleLanguage") ?: "en")
            putExtra(CinemaPlayerActivity.EXTRA_PREFERRED_SUB_SIZE, call.getString("preferredSubtitleSize") ?: "medium")
            putExtra(CinemaPlayerActivity.EXTRA_PREFERRED_QUALITY, call.getString("preferredQuality") ?: "auto")
            putExtra(CinemaPlayerActivity.EXTRA_START_SECONDS, call.getDouble("startPositionSeconds") ?: 0.0)
            putExtra(CinemaPlayerActivity.EXTRA_SUBTITLES_JSON, subsJson)
            putExtra(CinemaPlayerActivity.EXTRA_EPISODES_JSON, episodesJson)
            if (nextEpObj != null) {
                putExtra(CinemaPlayerActivity.EXTRA_NEXT_EPISODE_ID, nextEpObj.getString("id") ?: "")
                putExtra(CinemaPlayerActivity.EXTRA_NEXT_EPISODE_TITLE, nextEpObj.getString("title") ?: "")
            }
        }
        startActivityForResult(call, intent, "handlePlaybackResult")
    }

    @ActivityCallback
    private fun handlePlaybackResult(call: PluginCall?, result: ActivityResult) {
        if (call == null) return
        val data = result.data
        val ret = JSObject().apply {
            put("lastPositionSeconds", data?.getDoubleExtra(CinemaPlayerActivity.RESULT_POSITION_SECONDS, 0.0) ?: 0.0)
            put("completed", data?.getBooleanExtra(CinemaPlayerActivity.RESULT_COMPLETED, false) ?: false)
            val nextEpId = data?.getStringExtra(CinemaPlayerActivity.RESULT_SELECTED_EPISODE_ID)
            if (!nextEpId.isNullOrBlank()) {
                put("selectedEpisodeId", nextEpId)
            }
            val selectedAudio = data?.getStringExtra(CinemaPlayerActivity.RESULT_SELECTED_AUDIO_LANG)
            if (!selectedAudio.isNullOrBlank()) {
                put("selectedAudioLanguage", selectedAudio)
            }
            val selectedSub = data?.getStringExtra(CinemaPlayerActivity.RESULT_SELECTED_SUB_LANG)
            if (!selectedSub.isNullOrBlank()) {
                put("selectedSubtitleLanguage", selectedSub)
            }
            val selectedSubSize = data?.getStringExtra(CinemaPlayerActivity.RESULT_SELECTED_SUB_SIZE)
            if (!selectedSubSize.isNullOrBlank()) {
                put("selectedSubtitleSize", selectedSubSize)
            }
            val selectedQuality = data?.getStringExtra(CinemaPlayerActivity.RESULT_SELECTED_QUALITY)
            if (!selectedQuality.isNullOrBlank()) {
                put("selectedQualityPreference", selectedQuality)
            }
        }
        call.resolve(ret)
    }

    @PluginMethod
    fun enqueueDownload(call: PluginCall) {
        val assetId = call.getString("assetId")
        val downloadUrl = call.getString("downloadUrl")
        val title = call.getString("title") ?: "CINEMA Title"
        val format = call.getString("format") ?: "mp4"
        val totalBytes = (call.getDouble("totalBytes") ?: 0.0).toLong()
        val checksumSha256 = call.getString("checksumSha256")
        if (assetId.isNullOrBlank() || downloadUrl.isNullOrBlank()) {
            call.reject("assetId and downloadUrl are required")
            return
        }
        if (!CinemaDownloadStore.isSafeDownloadUrl(downloadUrl)) {
            call.reject("Unsupported downloadUrl protocol or host")
            return
        }

        val rawSubsArray = call.getArray("subtitles")
        val subsArray = JSONArray()
        if (rawSubsArray != null) {
            for (i in 0 until rawSubsArray.length()) {
                val obj = rawSubsArray.optJSONObject(i) ?: continue
                if (normalizeEnHiLang(obj.optString("languageCode", "")) != null) {
                    subsArray.put(obj)
                }
            }
        }
        if (subsArray.length() > 0) {
            CinemaDownloadStore.saveOfflineSubtitles(context, assetId, subsArray)
        }

        val tracksList = mutableListOf<String>()
        val tracksJs = call.getArray("audioTracks")
        var hadNonEnHiOnly = false
        if (tracksJs != null && tracksJs.length() > 0) {
            for (i in 0 until tracksJs.length()) {
                val lang = tracksJs.optString(i, "").trim()
                val norm = normalizeEnHiLang(lang)
                if (norm != null && !tracksList.contains(norm)) tracksList.add(norm)
            }
            if (tracksList.isEmpty()) hadNonEnHiOnly = true
        }
        if (hadNonEnHiOnly) {
            call.reject("Only English and Hindi spoken titles are permitted for offline download")
            return
        }

        val wifiOnly = call.getBoolean("wifiOnly") ?: false
        val extraAudioList = mutableListOf<CinemaFastDownloader.ExtraAudioStreamSpec>()
        val extraJs = call.getArray("extraAudioStreams")
        if (extraJs != null) {
            for (i in 0 until extraJs.length()) {
                val eo = extraJs.optJSONObject(i) ?: continue
                val exLang = normalizeEnHiLang(eo.optString("languageCode", "")) ?: continue
                val exUrl = eo.optString("downloadUrl", "").trim()
                if (exUrl.isNotEmpty() && CinemaDownloadStore.isSafeDownloadUrl(exUrl)) {
                    extraAudioList.add(
                        CinemaFastDownloader.ExtraAudioStreamSpec(
                            languageCode = exLang,
                            label = eo.optString("label").takeIf { it.isNotBlank() },
                            url = exUrl,
                            format = eo.optString("format", "mp4"),
                            qualityLabel = eo.optString("qualityLabel").takeIf { it.isNotBlank() },
                            totalBytes = eo.optLong("totalBytes", 0L)
                        )
                    )
                }
            }
        }

        if (CinemaFastDownloader.supportsProgressiveFastDownload(format, downloadUrl)) {
            CinemaFastDownloader.enqueue(
                context = context,
                assetId = assetId,
                title = title,
                url = downloadUrl,
                format = format,
                hintTotalBytes = totalBytes,
                expectedSha256 = checksumSha256,
                contentType = call.getString("contentType") ?: "movie",
                contentId = call.getString("contentId") ?: assetId,
                posterUrl = call.getString("posterUrl"),
                quality = call.getString("quality") ?: "720p",
                audioTracks = tracksList,
                seriesId = call.getString("seriesId"),
                seriesTitle = call.getString("seriesTitle"),
                seasonNumber = call.getInt("seasonNumber"),
                episodeNumber = call.getInt("episodeNumber"),
                wifiOnly = wifiOnly,
                extraAudioStreams = extraAudioList
            )
        } else {
            val request = CinemaDownloadStore.buildRequest(assetId, downloadUrl, title)
            DownloadService.sendAddDownload(context, CinemaDownloadService::class.java, request, false)
        }

        call.resolve(JSObject().put("queued", true))
    }

    @PluginMethod
    fun pauseDownload(call: PluginCall) {
        val assetId = call.getString("assetId") ?: return call.reject("assetId is required")
        val pausedFast = CinemaFastDownloader.pause(context, assetId)
        if (!pausedFast) {
            DownloadService.sendSetStopReason(context, CinemaDownloadService::class.java, assetId, 1, false)
        }
        call.resolve()
    }

    @PluginMethod
    fun resumeDownload(call: PluginCall) {
        val assetId = call.getString("assetId") ?: return call.reject("assetId is required")
        val resumedFast = CinemaFastDownloader.resume(context, assetId)
        if (!resumedFast) {
            DownloadService.sendSetStopReason(context, CinemaDownloadService::class.java, assetId, Download.STOP_REASON_NONE, false)
        }
        call.resolve()
    }

    @PluginMethod
    fun removeDownload(call: PluginCall) {
        val assetId = call.getString("assetId") ?: return call.reject("assetId is required")
        val removedFast = CinemaFastDownloader.remove(context, assetId)
        if (!removedFast) {
            DownloadService.sendRemoveDownload(context, CinemaDownloadService::class.java, assetId, false)
            CinemaDownloadStore.deleteAssetSubtitles(context, assetId)
        }
        call.resolve()
    }

    @PluginMethod
    fun getDownloads(call: PluginCall) {
        val items = JSArray()
        val seenIds = mutableSetOf<String>()

        // 1. Multi-segment fast downloads stored privately in filesDir/cinema_offline_fast
        for (fast in CinemaFastDownloader.listEntries(context)) {
            val filteredFastTracks = fast.audioTracks.mapNotNull { normalizeEnHiLang(it) }.distinct()
            if (fast.audioTracks.isNotEmpty() && filteredFastTracks.isEmpty()) continue
            seenIds.add(fast.assetId)
            val pct = if (fast.totalBytes > 0L) {
                ((fast.bytesDownloaded * 100.0) / fast.totalBytes).coerceIn(0.0, 100.0)
            } else if (fast.status == "completed") 100.0 else 0.0

            val subsJs = buildSubsJsArray(fast.assetId)
            items.put(JSObject().apply {
                put("assetId", fast.assetId)
                put("title", fast.title)
                put("format", fast.format)
                put("contentType", fast.contentType)
                fast.contentId?.let { put("contentId", it) }
                fast.posterUrl?.let { put("posterUrl", it) }
                fast.quality?.let { put("quality", it) }
                if (filteredFastTracks.isNotEmpty()) put("audioTracks", JSArray(filteredFastTracks))
                fast.seriesId?.let { put("seriesId", it) }
                fast.seriesTitle?.let { put("seriesTitle", it) }
                fast.seasonNumber?.let { put("seasonNumber", it) }
                fast.episodeNumber?.let { put("episodeNumber", it) }
                put("status", fast.status)
                put("bytesDownloaded", fast.bytesDownloaded)
                put("totalBytes", fast.totalBytes)
                put("percentDownloaded", pct)
                put("speedBytesPerSec", fast.speedBytesPerSec)
                put("etaSeconds", fast.etaSeconds)
                put("supportsParallelSegments", fast.supportsRanges)
                put("localUri", fast.localPath ?: fast.url)
                put("cacheKey", fast.assetId)
                val extrasCompleted = fast.extraAudioStreams.filter {
                    !it.localPath.isNullOrBlank() && normalizeEnHiLang(it.languageCode) != null
                }
                if (extrasCompleted.isNotEmpty()) {
                    val exArr = JSArray()
                    for (ex in extrasCompleted) {
                        exArr.put(JSObject().apply {
                            put("languageCode", normalizeEnHiLang(ex.languageCode) ?: ex.languageCode)
                            ex.label?.let { put("label", it) }
                            put("localUri", ex.localPath)
                            put("format", ex.format)
                            ex.qualityLabel?.let { put("qualityLabel", it) }
                            put("fileSizeBytes", ex.totalBytes)
                        })
                    }
                    put("extraAudioStreams", exArr)
                }
                fast.errorMessage?.let { put("errorMessage", it) }
                put("subtitles", subsJs)
            })
        }

        // 2. Adaptive HLS / DASH offline downloads managed by Media3 DownloadManager
        val manager = CinemaDownloadStore.getDownloadManager(context)
        val cursor = manager.downloadIndex.getDownloads()
        cursor.use {
            while (it.moveToNext()) {
                val dl = it.download
                if (seenIds.contains(dl.request.id)) continue
                val status = when (dl.state) {
                    Download.STATE_COMPLETED -> "completed"
                    Download.STATE_DOWNLOADING -> "downloading"
                    Download.STATE_FAILED -> "failed"
                    Download.STATE_STOPPED -> "paused"
                    else -> "queued"
                }
                val title = dl.request.data.takeIf { it.isNotEmpty() }?.toString(Charsets.UTF_8) ?: dl.request.id
                val subsJs = buildSubsJsArray(dl.request.id)
                val pct = if (dl.percentDownloaded >= 0f) dl.percentDownloaded.toDouble() else 0.0
                items.put(JSObject().apply {
                    put("assetId", dl.request.id)
                    put("title", title)
                    put("status", status)
                    put("bytesDownloaded", dl.bytesDownloaded)
                    put("totalBytes", dl.contentLength)
                    put("percentDownloaded", pct)
                    put("speedBytesPerSec", 0)
                    put("localUri", dl.request.uri.toString())
                    put("cacheKey", dl.request.customCacheKey ?: dl.request.id)
                    put("subtitles", subsJs)
                })
            }
        }

        call.resolve(JSObject().put("items", items))
    }

    private fun buildSubsJsArray(assetId: String): JSArray {
        val subsRaw = CinemaDownloadStore.readOfflineSubtitles(context, assetId)
        val subsJs = JSArray()
        for (i in 0 until subsRaw.length()) {
            val s = subsRaw.optJSONObject(i) ?: continue
            val norm = normalizeEnHiLang(s.optString("languageCode", "")) ?: continue
            subsJs.put(JSObject().apply {
                put("languageCode", norm)
                put("label", s.optString("label", if (norm == "hi") "Hindi" else "English"))
                put("url", s.optString("url", ""))
            })
        }
        return subsJs
    }

    @PluginMethod
    fun getStorageInfo(call: PluginCall) {
        val internalDir: File = context.filesDir
        val stat = StatFs(internalDir.absolutePath)
        val available = stat.availableBytes
        val used = CinemaDownloadStore.getOfflineStorageUsedBytes(context)
        call.resolve(JSObject().put("availableBytes", available).put("usedBytes", used))
    }

    // ---------------- GITHUB-BASED IN-APP & OTA UPDATER ----------------

    @PluginMethod
    fun getAppVersion(call: PluginCall) {
        val (_, _, certSha) = CinemaUpdater.getCurrentAppInfo(context)
        val effective = CinemaUpdater.getEffectiveVersion(context)
        call.resolve(JSObject().apply {
            put("versionName", effective.versionName)
            put("versionCode", effective.versionCode)
            put("packageId", context.packageName)
            put("signingCertSha256Prefix", certSha.take(16))
            put("otaActive", effective.otaActive)
            put("nativeHash", CinemaUpdater.getInstalledNativeHash())
        })
    }

    @PluginMethod
    fun checkGitHubUpdate(call: PluginCall) {
        updaterExecutor.execute {
            try {
                val res = CinemaUpdater.checkForUpdate(context)
                call.resolve(JSObject().apply {
                    put("currentVersionName", res.currentVersionName)
                    put("currentVersionCode", res.currentVersionCode)
                    put("latestVersion", res.latestVersion)
                    put("updateAvailable", res.updateAvailable)
                    put("updateKind", res.updateKind)
                    put("releaseNotes", res.releaseNotes)
                    put("releaseUrl", res.releaseUrl)
                    res.apkDownloadUrl?.let { put("apkDownloadUrl", it) }
                    put("apkSizeBytes", res.apkSizeBytes)
                    res.expectedSha256?.let { put("expectedSha256", it) }
                    res.webBundleDownloadUrl?.let { put("webBundleDownloadUrl", it) }
                    put("webBundleSizeBytes", res.webBundleSizeBytes)
                    res.webBundleSha256?.let { put("webBundleSha256", it) }
                    res.publishedAt?.let { put("publishedAt", it) }
                })
            } catch (e: Exception) {
                call.reject(e.message ?: "Unable to check GitHub releases")
            }
        }
    }

    @PluginMethod
    fun downloadGitHubUpdate(call: PluginCall) {
        val apkUrl = call.getString("apkDownloadUrl")
        if (apkUrl.isNullOrBlank()) {
            call.reject("apkDownloadUrl is required")
            return
        }
        val expectedSha256 = call.getString("expectedSha256")
        val targetVersion = call.getString("targetVersion")
        val expectedSizeBytes = (call.getDouble("expectedSizeBytes") ?: 0.0).toLong()
        try {
            CinemaUpdater.startDownload(context, apkUrl, expectedSha256, targetVersion, expectedSizeBytes)
            call.resolve(JSObject().put("started", true))
        } catch (e: Exception) {
            call.reject(e.message ?: "Unable to start update download")
        }
    }

    @PluginMethod
    fun downloadOtaWebBundle(call: PluginCall) {
        val webBundleUrl = call.getString("webBundleDownloadUrl")
        val targetVersion = call.getString("targetVersion")
        if (webBundleUrl.isNullOrBlank() || targetVersion.isNullOrBlank()) {
            call.reject("webBundleDownloadUrl and targetVersion are required")
            return
        }
        val expectedSha256 = call.getString("expectedSha256")
        val expectedSizeBytes = (call.getDouble("expectedSizeBytes") ?: 0.0).toLong()
        try {
            CinemaUpdater.startOtaDownload(context, webBundleUrl, expectedSha256, targetVersion, expectedSizeBytes)
            call.resolve(JSObject().put("started", true))
        } catch (e: Exception) {
            call.reject(e.message ?: "Unable to start live web update download")
        }
    }

    @PluginMethod
    fun getGitHubUpdateProgress(call: PluginCall) {
        val state = CinemaUpdater.getProgress(context)
        call.resolve(JSObject().apply {
            put("status", state.status)
            put("bytesDownloaded", state.bytesDownloaded)
            put("totalBytes", state.totalBytes)
            put("percent", state.percent)
            put("updateKind", state.updateKind)
            put("signatureMismatch", state.signatureMismatch)
            state.errorMessage?.let { put("errorMessage", it) }
            state.readyVersion?.let { put("readyVersion", it) }
        })
    }

    @PluginMethod
    fun applyOtaUpdate(call: PluginCall) {
        val otaPath = CinemaUpdater.getActiveOtaPath(context)
        if (otaPath.isNullOrBlank()) {
            call.resolve(JSObject().put("applied", false))
            return
        }
        CinemaUpdater.markOtaApplied()
        val act = activity
        if (act == null || bridge == null) {
            call.resolve(JSObject().put("applied", false))
            return
        }
        act.runOnUiThread {
            bridge.webView?.clearCache(true)
            bridge.setServerBasePath(otaPath)
            val appUrl = bridge.appUrl
            bridge.webView?.postDelayed({
                if (!appUrl.isNullOrBlank()) {
                    bridge.webView?.loadUrl(appUrl)
                } else {
                    bridge.webView?.reload()
                }
            }, 120L)
        }
        call.resolve(JSObject().put("applied", true))
    }

    @PluginMethod
    fun installGitHubUpdate(call: PluginCall) {
        try {
            val (started, reason) = CinemaUpdater.installDownloadedApk(context, activity)
            call.resolve(JSObject().apply {
                put("started", started)
                put("reason", reason)
            })
        } catch (e: Exception) {
            call.reject(e.message ?: "APK installation failed")
        }
    }
}
