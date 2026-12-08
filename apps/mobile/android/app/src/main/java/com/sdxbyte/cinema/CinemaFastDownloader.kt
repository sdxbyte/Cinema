package com.sdxbyte.cinema

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.URL
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/**
 * High-speed multi-segment parallel HTTP Range downloader stored privately inside
 * `context.filesDir/cinema_offline_fast`. Supports pause, exact segment resume,
 * startup interrupted-download recovery, safe cross-host CDN redirect validation,
 * slow-socket stall recovery, and SHA-256 verification without external storage.
 */
object CinemaFastDownloader {

    private const val CHUNK_THRESHOLD_BYTES = 4L * 1024L * 1024L // 4 MB
    private const val MAX_WORKERS = 12
    private const val SEGMENT_CHUNK_BYTES = 3L * 1024L * 1024L // 3 MB dynamic chunks
    private const val MAX_CHUNK_COUNT = 512
    private const val IO_BUFFER_BYTES = 256 * 1024
    private const val MAX_REDIRECTS = 6
    private const val CONNECT_TIMEOUT_MS = 10_000
    private const val READ_TIMEOUT_MS = 8_000
    private const val STALL_CHECK_AFTER_MS = 5_000L
    private const val MIN_STALL_BYTES_PER_SEC = 48_000L // 48 KB/s fast CDN failover
    private const val STATE_FLUSH_INTERVAL_MS = 900L

    init {
        try {
            System.setProperty("http.maxConnections", "48")
            System.setProperty("http.keepAlive", "true")
        } catch (_: Exception) {
        }
    }

    data class SegmentState(
        val index: Int,
        val start: Long,
        val end: Long,
        @Volatile var downloaded: Long = 0L,
        @Volatile var done: Boolean = false
    ) {
        val length: Long get() = (end - start) + 1L
    }

    data class ExtraAudioStreamSpec(
        val languageCode: String,
        val label: String? = null,
        val url: String,
        val format: String = "mp4",
        val qualityLabel: String? = null,
        val totalBytes: Long = 0L,
        val localPath: String? = null
    )

    data class FastDownloadEntry(
        val assetId: String,
        val title: String,
        val url: String,
        val format: String,
        val totalBytes: Long,
        val bytesDownloaded: Long,
        val status: String, // queued | downloading | paused | completed | failed
        val supportsRanges: Boolean,
        val expectedSha256: String?,
        val localPath: String?,
        val errorMessage: String?,
        val speedBytesPerSec: Long,
        val etaSeconds: Long,
        val segments: List<SegmentState>,
        val updatedAt: Long,
        val contentType: String = "movie",
        val contentId: String? = null,
        val posterUrl: String? = null,
        val quality: String? = null,
        val audioTracks: List<String> = emptyList(),
        val seriesId: String? = null,
        val seriesTitle: String? = null,
        val seasonNumber: Int? = null,
        val episodeNumber: Int? = null,
        val wifiOnly: Boolean = false,
        val extraAudioStreams: List<ExtraAudioStreamSpec> = emptyList()
    )

    private class ActiveJob(
        val cancelFlag: AtomicBoolean = AtomicBoolean(false),
        val mode: AtomicReference<String> = AtomicReference("pause")
    )

    private val queueExecutor = Executors.newFixedThreadPool(4)
    private val activeJobs = ConcurrentHashMap<String, ActiveJob>()
    private val stateLock = Any()

    private fun safeId(raw: String): String =
        raw.replace(Regex("[^a-zA-Z0-9._-]"), "_").take(80).ifBlank { "asset" }

    fun getFastRootDir(context: Context): File {
        val dir = File(context.filesDir, "cinema_offline_fast")
        if (!dir.exists()) dir.mkdirs()
        return dir
    }

    private fun getAssetDir(context: Context, assetId: String): File {
        val dir = File(getFastRootDir(context), safeId(assetId))
        if (!dir.exists()) dir.mkdirs()
        return dir
    }

    private fun getStateFile(context: Context, assetId: String): File =
        File(getAssetDir(context, assetId), "state.json")

    fun supportsProgressiveFastDownload(format: String, url: String): Boolean {
        val f = format.lowercase()
        val u = url.lowercase()
        if (f == "hls" || f == "dash" || u.contains(".m3u8") || u.contains(".mpd")) {
            return false
        }
        return true
    }

    fun getUsedBytes(context: Context): Long {
        val root = getFastRootDir(context)
        if (!root.exists()) return 0L
        return root.walkTopDown().filter { it.isFile }.sumOf { it.length() }
    }

    fun readEntry(context: Context, assetId: String): FastDownloadEntry? {
        val stateFile = getStateFile(context, assetId)
        if (!stateFile.exists()) return null
        return try {
            parseState(JSONObject(stateFile.readText(Charsets.UTF_8)))
        } catch (_: Exception) {
            null
        }
    }

