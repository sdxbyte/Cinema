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

@OptIn(UnstableApi::class)
@CapacitorPlugin(name = "CinemaMedia3")
class CinemaMedia3Plugin : Plugin() {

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
        }
        call.resolve(ret)
    }

    @PluginMethod
    fun enqueueDownload(call: PluginCall) {
        val assetId = call.getString("assetId")
        val downloadUrl = call.getString("downloadUrl")
        val title = call.getString("title") ?: "CINEMA Title"
        if (assetId.isNullOrBlank() || downloadUrl.isNullOrBlank()) {
            call.reject("assetId and downloadUrl are required")
            return
        }
        if (!CinemaDownloadStore.isSafeDownloadUrl(downloadUrl)) {
            call.reject("Unsupported downloadUrl protocol or host")
            return
        }
        val request = CinemaDownloadStore.buildRequest(assetId, downloadUrl, title)
        DownloadService.sendAddDownload(context, CinemaDownloadService::class.java, request, false)

        val subsArray = call.getArray("subtitles")
        if (subsArray != null && subsArray.length() > 0) {
            CinemaDownloadStore.saveOfflineSubtitles(context, assetId, JSONArray(subsArray.toString()))
        }
        call.resolve(JSObject().put("queued", true))
    }

    @PluginMethod
    fun pauseDownload(call: PluginCall) {
        val assetId = call.getString("assetId") ?: return call.reject("assetId is required")
        DownloadService.sendSetStopReason(context, CinemaDownloadService::class.java, assetId, 1, false)
        call.resolve()
    }

    @PluginMethod
    fun resumeDownload(call: PluginCall) {
        val assetId = call.getString("assetId") ?: return call.reject("assetId is required")
        DownloadService.sendSetStopReason(context, CinemaDownloadService::class.java, assetId, Download.STOP_REASON_NONE, false)
        call.resolve()
    }

    @PluginMethod
    fun removeDownload(call: PluginCall) {
        val assetId = call.getString("assetId") ?: return call.reject("assetId is required")
        DownloadService.sendRemoveDownload(context, CinemaDownloadService::class.java, assetId, false)
        CinemaDownloadStore.deleteAssetSubtitles(context, assetId)
        call.resolve()
    }

    @PluginMethod
    fun getDownloads(call: PluginCall) {
        val manager = CinemaDownloadStore.getDownloadManager(context)
        val cursor = manager.downloadIndex.getDownloads()
        val items = JSArray()
        cursor.use {
            while (it.moveToNext()) {
                val dl = it.download
                val status = when (dl.state) {
                    Download.STATE_COMPLETED -> "completed"
                    Download.STATE_DOWNLOADING -> "downloading"
                    Download.STATE_FAILED -> "failed"
                    Download.STATE_STOPPED -> "paused"
                    else -> "queued"
                }
                val title = dl.request.data.takeIf { it.isNotEmpty() }?.toString(Charsets.UTF_8) ?: dl.request.id
                val subsRaw = CinemaDownloadStore.readOfflineSubtitles(context, dl.request.id)
                val subsJs = JSArray()
                for (i in 0 until subsRaw.length()) {
                    val s = subsRaw.optJSONObject(i) ?: continue
                    subsJs.put(JSObject().apply {
                        put("languageCode", s.optString("languageCode", "en"))
                        put("label", s.optString("label", "English"))
                        put("url", s.optString("url", ""))
                    })
                }
                val pct = if (dl.percentDownloaded >= 0f) dl.percentDownloaded.toDouble() else 0.0
                val obj = JSObject().apply {
                    put("assetId", dl.request.id)
                    put("title", title)
                    put("status", status)
                    put("bytesDownloaded", dl.bytesDownloaded)
                    put("totalBytes", dl.contentLength)
                    put("percentDownloaded", pct)
                    put("localUri", dl.request.uri.toString())
                    put("cacheKey", dl.request.customCacheKey ?: dl.request.id)
                    put("subtitles", subsJs)
                }
                items.put(obj)
            }
        }
        call.resolve(JSObject().put("items", items))
    }

    @PluginMethod
    fun getStorageInfo(call: PluginCall) {
        val internalDir: File = context.filesDir
        val stat = StatFs(internalDir.absolutePath)
        val available = stat.availableBytes
        val used = CinemaDownloadStore.getOfflineStorageUsedBytes(context)
        call.resolve(JSObject().put("availableBytes", available).put("usedBytes", used))
    }
}
