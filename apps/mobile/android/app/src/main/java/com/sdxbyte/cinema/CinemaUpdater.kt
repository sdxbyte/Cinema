package com.sdxbyte.cinema

import android.app.Activity
import android.app.ActivityOptions
import android.app.PendingIntent
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.core.content.FileProvider
import androidx.core.content.IntentCompat
import androidx.core.content.pm.PackageInfoCompat
import org.json.JSONObject
import java.io.File
import java.lang.ref.WeakReference
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import java.util.zip.ZipInputStream

/**
 * GitHub-based in-app self-updater targeting https://github.com/sdxbyte/Cinema releases.
 * Supports:
 * 1) Seamless OTA Web Bundle updates (~5MB cinema-web-bundle.zip) whenever only Web/UI/Scraper code changes,
 *    reloading in-place inside the same installed APK via Capacitor setServerBasePath without APK re-download.
 * 2) Direct verified APK downloads & installs through GitHub Releases CDN (with PackageInstaller session API
 *    + FileProvider fallback and rate-limit-free manifest fallback).
 */
object CinemaUpdater {

    const val ACTION_INSTALL_COMMIT = "com.sdxbyte.cinema.ACTION_INSTALL_COMMIT"

    private const val GITHUB_LATEST_RELEASE_API = "https://api.github.com/repos/sdxbyte/Cinema/releases/latest"
    private const val GITHUB_LATEST_RELEASE_PAGE = "https://github.com/sdxbyte/Cinema/releases/latest"
    private const val GITHUB_LATEST_MANIFEST_URL =
        "https://github.com/sdxbyte/Cinema/releases/latest/download/cinema-ota-manifest.json"
    private const val GITHUB_LATEST_APK_URL =
        "https://github.com/sdxbyte/Cinema/releases/latest/download/cinema-universal.apk"
    private const val GITHUB_LATEST_APK_SHA_URL =
        "https://github.com/sdxbyte/Cinema/releases/latest/download/cinema-universal.apk.sha256"

    private const val UPDATE_APK_FILENAME = "cinema-update.apk"
    private const val OTA_BUNDLE_ZIP_FILENAME = "cinema-web-bundle.zip"
    private const val MAX_REDIRECTS = 8
    private const val MAX_DOWNLOAD_RETRIES = 3

    private const val OTA_PREFS = "cinema_ota_state_v1"
    private const val KEY_OTA_PATH = "active_ota_path"
    private const val KEY_OTA_VERSION = "active_ota_version"
    private const val KEY_OTA_VERSION_CODE = "active_ota_version_code"
    private const val KEY_OTA_NATIVE_HASH = "active_ota_native_hash"
    private const val KEY_PENDING_INSTALL_RETRY = "pending_install_retry"
    private const val KEY_PENDING_INSTALL_RETRY_AT = "pending_install_retry_at"
    private const val PENDING_RETRY_TTL_MS = 10 * 60 * 1000L

    private const val CAP_WEBVIEW_PREFS = "CapWebViewSettings"
    private const val CAP_KEY_SERVER_BASE_PATH = "serverBasePath"

    data class UpdateCheckResult(
        val currentVersionName: String,
        val currentVersionCode: Long,
        val latestVersion: String,
        val updateAvailable: Boolean,
        val updateKind: String, // "ota_web" | "apk"
        val releaseNotes: String,
        val releaseUrl: String,
        val apkDownloadUrl: String?,
        val apkSizeBytes: Long,
        val expectedSha256: String?,
        val webBundleDownloadUrl: String?,
        val webBundleSizeBytes: Long,
        val webBundleSha256: String?,
        val publishedAt: String?
    )

    data class UpdateProgressState(
        val status: String, // idle | downloading | verifying | ready | ota_ready | failed
        val bytesDownloaded: Long,
        val totalBytes: Long,
        val percent: Int,
        val errorMessage: String?,
        val readyVersion: String?,
        val updateKind: String, // "ota_web" | "apk"
        val signatureMismatch: Boolean = false
    )

    private val executor = Executors.newSingleThreadExecutor()
    private val mainHandler = Handler(Looper.getMainLooper())
    private val progressState = AtomicReference(
        UpdateProgressState("idle", 0L, 0L, 0, null, null, "apk", false)
    )
    @Volatile
    private var pendingInstallRetry = false

    fun getUpdateDir(context: Context): File {
        val dir = File(context.filesDir, "cinema_updates")
        if (!dir.exists()) dir.mkdirs()
        return dir
    }

    fun getOtaRootDir(context: Context): File {
        val dir = File(context.filesDir, "cinema_ota_web")
        if (!dir.exists()) dir.mkdirs()
        return dir
    }

