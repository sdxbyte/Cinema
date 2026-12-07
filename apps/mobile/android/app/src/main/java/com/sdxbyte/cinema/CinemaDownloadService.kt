package com.sdxbyte.cinema

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.net.Uri
import android.os.Build
import androidx.annotation.OptIn
import androidx.media3.common.util.UnstableApi
import androidx.media3.database.StandaloneDatabaseProvider
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.cache.Cache
import androidx.media3.datasource.cache.CacheDataSource
import androidx.media3.datasource.cache.NoOpCacheEvictor
import androidx.media3.datasource.cache.SimpleCache
import androidx.media3.exoplayer.offline.Download
import androidx.media3.exoplayer.offline.DownloadManager
import androidx.media3.exoplayer.offline.DownloadNotificationHelper
import androidx.media3.exoplayer.offline.DownloadRequest
import androidx.media3.exoplayer.offline.DownloadService
import androidx.media3.exoplayer.scheduler.PlatformScheduler
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

@OptIn(UnstableApi::class)
class CinemaDownloadService : DownloadService(
    FOREGROUND_NOTIFICATION_ID,
    DEFAULT_FOREGROUND_NOTIFICATION_UPDATE_INTERVAL,
    CHANNEL_ID,
    R.string.download_channel_name,
    0
) {
    override fun onCreate() {
        CinemaDownloadStore.ensureSilentNotificationChannel(this)
        super.onCreate()
    }

    override fun getDownloadManager(): DownloadManager {
        return CinemaDownloadStore.getDownloadManager(this)
    }

    override fun getScheduler(): PlatformScheduler {
        return PlatformScheduler(this, JOB_ID)
    }

    override fun getForegroundNotification(
        downloads: MutableList<Download>,
        notMetRequirements: Int
    ): Notification {
        return CinemaDownloadStore.getNotificationHelper(this).buildProgressNotification(
            this,
            android.R.drawable.stat_sys_download,
            null,
            null,
            downloads,
            notMetRequirements
        )
    }

    companion object {
        private const val FOREGROUND_NOTIFICATION_ID = 1001
        private const val JOB_ID = 1002
        const val CHANNEL_ID = "cinema_downloads"
    }
}

@OptIn(UnstableApi::class)
object CinemaDownloadStore {
    @Volatile
    private var downloadManager: DownloadManager? = null
    @Volatile
    private var downloadCache: Cache? = null
    @Volatile
    private var notificationHelper: DownloadNotificationHelper? = null
    private val subtitleExecutor = Executors.newSingleThreadExecutor()

    private fun safeId(raw: String): String =
        raw.replace(Regex("[^a-zA-Z0-9._-]"), "_").take(80).ifBlank { "asset" }