    private fun listRawEntries(context: Context): List<FastDownloadEntry> {
        val root = getFastRootDir(context)
        val dirs = root.listFiles()?.filter { it.isDirectory } ?: return emptyList()
        val out = mutableListOf<FastDownloadEntry>()
        for (dir in dirs) {
            val sf = File(dir, "state.json")
            if (!sf.exists()) continue
            try {
                out.add(parseState(JSONObject(sf.readText(Charsets.UTF_8))))
            } catch (_: Exception) {
            }
        }
        return out.sortedByDescending { it.updatedAt }
    }

    fun listEntries(context: Context): List<FastDownloadEntry> {
        return listRawEntries(context).map { parsed ->
            if ((parsed.status == "downloading" || parsed.status == "queued") && !activeJobs.containsKey(parsed.assetId)) {
                parsed.copy(status = "paused", speedBytesPerSec = 0L, etaSeconds = 0L)
            } else {
                parsed
            }
        }
    }

    fun enqueue(
        context: Context,
        assetId: String,
        title: String,
        url: String,
        format: String,
        hintTotalBytes: Long,
        expectedSha256: String?,
        contentType: String = "movie",
        contentId: String? = null,
        posterUrl: String? = null,
        quality: String? = null,
        audioTracks: List<String> = emptyList(),
        seriesId: String? = null,
        seriesTitle: String? = null,
        seasonNumber: Int? = null,
        episodeNumber: Int? = null,
        wifiOnly: Boolean = false,
        extraAudioStreams: List<ExtraAudioStreamSpec> = emptyList()
    ) {
        if (!CinemaDownloadStore.isSafeDownloadUrl(url)) {
            throw IllegalArgumentException("Unsupported download URL")
        }
        val safeExtras = extraAudioStreams.filter { CinemaDownloadStore.isSafeDownloadUrl(it.url) }
        val appContext = context.applicationContext
        val existing = readEntry(appContext, assetId)
        if (existing?.status == "completed" && existing.localPath != null) {
            val existingFile = Uri.parse(existing.localPath).path?.let { File(it) }
            if (existingFile != null && existingFile.exists() && existingFile.length() > 0L) {
                return
            }
        }

        val initialEntry = if (existing != null && existing.url == url && existing.segments.isNotEmpty()) {
            existing.copy(
                title = title,
                status = "queued",
                errorMessage = null,
                contentType = contentType.ifBlank { existing.contentType },
                contentId = contentId ?: existing.contentId,
                posterUrl = posterUrl ?: existing.posterUrl,
                quality = quality ?: existing.quality,
                audioTracks = if (audioTracks.isNotEmpty()) audioTracks else existing.audioTracks,
                seriesId = seriesId ?: existing.seriesId,
                seriesTitle = seriesTitle ?: existing.seriesTitle,
                seasonNumber = seasonNumber ?: existing.seasonNumber,
                episodeNumber = episodeNumber ?: existing.episodeNumber,
                wifiOnly = wifiOnly,
                extraAudioStreams = if (safeExtras.isNotEmpty()) safeExtras else existing.extraAudioStreams,
                updatedAt = System.currentTimeMillis()
            )
        } else {
            FastDownloadEntry(
                assetId = assetId,
                title = title,
                url = url,
                format = format.lowercase().ifBlank { "mp4" },
                totalBytes = hintTotalBytes.coerceAtLeast(0L),
                bytesDownloaded = 0L,
                status = "queued",
                supportsRanges = false,
                expectedSha256 = expectedSha256?.takeIf { it.isNotBlank() },
                localPath = null,
                errorMessage = null,
                speedBytesPerSec = 0L,
                etaSeconds = 0L,
                segments = emptyList(),
                updatedAt = System.currentTimeMillis(),
                contentType = contentType.ifBlank { "movie" },
                contentId = contentId ?: assetId,
                posterUrl = posterUrl,
                quality = quality,
                audioTracks = audioTracks,
                seriesId = seriesId,
                seriesTitle = seriesTitle,
                seasonNumber = seasonNumber,
                episodeNumber = episodeNumber,
                wifiOnly = wifiOnly,
                extraAudioStreams = safeExtras
            )
        }
        writeEntry(appContext, initialEntry)
        startWorkerIfIdle(appContext, assetId)
    }

    fun pause(context: Context, assetId: String): Boolean {
        val existing = readEntry(context, assetId) ?: return false
        val job = activeJobs[assetId]
        if (job != null) {
            job.mode.set("pause")
            job.cancelFlag.set(true)
        }
        writeEntry(
            context,
            existing.copy(
                status = if (existing.status == "completed") "completed" else "paused",
                speedBytesPerSec = 0L,
                etaSeconds = 0L,
                updatedAt = System.currentTimeMillis()
            )
        )
        return true
    }

