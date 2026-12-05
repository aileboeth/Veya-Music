package com.aileboeth.veyamusic

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.os.SystemClock
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.HeartRating
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import okhttp3.Call
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale

/**
 * 唯一的 ExoPlayer。页面（NativeAudio）通过 Bridge.player(op, json) 控制它，状态用 "player" 事件告诉页面。
 * 支持原生预加载多首（最多 3 首）放进播放列表，放完自动接上（事件 advanced），并内置过渡期唤醒锁和
 * 缺歌主动催促机制，避免切后台 / 熄屏后 WebView 被节流导致断播。
 * 同时向系统 MediaSession 推送完整的封面、收藏状态、整首 LRC 和播放列表快照（适配 vivo 原子随身听 / 车机）。
 */
@OptIn(UnstableApi::class)
object PlayerHub {
    data class Line(val t: Double, val d: Double, val text: String, val trans: String, val words: List<Triple<Double, Double, String>>?)
    data class BrowseTrack(val mediaId: String, val songId: String, val title: String, val artist: String, val album: String, val artwork: String)

    // vivo 原子随身听 & 车机协议字段（注意：meida / meidia 为 vivo 原生拼写，必须原样保留）
    const val VIVO_KEY_SUPPORT_EVENT = "vivomusicmix.media.metadata.support_event"
    const val VIVO_KEY_EXTRA_ACTION = "vivomusicmix.meida.extra.key.action"
    const val VIVO_EVENT_LRC_CHANGE = "vivomusicmix.extra.lrc_change"
    const val VIVO_KEY_MEDIA_ID = "vivomusicmix.extra.key.meidia_id"
    const val VIVO_KEY_LYRIC = "vivomusicmix.extra.key.lyric"
    const val VIVO_KEY_LOOP_MODE = "vivomusicmix.media.metadata.LOOP_MODE"
    const val UCAR_KEY_LYRICS_WHOLE = "ucar.media.metadata.LYRICS_WHOLE"
    const val UCAR_KEY_LYRICS_STATUS = "ucar.media.metadata.LYRICS_STATUS"
    const val VIVO_SUPPORT_MASK = 4095L

    private var exo: ExoPlayer? = null
    val player: ExoPlayer get() = exo ?: create()

    private var loadId = 0L
    private var meta = JSONObject()
    private var nextMeta = JSONObject()
    private val pendingMeta = LinkedHashMap<Long, JSONObject>()
    var lines: List<Line> = emptyList()
        private set
    var lineIndex = -1
        private set
    private var wholeLrc = ""
    /** 锁屏 / 通知栏 / 车载蓝牙显示歌词（把当前这句放在「歌手」一栏） */
    private var lockLyric = false
    /** 播放模式：order / loop / shuffle / single（与页面 settings.playMode 同步） */
    @Volatile var playMode: String = "order"
        private set
    /** 当前曲目是否允许在通知栏显示「不喜欢」按钮（随心听非舒适模式 / 每日推荐 / 推荐流歌曲） */
    @Volatile var canDislike: Boolean = false
        private set
    private var sleepAt = 0L
    private var sleepAfterSong = false
    private var pauseAtEnd = false
    var visible = true

    // 后台预加载看门狗、过渡期保活与唤醒锁（切歌 / 换源 / 重试期间禁止掉出前台服务，防止 Android 15/16 AudioHardening 拦截重新申请音频焦点）
    private var trackStartedAt = 0L
    private var lastNeedNextAt = 0L
    @Volatile private var transitioning = false
    private var transitionWake: PowerManager.WakeLock? = null
    private var transitionWifi: WifiManager.WifiLock? = null
    private val releaseTransitionTask = Runnable { releaseTransitionLock("timeout") }
    private val endTransitionTask = Runnable { endTransition("timeout", releaseLock = true) }

    // 浏览树列表快照（供 vivo 原子随身听 / 车机列表订阅使用）
    @Volatile private var queueTracks: List<BrowseTrack> = emptyList()
    @Volatile private var favoriteTracks: List<BrowseTrack> = emptyList()
    @Volatile private var localTracks: List<BrowseTrack> = emptyList()

    private val ticker = object : Runnable {
        override fun run() {
            val p = exo ?: return
            if (sleepAt > 0L && System.currentTimeMillis() >= sleepAt) onSleepExpired()
            emit("pos")
            updateLine()
            checkNeedNext(p)
            if (wholeLrc.isNotEmpty()) {
                PlaybackService.instance?.pushVivoLyricExtras(currentSongId(), wholeLrc, force = false)
            }
            val fast = visible || LyricOverlay.isShown() || lockLyric
            if (p.isPlaying) VeyaApp.main.postDelayed(this, if (fast) 250 else 1000)
        }
    }

