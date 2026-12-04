package com.sdxbyte.cinema

import android.content.Context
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
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/**
 * High-speed multi-segment parallel HTTP Range downloader stored privately inside
 * `context.filesDir/cinema_offline_fast`. Supports pause, exact segment resume,
 * interrupted recovery, and optional SHA-256 verification without external storage
 * or system DownloadManager notifications.
 */
object CinemaFastDownloader {

    private const val CHUNK_THRESHOLD_BYTES = 8L * 1024L * 1024L // 8 MB
    private const val MAX_WORKERS = 6
    private const val MIN_SEGMENT_BYTES = 2L * 1024L * 1024L // 2 MB
    private const val IO_BUFFER_BYTES = 128 * 1024

    data class SegmentState(
        val index: Int,
        val start: Long,
        val end: Long,
        @Volatile var downloaded: Long = 0L,
        @Volatile var done: Boolean = false
    ) {
        val length: Long get() = (end - start) + 1L
    }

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
        val updatedAt: Long
    )

    private class ActiveJob(
        val cancelFlag: AtomicBoolean = AtomicBoolean(false),
        val mode: AtomicReference<String> = AtomicReference("pause")
    )

    private val queueExecutor = Executors.newFixedThreadPool(2)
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

    fun listEntries(context: Context): List<FastDownloadEntry> {
        val root = getFastRootDir(context)
        val dirs = root.listFiles()?.filter { it.isDirectory } ?: return emptyList()
        val out = mutableListOf<FastDownloadEntry>()
        for (dir in dirs) {
            val sf = File(dir, "state.json")
            if (!sf.exists()) continue
            try {
                val parsed = parseState(JSONObject(sf.readText(Charsets.UTF_8)))
                // Reconcile orphaned "downloading" entries after app restart without active worker
                val reconciled = if ((parsed.status == "downloading" || parsed.status == "queued") && !activeJobs.containsKey(parsed.assetId)) {
                    parsed.copy(status = "paused", speedBytesPerSec = 0L, etaSeconds = 0L)
                } else {
                    parsed
                }
                out.add(reconciled)
            } catch (_: Exception) {
            }
        }
        return out.sortedByDescending { it.updatedAt }
    }

    fun enqueue(
        context: Context,
        assetId: String,
        title: String,
        url: String,
        format: String,
        hintTotalBytes: Long,
        expectedSha256: String?
    ) {
        if (!CinemaDownloadStore.isSafeDownloadUrl(url)) {
            throw IllegalArgumentException("Unsupported download URL")
        }
        val appContext = context.applicationContext
        val existing = readEntry(appContext, assetId)
        if (existing?.status == "completed" && existing.localPath != null && File(existing.localPath).exists()) {
            return
        }

        val initialEntry = if (existing != null && existing.url == url && existing.segments.isNotEmpty()) {
            existing.copy(
                title = title,
                status = "queued",
                errorMessage = null,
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
                updatedAt = System.currentTimeMillis()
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

    fun recoverInterruptedDownloads(context: Context) {
        val appContext = context.applicationContext
        for (entry in listEntries(appContext)) {
            if (entry.status == "downloading" || entry.status == "queued") {
                resume(appContext, entry.assetId)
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

    private fun executeDownload(context: Context, assetId: String, job: ActiveJob) {
        var entry = readEntry(context, assetId) ?: return
        val assetDir = getAssetDir(context, assetId)
        val ext = when (entry.format.lowercase()) {
            "mkv" -> "mkv"
            "webm" -> "webm"
            else -> "mp4"
        }
        val partFile = File(assetDir, "media.$ext.part")
        val finalFile = File(assetDir, "media.$ext")

        if (finalFile.exists() && entry.status == "completed") return

        // Probe server capabilities (Content-Length + Accept-Ranges)
        val probe = probeRemoteSource(entry.url)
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
            runParallelSegmentedDownload(context, entry, partFile, job)
        } else {
            runSingleStreamDownload(context, entry, partFile, probe.supportsRanges, job)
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

        writeEntry(
            context,
            latest.copy(
                status = "completed",
                totalBytes = finalFile.length(),
                bytesDownloaded = finalFile.length(),
                localPath = Uri.fromFile(finalFile).toString(),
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
        partFile: File,
        job: ActiveJob
    ) {
        val pendingSegments = entry.segments.filter { !it.done && it.downloaded < it.length }
        if (pendingSegments.isEmpty()) return

        val initialDownloaded = entry.segments.sumOf { it.downloaded }
        val totalBytesDownloaded = AtomicLong(initialDownloaded)
        val startedAtMs = System.currentTimeMillis()
        val sessionBytes = AtomicLong(0L)
        val lastFlushMs = AtomicLong(0L)
        val workerError = AtomicReference<Exception?>(null)

        val workerCount = pendingSegments.size.coerceAtMost(MAX_WORKERS)
        val pool = Executors.newFixedThreadPool(workerCount)
        val latch = CountDownLatch(pendingSegments.size)

        RandomAccessFile(partFile, "rw").use { raf ->
            val channel = raf.channel
            for (seg in pendingSegments) {
                pool.execute {
                    try {
                        var attempts = 0
                        while (!seg.done && !job.cancelFlag.get() && workerError.get() == null) {
                            val reqStart = seg.start + seg.downloaded
                            if (reqStart > seg.end) {
                                seg.done = true
                                break
                            }
                            try {
                                val conn = openConnection(entry.url, reqStart, seg.end)
                                try {
                                    val code = conn.responseCode
                                    if (code != HttpURLConnection.HTTP_PARTIAL && code != HttpURLConnection.HTTP_OK) {
                                        throw IllegalStateException("HTTP $code for segment ${seg.index}")
                                    }
                                    val buf = ByteArray(IO_BUFFER_BYTES)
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
                                            val totalDone = totalBytesDownloaded.addAndGet(toWrite.toLong())
                                            val gained = sessionBytes.addAndGet(toWrite.toLong())

                                            val now = System.currentTimeMillis()
                                            val prevFlush = lastFlushMs.get()
                                            if (now - prevFlush >= 450L && lastFlushMs.compareAndSet(prevFlush, now)) {
                                                val elapsedSec = ((now - startedAtMs) / 1000.0).coerceAtLeast(0.25)
                                                val speed = (gained / elapsedSec).toLong().coerceAtLeast(0L)
                                                val remBytes = (entry.totalBytes - totalDone).coerceAtLeast(0L)
                                                val eta = if (speed > 0L) remBytes / speed else 0L
                                                writeEntry(
                                                    context,
                                                    entry.copy(
                                                        bytesDownloaded = totalDone,
                                                        speedBytesPerSec = speed,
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
                                        if (attempts > 4) throw IllegalStateException("Segment ${seg.index} truncated early")
                                    }
                                } finally {
                                    conn.disconnect()
                                }
                            } catch (e: Exception) {
                                if (job.cancelFlag.get()) break
                                attempts += 1
                                if (attempts > 4) {
                                    workerError.compareAndSet(null, e)
                                    break
                                }
                                Thread.sleep((400L * attempts).coerceAtMost(2000L))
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

        // Flush latest segment table unconditionally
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

        val conn = openConnection(entry.url, if (existingBytes > 0L) existingBytes else -1L, -1L)
        try {
            val code = conn.responseCode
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

    private data class ProbeResult(val totalBytes: Long, val supportsRanges: Boolean)

    private fun probeRemoteSource(url: String): ProbeResult {
        try {
            val conn = (URL(url).openConnection() as HttpURLConnection).apply {
                requestMethod = "HEAD"
                connectTimeout = 10_000
                readTimeout = 10_000
                instanceFollowRedirects = true
                setRequestProperty("User-Agent", "CINEMA-Android/1.0")
                setRequestProperty("Accept-Encoding", "identity")
            }
            conn.connect()
            try {
                if (conn.responseCode in 200..299) {
                    val len = conn.getHeaderField("Content-Length")?.toLongOrNull() ?: -1L
                    val acceptRanges = conn.getHeaderField("Accept-Ranges")?.lowercase() == "bytes"
                    if (len > 0L && acceptRanges) {
                        return ProbeResult(len, true)
                    }
                }
            } finally {
                conn.disconnect()
            }
        } catch (_: Exception) {
        }

        return try {
            val conn = openConnection(url, 0L, 0L)
            try {
                if (conn.responseCode == HttpURLConnection.HTTP_PARTIAL) {
                    val rangeHeader = conn.getHeaderField("Content-Range") ?: ""
                    val total = rangeHeader.substringAfterLast('/', "").toLongOrNull() ?: -1L
                    ProbeResult(total, total > 0L)
                } else {
                    val len = conn.getHeaderField("Content-Length")?.toLongOrNull() ?: -1L
                    ProbeResult(len, false)
                }
            } finally {
                conn.disconnect()
            }
        } catch (_: Exception) {
            ProbeResult(-1L, false)
        }
    }

    private fun openConnection(url: String, start: Long, end: Long): HttpURLConnection {
        return (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = 15_000
            readTimeout = 30_000
            instanceFollowRedirects = true
            setRequestProperty("User-Agent", "CINEMA-Android/1.0")
            setRequestProperty("Accept-Encoding", "identity")
            if (start >= 0L) {
                val rangeValue = if (end >= start) "bytes=$start-$end" else "bytes=$start-"
                setRequestProperty("Range", rangeValue)
            }
        }
    }

    private fun buildSegments(totalBytes: Long): List<SegmentState> {
        val rawWorkers = (totalBytes / MIN_SEGMENT_BYTES).toInt().coerceIn(1, MAX_WORKERS)
        val segSize = totalBytes / rawWorkers
        val list = mutableListOf<SegmentState>()
        var cursor = 0L
        for (i in 0 until rawWorkers) {
            val end = if (i == rawWorkers - 1) totalBytes - 1L else (cursor + segSize - 1L)
            list.add(SegmentState(index = i, start = cursor, end = end, downloaded = 0L, done = false))
            cursor = end + 1L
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
            updatedAt = json.optLong("updatedAt", System.currentTimeMillis())
        )
    }
}
