package com.sdxbyte.cinema

import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicReference

/**
 * GitHub-based in-app self-updater targeting https://github.com/sdxbyte/Cinema releases.
 * Verifies HTTPS GitHub host allowlist on every redirect hop, SHA-256 digest when published,
 * package ID match, and signing certificate match before launching Android PackageInstaller.
 */
object CinemaUpdater {

    private const val GITHUB_LATEST_RELEASE_API = "https://api.github.com/repos/sdxbyte/Cinema/releases/latest"
    private const val UPDATE_APK_FILENAME = "cinema-update.apk"
    private const val MAX_REDIRECTS = 6

    data class UpdateCheckResult(
        val currentVersionName: String,
        val currentVersionCode: Long,
        val latestVersion: String,
        val updateAvailable: Boolean,
        val releaseNotes: String,
        val releaseUrl: String,
        val apkDownloadUrl: String?,
        val apkSizeBytes: Long,
        val expectedSha256: String?,
        val publishedAt: String?
    )

    data class UpdateProgressState(
        val status: String, // idle | downloading | verifying | ready | failed
        val bytesDownloaded: Long,
        val totalBytes: Long,
        val percent: Int,
        val errorMessage: String?,
        val readyVersion: String?
    )

    private val executor = Executors.newSingleThreadExecutor()
    private val progressState = AtomicReference(
        UpdateProgressState("idle", 0L, 0L, 0, null, null)
    )
    @Volatile
    private var pendingInstallRetry = false

    fun getUpdateDir(context: Context): File {
        val dir = File(context.filesDir, "cinema_updates")
        if (!dir.exists()) dir.mkdirs()
        return dir
    }