    fun resume(context: Context, assetId: String): Boolean {
        val existing = readEntry(context, assetId) ?: return false
        if (existing.status == "completed") return true
        writeEntry(
            context,
            existing.copy(
                status = "queued",
                errorMessage = null,
                updatedAt = System.currentTimeMillis()
            )
        )
        startWorkerIfIdle(context.applicationContext, assetId)
        return true
    }

    fun remove(context: Context, assetId: String): Boolean {
        val job = activeJobs[assetId]
        if (job != null) {
            job.mode.set("remove")
            job.cancelFlag.set(true)
        }
        val dir = File(getFastRootDir(context), safeId(assetId))
        val existed = dir.exists()
        if (existed) {
            dir.deleteRecursively()
        }
        CinemaDownloadStore.deleteAssetSubtitles(context, assetId)
        return existed
    }

    /**
     * Automatically resumes downloads that were actively downloading or queued
     * when the process exited or updated (user-paused entries remain paused).
     */
    fun recoverInterruptedDownloads(context: Context) {
        val appContext = context.applicationContext
        for (raw in listRawEntries(appContext)) {
            if ((raw.status == "downloading" || raw.status == "queued") &&
                CinemaDownloadStore.isSafeDownloadUrl(raw.url) &&
                !activeJobs.containsKey(raw.assetId)
            ) {
                resume(appContext, raw.assetId)
            }
        }
    }

    private fun startWorkerIfIdle(context: Context, assetId: String) {
        if (activeJobs.containsKey(assetId)) return
        val job = ActiveJob()
        if (activeJobs.putIfAbsent(assetId, job) != null) return

        queueExecutor.execute {
            try {
                executeDownload(context, assetId, job)
            } catch (err: Exception) {
                if (job.mode.get() != "remove") {
                    val current = readEntry(context, assetId)
                    if (current != null && current.status != "paused" && current.status != "completed") {
                        writeEntry(
                            context,
                            current.copy(
                                status = if (job.cancelFlag.get()) "paused" else "failed",
                                speedBytesPerSec = 0L,
                                etaSeconds = 0L,
                                errorMessage = if (job.cancelFlag.get()) null else (err.message ?: "Download failed"),
                                updatedAt = System.currentTimeMillis()
                            )
                        )
                    }
                }
            } finally {
                activeJobs.remove(assetId)
                if (job.mode.get() == "remove") {
                    File(getFastRootDir(context), safeId(assetId)).deleteRecursively()
                }
            }
        }
    }

