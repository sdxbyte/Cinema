package com.sdxbyte.cinema

import android.app.Notification
import android.content.Context
import android.net.Uri
import androidx.annotation.OptIn
import androidx.media3.common.util.UnstableApi
import androidx.media3.database.StandaloneDatabaseProvider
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
import java.io.File
import java.util.concurrent.Executors

@OptIn(UnstableApi::class)
class CinemaDownloadService : DownloadService(
    FOREGROUND_NOTIFICATION_ID,
    DEFAULT_FOREGROUND_NOTIFICATION_UPDATE_INTERVAL,
    CHANNEL_ID,
    R.string.download_channel_name,
    0
) {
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

    fun getDownloadCache(context: Context): Cache {
        return downloadCache ?: synchronized(this) {
            downloadCache ?: run {
                val downloadDir = File(context.getExternalFilesDir(null) ?: context.filesDir, "cinema_offline_media")
                val dbProvider = StandaloneDatabaseProvider(context)
                SimpleCache(downloadDir, NoOpCacheEvictor(), dbProvider).also {
                    downloadCache = it
                }
            }
        }
    }

    fun getCacheDataSourceFactory(context: Context): CacheDataSource.Factory {
        val upstream = DefaultHttpDataSource.Factory()
            .setAllowCrossProtocolRedirects(true)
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
                    .setAllowCrossProtocolRedirects(true)
                val manager = DownloadManager(
                    context,
                    dbProvider,
                    getDownloadCache(context),
                    upstream,
                    Executors.newFixedThreadPool(3)
                )
                manager.maxParallelDownloads = 2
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
            .setData(title.toByteArray(Charsets.UTF_8))
            .build()
    }
}