    fun getInstalledNativeHash(): String {
        return try {
            BuildConfig.CINEMA_NATIVE_HASH
        } catch (_: Throwable) {
            "local"
        }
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

    data class EffectiveVersionInfo(
        val versionName: String,
        val versionCode: Long,
        val otaActive: Boolean,
        val otaPath: String?
    )

    /**
     * Validates persisted OTA web bundle before Capacitor Bridge initializes so cold boot
     * loads the newest web bundle seamlessly and automatically reverts to bundled assets
     * whenever a newer APK is installed or native files change.
     */
    fun prepareBootWebBundle(context: Context): EffectiveVersionInfo {
        val (apkVer, apkCode, _) = getCurrentAppInfo(context)
        val installedHash = getInstalledNativeHash()
        val otaPrefs = context.getSharedPreferences(OTA_PREFS, Context.MODE_PRIVATE)
        val capPrefs = context.getSharedPreferences(CAP_WEBVIEW_PREFS, Context.MODE_PRIVATE)

        val otaPath = otaPrefs.getString(KEY_OTA_PATH, null)?.trim()
        val otaVer = otaPrefs.getString(KEY_OTA_VERSION, null)?.trim()
        val otaCode = otaPrefs.getLong(KEY_OTA_VERSION_CODE, 0L)
        val otaHash = otaPrefs.getString(KEY_OTA_NATIVE_HASH, null)?.trim()

        val otaDirValid = !otaPath.isNullOrBlank() &&
            !otaVer.isNullOrBlank() &&
            otaHash == installedHash &&
            installedHash != "local" &&
            (compareSemver(otaVer, apkVer) > 0 || otaCode > apkCode) &&
            File(otaPath, "index.html").isFile

        if (otaDirValid && otaPath != null && otaVer != null) {
            if (capPrefs.getString(CAP_KEY_SERVER_BASE_PATH, null) != otaPath) {
                capPrefs.edit().putString(CAP_KEY_SERVER_BASE_PATH, otaPath).apply()
            }
            return EffectiveVersionInfo(otaVer, maxOf(apkCode, otaCode), true, otaPath)
        }

        // Clear stale OTA path if APK was upgraded cleanly or OTA dir is incomplete
        if (capPrefs.contains(CAP_KEY_SERVER_BASE_PATH)) {
            capPrefs.edit().remove(CAP_KEY_SERVER_BASE_PATH).apply()
        }
        if (!otaPath.isNullOrBlank() || !otaVer.isNullOrBlank()) {
            otaPrefs.edit()
                .remove(KEY_OTA_PATH)
                .remove(KEY_OTA_VERSION)
                .remove(KEY_OTA_VERSION_CODE)
                .remove(KEY_OTA_NATIVE_HASH)
                .apply()
        }
        cleanupUnusedOtaBundles(context, keepDirPath = null)
        return EffectiveVersionInfo(apkVer, apkCode, false, null)
    }

    fun getEffectiveVersion(context: Context): EffectiveVersionInfo {
        return prepareBootWebBundle(context)
    }

    fun getActiveOtaPath(context: Context): String? {
        val info = prepareBootWebBundle(context)
        return if (info.otaActive) info.otaPath else null
    }

    fun markOtaApplied() {
        val cur = progressState.get()
        if (cur.status == "ota_ready") {
            progressState.set(UpdateProgressState("idle", 0L, 0L, 0, null, null, "ota_web", false))
        }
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
        val effective = prepareBootWebBundle(context)
        val installedHash = getInstalledNativeHash()

        var releaseJson: JSONObject? = null
        var apiError: Exception? = null
        try {
            val conn = openGitHubConnection(GITHUB_LATEST_RELEASE_API, "application/vnd.github+json")
            try {
                val code = conn.responseCode
                if (code in 200..299) {
                    val jsonText = conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
                    releaseJson = JSONObject(jsonText)
                } else {
                    apiError = IllegalStateException("GitHub API returned HTTP $code")
                }
            } finally {
                conn.disconnect()
            }
        } catch (err: Exception) {
            apiError = err
        }

        // Parse assets from GitHub REST API if available
        var tagName = releaseJson?.optString("tag_name", "")?.trim().orEmpty()
        var releaseUrl = releaseJson?.optString("html_url", GITHUB_LATEST_RELEASE_PAGE)
            ?.takeIf { it.isNotBlank() } ?: GITHUB_LATEST_RELEASE_PAGE
        val releaseNotes = releaseJson?.optString("body", "")?.take(2000).orEmpty()
        val publishedAt = releaseJson?.optString("published_at")?.takeIf { it.isNotBlank() }

        var apkUrl: String? = null
        var apkSize = 0L
        var shaDigest: String? = null
        var shaAssetUrl: String? = null

        var webZipUrl: String? = null
        var webZipSize = 0L
        var webZipSha: String? = null
        var webZipShaUrl: String? = null
        var otaManifestUrl: String? = null

        val assets = releaseJson?.optJSONArray("assets")
        if (assets != null) {
            for (i in 0 until assets.length()) {
                val asset = assets.optJSONObject(i) ?: continue
                val name = asset.optString("name", "")
                val dlUrl = asset.optString("browser_download_url", "")
                if (!isAllowedGitHubAssetUrl(dlUrl)) continue

                when {
                    name.equals("cinema-ota-manifest.json", ignoreCase = true) -> {
                        otaManifestUrl = dlUrl
                    }
                    name.endsWith(".apk", ignoreCase = true) -> {
                        apkUrl = dlUrl
                        apkSize = asset.optLong("size", 0L)
                        val apiDigest = asset.optString("digest", "")
                        if (apiDigest.startsWith("sha256:", ignoreCase = true)) {
                            shaDigest = apiDigest.substringAfter(":").trim().lowercase()
                        }
                    }
                    name.endsWith(".apk.sha256", ignoreCase = true) -> {
                        shaAssetUrl = dlUrl
                    }
                    name.equals(OTA_BUNDLE_ZIP_FILENAME, ignoreCase = true) -> {
                        webZipUrl = dlUrl
                        webZipSize = asset.optLong("size", 0L)
                        val apiDigest = asset.optString("digest", "")
                        if (apiDigest.startsWith("sha256:", ignoreCase = true)) {
                            webZipSha = apiDigest.substringAfter(":").trim().lowercase()
                        }
                    }
                    name.equals("$OTA_BUNDLE_ZIP_FILENAME.sha256", ignoreCase = true) -> {
                        webZipShaUrl = dlUrl
                    }
                }
            }
        }

        // Rate-limit-free fallback via GitHub Releases CDN (cinema-ota-manifest.json)
        val otaManifest = fetchJsonAsset(otaManifestUrl ?: GITHUB_LATEST_MANIFEST_URL)
        if (releaseJson == null && otaManifest == null) {
            throw (apiError ?: IllegalStateException("Unable to reach GitHub Releases"))
        }

        if (tagName.isBlank() && otaManifest != null) {
            val manifestVer = otaManifest.optString("version", "").trim().removePrefix("v")
            if (manifestVer.isNotBlank()) {
                tagName = "v$manifestVer"
                releaseUrl = "https://github.com/sdxbyte/Cinema/releases/tag/$tagName"
            }
        }

        val cleanRemoteVer = tagName.trim().removePrefix("v").ifBlank { effective.versionName }
        val remoteVersionCode = otaManifest?.optLong("versionCode", 0L) ?: 0L
        val remoteNativeHash = otaManifest?.optString("nativeHash", "")?.trim().orEmpty()

        val resolvedApkUrl = apkUrl ?: otaManifest?.optString("apkUrl", "")?.takeIf {
            it.isNotBlank() && isAllowedGitHubAssetUrl(it)
        } ?: GITHUB_LATEST_APK_URL
        val resolvedApkSize = apkSize.takeIf { it > 0L }
            ?: otaManifest?.optLong("apkSizeBytes", 0L)
            ?: 0L
        var resolvedApkSha = shaDigest
            ?: otaManifest?.optString("apkSha256", "")?.takeIf { it.isNotBlank() }?.trim()?.lowercase()

        val resolvedWebUrl = otaManifest?.optString("webBundleUrl", "")?.takeIf {
            it.isNotBlank() && isAllowedGitHubAssetUrl(it)
        } ?: webZipUrl
        val resolvedWebSize = otaManifest?.optLong("webBundleSizeBytes", 0L)?.takeIf { it > 0L } ?: webZipSize
        var resolvedWebSha = otaManifest?.optString("webBundleSha256", "")?.takeIf { it.isNotBlank() }?.trim()?.lowercase()
            ?: webZipSha

        val hasUpdate = compareSemver(cleanRemoteVer, effective.versionName) > 0 ||
            (remoteVersionCode > 0L && remoteVersionCode > effective.versionCode)
        val canUseOtaWeb = hasUpdate &&
            !resolvedWebUrl.isNullOrBlank() &&
            installedHash != "local" &&
            remoteNativeHash.isNotBlank() &&
            remoteNativeHash.equals(installedHash, ignoreCase = true)

        if (canUseOtaWeb && resolvedWebSha.isNullOrBlank() && !webZipShaUrl.isNullOrBlank()) {
            resolvedWebSha = fetchSha256Asset(webZipShaUrl)
        }
        if (resolvedApkSha.isNullOrBlank()) {
            resolvedApkSha = fetchSha256Asset(shaAssetUrl ?: GITHUB_LATEST_APK_SHA_URL)
        }

        val updateKind = if (canUseOtaWeb) "ota_web" else "apk"

        return UpdateCheckResult(
            currentVersionName = effective.versionName,
            currentVersionCode = effective.versionCode,
            latestVersion = cleanRemoteVer,
            updateAvailable = hasUpdate,
            updateKind = updateKind,
            releaseNotes = releaseNotes,
            releaseUrl = releaseUrl,
            apkDownloadUrl = resolvedApkUrl,
            apkSizeBytes = resolvedApkSize,
            expectedSha256 = resolvedApkSha,
            webBundleDownloadUrl = resolvedWebUrl,
            webBundleSizeBytes = resolvedWebSize,
            webBundleSha256 = resolvedWebSha,
            publishedAt = publishedAt
        )
    }

    fun startDownload(
        context: Context,
        apkUrl: String,
        expectedSha256: String?,
        targetVersion: String?,
        expectedSizeBytes: Long = 0L
    ) {
        if (!isAllowedGitHubAssetUrl(apkUrl)) {
            throw IllegalArgumentException("Update URL is outside GitHub release allowlist")
        }
        val appContext = context.applicationContext
        val cur = progressState.get()
        if (cur.status == "downloading" || cur.status == "verifying") {
            return
        }

        val cleanTargetVer = targetVersion?.trim()?.removePrefix("v")
        progressState.set(
            UpdateProgressState("downloading", 0L, expectedSizeBytes, 0, null, cleanTargetVer, "apk", false)
        )
        executor.execute {
            val updateDir = getUpdateDir(appContext)
            val partFile = File(updateDir, "$UPDATE_APK_FILENAME.part")
            val finalFile = File(updateDir, UPDATE_APK_FILENAME)

            try {
                if (partFile.exists()) partFile.delete()

                var downloaded = 0L
                var total = expectedSizeBytes
                var lastErr: Exception? = null

                for (attempt in 1..MAX_DOWNLOAD_RETRIES) {
                    val rangeStart = if (partFile.exists() && partFile.length() > 0L) partFile.length() else 0L
                    downloaded = rangeStart
                    val conn = openGitHubConnection(apkUrl, "*/*", rangeStart = rangeStart)
                    try {
                        val code = conn.responseCode
                        if (code !in 200..299) {
                            throw IllegalStateException("APK download failed (HTTP $code)")
                        }
                        if (!isAllowedGitHubAssetUrl(conn.url.toString())) {
                            throw SecurityException("Redirected update host is not allowed")
                        }

                        // If server ignored Range and returned full 200 OK, restart part file cleanly
                        val appendMode = rangeStart > 0L && code == 206
                        if (!appendMode && rangeStart > 0L) {
                            downloaded = 0L
                            if (partFile.exists()) partFile.delete()
                        }

                        val contentLen = conn.contentLengthLong.takeIf { it > 0L }
                            ?: conn.getHeaderField("Content-Length")?.toLongOrNull()
                            ?: 0L
                        if (contentLen > 0L) {
                            total = if (appendMode) rangeStart + contentLen else contentLen
                        }

                        val buf = ByteArray(64 * 1024)
                        var lastEmit = 0L

                        java.io.FileOutputStream(partFile, appendMode).use { out ->
                            conn.inputStream.use { input ->
                                while (true) {
                                    val read = input.read(buf)
                                    if (read == -1) break
                                    out.write(buf, 0, read)
                                    downloaded += read
                                    val now = System.currentTimeMillis()
                                    if (now - lastEmit >= 200L) {
                                        lastEmit = now
                                        val effectiveTotal = total.coerceAtLeast(downloaded)
                                        val pct = if (effectiveTotal > 0L) {
                                            ((downloaded * 100L) / effectiveTotal).toInt().coerceIn(0, 99)
                                        } else {
                                            0
                                        }
                                        progressState.set(
                                            UpdateProgressState(
                                                "downloading",
                                                downloaded,
                                                effectiveTotal,
                                                pct,
                                                null,
                                                cleanTargetVer,
                                                "apk",
                                                false
                                            )
                                        )
                                    }
                                }
                            }
                        }
                        lastErr = null
                        break
                    } catch (err: Exception) {
                        lastErr = err
                        if (attempt >= MAX_DOWNLOAD_RETRIES) {
                            throw err
                        }
                        try {
                            Thread.sleep(600L * attempt)
                        } catch (_: InterruptedException) {
                            throw err
                        }
                    } finally {
                        conn.disconnect()
                    }
                }

                if (lastErr != null) throw lastErr

                val finalLen = partFile.length()
                progressState.set(
                    UpdateProgressState("verifying", finalLen, finalLen, 99, null, cleanTargetVer, "apk", false)
                )

                val resolvedSha = expectedSha256?.takeIf { it.isNotBlank() }
                    ?: fetchSha256Asset(GITHUB_LATEST_APK_SHA_URL)
                if (!resolvedSha.isNullOrBlank()) {
                    val actual = sha256Hex(partFile)
                    if (!actual.equals(resolvedSha.trim(), ignoreCase = true)) {
                        throw SecurityException("APK SHA-256 verification failed")
                    }
                }

                val sigResult = verifyDownloadedApkArchive(appContext, partFile)

                if (finalFile.exists()) finalFile.delete()
                if (!partFile.renameTo(finalFile)) {
                    partFile.copyTo(finalFile, overwrite = true)
                    partFile.delete()
                }

                val readyVer = sigResult.versionName ?: cleanTargetVer
                progressState.set(
                    UpdateProgressState(
                        "ready",
                        finalFile.length(),
                        finalFile.length(),
                        100,
                        null,
                        readyVer,
                        "apk",
                        sigResult.signatureMismatch
                    )
                )
            } catch (err: Exception) {
                if (partFile.exists()) partFile.delete()
                progressState.set(
                    UpdateProgressState(
                        "failed",
                        0L,
                        0L,
                        0,
                        err.message ?: "APK update download failed",
                        cleanTargetVer,
                        "apk",
                        false
                    )
                )
            }
        }
    }

    /**
     * Downloads and verifies cinema-web-bundle.zip (~5MB) and stages it in internal storage
     * so Capacitor reloads the updated Web UI in-place without downloading or reinstalling an APK.
     */
    fun startOtaDownload(
        context: Context,
        webBundleUrl: String,
        expectedSha256: String?,
        targetVersion: String,
        expectedSizeBytes: Long = 0L
    ) {
        if (!isAllowedGitHubAssetUrl(webBundleUrl)) {
            throw IllegalArgumentException("OTA bundle URL is outside GitHub release allowlist")
        }
        val appContext = context.applicationContext
        val cur = progressState.get()
        if (cur.status == "downloading" || cur.status == "verifying") {
            return
        }

        val cleanVer = targetVersion.trim().removePrefix("v")
        val safeVer = cleanVer.replace(Regex("[^a-zA-Z0-9._-]"), "_")
        val targetCode = cleanVer.split('.').lastOrNull()?.takeWhile { it.isDigit() }?.toLongOrNull() ?: 0L

        progressState.set(
            UpdateProgressState("downloading", 0L, expectedSizeBytes, 0, null, cleanVer, "ota_web", false)
        )
        executor.execute {
            val otaRoot = getOtaRootDir(appContext)
            val partZip = File(otaRoot, "$OTA_BUNDLE_ZIP_FILENAME.part")
            val stagingDir = File(otaRoot, "staging_$safeVer")
            val finalDir = File(otaRoot, "bundle_$safeVer")

            try {
                if (partZip.exists()) partZip.delete()
                if (stagingDir.exists()) stagingDir.deleteRecursively()

                val conn = openGitHubConnection(webBundleUrl, "*/*")
                try {
                    val code = conn.responseCode
                    if (code !in 200..299) {
                        throw IllegalStateException("Web bundle download failed (HTTP $code)")
                    }
                    if (!isAllowedGitHubAssetUrl(conn.url.toString())) {
                        throw SecurityException("Redirected OTA host is not allowed")
                    }
                    val total = (conn.contentLengthLong.takeIf { it > 0L }
                        ?: conn.getHeaderField("Content-Length")?.toLongOrNull()
                        ?: expectedSizeBytes)
                    val buf = ByteArray(64 * 1024)
                    var downloaded = 0L
                    var lastEmit = 0L

                    partZip.outputStream().use { out ->
                        conn.inputStream.use { input ->
                            while (true) {
                                val read = input.read(buf)
                                if (read == -1) break
                                out.write(buf, 0, read)
                                downloaded += read
                                val now = System.currentTimeMillis()
                                if (now - lastEmit >= 200L) {
                                    lastEmit = now
                                    val effectiveTotal = total.coerceAtLeast(downloaded)
                                    val pct = if (effectiveTotal > 0L) {
                                        ((downloaded * 100L) / effectiveTotal).toInt().coerceIn(0, 99)
                                    } else {
                                        0
                                    }
                                    progressState.set(
                                        UpdateProgressState(
                                            "downloading",
                                            downloaded,
                                            effectiveTotal,
                                            pct,
                                            null,
                                            cleanVer,
                                            "ota_web",
                                            false
                                        )
                                    )
                                }
                            }
                        }
                    }

                    progressState.set(
                        UpdateProgressState("verifying", downloaded, total, 99, null, cleanVer, "ota_web", false)
                    )

                    if (!expectedSha256.isNullOrBlank()) {
                        val actual = sha256Hex(partZip)
                        if (!actual.equals(expectedSha256.trim(), ignoreCase = true)) {
                            throw SecurityException("Web bundle SHA-256 verification failed")
                        }
                    }

                    stagingDir.mkdirs()
                    unzipSafely(partZip, stagingDir)
                    partZip.delete()

                    val indexFile = File(stagingDir, "index.html")
                    if (!indexFile.isFile || indexFile.length() == 0L) {
                        throw IllegalStateException("Web bundle is missing index.html")
                    }

                    if (finalDir.exists()) finalDir.deleteRecursively()
                    if (!stagingDir.renameTo(finalDir)) {
                        stagingDir.copyRecursively(finalDir, overwrite = true)
                        stagingDir.deleteRecursively()
                    }

                    val installedHash = getInstalledNativeHash()
                    appContext.getSharedPreferences(OTA_PREFS, Context.MODE_PRIVATE)
                        .edit()
                        .putString(KEY_OTA_PATH, finalDir.absolutePath)
                        .putString(KEY_OTA_VERSION, cleanVer)
                        .putLong(KEY_OTA_VERSION_CODE, targetCode)
                        .putString(KEY_OTA_NATIVE_HASH, installedHash)
                        .apply()

                    appContext.getSharedPreferences(CAP_WEBVIEW_PREFS, Context.MODE_PRIVATE)
                        .edit()
                        .putString(CAP_KEY_SERVER_BASE_PATH, finalDir.absolutePath)
                        .apply()

                    cleanupUnusedOtaBundles(appContext, keepDirPath = finalDir.absolutePath)

                    progressState.set(
                        UpdateProgressState(
                            "ota_ready",
                            downloaded,
                            total.coerceAtLeast(downloaded),
                            100,
                            null,
                            cleanVer,
                            "ota_web",
                            false
                        )
                    )
                } finally {
                    conn.disconnect()
                }
            } catch (err: Exception) {
                if (partZip.exists()) partZip.delete()
                if (stagingDir.exists()) stagingDir.deleteRecursively()
                progressState.set(
                    UpdateProgressState(
                        "failed",
                        0L,
                        0L,
                        0,
                        err.message ?: "Live update failed",
                        cleanVer,
                        "ota_web",
                        false
                    )
                )
            }
        }
    }

    /**
     * Returns current update progress, recovering "ready" state from an already-downloaded
     * and verified newer APK on disk across app restarts.
     */
    fun getProgress(context: Context): UpdateProgressState {
        val mem = progressState.get()
        if (mem.status != "idle") return mem

        try {
            val apkFile = File(getUpdateDir(context), UPDATE_APK_FILENAME)
            if (apkFile.exists() && apkFile.length() > 0L) {
                val (_, currentCode, _) = getCurrentAppInfo(context)
                val archiveInfo = readArchiveInfo(context, apkFile)
                if (archiveInfo != null &&
                    archiveInfo.packageName == context.packageName &&
                    PackageInfoCompat.getLongVersionCode(archiveInfo) > currentCode
                ) {
                    val sigResult = verifyDownloadedApkArchive(context, apkFile)
                    val ver = sigResult.versionName ?: archiveInfo.versionName ?: "latest"
                    val ready = UpdateProgressState(
                        "ready",
                        apkFile.length(),
                        apkFile.length(),
                        100,
                        null,
                        ver,
                        "apk",
                        sigResult.signatureMismatch
                    )
                    progressState.compareAndSet(mem, ready)
                    return ready
                }
            }
        } catch (_: Exception) {
        }
        return mem
    }

    private fun runOnMainThreadSync(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            block()
            return
        }
        val latch = CountDownLatch(1)
        val errRef = AtomicReference<Throwable?>(null)
        mainHandler.post {
            try {
                block()
            } catch (t: Throwable) {
                errRef.set(t)
            } finally {
                latch.countDown()
            }
        }
        if (!latch.await(5, TimeUnit.SECONDS)) {
            throw IllegalStateException("Timed out waiting for Android UI thread to launch installer")
        }
        errRef.get()?.let { throw it }
    }