    fun ensureSilentNotificationChannel(context: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (nm.getNotificationChannel(CinemaDownloadService.CHANNEL_ID) == null) {
                val ch = NotificationChannel(
                    CinemaDownloadService.CHANNEL_ID,
                    context.getString(R.string.download_channel_name),
                    NotificationManager.IMPORTANCE_LOW
                ).apply {
                    setShowBadge(false)
                    enableVibration(false)
                    setSound(null, null)
                }
                nm.createNotificationChannel(ch)
            }
        }
    }

    fun getOfflineMediaDir(context: Context): File {
        val dir = File(context.filesDir, "cinema_offline_media")
        if (!dir.exists()) dir.mkdirs()
        return dir
    }

    fun getOfflineSubsRoot(context: Context): File {
        val dir = File(context.filesDir, "cinema_offline_subs")
        if (!dir.exists()) dir.mkdirs()
        return dir
    }

    fun getOfflineSubsDir(context: Context, assetId: String): File {
        return File(getOfflineSubsRoot(context), safeId(assetId))
    }

    fun getOfflineStorageUsedBytes(context: Context): Long {
        val mediaBytes = getOfflineMediaDir(context).walkTopDown().filter { it.isFile }.sumOf { it.length() }
        val fastBytes = CinemaFastDownloader.getUsedBytes(context)
        val subsBytes = getOfflineSubsRoot(context).walkTopDown().filter { it.isFile }.sumOf { it.length() }
        return mediaBytes + fastBytes + subsBytes
    }

    fun getDownloadCache(context: Context): Cache {
        return downloadCache ?: synchronized(this) {
            downloadCache ?: run {
                // Strictly private APK internal storage (never external Downloads) with NoOpCacheEvictor = zero expiry
                val downloadDir = getOfflineMediaDir(context)
                val dbProvider = StandaloneDatabaseProvider(context)
                SimpleCache(downloadDir, NoOpCacheEvictor(), dbProvider).also {
                    downloadCache = it
                }
            }
        }
    }

    fun getCacheDataSourceFactory(context: Context): CacheDataSource.Factory {
        val httpFactory = DefaultHttpDataSource.Factory()
            .setUserAgent("CINEMA/1.0")
            .setConnectTimeoutMs(10_000)
            .setReadTimeoutMs(12_000)
            .setAllowCrossProtocolRedirects(true)
        // Wrap HTTP factory in DefaultDataSource so both local file:// downloads and remote HTTPS URLs play cleanly
        val upstream = DefaultDataSource.Factory(context.applicationContext, httpFactory)
        return CacheDataSource.Factory()
            .setCache(getDownloadCache(context))
            .setUpstreamDataSourceFactory(upstream)
            .setCacheWriteDataSinkFactory(null)
            .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)
    }

    fun getDownloadManager(context: Context): DownloadManager {
        return downloadManager ?: synchronized(this) {
            downloadManager ?: run {
                val dbProvider = StandaloneDatabaseProvider(context)
                val upstream = DefaultHttpDataSource.Factory()
                    .setUserAgent("CINEMA/1.0")
                    .setConnectTimeoutMs(10_000)
                    .setReadTimeoutMs(12_000)
                    .setAllowCrossProtocolRedirects(true)
                val manager = DownloadManager(
                    context,
                    dbProvider,
                    getDownloadCache(context),
                    upstream,
                    Executors.newFixedThreadPool(10)
                )
                manager.maxParallelDownloads = 4
                downloadManager = manager
                manager
            }
        }
    }

    fun getNotificationHelper(context: Context): DownloadNotificationHelper {
        return notificationHelper ?: synchronized(this) {
            notificationHelper ?: DownloadNotificationHelper(context, CinemaDownloadService.CHANNEL_ID).also {
                notificationHelper = it
            }
        }
    }

    fun buildRequest(assetId: String, url: String, title: String): DownloadRequest {
        return DownloadRequest.Builder(assetId, Uri.parse(url))
            .setCustomCacheKey(assetId)
            .setData(title.toByteArray(Charsets.UTF_8))
            .build()
    }

    fun isSafeDownloadUrl(url: String): Boolean {
        val parsed = Uri.parse(url)
        val scheme = parsed.scheme?.lowercase() ?: return false
        val host = parsed.host?.lowercase() ?: return false
        if (scheme == "https") return true
        return scheme == "http" && (host == "localhost" || host == "127.0.0.1" || host == "10.0.2.2")
    }

    private fun srtToVtt(raw: String): String {
        val normalized = raw.replace("\uFEFF", "").replace("\r\n", "\n").replace("\r", "\n").trim()
        if (normalized.startsWith("WEBVTT", ignoreCase = true)) {
            return "$normalized\n"
        }
        val blocks = normalized.split(Regex("""\n{2,}"""))
        val out = StringBuilder("WEBVTT\n\n")
        for (block in blocks) {
            val lines = block.split("\n").map { it.trimEnd() }.filter { it.isNotBlank() }
            if (lines.isEmpty()) continue
            var startIdx = 0
            if (lines.size >= 2 && lines[0].trim().all { it.isDigit() } && lines[1].contains("-->")) {
                startIdx = 1
            }
            val timingLine = lines.getOrNull(startIdx) ?: continue
            if (!timingLine.contains("-->")) continue
            val normTiming = timingLine
                .replace(Regex("""(\d{1,2}):(\d{2}:\d{2})[,.](\d{3})""")) { mr ->
                    val h = mr.groupValues[1].padStart(2, '0')
                    "$h:${mr.groupValues[2]}.${mr.groupValues[3]}"
                }
                .replace(Regex("""(^|\s)(\d{1,2}:\d{2})[,.](\d{3})""")) { mr ->
                    "${mr.groupValues[1]}00:${mr.groupValues[2]}.${mr.groupValues[3]}"
                }
            val textLines = lines.drop(startIdx + 1)
            if (textLines.isEmpty()) continue
            out.append(normTiming).append('\n').append(textLines.joinToString("\n")).append("\n\n")
        }
        return out.toString()
    }

    fun saveOfflineSubtitles(context: Context, assetId: String, subtitles: JSONArray) {
        if (subtitles.length() == 0) return
        val appContext = context.applicationContext
        subtitleExecutor.execute {
            try {
                val assetSubsDir = getOfflineSubsDir(appContext, assetId)
                if (!assetSubsDir.exists()) assetSubsDir.mkdirs()
                val manifest = JSONArray()
                val seenLangs = mutableSetOf<String>()

                val prioritized = (0 until subtitles.length())
                    .mapNotNull { idx -> subtitles.optJSONObject(idx)?.let { idx to it } }
                    .sortedBy { (_, obj) ->
                        val rawLang = obj.optString("languageCode", "en").ifBlank { "en" }.trim().lowercase()
                        when {
                            rawLang == "en" || rawLang == "eng" || rawLang.startsWith("en-") -> 0
                            rawLang == "hi" || rawLang == "hin" || rawLang.startsWith("hi-") -> 1
                            else -> 2
                        }
                    }

                for ((i, obj) in prioritized) {
                    val rawUrl = obj.optString("url").trim()
                    if (!isSafeDownloadUrl(rawUrl)) continue

                    val rawLang = obj.optString("languageCode", "en").ifBlank { "en" }.trim().lowercase()
                    val lang = when (rawLang) {
                        "eng" -> "en"
                        "hin" -> "hi"
                        "spa" -> "es"
                        "fra", "fre" -> "fr"
                        "deu", "ger" -> "de"
                        else -> rawLang.substringBefore("-").substringBefore("_")
                    }
                    if (seenLangs.contains(lang)) continue
                    val label = obj.optString("label", lang).ifBlank { lang }

                    val conn = (URL(rawUrl).openConnection() as HttpURLConnection).apply {
                        connectTimeout = 10_000
                        readTimeout = 10_000
                        instanceFollowRedirects = true
                        setRequestProperty("User-Agent", "CINEMA/1.0")
                    }
                    try {
                        if (conn.responseCode !in 200..299) continue
                        val rawText = conn.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
                            val sb = StringBuilder()
                            val buf = CharArray(8192)
                            var total = 0
                            while (total < 2_000_000) {
                                val read = reader.read(buf)
                                if (read == -1) break
                                sb.append(buf, 0, read)
                                total += read
                            }
                            sb.toString()
                        }
                        if (rawText.isBlank()) continue
                        val vttText = srtToVtt(rawText)
                        val outFile = File(assetSubsDir, "${i}_${safeId(lang)}.vtt")
                        outFile.writeText(vttText, Charsets.UTF_8)
                        seenLangs.add(lang)
                        manifest.put(JSONObject().apply {
                            put("languageCode", lang)
                            put("label", label)
                            put("url", Uri.fromFile(outFile).toString())
                        })
                    } finally {
                        conn.disconnect()
                    }
                }

                if (manifest.length() > 0) {
                    File(assetSubsDir, "index.json").writeText(manifest.toString(), Charsets.UTF_8)
                }
            } catch (_: Exception) {
                // Non-fatal if optional subtitle caching encounters transient error
            }
        }
    }

    fun readOfflineSubtitles(context: Context, assetId: String): JSONArray {
        return try {
            val assetSubsDir = getOfflineSubsDir(context, assetId)
            val indexFile = File(assetSubsDir, "index.json")
            if (!indexFile.exists()) return JSONArray()
            val raw = indexFile.readText(Charsets.UTF_8)
            val arr = JSONArray(raw)
            val verified = JSONArray()
            val dirCanonical = assetSubsDir.canonicalPath
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val fileUri = Uri.parse(obj.optString("url"))
                val filePath = fileUri.path ?: continue
                val target = File(filePath)
                if (target.exists() && target.canonicalPath.startsWith(dirCanonical)) {
                    verified.put(obj)
                }
            }
            verified
        } catch (_: Exception) {
            JSONArray()
        }
    }

    fun deleteAssetSubtitles(context: Context, assetId: String) {
        try {
            val dir = getOfflineSubsDir(context, assetId)
            if (dir.exists()) dir.deleteRecursively()
        } catch (_: Exception) {
        }
    }
}