    private fun create(): ExoPlayer {
        val ctx = VeyaApp.instance
        // 每个请求都按当前的代理设置建客户端（改了代理马上生效）
        val factory = Call.Factory { req -> Net.playerClient().newCall(req) }
        val http = OkHttpDataSource.Factory(factory)
            .setUserAgent("Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36")
        val p = ExoPlayer.Builder(ctx)
            .setMediaSourceFactory(DefaultMediaSourceFactory(DefaultDataSource.Factory(ctx, http)))
            .setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build(), true)
            .setHandleAudioBecomingNoisy(true)
            .setWakeMode(C.WAKE_MODE_NETWORK)
            .build()
        p.addListener(listener)
        exo = p
        return p
    }

    fun refreshNetwork() {}

    /** 切歌 / 预加载过渡期短暂持锁，避免 STATE_ENDED 或后台切歌瞬间 CPU/Wi-Fi 休眠导致 JS 拉不到下一首 */
    fun acquireTransitionLock(timeoutMs: Long = 35_000L, reason: String = "transition") {
        val run = {
            try {
                val ctx = VeyaApp.instance
                if (transitionWake == null) {
                    val pm = ctx.getSystemService(Context.POWER_SERVICE) as? PowerManager
                    transitionWake = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "veya:transition")?.apply {
                        setReferenceCounted(false)
                    }
                }
                transitionWake?.acquire(timeoutMs)
            } catch (_: Exception) {}
            try {
                val ctx = VeyaApp.instance
                if (transitionWifi == null) {
                    val wm = ctx.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
                    val mode = if (Build.VERSION.SDK_INT >= 29) WifiManager.WIFI_MODE_FULL_LOW_LATENCY else @Suppress("DEPRECATION") WifiManager.WIFI_MODE_FULL_HIGH_PERF
                    transitionWifi = wm?.createWifiLock(mode, "veya:transitionWifi")?.apply {
                        setReferenceCounted(false)
                    }
                }
                if (transitionWifi?.isHeld == false) transitionWifi?.acquire()
            } catch (_: Exception) {}
            VeyaApp.main.removeCallbacks(releaseTransitionTask)
            VeyaApp.main.postDelayed(releaseTransitionTask, timeoutMs)
            WebHost.nativeLog("WakeLock", "acquire ($reason, ${timeoutMs}ms)")
        }
        if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) run() else VeyaApp.main.post(run)
    }

    fun isTransitioning(): Boolean = transitioning
    fun hasMediaItem(): Boolean = (exo?.mediaItemCount ?: 0) > 0
    fun mediaItemCount(): Int = exo?.mediaItemCount ?: 0

    fun beginTransition(timeoutMs: Long = 90_000L, reason: String = "switch") {
        val run = {
            transitioning = true
            VeyaApp.main.removeCallbacks(endTransitionTask)
            VeyaApp.main.postDelayed(endTransitionTask, timeoutMs)
            acquireTransitionLock(timeoutMs, reason)
            WebHost.keepAliveForPlayback()
            WebHost.nativeLog("PlayerHub", "beginTransition ($reason, ${timeoutMs}ms)")
        }
        if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) run() else VeyaApp.main.post(run)
    }

    fun endTransition(reason: String = "done", releaseLock: Boolean = true) {
        val run = {
            VeyaApp.main.removeCallbacks(endTransitionTask)
            val was = transitioning
            transitioning = false
            if (was) WebHost.nativeLog("PlayerHub", "endTransition ($reason)")
            if (releaseLock) releaseTransitionLock(reason)
        }
        if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) run() else VeyaApp.main.post(run)
    }

    fun releaseTransitionLock(reason: String = "done") {
        val run = {
            VeyaApp.main.removeCallbacks(releaseTransitionTask)
            val held = transitionWake?.isHeld == true || transitionWifi?.isHeld == true
            try { if (transitionWake?.isHeld == true) transitionWake?.release() } catch (_: Exception) {}
            try { if (transitionWifi?.isHeld == true) transitionWifi?.release() } catch (_: Exception) {}
            if (held) WebHost.nativeLog("WakeLock", "release ($reason)")
        }
        if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) run() else VeyaApp.main.post(run)
    }

    private fun checkNeedNext(p: ExoPlayer) {
        if (!p.isPlaying || pauseAtEnd || playMode == "single") return
        val ahead = (p.mediaItemCount - 1 - p.currentMediaItemIndex).coerceAtLeast(0)
        if (ahead >= 2) return
        val now = SystemClock.elapsedRealtime()
        val sinceStart = now - trackStartedAt
        val dur = p.duration
        val remaining = if (dur != C.TIME_UNSET && dur > 0) dur - p.currentPosition else Long.MAX_VALUE
        if (ahead == 0) {
            val urgent = remaining in 1..25_000L && now - lastNeedNextAt >= 8_000L
            val regular = sinceStart >= 5_000L && now - lastNeedNextAt >= 20_000L
            if (!urgent && !regular) return
            lastNeedNextAt = now
            acquireTransitionLock(25_000L, if (urgent) "needNext_urgent" else "needNext_empty")
            WebHost.keepAliveForPlayback()
            WebHost.nativeLog("PlayerHub", "needNext ahead=0 rem=${if (remaining == Long.MAX_VALUE) -1 else remaining / 1000}s urgent=$urgent")
            emit("needNext") {
                put("ahead", 0)
                put("urgent", urgent)
            }
        } else if (ahead == 1 && sinceStart >= 15_000L && now - lastNeedNextAt >= 45_000L) {
            lastNeedNextAt = now
            WebHost.keepAliveForPlayback()
            emit("needNext") {
                put("ahead", 1)
                put("urgent", false)
            }
        }
    }

    private fun emit(type: String, extra: (JSONObject.() -> Unit)? = null) {
        val p = exo ?: return
        val o = JSONObject().put("type", type).put("loadId", loadId).put("pos", p.currentPosition / 1000.0)
        val d = p.duration
        if (d != C.TIME_UNSET && d > 0) o.put("dur", d / 1000.0)
        extra?.invoke(o)
        WebHost.emit("player", o)
    }

    private val listener = object : Player.Listener {
        override fun onIsPlayingChanged(isPlaying: Boolean) {
            WebHost.nativeLog("PlayerHub", "isPlaying=$isPlaying state=${exo?.playbackState} trans=$transitioning")
            if (isPlaying) {
                if (transitioning) endTransition("playing", releaseLock = true)
                emit("playing") { put("value", true) }
            }
            VeyaApp.main.removeCallbacks(ticker)
            if (isPlaying) VeyaApp.main.post(ticker)
            LyricOverlay.onPlaying(isPlaying)
        }

        override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
            val p = exo ?: return
            WebHost.nativeLog("PlayerHub", "playWhenReady=$playWhenReady reason=$reason state=${p.playbackState} trans=$transitioning")
            if (!playWhenReady) {
                // 真实暂停意图（含缓冲期间通知栏/耳机按暂停，此时 onIsPlayingChanged 不会触发）
                // 切歌 / 换源过渡期由 prepareSwitch 主动暂停旧音频，不能释放唤醒锁
                if (!transitioning) {
                    releaseTransitionLock("paused")
                    WebHost.releasePlaybackKeepAlive()
                }
                emit("playing") { put("value", false) }
            } else if (p.playbackState == Player.STATE_BUFFERING) {
                emit("buffering") { put("value", true); put("playWhenReady", true) }
            }
        }

        override fun onPlaybackSuppressionReasonChanged(playbackSuppressionReason: Int) {
            if (playbackSuppressionReason != Player.PLAYBACK_SUPPRESSION_REASON_NONE) {
                WebHost.nativeLog("PlayerHub", "suppression=$playbackSuppressionReason playWhenReady=${exo?.playWhenReady}")
            }
        }

        override fun onPlaybackStateChanged(state: Int) {
            val p = exo ?: return
            when (state) {
                Player.STATE_BUFFERING -> emit("buffering") { put("value", true); put("playWhenReady", p.playWhenReady) }
                Player.STATE_READY -> {
                    emit("buffering") { put("value", false) }
                    emit("ready")
                }
                Player.STATE_ENDED -> {
                    if (pauseAtEnd) {
                        finishSleep()
                        return
                    }
                    WebHost.nativeLog("PlayerHub", "STATE_ENDED loadId=$loadId song=${meta.optString("title")} count=${p.mediaItemCount}")
                    beginTransition(60_000L, "ended")
                    emit("ended")
                }
            }
        }

        override fun onPlayerError(error: PlaybackException) {
            val msg = when (error.errorCode) {
                PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS -> "链接打不开（服务器拒绝）"
                PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED, PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT -> "网络连接失败"
                PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED, PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED, PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED -> "音频格式不支持"
                else -> error.errorCodeName
            }
            WebHost.nativeLog("PlayerHub", "onPlayerError code=${error.errorCodeName} msg=$msg loadId=$loadId")
            beginTransition(60_000L, "error")
            emit("error") { put("message", msg) }
        }

        override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
            if (reason != Player.MEDIA_ITEM_TRANSITION_REASON_AUTO || mediaItem == null) return
            if (pauseAtEnd) {
                finishSleep()
                return
            }
            // 预加载的下一首开始了
            val id = mediaItem.localConfiguration?.tag as? Long ?: return
            loadId = id
            meta = pendingMeta.remove(id) ?: nextMeta
            if (meta.has("canDislike")) canDislike = meta.optBoolean("canDislike", false)
            nextMeta = pendingMeta.values.firstOrNull() ?: JSONObject()
            lines = emptyList()
            wholeLrc = ""
            lineIndex = -1
            trackStartedAt = SystemClock.elapsedRealtime()
            lastNeedNextAt = 0L
            LyricOverlay.setLine(null, null)
            LyricOverlay.setTitle(trackTitle(meta))
            loadArtwork(meta)
            val pNow = exo
            val ahead = if (pNow != null) (pNow.mediaItemCount - 1 - pNow.currentMediaItemIndex).coerceAtLeast(0) else 0
            acquireTransitionLock(35_000L, "advanced")
            WebHost.keepAliveForPlayback()
            WebHost.nativeLog("PlayerHub", "advanced loadId=$id songId=${meta.optString("songId")} title=${meta.optString("title")} ahead=$ahead")
            emit("advanced") {
                put("url", mediaItem.localConfiguration?.uri?.toString())
                put("songId", meta.optString("songId"))
                put("ahead", ahead)
            }
            VeyaApp.main.post {
                val p = exo ?: return@post
                if (p.currentMediaItemIndex > 0) p.removeMediaItems(0, p.currentMediaItemIndex)
                updateCurrentMeta()
                PlaybackService.instance?.refreshNotification()
                PlaybackService.instance?.onTrackChanged(currentSongId())
            }
        }
    }

    fun currentSongId(): String = meta.optString("songId").ifBlank { if (loadId > 0L) "veya-$loadId" else "" }

    fun loopModeInt(): Int = when (playMode) {
        "loop" -> 1
        "single" -> 2
        "shuffle" -> 3
        else -> 0
    }

    fun setPlayModeFromSystem(mode: String) {
        if (mode == playMode) return
        playMode = mode
        updateCurrentMeta()
        PlaybackService.instance?.notifyModeChanged()
    }

    private fun normalizeArtUrl(raw: String?): String? {
        val u = raw?.trim() ?: return null
        return if (u.startsWith("http://") || u.startsWith("https://")) u else null
    }

    private fun metadata(m: JSONObject, lyric: String? = null, includeWholeLrc: Boolean = false): MediaMetadata {
        val title = m.optString("title")
        val artist = m.optString("artist")
        val second = if (!lyric.isNullOrBlank()) lyric else artist
        val liked = m.optBoolean("liked")
        val trackId = m.optString("songId").ifBlank { if (loadId > 0L) "veya-$loadId" else "veya-0" }

        val extras = Bundle().apply {
            // 无条件发布完整能力位（播控 + 歌词 + 进度 + 收藏 + 循环模式 + 当前/喜欢/本地三个列表）
            putLong(VIVO_KEY_SUPPORT_EVENT, VIVO_SUPPORT_MASK)
            putString(VIVO_KEY_MEDIA_ID, trackId)
            putInt(VIVO_KEY_LOOP_MODE, loopModeInt())
            if (includeWholeLrc && wholeLrc.isNotEmpty()) {
                putString(UCAR_KEY_LYRICS_WHOLE, wholeLrc)
                putLong(UCAR_KEY_LYRICS_STATUS, 0L)
                putString(VIVO_KEY_LYRIC, wholeLrc)
            }
        }

        val b = MediaMetadata.Builder()
            .setTitle(title)
            .setArtist(second)
            .setAlbumTitle(m.optString("album"))
            .setAlbumArtist(artist)
            // 系统卡片读的是「显示标题 / 显示副标题」这一组：只填标题时，副标题（歌手）会变成空的
            .setDisplayTitle(title)
            .setSubtitle(second)
            .setMediaType(MediaMetadata.MEDIA_TYPE_MUSIC)
            // 同时设置 overallRating（映射到 framework RATING，vivo 原子随身听读它）与 userRating
            .setOverallRating(HeartRating(liked))
            .setUserRating(HeartRating(liked))
            .setExtras(extras)
        val art = normalizeArtUrl(m.optString("artwork"))
        if (art != null) {
            // 始终保留 artworkUri（供原子随身听 / 车机读取 DISPLAY_ICON_URI / ART_URI），
            // 同时在封面下载完后附加 artworkData（走应用代理，通知栏和锁屏不丢封面）
            b.setArtworkUri(Uri.parse(art))
            val data = Artwork.get(art)
            if (data != null) b.setArtworkData(data, MediaMetadata.PICTURE_TYPE_FRONT_COVER)
        }
        return b.build()
    }

    /** 封面缓存：最近几首的封面（缩到 512 像素以内的 JPEG） */
    private object Artwork {
        private val cache = object : LinkedHashMap<String, ByteArray>(12, 0.75f, true) {
            override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, ByteArray>?) = size > 10
        }
        private val loading = HashSet<String>()

        @Synchronized fun get(url: String): ByteArray? = cache[url]

        /** 后台下载，好了在主线程回调（已经有了就不回调） */
        fun load(url: String, done: () -> Unit) {
            synchronized(this) {
                if (cache.containsKey(url) || !loading.add(url)) return
            }
            VeyaApp.io.execute {
                val bytes = try {
                    val req = okhttp3.Request.Builder().url(url)
                        .header("User-Agent", "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36")
                        .build()
                    Net.client("music", true, 20_000).newCall(req).execute().use { r -> if (r.isSuccessful) r.body?.bytes() else null }
                        ?.let { shrink(it) }
                } catch (_: Exception) { null }
                synchronized(this) {
                    loading.remove(url)
                    if (bytes != null) cache[url] = bytes
                }
                if (bytes != null) VeyaApp.main.post(done)
            }
        }

        private fun shrink(raw: ByteArray): ByteArray? {
            val bounds = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
            android.graphics.BitmapFactory.decodeByteArray(raw, 0, raw.size, bounds)
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
            var sample = 1
            while (bounds.outWidth / (sample * 2) >= 512 && bounds.outHeight / (sample * 2) >= 512) sample *= 2
            val bmp = android.graphics.BitmapFactory.decodeByteArray(raw, 0, raw.size,
                android.graphics.BitmapFactory.Options().apply { inSampleSize = sample }) ?: return null
            val max = maxOf(bmp.width, bmp.height)
            val scaled = if (max > 512) {
                val k = 512f / max
                android.graphics.Bitmap.createScaledBitmap(bmp, (bmp.width * k).toInt().coerceAtLeast(1), (bmp.height * k).toInt().coerceAtLeast(1), true)
            } else bmp
            val out = java.io.ByteArrayOutputStream()
            scaled.compress(android.graphics.Bitmap.CompressFormat.JPEG, 90, out)
            return out.toByteArray()
        }
    }

    /** 当前歌曲 / 预加载的后续歌曲封面：下载好后更新通知和锁屏 */
    private fun loadArtwork(m: JSONObject) {
        val art = normalizeArtUrl(m.optString("artwork")) ?: return
        Artwork.load(art) {
            if (normalizeArtUrl(meta.optString("artwork")) == art) {
                updateCurrentMeta()
                PlaybackService.instance?.refreshNotification()
            }
            val p = exo ?: return@load
            val cur = p.currentMediaItemIndex
            for (i in (cur + 1) until p.mediaItemCount) {
                val it = p.getMediaItemAt(i)
                val id = it.localConfiguration?.tag as? Long ?: continue
                val pm = pendingMeta[id] ?: continue
                if (normalizeArtUrl(pm.optString("artwork")) == art) {
                    try {
                        p.replaceMediaItem(i, it.buildUpon().setMediaMetadata(metadata(pm)).build())
                    } catch (_: Exception) {}
                }
            }
        }
    }

    private fun item(url: String, id: Long, m: JSONObject, includeWholeLrc: Boolean = false) = MediaItem.Builder()
        .setUri(url)
        .setMediaId(m.optString("songId").ifBlank { "veya-$id" })
        .setTag(id)
        .setMediaMetadata(metadata(m, includeWholeLrc = includeWholeLrc))
        .build()

    private fun updateCurrentMeta() {
        val p = exo ?: return
        val cur = p.currentMediaItem ?: return
        val lyric = if (lockLyric) lines.getOrNull(lineIndex)?.text else null
        try {
            p.replaceMediaItem(p.currentMediaItemIndex, cur.buildUpon().setMediaMetadata(metadata(meta, lyric, includeWholeLrc = true)).build())
        } catch (_: Exception) {}
    }

    private fun buildWholeLrc(src: List<Line>): String {
        if (src.isEmpty()) return ""
        val sb = StringBuilder(src.size * 32)
        val sorted = src.sortedBy { it.t }
        for (l in sorted) {
            val text = l.text.trim()
            if (text.isEmpty()) continue
            val ms = (l.t.coerceAtLeast(0.0) * 1000.0).toLong()
            val min = ms / 60_000
            val sec = (ms % 60_000) / 1000
            val cs = (ms % 1000) / 10
            sb.append(String.format(Locale.US, "[%02d:%02d.%02d]%s\n", min, sec, cs, text))
            if (sb.length >= 110_000) break
        }
        return sb.toString().trimEnd()
    }

    /** 通知要显示的内容（PlaybackService 用） */
    data class NotifyInfo(
        val title: String, val artist: String, val album: String, val lyric: String?,
        val liked: Boolean, val lyricOn: Boolean, val canDislike: Boolean, val artUrl: String?, val artBytes: ByteArray?,
    )

    fun notifyInfo(): NotifyInfo {
        val art = normalizeArtUrl(meta.optString("artwork"))
        return NotifyInfo(
            title = meta.optString("title"),
            artist = meta.optString("artist"),
            album = meta.optString("album"),
            lyric = if (lockLyric) lines.getOrNull(lineIndex)?.text else null,
            liked = meta.optBoolean("liked"),
            lyricOn = meta.optBoolean("lyricOn"),
            canDislike = canDislike,
            artUrl = art,
            artBytes = art?.let { Artwork.get(it) },
        )
    }

    fun trackTitle(m: JSONObject = meta): String {
        val t = m.optString("title")
        val a = m.optString("artist")
        return when {
            t.isNotBlank() && a.isNotBlank() -> "$t - $a"
            t.isNotBlank() -> t
            else -> ""
        }
    }

    fun positionSec(): Double = (exo?.currentPosition ?: 0L) / 1000.0
    fun isPlaying() = exo?.isPlaying == true
    fun isPlayingOrActive(): Boolean {
        if (transitioning) return true
        val p = exo ?: return false
        return p.isPlaying || (p.playWhenReady && p.playbackState == Player.STATE_BUFFERING)
    }

    fun queueBrowseItems(): List<BrowseTrack> = queueTracks
    fun favoriteBrowseItems(): List<BrowseTrack> = favoriteTracks
    fun localBrowseItems(): List<BrowseTrack> = localTracks

    fun diagSummary(): String {
        val p = exo ?: return "exo=null trans=$transitioning"
        val ahead = (p.mediaItemCount - 1 - p.currentMediaItemIndex).coerceAtLeast(0)
        return "state=${p.playbackState} playWhenReady=${p.playWhenReady} isPlaying=${p.isPlaying} trans=$transitioning items=${p.mediaItemCount} idx=${p.currentMediaItemIndex} ahead=$ahead loadId=$loadId mode=$playMode canDislike=$canDislike lrcLen=${wholeLrc.length} song=${meta.optString("title")}"
    }

    private fun clearLines(updateMeta: Boolean = true) {
        lines = emptyList()
        wholeLrc = ""
        lineIndex = -1
        LyricOverlay.setLine(null, null)
        if (updateMeta) updateCurrentMeta()
    }

    private fun updateLine() {
        if (lines.isEmpty()) return
        val t = positionSec() + 0.2
        var lo = 0
        var hi = lines.size - 1
        var idx = -1
        while (lo <= hi) {
            val mid = (lo + hi) ushr 1
            if (lines[mid].t <= t) { idx = mid; lo = mid + 1 } else hi = mid - 1
        }
        if (idx == lineIndex) return
        lineIndex = idx
        LyricOverlay.setLine(lines.getOrNull(idx), lines.getOrNull(idx + 1))
        if (lockLyric) updateCurrentMeta()
    }

    private fun applyNextQueue(p: ExoPlayer, items: List<Triple<String, Long, JSONObject>>) {
        val cur = p.currentMediaItemIndex
        if (p.mediaItemCount == 0 || pauseAtEnd || items.isEmpty()) {
            if (p.mediaItemCount > cur + 1) p.removeMediaItems(cur + 1, p.mediaItemCount)
            pendingMeta.clear()
            nextMeta = JSONObject()
            return
        }
        val capped = items.take(3)
        // 复用已经在 ExoPlayer 里且 loadId + url 相同的预加载前缀，不打断正在缓冲的下一首
        var keep = 0
        while (keep < capped.size && cur + 1 + keep < p.mediaItemCount) {
            val existing = p.getMediaItemAt(cur + 1 + keep)
            val exId = existing.localConfiguration?.tag as? Long
            val exUrl = existing.localConfiguration?.uri?.toString()
            if (exId == capped[keep].second && exUrl == capped[keep].first) {
                keep++
            } else {
                break
            }
        }
        if (p.mediaItemCount > cur + 1 + keep) {
            p.removeMediaItems(cur + 1 + keep, p.mediaItemCount)
        }
        pendingMeta.clear()
        for (i in capped.indices) {
            val (url, id, m) = capped[i]
            pendingMeta[id] = m
            loadArtwork(m)
            if (i >= keep) {
                p.addMediaItem(item(url, id, m))
            }
        }
        nextMeta = capped.first().third
        val ids = capped.joinToString(",") { "${it.second}:${it.third.optString("title")}" }
        WebHost.nativeLog("PlayerHub", "nextQueue keep=$keep total=${capped.size} [$ids]")
        if (!transitioning && p.isPlaying && capped.size >= 2) releaseTransitionLock("nextQueue_ready")
    }

    private fun parseBrowseTracks(arr: JSONArray?, prefix: String): List<BrowseTrack> {
        if (arr == null || arr.length() == 0) return emptyList()
        val limit = minOf(arr.length(), 200)
        val out = ArrayList<BrowseTrack>(limit)
        for (i in 0 until limit) {
            val o = arr.optJSONObject(i) ?: continue
            val songId = o.optString("id")
            if (songId.isEmpty()) continue
            val mediaId = if (prefix == "q") "veya:q:$i:$songId" else "veya:$prefix:$songId"
            out.add(
                BrowseTrack(
                    mediaId = mediaId,
                    songId = songId,
                    title = o.optString("title"),
                    artist = o.optString("artist"),
                    album = o.optString("album"),
                    artwork = normalizeArtUrl(o.optString("artwork")) ?: "",
                ),
            )
        }
        return out
    }

    fun command(op: String, json: String?) {
        if (op == "sync") {
            val p = exo ?: return
            if (p.mediaItemCount > 0 && loadId > 0L) {
                val ahead = (p.mediaItemCount - 1 - p.currentMediaItemIndex).coerceAtLeast(0)
                emit("sync") {
                    put("playing", p.playWhenReady && p.playbackState != Player.STATE_ENDED && p.playbackState != Player.STATE_IDLE)
                    put("buffering", p.playbackState == Player.STATE_BUFFERING)
                    put("url", p.currentMediaItem?.localConfiguration?.uri?.toString() ?: "")
                    put("songId", meta.optString("songId"))
                    put("ahead", ahead)
                }
            }
            return
        }
        val trimmed = json?.trim()
        val a = trimmed?.takeIf { it.startsWith("{") }?.let { runCatching { JSONObject(it) }.getOrNull() }
        val p = player
        when (op) {
            "prepareSwitch" -> {
                // 切歌 / 换源 / 重试期间保留当前媒体条目与前台服务、唤醒锁，绝不调用 clearMediaItems()，
                // 避免 Media3 触发 removeNotification()->stopForeground(true) 后被 Android 15/16 AudioHardening 拦截焦点
                beginTransition(90_000L, "prepareSwitch")
                pendingMeta.clear()
                nextMeta = JSONObject()
                val cur = p.currentMediaItemIndex
                if (p.mediaItemCount > cur + 1) p.removeMediaItems(cur + 1, p.mediaItemCount)
                if (p.playWhenReady) p.pause()
            }
            "load" -> {
                a ?: return
                p.playWhenReady = false
                loadId = a.optLong("loadId")
                lineIndex = -1
                pendingMeta.clear()
                nextMeta = JSONObject()
                trackStartedAt = SystemClock.elapsedRealtime()
                lastNeedNextAt = 0L
                if (transitioning) acquireTransitionLock(45_000L, "load")
                WebHost.nativeLog("PlayerHub", "load loadId=$loadId song=${meta.optString("title")} trans=$transitioning")
                p.setMediaItem(item(a.getString("url"), loadId, meta, includeWholeLrc = true))
                p.prepare()
                PlaybackService.instance?.onTrackChanged(currentSongId())
            }
            "play" -> {
                checkSleep()
                if (p.mediaItemCount == 0) return
                PlaybackService.ensure()
                if (p.playbackState == Player.STATE_IDLE) p.prepare()
                if (p.playbackState == Player.STATE_ENDED) p.seekTo(0)
                WebHost.nativeLog("PlayerHub", "play loadId=$loadId state=${p.playbackState} items=${p.mediaItemCount} trans=$transitioning")
                p.play()
            }
            "pause" -> {
                endTransition("pause_cmd", releaseLock = true)
                p.pause()
                WebHost.releasePlaybackKeepAlive()
            }
            "seek" -> {
                p.seekTo(((a?.optDouble("pos") ?: 0.0) * 1000).toLong())
                lineIndex = -1
                updateLine()
            }
            "volume" -> p.volume = (a?.optDouble("value", 1.0) ?: 1.0).toFloat()
            "stop" -> {
                endTransition("stop_cmd", releaseLock = true)
                pauseAtEnd = false
                canDislike = false
                pendingMeta.clear()
                nextMeta = JSONObject()
                p.stop()
                p.clearMediaItems()
                clearLines(updateMeta = false)
                PlaybackService.instance?.refreshNotification()
                WebHost.releasePlaybackKeepAlive()
            }
            "next" -> {
                if (a != null && a.has("url")) {
                    val m = a.optJSONObject("meta") ?: JSONObject()
                    applyNextQueue(p, listOf(Triple(a.getString("url"), a.optLong("loadId"), m)))
                } else {
                    applyNextQueue(p, emptyList())
                }
            }
            "nextQueue" -> {
                val arr = a?.optJSONArray("items")
                    ?: trimmed?.takeIf { it.startsWith("[") }?.let { runCatching { JSONArray(it) }.getOrNull() }
                val list = ArrayList<Triple<String, Long, JSONObject>>()
                if (arr != null) {
                    for (i in 0 until arr.length()) {
                        val o = arr.optJSONObject(i) ?: continue
                        val url = o.optString("url")
                        val id = o.optLong("loadId")
                        if (url.isNotEmpty() && id > 0L) {
                            list.add(Triple(url, id, o.optJSONObject("meta") ?: JSONObject()))
                        }
                    }
                }
                applyNextQueue(p, list)
            }
            "meta" -> {
                val prevMode = playMode
                meta = a ?: JSONObject()
                canDislike = meta.optBoolean("canDislike", false)
                val mMode = meta.optString("playMode")
                if (mMode.isNotEmpty()) playMode = mMode
                updateCurrentMeta()
                loadArtwork(meta)
                // 「喜欢」/「可不喜欢」/ 桌面歌词状态变了时歌曲信息不变，播放器不会重画通知
                PlaybackService.instance?.refreshNotification()
                if (playMode != prevMode) PlaybackService.instance?.notifyModeChanged()
                LyricOverlay.setTitle(trackTitle(meta))
            }
            "mode" -> {
                val m = a?.optString("mode") ?: return
                if (m.isNotEmpty() && m != playMode) {
                    playMode = m
                    updateCurrentMeta()
                    PlaybackService.instance?.notifyModeChanged()
                }
            }
            "lines" -> {
                val arr = a?.optJSONArray("lines")
                    ?: trimmed?.takeIf { it.startsWith("[") }?.let { runCatching { JSONArray(it) }.getOrNull() }
                lines = if (arr == null || arr.length() == 0) emptyList() else (0 until arr.length()).map { i ->
                    val l = arr.getJSONObject(i)
                    val w = l.optJSONArray("w")
                    Line(l.optDouble("t"), l.optDouble("d", 3.0), l.optString("x"), l.optString("r"),
                        w?.let { (0 until it.length()).map { j -> it.getJSONArray(j).let { x -> Triple(x.optDouble(0), x.optDouble(1), x.optString(2)) } } })
                }
                wholeLrc = buildWholeLrc(lines)
                lineIndex = -1
                if (lines.isEmpty()) {
                    clearLines()
                } else {
                    updateLine()
                    updateCurrentMeta()
                    if (wholeLrc.isNotEmpty()) {
                        PlaybackService.instance?.pushVivoLyricExtras(currentSongId(), wholeLrc, force = true)
                    }
                }
            }
            "lists" -> {
                a ?: return
                val updated = ArrayList<String>(3)
                if (a.has("queue")) {
                    queueTracks = parseBrowseTracks(a.optJSONArray("queue"), "q")
                    updated.add(PlaybackService.VIVO_LIST_CURRENT)
                }
                if (a.has("favorites")) {
                    favoriteTracks = parseBrowseTracks(a.optJSONArray("favorites"), "fav")
                    updated.add(PlaybackService.VIVO_LIST_FAVORITE)
                }
                if (a.has("local")) {
                    localTracks = parseBrowseTracks(a.optJSONArray("local"), "dl")
                    updated.add(PlaybackService.VIVO_LIST_LOCAL)
                }
                if (updated.isNotEmpty()) {
                    PlaybackService.instance?.notifyVivoListsChanged(updated)
                }
            }
            "lockLyric" -> {
                lockLyric = a?.optBoolean("on") == true
                updateCurrentMeta()
            }
        }
    }

    // ---------------- 定时关闭 ----------------
    private val sleepTask: Runnable = Runnable {
        if (sleepAt <= 0L) return@Runnable
        val remaining = sleepAt - System.currentTimeMillis()
        if (remaining > 500L) {
            VeyaApp.main.postDelayed(sleepTask, remaining)
            return@Runnable
        }
        onSleepExpired()
    }

    private fun onSleepExpired() {
        sleepAt = 0L
        VeyaApp.main.removeCallbacks(sleepTask)
        val p = exo
        if (sleepAfterSong && p != null && (p.isPlaying || (p.playWhenReady && p.playbackState == Player.STATE_BUFFERING))) {
            pauseAtEnd = true
            // 立刻移除预加载的后续歌曲，避免播完当前这首时自动切入下一首
            val cur = p.currentMediaItemIndex
            if (p.mediaItemCount > cur + 1) p.removeMediaItems(cur + 1, p.mediaItemCount)
            pendingMeta.clear()
            nextMeta = JSONObject()
            WebHost.emit("sleep", JSONObject().put("type", "sleepWaiting").put("waiting", true))
        } else {
            finishSleep()
        }
    }

    private fun finishSleep() {
        pauseAtEnd = false
        sleepAt = 0L
        VeyaApp.main.removeCallbacks(sleepTask)
        endTransition("sleep_done", releaseLock = true)
        exo?.pause()
        WebHost.emit("sleep", JSONObject().put("done", true))
    }

    /** 检查墙钟时间，避免息屏休眠导致 Handler.postDelayed 停走 */
    fun checkSleep() {
        val at = sleepAt
        if (at <= 0L) return
        val remaining = at - System.currentTimeMillis()
        if (remaining <= 0L) {
            onSleepExpired()
        } else {
            VeyaApp.main.removeCallbacks(sleepTask)
            VeyaApp.main.postDelayed(sleepTask, remaining)
        }
    }

    /** minutes = 0 取消；afterSong = 到时间后把这首放完再停；endAt = 沿用原到期时间戳 */
    fun sleep(a: JSONObject): JSONObject {
        VeyaApp.main.removeCallbacks(sleepTask)
        pauseAtEnd = false
        val now = System.currentTimeMillis()
        val minutes = a.optDouble("minutes", 0.0)
        val explicitEnd = a.optLong("endAt", 0L)
        sleepAfterSong = a.optBoolean("afterSong")
        sleepAt = when {
            explicitEnd > 0L -> explicitEnd
            minutes > 0 -> now + (minutes * 60_000).toLong()
            else -> 0L
        }
        if (sleepAt > 0L) VeyaApp.main.postDelayed(sleepTask, (sleepAt - now).coerceAtLeast(0L))
        return JSONObject().put("until", sleepAt).put("afterSong", sleepAfterSong)
    }

    fun openApp() {
        VeyaApp.instance.startActivity(Intent(VeyaApp.instance, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }
}