    fun installDownloadedApk(context: Context, activity: Activity? = null): Pair<Boolean, String> {
        val appContext = context.applicationContext
        val apkFile = File(getUpdateDir(appContext), UPDATE_APK_FILENAME)
        if (!apkFile.exists() || apkFile.length() == 0L) {
            setPendingInstallRetry(appContext, false)
            return false to "no_apk_downloaded"
        }

        verifyDownloadedApkArchive(appContext, apkFile)

        val usableActivity = activity?.takeUnless { it.isFinishing || it.isDestroyed }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !appContext.packageManager.canRequestPackageInstalls()) {
            setPendingInstallRetry(appContext, true)
            runOnMainThreadSync {
                val permIntent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES).apply {
                    data = Uri.parse("package:${appContext.packageName}")
                    if (usableActivity == null) {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                }
                try {
                    (usableActivity ?: appContext).startActivity(permIntent)
                } catch (_: Exception) {
                    val detailsIntent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                        data = Uri.parse("package:${appContext.packageName}")
                        if (usableActivity == null) {
                            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        }
                    }
                    (usableActivity ?: appContext).startActivity(detailsIntent)
                }
            }
            return false to "permission_required"
        }

        setPendingInstallRetry(appContext, false)

        // Primary path: launch Android's standard FileProvider package installer directly on the UI thread.
        // This immediately shows the OS "Update / Install" system dialog across Android 7-16 and all OEM ROMs
        // without PendingIntent Background Activity Launch (BAL) drops or singleTask Intent swallowing.
        var fileProviderErr: Exception? = null
        try {
            runOnMainThreadSync {
                launchFileProviderInstaller(appContext, usableActivity, apkFile)
            }
            return true to "installer_launched"
        } catch (err: Exception) {
            fileProviderErr = err
        }

        // Secondary fallback: PackageInstaller Session API with API 34+ BAL opt-in
        if (usableActivity != null) {
            val activityRef = WeakReference(usableActivity)
            if (Looper.myLooper() == Looper.getMainLooper()) {
                executor.execute {
                    tryInstallViaPackageInstaller(appContext, activityRef, apkFile)
                }
                return true to "installer_launched"
            }
            val fallbackLatch = CountDownLatch(1)
            val fallbackOk = AtomicReference(false)
            executor.execute {
                try {
                    fallbackOk.set(tryInstallViaPackageInstaller(appContext, activityRef, apkFile))
                } finally {
                    fallbackLatch.countDown()
                }
            }
            fallbackLatch.await(8, TimeUnit.SECONDS)
            if (fallbackOk.get()) {
                return true to "installer_launched"
            }
        }

        throw IllegalStateException(
            fileProviderErr?.message?.takeIf { it.isNotBlank() }
                ?: "Unable to open Android APK installer on this device"
        )
    }

    fun retryPendingInstallIfPermitted(context: Context, activity: Activity? = null): Boolean {
        val appContext = context.applicationContext
        if (!isPendingInstallRetry(appContext)) return false
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !appContext.packageManager.canRequestPackageInstalls()) {
            return false
        }
        mainHandler.post {
            try {
                installDownloadedApk(appContext, activity)
            } catch (_: Exception) {
                setPendingInstallRetry(appContext, false)
            }
        }
        return true
    }

    /**
     * Handles the callback Intent delivered to MainActivity from Android PackageInstaller.
     * Returns (handled, userFacingErrorMessageOrNull).
     */
    fun handlePackageInstallerResult(activity: Activity, intent: Intent): Pair<Boolean, String?> {
        if (intent.action != ACTION_INSTALL_COMMIT) return false to null
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, -999)
        return when (status) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                val confirmIntent = IntentCompat.getParcelableExtra(
                    intent,
                    Intent.EXTRA_INTENT,
                    Intent::class.java
                )
                if (confirmIntent != null) {
                    try {
                        activity.startActivity(confirmIntent)
                        return true to null
                    } catch (_: Exception) {
                        // Fall back to FileProvider APK intent if PackageInstaller confirm activity rejects
                        val apkFile = File(getUpdateDir(activity.applicationContext), UPDATE_APK_FILENAME)
                        if (apkFile.exists()) {
                            launchFileProviderInstaller(activity.applicationContext, activity, apkFile)
                            return true to null
                        }
                    }
                }
                true to "Unable to open Android package installer confirmation."
            }
            PackageInstaller.STATUS_SUCCESS -> {
                cleanupInstalledUpdateApk(activity.applicationContext)
                true to null
            }
            PackageInstaller.STATUS_FAILURE_ABORTED -> {
                true to null // User tapped Cancel
            }
            PackageInstaller.STATUS_FAILURE_CONFLICT -> {
                true to "Signature mismatch with installed app. Uninstall your current CINEMA build once, then install the update."
            }
            else -> {
                val msg = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
                // Try FileProvider fallback once if PackageInstaller reported a generic/blocked error
                val apkFile = File(getUpdateDir(activity.applicationContext), UPDATE_APK_FILENAME)
                if (apkFile.exists() && status != PackageInstaller.STATUS_FAILURE_INCOMPATIBLE &&
                    status != PackageInstaller.STATUS_FAILURE_STORAGE
                ) {
                    try {
                        launchFileProviderInstaller(activity.applicationContext, activity, apkFile)
                        return true to null
                    } catch (_: Exception) {
                    }
                }
                true to (msg?.takeIf { it.isNotBlank() } ?: "Android installer failed (code $status).")
            }
        }
    }

    private fun tryInstallViaPackageInstaller(
        appContext: Context,
        activityRef: WeakReference<Activity>,
        apkFile: File
    ): Boolean {
        return try {
            val pi = appContext.packageManager.packageInstaller
            // Clean up any stale un-committed sessions opened by this package
            for (info in pi.mySessions) {
                try {
                    pi.abandonSession(info.sessionId)
                } catch (_: Exception) {
                }
            }

            val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
                setAppPackageName(appContext.packageName)
                setSize(apkFile.length())
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_REQUIRED)
                }
            }
            val sessionId = pi.createSession(params)
            val session = pi.openSession(sessionId)
            try {
                session.openWrite("cinema-update.apk", 0, apkFile.length()).use { out ->
                    apkFile.inputStream().use { input ->
                        val buf = ByteArray(64 * 1024)
                        while (true) {
                            val read = input.read(buf)
                            if (read == -1) break
                            out.write(buf, 0, read)
                        }
                    }
                    session.fsync(out)
                }

                val callbackIntent = Intent(appContext, MainActivity::class.java).apply {
                    action = ACTION_INSTALL_COMMIT
                    addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                }
                val flags = PendingIntent.FLAG_UPDATE_CURRENT or
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
                val hostCtx: Context = activityRef.get() ?: appContext
                val pendingIntent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    val opts = ActivityOptions.makeBasic()
                        .setPendingIntentCreatorBackgroundActivityStartMode(
                            ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED
                        )
                    PendingIntent.getActivity(hostCtx, sessionId, callbackIntent, flags, opts.toBundle())
                } else {
                    PendingIntent.getActivity(hostCtx, sessionId, callbackIntent, flags)
                }
                session.commit(pendingIntent.intentSender)
            } finally {
                session.close()
            }
            true
        } catch (_: Exception) {
            false
        }
    }

    private fun launchFileProviderInstaller(appContext: Context, activity: Activity?, apkFile: File) {
        val uri = FileProvider.getUriForFile(appContext, "${appContext.packageName}.fileprovider", apkFile)
        val launcher: Context = activity ?: appContext
        val needsNewTask = activity == null || activity.isFinishing || activity.isDestroyed

        val viewIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            clipData = ClipData.newRawUri("CINEMA Update APK", uri)
            putExtra(Intent.EXTRA_NOT_UNKNOWN_SOURCE, true)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            if (needsNewTask) {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
        }
        try {
            launcher.startActivity(viewIntent)
        } catch (_: Exception) {
            @Suppress("DEPRECATION")
            val fallbackIntent = Intent(Intent.ACTION_INSTALL_PACKAGE).apply {
                data = uri
                clipData = ClipData.newRawUri("CINEMA Update APK", uri)
                putExtra(Intent.EXTRA_NOT_UNKNOWN_SOURCE, true)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                if (needsNewTask) {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
            }
            launcher.startActivity(fallbackIntent)
        }
    }

    private fun setPendingInstallRetry(context: Context, pending: Boolean) {
        pendingInstallRetry = pending
        try {
            val prefs = context.getSharedPreferences(OTA_PREFS, Context.MODE_PRIVATE).edit()
            if (pending) {
                prefs.putBoolean(KEY_PENDING_INSTALL_RETRY, true)
                    .putLong(KEY_PENDING_INSTALL_RETRY_AT, System.currentTimeMillis())
            } else {
                prefs.remove(KEY_PENDING_INSTALL_RETRY)
                    .remove(KEY_PENDING_INSTALL_RETRY_AT)
            }
            prefs.apply()
        } catch (_: Exception) {
        }
    }

    private fun isPendingInstallRetry(context: Context): Boolean {
        if (pendingInstallRetry) return true
        return try {
            val prefs = context.getSharedPreferences(OTA_PREFS, Context.MODE_PRIVATE)
            if (!prefs.getBoolean(KEY_PENDING_INSTALL_RETRY, false)) return false
            val savedAt = prefs.getLong(KEY_PENDING_INSTALL_RETRY_AT, 0L)
            val fresh = savedAt > 0L && (System.currentTimeMillis() - savedAt) <= PENDING_RETRY_TTL_MS
            if (!fresh) {
                setPendingInstallRetry(context, false)
            }
            fresh
        } catch (_: Exception) {
            false
        }
    }

    private fun unzipSafely(zipFile: File, targetDir: File) {
        val canonicalRoot = targetDir.canonicalPath
        val prefix = canonicalRoot + File.separator
        val buffer = ByteArray(32 * 1024)

        ZipInputStream(zipFile.inputStream().buffered()).use { zis ->
            while (true) {
                val entry = zis.nextEntry ?: break
                val rawName = entry.name.trimStart('/', '\\')
                if (rawName.isBlank() || rawName == "." || rawName == "./") {
                    zis.closeEntry()
                    continue
                }
                val destFile = File(targetDir, rawName)
                val canonicalDest = destFile.canonicalPath
                if (canonicalDest != canonicalRoot && !canonicalDest.startsWith(prefix)) {
                    throw SecurityException("Blocked zip path traversal: ${entry.name}")
                }
                if (entry.isDirectory) {
                    destFile.mkdirs()
                } else {
                    destFile.parentFile?.mkdirs()
                    destFile.outputStream().use { out ->
                        while (true) {
                            val len = zis.read(buffer)
                            if (len == -1) break
                            out.write(buffer, 0, len)
                        }
                    }
                }
                zis.closeEntry()
            }
        }
    }

    private fun cleanupUnusedOtaBundles(context: Context, keepDirPath: String?) {
        try {
            val root = getOtaRootDir(context)
            val children = root.listFiles() ?: return
            for (child in children) {
                if (keepDirPath != null && child.absolutePath == keepDirPath) continue
                if (child.isDirectory && (child.name.startsWith("bundle_") || child.name.startsWith("staging_"))) {
                    child.deleteRecursively()
                } else if (child.isFile && child.name.endsWith(".part")) {
                    child.delete()
                }
            }
        } catch (_: Exception) {
        }
    }

    private fun openGitHubConnection(
        url: String,
        acceptHeader: String,
        rangeStart: Long = 0L
    ): HttpURLConnection {
        var currentUrl = url
        for (hop in 0..MAX_REDIRECTS) {
            if (!isAllowedGitHubAssetUrl(currentUrl)) {
                throw SecurityException("Blocked disallowed GitHub redirect target")
            }
            val conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 15_000
                readTimeout = 45_000
                useCaches = false
                instanceFollowRedirects = false
                setRequestProperty("Accept", acceptHeader)
                setRequestProperty("User-Agent", "CINEMA-Android-Updater/1.0")
                setRequestProperty("Accept-Encoding", "identity")
                setRequestProperty("Cache-Control", "no-cache")
                setRequestProperty("Pragma", "no-cache")
                if (rangeStart > 0L) {
                    setRequestProperty("Range", "bytes=$rangeStart-")
                }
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

    private fun fetchJsonAsset(url: String): JSONObject? {
        if (!isAllowedGitHubAssetUrl(url)) return null
        return try {
            val conn = openGitHubConnection(url, "application/json")
            try {
                if (conn.responseCode !in 200..299) return null
                val text = conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
                JSONObject(text)
            } finally {
                conn.disconnect()
            }
        } catch (_: Exception) {
            null
        }
    }

    private data class ArchiveVerifyResult(
        val versionName: String?,
        val signatureMismatch: Boolean
    )

    private fun readArchiveInfo(context: Context, apkFile: File): PackageInfo? {
        val pm = context.packageManager
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageArchiveInfo(apkFile.absolutePath, PackageManager.PackageInfoFlags.of(getSigningFlag()))
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageArchiveInfo(apkFile.absolutePath, getSigningFlag().toInt())
        }
    }

    private fun verifyDownloadedApkArchive(context: Context, apkFile: File): ArchiveVerifyResult {
        val archiveInfo = readArchiveInfo(context, apkFile)
            ?: throw SecurityException("Downloaded APK appears incomplete or corrupted")

        if (archiveInfo.packageName != context.packageName) {
            throw SecurityException("APK package mismatch (${archiveInfo.packageName})")
        }

        val (_, _, installedCertSha) = getCurrentAppInfo(context)
        val archiveCertSha = extractPrimarySigningCertSha256(archiveInfo) ?: ""
        // Only flag mismatch when both certs are readable and genuinely differ; some Android OEMs
        // leave getPackageArchiveInfo signingInfo null even for identically signed APKs.
        val mismatch = installedCertSha.isNotBlank() &&
            archiveCertSha.isNotBlank() &&
            !installedCertSha.equals(archiveCertSha, ignoreCase = true)

        return ArchiveVerifyResult(
            versionName = archiveInfo.versionName,
            signatureMismatch = mismatch
        )
    }

    private fun getSigningFlag(): Long {
        @Suppress("DEPRECATION")
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            PackageManager.GET_SIGNING_CERTIFICATES.toLong() or PackageManager.GET_SIGNATURES.toLong()
        } else {
            PackageManager.GET_SIGNATURES.toLong()
        }
    }

    private fun extractPrimarySigningCertSha256(info: PackageInfo): String? {
        var sigBytes: ByteArray? = null
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val signingInfo = info.signingInfo
            if (signingInfo != null) {
                val signers = if (signingInfo.hasMultipleSigners()) {
                    signingInfo.apkContentsSigners
                } else {
                    signingInfo.signingCertificateHistory
                }
                sigBytes = signers?.firstOrNull()?.toByteArray()
            }
        }
        if (sigBytes == null) {
            @Suppress("DEPRECATION")
            sigBytes = info.signatures?.firstOrNull()?.toByteArray()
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
            host.endsWith(".githubusercontent.com") ||
            host.endsWith(".githubassets.com") ||
            (host.startsWith("github-production-") && host.endsWith(".amazonaws.com"))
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
