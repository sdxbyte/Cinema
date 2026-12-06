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
import java.util.zip.ZipInputStream

/**
 * GitHub-based in-app self-updater targeting https://github.com/sdxbyte/Cinema releases.
 * Supports:
 * 1) Seamless OTA Web Bundle updates (~2MB cinema-web-bundle.zip) whenever only Web/UI/Scraper code changes,
 *    reloading in-place inside the same installed APK via Capacitor setServerBasePath without APK re-download.
 * 2) Full verified APK updates (cinema-universal.apk) whenever native Kotlin/Gradle files change.
 */
object CinemaUpdater {

    private const val GITHUB_LATEST_RELEASE_API = "https://api.github.com/repos/sdxbyte/Cinema/releases/latest"
    private const val UPDATE_APK_FILENAME = "cinema-update.apk"
    private const val OTA_BUNDLE_ZIP_FILENAME = "cinema-web-bundle.zip"
    private const val MAX_REDIRECTS = 6

    private const val OTA_PREFS = "cinema_ota_state_v1"
    private const val KEY_OTA_PATH = "active_ota_path"
    private const val KEY_OTA_VERSION = "active_ota_version"
    private const val KEY_OTA_VERSION_CODE = "active_ota_version_code"
    private const val KEY_OTA_NATIVE_HASH = "active_ota_native_hash"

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
        val updateKind: String // "ota_web" | "apk"
    )

    private val executor = Executors.newSingleThreadExecutor()
    private val progressState = AtomicReference(
        UpdateProgressState("idle", 0L, 0L, 0, null, null, "apk")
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
            otaPrefs.edit().clear().apply()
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
            progressState.set(UpdateProgressState("idle", 0L, 0L, 0, null, null, "ota_web"))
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
        val tagName = release.optString("tag_name", "").ifBlank { effective.versionName }
        val cleanRemoteVer = tagName.trim().removePrefix("v")
        val releaseUrl = release.optString("html_url", "https://github.com/sdxbyte/Cinema/releases/latest")
        val releaseNotes = release.optString("body", "").take(2000)
        val publishedAt = release.optString("published_at").takeIf { it.isNotBlank() }

        val assets = release.optJSONArray("assets")
        var apkUrl: String? = null
        var apkSize = 0L
        var shaDigest: String? = null
        var shaAssetUrl: String? = null

        var webZipUrl: String? = null
        var webZipSize = 0L
        var webZipSha: String? = null
        var webZipShaUrl: String? = null
        var otaManifestUrl: String? = null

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

        val otaManifest = otaManifestUrl?.let { fetchJsonAsset(it) }
        val remoteNativeHash = otaManifest?.optString("nativeHash", "")?.trim().orEmpty()
        val resolvedWebUrl = otaManifest?.optString("webBundleUrl", "")?.takeIf {
            it.isNotBlank() && isAllowedGitHubAssetUrl(it)
        } ?: webZipUrl
        val resolvedWebSize = otaManifest?.optLong("webBundleSizeBytes", 0L)?.takeIf { it > 0L } ?: webZipSize
        var resolvedWebSha = otaManifest?.optString("webBundleSha256", "")?.takeIf { it.isNotBlank() } ?: webZipSha

        val hasUpdate = compareSemver(cleanRemoteVer, effective.versionName) > 0
        val canUseOtaWeb = hasUpdate &&
            !resolvedWebUrl.isNullOrBlank() &&
            installedHash != "local" &&
            remoteNativeHash.isNotBlank() &&
            remoteNativeHash.equals(installedHash, ignoreCase = true)

        if (canUseOtaWeb && resolvedWebSha.isNullOrBlank() && !webZipShaUrl.isNullOrBlank()) {
            resolvedWebSha = fetchSha256Asset(webZipShaUrl)
        }
        if (!canUseOtaWeb && shaDigest.isNullOrBlank() && !shaAssetUrl.isNullOrBlank()) {
            shaDigest = fetchSha256Asset(shaAssetUrl)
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
            apkDownloadUrl = apkUrl,
            apkSizeBytes = apkSize,
            expectedSha256 = shaDigest,
            webBundleDownloadUrl = resolvedWebUrl,
            webBundleSizeBytes = resolvedWebSize,
            webBundleSha256 = resolvedWebSha,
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

        progressState.set(UpdateProgressState("downloading", 0L, 0L, 0, null, targetVersion, "apk"))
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
                                        UpdateProgressState("downloading", downloaded, total, pct, null, targetVersion, "apk")
                                    )
                                }
                            }
                        }
                    }

                    progressState.set(UpdateProgressState("verifying", downloaded, total, 99, null, targetVersion, "apk"))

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
                        UpdateProgressState("ready", finalFile.length(), finalFile.length(), 100, null, targetVersion, "apk")
                    )
                } finally {
                    conn.disconnect()
                }
            } catch (err: Exception) {
                if (partFile.exists()) partFile.delete()
                progressState.set(
                    UpdateProgressState("failed", 0L, 0L, 0, err.message ?: "Update failed", targetVersion, "apk")
                )
            }
        }
    }

    /**
     * Downloads and verifies cinema-web-bundle.zip (~2MB) and stages it in internal storage
     * so Capacitor reloads the updated Web UI in-place without downloading or reinstalling an APK.
     */
    fun startOtaDownload(
        context: Context,
        webBundleUrl: String,
        expectedSha256: String?,
        targetVersion: String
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

        progressState.set(UpdateProgressState("downloading", 0L, 0L, 0, null, cleanVer, "ota_web"))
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
                    val total = conn.getHeaderField("Content-Length")?.toLongOrNull() ?: 0L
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
                                    val pct = if (total > 0L) ((downloaded * 100L) / total).toInt().coerceIn(0, 99) else 0
                                    progressState.set(
                                        UpdateProgressState("downloading", downloaded, total, pct, null, cleanVer, "ota_web")
                                    )
                                }
                            }
                        }
                    }

                    progressState.set(UpdateProgressState("verifying", downloaded, total, 99, null, cleanVer, "ota_web"))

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
                        UpdateProgressState("ota_ready", downloaded, total.coerceAtLeast(downloaded), 100, null, cleanVer, "ota_web")
                    )
                } finally {
                    conn.disconnect()
                }
            } catch (err: Exception) {
                if (partZip.exists()) partZip.delete()
                if (stagingDir.exists()) stagingDir.deleteRecursively()
                progressState.set(
                    UpdateProgressState("failed", 0L, 0L, 0, err.message ?: "Live update failed", cleanVer, "ota_web")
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
                    val ready = UpdateProgressState("ready", apkFile.length(), apkFile.length(), 100, null, ver, "apk")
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
                useCaches = false
                instanceFollowRedirects = false
                setRequestProperty("Accept", acceptHeader)
                setRequestProperty("User-Agent", "CINEMA-Android-Updater/1.0")
                setRequestProperty("Accept-Encoding", "identity")
                setRequestProperty("Cache-Control", "no-cache")
                setRequestProperty("Pragma", "no-cache")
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