    private fun isWifiConnected(context: Context): Boolean {
        return try {
            val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return true
            val network = cm.activeNetwork ?: return false
            val caps = cm.getNetworkCapabilities(network) ?: return false
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) ||
                caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
        } catch (_: Exception) {
            true
        }
    }

    private fun executeDownload(context: Context, assetId: String, job: ActiveJob) {
        var entry = readEntry(context, assetId) ?: return
        if (entry.wifiOnly && !isWifiConnected(context)) {
            writeEntry(
                context,
                entry.copy(
                    status = "paused",
                    speedBytesPerSec = 0L,
                    etaSeconds = 0L,
                    errorMessage = "Waiting for Wi-Fi (Wi-Fi Only is On)",
                    updatedAt = System.currentTimeMillis()
                )
            )
            return
        }
        val assetDir = getAssetDir(context, assetId)
        val ext = when (entry.format.lowercase()) {
            "mkv" -> "mkv"
            "webm" -> "webm"
            else -> "mp4"
        }
        val partFile = File(assetDir, "media.$ext.part")
        val finalFile = File(assetDir, "media.$ext")

        if (finalFile.exists() && finalFile.length() > 0L && entry.status == "completed") return

        // Probe server capabilities & resolve CDN redirects cleanly once upfront
        val probe = probeRemoteSource(entry.url)
        val effectiveUrl = probe.resolvedUrl
        val resolvedTotal = if (probe.totalBytes > 0L) probe.totalBytes else entry.totalBytes

        val canParallelize = probe.supportsRanges && resolvedTotal >= CHUNK_THRESHOLD_BYTES
        val segments: List<SegmentState> = if (
            canParallelize &&
            entry.segments.isNotEmpty() &&
            entry.totalBytes == resolvedTotal &&
            partFile.exists()
        ) {
            entry.segments
        } else if (canParallelize) {
            buildSegments(resolvedTotal)
        } else {
            emptyList()
        }

        if (!partFile.exists()) {
            partFile.createNewFile()
        }
        if (canParallelize && resolvedTotal > 0L && partFile.length() != resolvedTotal) {
            RandomAccessFile(partFile, "rw").use { raf ->
                raf.setLength(resolvedTotal)
            }
        }

        entry = entry.copy(
            totalBytes = resolvedTotal,
            supportsRanges = canParallelize,
            segments = segments,
            status = "downloading",
            errorMessage = null,
            updatedAt = System.currentTimeMillis()
        )
        writeEntry(context, entry)

        if (canParallelize && segments.isNotEmpty()) {
            runParallelSegmentedDownload(context, entry, effectiveUrl, partFile, job)
        } else {
            runSingleStreamDownload(context, entry, effectiveUrl, partFile, probe.supportsRanges, job)
        }

        if (job.cancelFlag.get()) {
            if (job.mode.get() == "pause") {
                val current = readEntry(context, assetId)
                if (current != null) {
                    writeEntry(
                        context,
                        current.copy(status = "paused", speedBytesPerSec = 0L, etaSeconds = 0L, updatedAt = System.currentTimeMillis())
                    )
                }
            }
            return
        }

        val latest = readEntry(context, assetId) ?: entry
        val downloadedSize = partFile.length()
        if (latest.totalBytes > 0L && downloadedSize < latest.totalBytes) {
            throw IllegalStateException("Incomplete download ($downloadedSize / ${latest.totalBytes} bytes)")
        }

        val expectedHash = latest.expectedSha256?.trim()?.lowercase()
        if (!expectedHash.isNullOrBlank()) {
            val actualHash = sha256Hex(partFile)
            if (actualHash != expectedHash) {
                partFile.delete()
                throw IllegalStateException("Integrity check (SHA-256) failed")
            }
        }

        if (finalFile.exists()) finalFile.delete()
        if (!partFile.renameTo(finalFile)) {
            partFile.copyTo(finalFile, overwrite = true)
            partFile.delete()
        }

        val completedExtras = mutableListOf<ExtraAudioStreamSpec>()
        var extraBytesTotal = 0L
        for (ex in latest.extraAudioStreams) {
            if (job.cancelFlag.get()) break
            if (!CinemaDownloadStore.isSafeDownloadUrl(ex.url)) continue
            val exExt = when (ex.format.lowercase()) {
                "mkv" -> "mkv"
                "webm" -> "webm"
                else -> "mp4"
            }
            val exPart = File(assetDir, "dub_${safeId(ex.languageCode)}.$exExt.part")
            val exFinal = File(assetDir, "dub_${safeId(ex.languageCode)}.$exExt")
            try {
                if (exFinal.exists() && exFinal.length() > 0L) {
                    extraBytesTotal += exFinal.length()
                    completedExtras.add(ex.copy(totalBytes = exFinal.length(), localPath = Uri.fromFile(exFinal).toString()))
                    continue
                }
                val exProbe = probeRemoteSource(ex.url)
                val exTotal = if (exProbe.totalBytes > 0L) exProbe.totalBytes else ex.totalBytes
                val exEntry = latest.copy(url = exProbe.resolvedUrl, totalBytes = exTotal)
                runSingleStreamDownload(context, exEntry, exProbe.resolvedUrl, exPart, exProbe.supportsRanges, job)
                if (!job.cancelFlag.get() && exPart.exists() && exPart.length() > 0L) {
                    if (exFinal.exists()) exFinal.delete()
                    if (!exPart.renameTo(exFinal)) {
                        exPart.copyTo(exFinal, overwrite = true)
                        exPart.delete()
                    }
                    extraBytesTotal += exFinal.length()
                    completedExtras.add(ex.copy(totalBytes = exFinal.length(), localPath = Uri.fromFile(exFinal).toString()))
                }
            } catch (_: Exception) {
                if (exPart.exists()) exPart.delete()
            }
        }

        val finalTotalBytes = finalFile.length() + extraBytesTotal
        val mergedAudio = (latest.audioTracks + completedExtras.map { it.languageCode })
            .map { it.trim() }
            .filter { it.isNotBlank() }
            .distinct()

        writeEntry(
            context,
            latest.copy(
                status = "completed",
                totalBytes = finalTotalBytes,
                bytesDownloaded = finalTotalBytes,
                localPath = Uri.fromFile(finalFile).toString(),
                audioTracks = mergedAudio,
                extraAudioStreams = completedExtras,
                speedBytesPerSec = 0L,
                etaSeconds = 0L,
                errorMessage = null,
                updatedAt = System.currentTimeMillis()
            )
        )
    }

    private fun runParallelSegmentedDownload(
        context: Context,
        entry: FastDownloadEntry,
        sourceUrl: String,
        partFile: File,
        job: ActiveJob
    ) {
        val pendingSegments = entry.segments.filter { !it.done && it.downloaded < it.length }
        if (pendingSegments.isEmpty()) return

        val workQueue = ConcurrentLinkedQueue(pendingSegments)
        val initialDownloaded = entry.segments.sumOf { it.downloaded }
        val totalBytesDownloaded = AtomicLong(initialDownloaded)
        val windowStartMs = AtomicLong(System.currentTimeMillis())
        val windowBytes = AtomicLong(0L)
        val currentSpeed = AtomicLong(0L)
        val lastFlushMs = AtomicLong(0L)
        val workerError = AtomicReference<Exception?>(null)

        val workerCount = pendingSegments.size.coerceAtMost(MAX_WORKERS)
        val pool = Executors.newFixedThreadPool(workerCount)
        val latch = CountDownLatch(workerCount)

        RandomAccessFile(partFile, "rw").use { raf ->
            val channel = raf.channel
            for (workerIdx in 0 until workerCount) {
                pool.execute {
                    val buf = ByteArray(IO_BUFFER_BYTES)
                    try {
                        while (!job.cancelFlag.get() && workerError.get() == null) {
                            val seg = workQueue.poll() ?: break
                            var attempts = 0
                            var activeUrl = sourceUrl
                            while (!seg.done && !job.cancelFlag.get() && workerError.get() == null) {
                                val reqStart = seg.start + seg.downloaded
                                if (reqStart > seg.end) {
                                    seg.done = true
                                    break
                                }
                                val attemptStartMs = System.currentTimeMillis()
                                var attemptBytes = 0L
                                try {
                                    val conn = openConnectionFollowingRedirects(activeUrl, "GET", reqStart, seg.end)
                                    try {
                                        val code = conn.responseCode
                                        // Strict Range safety: if reqStart > 0L, server MUST honor 206 Partial Content
                                        // so offset-0 bytes are never accidentally written to reqStart.
                                        if (reqStart > 0L) {
                                            if (code != HttpURLConnection.HTTP_PARTIAL) {
                                                throw IllegalStateException("Server ignored Range header (HTTP $code) on chunk ${seg.index}")
                                            }
                                        } else if (code != HttpURLConnection.HTTP_PARTIAL && code != HttpURLConnection.HTTP_OK) {
                                            throw IllegalStateException("HTTP $code for chunk ${seg.index}")
                                        }

                                        var writePos = reqStart
                                        conn.inputStream.use { input ->
                                            while (!job.cancelFlag.get() && workerError.get() == null) {
                                                val read = input.read(buf)
                                                if (read == -1) break
                                                val remainingForSeg = (seg.end - writePos + 1L).toInt().coerceAtLeast(0)
                                                val toWrite = read.coerceAtMost(remainingForSeg)
                                                if (toWrite <= 0) break

                                                val bb = ByteBuffer.wrap(buf, 0, toWrite)
                                                while (bb.hasRemaining()) {
                                                    writePos += channel.write(bb, writePos)
                                                }
                                                seg.downloaded += toWrite
                                                attemptBytes += toWrite
                                                val totalDone = totalBytesDownloaded.addAndGet(toWrite.toLong())
                                                val wBytes = windowBytes.addAndGet(toWrite.toLong())

                                                val now = System.currentTimeMillis()
                                                val wStart = windowStartMs.get()
                                                val wElapsed = now - wStart
                                                if (wElapsed >= 2500L && windowStartMs.compareAndSet(wStart, now)) {
                                                    val rolled = windowBytes.getAndSet(0L)
                                                    val wSpeed = ((rolled * 1000L) / wElapsed.coerceAtLeast(1L)).coerceAtLeast(0L)
                                                    currentSpeed.set(wSpeed)
                                                }

                                                val attemptElapsed = now - attemptStartMs
                                                if (attemptElapsed >= STALL_CHECK_AFTER_MS) {
                                                    val chunkRate = (attemptBytes * 1000L) / attemptElapsed.coerceAtLeast(1L)
                                                    if (chunkRate < MIN_STALL_BYTES_PER_SEC) {
                                                        throw IllegalStateException("Stalled slow chunk socket ($chunkRate B/s)")
                                                    }
                                                }

                                                val prevFlush = lastFlushMs.get()
                                                if (now - prevFlush >= STATE_FLUSH_INTERVAL_MS && lastFlushMs.compareAndSet(prevFlush, now)) {
                                                    val measuredSpeed = currentSpeed.get().let { s ->
                                                        if (s > 0L) s else {
                                                            val eMs = (now - wStart).coerceAtLeast(250L)
                                                            ((wBytes * 1000L) / eMs).coerceAtLeast(0L)
                                                        }
                                                    }
                                                    val remBytes = (entry.totalBytes - totalDone).coerceAtLeast(0L)
                                                    val eta = if (measuredSpeed > 0L) remBytes / measuredSpeed else 0L
                                                    writeEntry(
                                                        context,
                                                        entry.copy(
                                                            bytesDownloaded = totalDone,
                                                            speedBytesPerSec = measuredSpeed,
                                                            etaSeconds = eta,
                                                            status = "downloading",
                                                            updatedAt = now
                                                        )
                                                    )
                                                }
                                            }
                                        }
                                        if (seg.downloaded >= seg.length) {
                                            seg.done = true
                                        } else if (!job.cancelFlag.get()) {
                                            attempts += 1
                                            if (attempts >= 2 && activeUrl != entry.url) {
                                                activeUrl = entry.url
                                            }
                                            if (attempts > 5) throw IllegalStateException("Chunk ${seg.index} truncated early")
                                        }
                                    } finally {
                                        conn.disconnect()
                                    }
                                } catch (e: Exception) {
                                    if (job.cancelFlag.get()) break
                                    attempts += 1
                                    if (attempts >= 2 && activeUrl != entry.url) {
                                        activeUrl = entry.url
                                    }
                                    if (attempts > 5) {
                                        workerError.compareAndSet(null, e)
                                        break
                                    }
                                    Thread.sleep((300L * attempts).coerceAtMost(1500L))
                                }
                            }
                        }
                    } finally {
                        latch.countDown()
                    }
                }
            }
            latch.await()
            channel.force(true)
        }
        pool.shutdown()
        pool.awaitTermination(5, TimeUnit.SECONDS)

        val finalDone = entry.segments.sumOf { it.downloaded }
        writeEntry(
            context,
            entry.copy(
                bytesDownloaded = finalDone,
                updatedAt = System.currentTimeMillis()
            )
        )

        workerError.get()?.let { throw it }
    }

    private fun runSingleStreamDownload(
        context: Context,
        entry: FastDownloadEntry,
        sourceUrl: String,
        partFile: File,
        supportsRangeResume: Boolean,
        job: ActiveJob
    ) {
        var existingBytes = if (supportsRangeResume && partFile.exists()) partFile.length() else 0L
        if (!supportsRangeResume && partFile.exists()) {
            partFile.delete()
            partFile.createNewFile()
            existingBytes = 0L
        }
        if (entry.totalBytes > 0L && existingBytes >= entry.totalBytes) {
            return
        }

        val conn = openConnectionFollowingRedirects(sourceUrl, "GET", if (existingBytes > 0L) existingBytes else -1L, -1L)
        try {
            val code = conn.responseCode
            if (code == 416 && existingBytes > 0L) {
                // Already downloaded through EOF
                return
            }
            if (code !in 200..299) {
                throw IllegalStateException("HTTP $code")
            }
            val appending = existingBytes > 0L && code == HttpURLConnection.HTTP_PARTIAL
            if (!appending) {
                existingBytes = 0L
            }

            val total = if (entry.totalBytes > 0L) {
                entry.totalBytes
            } else {
                val len = conn.getHeaderField("Content-Length")?.toLongOrNull() ?: -1L
                if (len > 0L) existingBytes + len else 0L
            }

            val startedAt = System.currentTimeMillis()
            var received = existingBytes
            var sessionReceived = 0L
            var lastEmit = 0L
            val buf = ByteArray(IO_BUFFER_BYTES * 2)

            RandomAccessFile(partFile, "rw").use { raf ->
                if (appending) {
                    raf.seek(existingBytes)
                } else {
                    raf.setLength(0L)
                }
                conn.inputStream.use { input ->
                    while (!job.cancelFlag.get()) {
                        val read = input.read(buf)
                        if (read == -1) break
                        raf.write(buf, 0, read)
                        received += read
                        sessionReceived += read

                        val now = System.currentTimeMillis()
                        if (now - lastEmit >= 400L) {
                            lastEmit = now
                            val elapsedSec = ((now - startedAt) / 1000.0).coerceAtLeast(0.25)
                            val speed = (sessionReceived / elapsedSec).toLong().coerceAtLeast(0L)
                            val eta = if (speed > 0L && total > received) (total - received) / speed else 0L
                            writeEntry(
                                context,
                                entry.copy(
                                    totalBytes = if (total > 0L) total else received,
                                    bytesDownloaded = received,
                                    speedBytesPerSec = speed,
                                    etaSeconds = eta,
                                    status = "downloading",
                                    updatedAt = now
                                )
                            )
                        }
                    }
                }
            }
            writeEntry(
                context,
                entry.copy(
                    totalBytes = if (total > 0L) total else received,
                    bytesDownloaded = received,
                    updatedAt = System.currentTimeMillis()
                )
            )
        } finally {
            conn.disconnect()
        }
    }

    private data class ProbeResult(val totalBytes: Long, val supportsRanges: Boolean, val resolvedUrl: String)

    private fun probeRemoteSource(url: String): ProbeResult {
        try {
            val conn = openConnectionFollowingRedirects(url, "HEAD", -1L, -1L)
            try {
                val finalUrl = conn.url.toString()
                if (conn.responseCode in 200..299) {
                    val len = conn.getHeaderField("Content-Length")?.toLongOrNull() ?: -1L
                    val acceptRanges = conn.getHeaderField("Accept-Ranges")?.lowercase() == "bytes"
                    if (len > 0L && acceptRanges) {
                        return ProbeResult(len, true, finalUrl)
                    }
                }
            } finally {
                conn.disconnect()
            }
        } catch (_: Exception) {
        }

        return try {
            val conn = openConnectionFollowingRedirects(url, "GET", 0L, 0L)
            try {
                val finalUrl = conn.url.toString()
                if (conn.responseCode == HttpURLConnection.HTTP_PARTIAL) {
                    val rangeHeader = conn.getHeaderField("Content-Range") ?: ""
                    val total = rangeHeader.substringAfterLast('/', "").toLongOrNull() ?: -1L
                    ProbeResult(total, total > 0L, finalUrl)
                } else {
                    val len = conn.getHeaderField("Content-Length")?.toLongOrNull() ?: -1L
                    ProbeResult(len, false, finalUrl)
                }
            } finally {
                conn.disconnect()
            }
        } catch (_: Exception) {
            ProbeResult(-1L, false, url)
        }
    }

    private fun openConnectionFollowingRedirects(
        url: String,
        method: String,
        start: Long,
        end: Long
    ): HttpURLConnection {
        var currentUrl = url
        for (hop in 0..MAX_REDIRECTS) {
            if (!CinemaDownloadStore.isSafeDownloadUrl(currentUrl)) {
                throw SecurityException("Blocked unsafe download URL or redirect host")
            }
            val conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = method
                connectTimeout = CONNECT_TIMEOUT_MS
                readTimeout = READ_TIMEOUT_MS
                instanceFollowRedirects = false
                setRequestProperty("User-Agent", "CINEMA-Android/1.0")
                setRequestProperty("Accept-Encoding", "identity")
                if (start >= 0L) {
                    val rangeValue = if (end >= start) "bytes=$start-$end" else "bytes=$start-"
                    setRequestProperty("Range", rangeValue)
                }
            }
            val code = conn.responseCode
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                val loc = conn.getHeaderField("Location")
                conn.disconnect()
                if (loc.isNullOrBlank()) {
                    throw IllegalStateException("Empty redirect location (HTTP $code)")
                }
                currentUrl = URL(URL(currentUrl), loc).toString()
                continue
            }
            return conn
        }
        throw IllegalStateException("Too many CDN redirects")
    }

    private fun buildSegments(totalBytes: Long): List<SegmentState> {
        if (totalBytes <= 0L) return emptyList()
        val minChunkForMax = (totalBytes + MAX_CHUNK_COUNT - 1L) / MAX_CHUNK_COUNT
        val chunkSize = maxOf(SEGMENT_CHUNK_BYTES, minChunkForMax)
        val list = mutableListOf<SegmentState>()
        var cursor = 0L
        var index = 0
        while (cursor < totalBytes) {
            val end = (cursor + chunkSize - 1L).coerceAtMost(totalBytes - 1L)
            list.add(SegmentState(index = index, start = cursor, end = end, downloaded = 0L, done = false))
            cursor = end + 1L
            index += 1
        }
        return list
    }

    private fun sha256Hex(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        val buf = ByteArray(IO_BUFFER_BYTES)
        file.inputStream().use { input ->
            while (true) {
                val read = input.read(buf)
                if (read == -1) break
                digest.update(buf, 0, read)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    private fun writeEntry(context: Context, entry: FastDownloadEntry) {
        synchronized(stateLock) {
            val dir = getAssetDir(context, entry.assetId)
            val tmpFile = File(dir, "state.json.tmp")
            val stateFile = File(dir, "state.json")
            val json = JSONObject().apply {
                put("assetId", entry.assetId)
                put("title", entry.title)
                put("url", entry.url)
                put("format", entry.format)
                put("totalBytes", entry.totalBytes)
                put("bytesDownloaded", entry.bytesDownloaded)
                put("status", entry.status)
                put("supportsRanges", entry.supportsRanges)
                entry.expectedSha256?.let { put("expectedSha256", it) }
                entry.localPath?.let { put("localPath", it) }
                entry.errorMessage?.let { put("errorMessage", it) }
                put("speedBytesPerSec", entry.speedBytesPerSec)
                put("etaSeconds", entry.etaSeconds)
                put("updatedAt", entry.updatedAt)
                put("contentType", entry.contentType)
                entry.contentId?.let { put("contentId", it) }
                entry.posterUrl?.let { put("posterUrl", it) }
                entry.quality?.let { put("quality", it) }
                if (entry.audioTracks.isNotEmpty()) {
                    put("audioTracks", JSONArray(entry.audioTracks))
                }
                entry.seriesId?.let { put("seriesId", it) }
                entry.seriesTitle?.let { put("seriesTitle", it) }
                entry.seasonNumber?.let { put("seasonNumber", it) }
                entry.episodeNumber?.let { put("episodeNumber", it) }
                put("wifiOnly", entry.wifiOnly)
                if (entry.extraAudioStreams.isNotEmpty()) {
                    val extrasArr = JSONArray()
                    for (ex in entry.extraAudioStreams) {
                        extrasArr.put(JSONObject().apply {
                            put("languageCode", ex.languageCode)
                            ex.label?.let { put("label", it) }
                            put("url", ex.url)
                            put("format", ex.format)
                            ex.qualityLabel?.let { put("qualityLabel", it) }
                            put("totalBytes", ex.totalBytes)
                            ex.localPath?.let { put("localPath", it) }
                        })
                    }
                    put("extraAudioStreams", extrasArr)
                }
                val segArr = JSONArray()
                for (s in entry.segments) {
                    segArr.put(JSONObject().apply {
                        put("index", s.index)
                        put("start", s.start)
                        put("end", s.end)
                        put("downloaded", s.downloaded)
                        put("done", s.done)
                    })
                }
                put("segments", segArr)
            }
            tmpFile.writeText(json.toString(), Charsets.UTF_8)
            if (stateFile.exists()) stateFile.delete()
            tmpFile.renameTo(stateFile)
        }
    }

    private fun parseState(json: JSONObject): FastDownloadEntry {
        val segArr = json.optJSONArray("segments") ?: JSONArray()
        val segs = mutableListOf<SegmentState>()
        for (i in 0 until segArr.length()) {
            val o = segArr.optJSONObject(i) ?: continue
            segs.add(
                SegmentState(
                    index = o.optInt("index", i),
                    start = o.optLong("start", 0L),
                    end = o.optLong("end", 0L),
                    downloaded = o.optLong("downloaded", 0L),
                    done = o.optBoolean("done", false)
                )
            )
        }
        val tracks = mutableListOf<String>()
        val tracksArr = json.optJSONArray("audioTracks")
        if (tracksArr != null) {
            for (i in 0 until tracksArr.length()) {
                tracksArr.optString(i).takeIf { it.isNotBlank() }?.let { tracks.add(it) }
            }
        }
        val extras = mutableListOf<ExtraAudioStreamSpec>()
        val extrasArr = json.optJSONArray("extraAudioStreams")
        if (extrasArr != null) {
            for (i in 0 until extrasArr.length()) {
                val eo = extrasArr.optJSONObject(i) ?: continue
                val exUrl = eo.optString("url", "").trim()
                val exLang = eo.optString("languageCode", "").trim()
                if (exUrl.isNotBlank() && exLang.isNotBlank()) {
                    extras.add(
                        ExtraAudioStreamSpec(
                            languageCode = exLang,
                            label = eo.optString("label").takeIf { it.isNotBlank() },
                            url = exUrl,
                            format = eo.optString("format", "mp4"),
                            qualityLabel = eo.optString("qualityLabel").takeIf { it.isNotBlank() },
                            totalBytes = eo.optLong("totalBytes", 0L),
                            localPath = eo.optString("localPath").takeIf { it.isNotBlank() }
                        )
                    )
                }
            }
        }
        return FastDownloadEntry(
            assetId = json.getString("assetId"),
            title = json.optString("title", "CINEMA Title"),
            url = json.optString("url", ""),
            format = json.optString("format", "mp4"),
            totalBytes = json.optLong("totalBytes", 0L),
            bytesDownloaded = json.optLong("bytesDownloaded", 0L),
            status = json.optString("status", "paused"),
            supportsRanges = json.optBoolean("supportsRanges", false),
            expectedSha256 = json.optString("expectedSha256").takeIf { it.isNotBlank() },
            localPath = json.optString("localPath").takeIf { it.isNotBlank() },
            errorMessage = json.optString("errorMessage").takeIf { it.isNotBlank() },
            speedBytesPerSec = json.optLong("speedBytesPerSec", 0L),
            etaSeconds = json.optLong("etaSeconds", 0L),
            segments = segs,
            updatedAt = json.optLong("updatedAt", System.currentTimeMillis()),
            contentType = json.optString("contentType", "movie").ifBlank { "movie" },
            contentId = json.optString("contentId").takeIf { it.isNotBlank() },
            posterUrl = json.optString("posterUrl").takeIf { it.isNotBlank() },
            quality = json.optString("quality").takeIf { it.isNotBlank() },
            audioTracks = tracks,
            seriesId = json.optString("seriesId").takeIf { it.isNotBlank() },
            seriesTitle = json.optString("seriesTitle").takeIf { it.isNotBlank() },
            seasonNumber = if (json.has("seasonNumber")) json.optInt("seasonNumber") else null,
            episodeNumber = if (json.has("episodeNumber")) json.optInt("episodeNumber") else null,
            wifiOnly = json.optBoolean("wifiOnly", false),
            extraAudioStreams = extras
        )
    }
}