    fun getCurrentAppInfo(context: Context): Triple<String, Long, String> {
        val pm = context.packageManager
        val pkgName = context.packageName
        val info: PackageInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageInfo(pkgName, PackageManager.PackageInfoFlags.of(getSigningFlag()))
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageInfo(pkgName, getSigningFlag().toInt())
        }
        val versionName = info.versionName ?: "1.0.0"
        val versionCode = PackageInfoCompat.getLongVersionCode(info)
        val certSha = extractPrimarySigningCertSha256(info) ?: ""
        return Triple(versionName, versionCode, certSha)
    }

    /**
     * Cleans up any previously downloaded APK once the app has already updated to >= that versionCode,
     * keeping internal app storage tidy across updates.
     */
    fun cleanupInstalledUpdateApk(context: Context) {
        try {
            val updateDir = getUpdateDir(context)
            val partFile = File(updateDir, "$UPDATE_APK_FILENAME.part")
            if (partFile.exists()) partFile.delete()

            val apkFile = File(updateDir, UPDATE_APK_FILENAME)
            if (!apkFile.exists() || apkFile.length() == 0L) return

            val (_, currentCode, _) = getCurrentAppInfo(context)
            val archiveInfo = readArchiveInfo(context, apkFile)
            if (archiveInfo == null ||
                archiveInfo.packageName != context.packageName ||
                PackageInfoCompat.getLongVersionCode(archiveInfo) <= currentCode
            ) {
                apkFile.delete()
            }
        } catch (_: Exception) {
        }
    }

    fun checkForUpdate(context: Context): UpdateCheckResult {
        val (currentVer, currentCode, _) = getCurrentAppInfo(context)
        val conn = openGitHubConnection(GITHUB_LATEST_RELEASE_API, "application/vnd.github+json")

        val jsonText = try {
            val code = conn.responseCode
            if (code !in 200..299) {
                throw IllegalStateException("GitHub release check failed (HTTP $code)")
            }
            conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
        } finally {
            conn.disconnect()
        }

        val release = JSONObject(jsonText)
        val tagName = release.optString("tag_name", "").ifBlank { currentVer }
        val cleanRemoteVer = tagName.trim().removePrefix("v")
        val releaseUrl = release.optString("html_url", "https://github.com/sdxbyte/Cinema/releases/latest")
        val releaseNotes = release.optString("body", "").take(2000)
        val publishedAt = release.optString("published_at").takeIf { it.isNotBlank() }

        val assets = release.optJSONArray("assets")
        var apkUrl: String? = null
        var apkSize = 0L
        var shaDigest: String? = null
        var shaAssetUrl: String? = null

        if (assets != null) {
            for (i in 0 until assets.length()) {
                val asset = assets.optJSONObject(i) ?: continue
                val name = asset.optString("name", "")
                val dlUrl = asset.optString("browser_download_url", "")
                if (name.endsWith(".apk", ignoreCase = true) && isAllowedGitHubAssetUrl(dlUrl)) {
                    apkUrl = dlUrl
                    apkSize = asset.optLong("size", 0L)
                    val apiDigest = asset.optString("digest", "")
                    if (apiDigest.startsWith("sha256:", ignoreCase = true)) {
                        shaDigest = apiDigest.substringAfter(":").trim().lowercase()
                    }
                } else if (name.endsWith(".apk.sha256", ignoreCase = true) && isAllowedGitHubAssetUrl(dlUrl)) {
                    shaAssetUrl = dlUrl
                }
            }
        }

        if (shaDigest.isNullOrBlank() && !shaAssetUrl.isNullOrBlank()) {
            shaDigest = fetchSha256Asset(shaAssetUrl)
        }

        val hasUpdate = compareSemver(cleanRemoteVer, currentVer) > 0
        return UpdateCheckResult(
            currentVersionName = currentVer,
            currentVersionCode = currentCode,
            latestVersion = cleanRemoteVer,
            updateAvailable = hasUpdate,
            releaseNotes = releaseNotes,
            releaseUrl = releaseUrl,
            apkDownloadUrl = apkUrl,
            apkSizeBytes = apkSize,
            expectedSha256 = shaDigest,
            publishedAt = publishedAt
        )
    }

    fun startDownload(context: Context, apkUrl: String, expectedSha256: String?, targetVersion: String?) {
        if (!isAllowedGitHubAssetUrl(apkUrl)) {
            throw IllegalArgumentException("Update URL is outside GitHub release allowlist")
        }
        val appContext = context.applicationContext
        val cur = progressState.get()
        if (cur.status == "downloading" || cur.status == "verifying") {
            return
        }

        progressState.set(UpdateProgressState("downloading", 0L, 0L, 0, null, targetVersion))
        executor.execute {
            val updateDir = getUpdateDir(appContext)
            val partFile = File(updateDir, "$UPDATE_APK_FILENAME.part")
            val finalFile = File(updateDir, UPDATE_APK_FILENAME)

            try {
                if (partFile.exists()) partFile.delete()
                val conn = openGitHubConnection(apkUrl, "*/*")

                try {
                    val code = conn.responseCode
                    if (code !in 200..299) {
                        throw IllegalStateException("APK download failed (HTTP $code)")
                    }
                    if (!isAllowedGitHubAssetUrl(conn.url.toString())) {
                        throw SecurityException("Redirected update host is not allowed")
                    }
                    val total = conn.getHeaderField("Content-Length")?.toLongOrNull() ?: 0L
                    val buf = ByteArray(64 * 1024)
                    var downloaded = 0L
                    var lastEmit = 0L

                    partFile.outputStream().use { out ->
                        conn.inputStream.use { input ->
                            while (true) {
                                val read = input.read(buf)
                                if (read == -1) break
                                out.write(buf, 0, read)
                                downloaded += read
                                val now = System.currentTimeMillis()
                                if (now - lastEmit >= 250L) {
                                    lastEmit = now
                                    val pct = if (total > 0L) ((downloaded * 100L) / total).toInt().coerceIn(0, 99) else 0
                                    progressState.set(
                                        UpdateProgressState("downloading", downloaded, total, pct, null, targetVersion)
                                    )
                                }
                            }
                        }
                    }

                    progressState.set(UpdateProgressState("verifying", downloaded, total, 99, null, targetVersion))

                    if (!expectedSha256.isNullOrBlank()) {
                        val actual = sha256Hex(partFile)
                        if (!actual.equals(expectedSha256.trim(), ignoreCase = true)) {
                            throw SecurityException("APK SHA-256 verification failed")
                        }
                    }

                    verifyDownloadedApkSignature(appContext, partFile)

                    if (finalFile.exists()) finalFile.delete()
                    if (!partFile.renameTo(finalFile)) {
                        partFile.copyTo(finalFile, overwrite = true)
                        partFile.delete()
                    }

                    progressState.set(
                        UpdateProgressState("ready", finalFile.length(), finalFile.length(), 100, null, targetVersion)
                    )
                } finally {
                    conn.disconnect()
                }
            } catch (err: Exception) {
                if (partFile.exists()) partFile.delete()
                progressState.set(
                    UpdateProgressState("failed", 0L, 0L, 0, err.message ?: "Update failed", targetVersion)
                )
            }
        }
    }

    /**
     * Returns current update progress, recovering "ready" state from an already-downloaded
     * and signature-verified newer APK on disk across app restarts.
     */
    fun getProgress(context: Context): UpdateProgressState {
        val mem = progressState.get()
        if (mem.status != "idle") return mem

        try {
            val apkFile = File(getUpdateDir(context), UPDATE_APK_FILENAME)
            if (apkFile.exists() && apkFile.length() > 0L) {
                val (_, currentCode, _) = getCurrentAppInfo(context)
                val archiveInfo = readArchiveInfo(context, apkFile)
                if (archiveInfo != null && PackageInfoCompat.getLongVersionCode(archiveInfo) > currentCode) {
                    verifyDownloadedApkSignature(context, apkFile)
                    val ver = archiveInfo.versionName ?: "latest"
                    val ready = UpdateProgressState("ready", apkFile.length(), apkFile.length(), 100, null, ver)
                    progressState.compareAndSet(mem, ready)
                    return ready
                }
            }
        } catch (_: Exception) {
        }
        return mem
    }

    fun installDownloadedApk(context: Context): Pair<Boolean, String> {
        val apkFile = File(getUpdateDir(context), UPDATE_APK_FILENAME)
        if (!apkFile.exists() || apkFile.length() == 0L) {
            pendingInstallRetry = false
            return false to "no_apk_downloaded"
        }

        verifyDownloadedApkSignature(context, apkFile)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !context.packageManager.canRequestPackageInstalls()) {
            pendingInstallRetry = true
            val permIntent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES).apply {
                data = Uri.parse("package:${context.packageName}")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(permIntent)
            return false to "permission_required"
        }

        pendingInstallRetry = false
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", apkFile)
        val installIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(installIntent)
        return true to "installer_launched"
    }

    fun retryPendingInstallIfPermitted(context: Context): Boolean {
        if (!pendingInstallRetry) return false
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !context.packageManager.canRequestPackageInstalls()) {
            return false
        }
        return try {
            val (started, _) = installDownloadedApk(context)
            started
        } catch (_: Exception) {
            pendingInstallRetry = false
            false
        }
    }

    private fun openGitHubConnection(url: String, acceptHeader: String): HttpURLConnection {
        var currentUrl = url
        for (hop in 0..MAX_REDIRECTS) {
            if (!isAllowedGitHubAssetUrl(currentUrl)) {
                throw SecurityException("Blocked disallowed GitHub redirect target")
            }
            val conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 15_000
                readTimeout = 30_000
                instanceFollowRedirects = false
                setRequestProperty("Accept", acceptHeader)
                setRequestProperty("User-Agent", "CINEMA-Android-Updater/1.0")
                setRequestProperty("Accept-Encoding", "identity")
            }
            val code = conn.responseCode
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                val loc = conn.getHeaderField("Location")
                conn.disconnect()
                if (loc.isNullOrBlank()) {
                    throw IllegalStateException("Empty GitHub redirect location (HTTP $code)")
                }
                currentUrl = URL(URL(currentUrl), loc).toString()
                continue
            }
            return conn
        }
        throw IllegalStateException("Too many GitHub CDN redirects")
    }

    private fun readArchiveInfo(context: Context, apkFile: File): PackageInfo? {
        val pm = context.packageManager
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageArchiveInfo(apkFile.absolutePath, PackageManager.PackageInfoFlags.of(getSigningFlag()))
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageArchiveInfo(apkFile.absolutePath, getSigningFlag().toInt())
        }
    }

    private fun verifyDownloadedApkSignature(context: Context, apkFile: File) {
        val archiveInfo = readArchiveInfo(context, apkFile)
            ?: throw SecurityException("Unable to inspect downloaded APK archive")

        if (archiveInfo.packageName != context.packageName) {
            throw SecurityException("APK package mismatch (${archiveInfo.packageName})")
        }

        val (_, _, installedCertSha) = getCurrentAppInfo(context)
        val archiveCertSha = extractPrimarySigningCertSha256(archiveInfo) ?: ""
        if (installedCertSha.isNotBlank() && !installedCertSha.equals(archiveCertSha, ignoreCase = true)) {
            throw SecurityException("APK signing certificate does not match current installation")
        }
    }

    private fun getSigningFlag(): Long {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            PackageManager.GET_SIGNING_CERTIFICATES.toLong()
        } else {
            @Suppress("DEPRECATION")
            PackageManager.GET_SIGNATURES.toLong()
        }
    }

    private fun extractPrimarySigningCertSha256(info: PackageInfo): String? {
        val sigBytes: ByteArray? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val signingInfo = info.signingInfo ?: return null
            val signers = if (signingInfo.hasMultipleSigners()) signingInfo.apkContentsSigners else signingInfo.signingCertificateHistory
            signers?.firstOrNull()?.toByteArray()
        } else {
            @Suppress("DEPRECATION")
            info.signatures?.firstOrNull()?.toByteArray()
        }
        if (sigBytes == null) return null
        val digest = MessageDigest.getInstance("SHA-256").digest(sigBytes)
        return digest.joinToString("") { "%02x".format(it) }
    }

    private fun fetchSha256Asset(url: String): String? {
        if (!isAllowedGitHubAssetUrl(url)) return null
        return try {
            val conn = openGitHubConnection(url, "*/*")
            try {
                if (conn.responseCode !in 200..299) return null
                val text = conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
                Regex("""\b([a-fA-F0-9]{64})\b""").find(text)?.groupValues?.get(1)?.lowercase()
            } finally {
                conn.disconnect()
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun sha256Hex(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        val buf = ByteArray(64 * 1024)
        file.inputStream().use { input ->
            while (true) {
                val read = input.read(buf)
                if (read == -1) break
                digest.update(buf, 0, read)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    fun isAllowedGitHubAssetUrl(url: String): Boolean {
        val parsed = Uri.parse(url)
        if (parsed.scheme?.lowercase() != "https") return false
        val host = parsed.host?.lowercase() ?: return false
        return host == "github.com" ||
            host == "api.github.com" ||
            host.endsWith(".github.com") ||
            host.endsWith(".githubusercontent.com")
    }

    fun compareSemver(a: String, b: String): Int {
        val pa = a.trim().removePrefix("v").split('.').map { it.takeWhile { c -> c.isDigit() }.toIntOrNull() ?: 0 }
        val pb = b.trim().removePrefix("v").split('.').map { it.takeWhile { c -> c.isDigit() }.toIntOrNull() ?: 0 }
        val len = maxOf(pa.size, pb.size)
        for (i in 0 until len) {
            val va = pa.getOrElse(i) { 0 }
            val vb = pb.getOrElse(i) { 0 }
            if (va != vb) return va.compareTo(vb)
        }
        return 0
    }
}
