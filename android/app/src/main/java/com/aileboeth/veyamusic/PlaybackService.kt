package com.aileboeth.veyamusic

import android.app.PendingIntent
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.IBinder
import android.os.SystemClock
import androidx.annotation.OptIn
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.HeartRating
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Player
import androidx.media3.common.Rating
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.CommandButton
import androidx.media3.session.DefaultMediaNotificationProvider
import androidx.media3.session.LibraryResult
import androidx.media3.session.MediaLibraryService
import androidx.media3.session.MediaSession
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionError
import androidx.media3.session.SessionResult
import com.google.common.collect.ImmutableList
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import org.json.JSONObject
import java.util.concurrent.CopyOnWriteArraySet

/**
 * 后台播放服务（MediaLibraryService）：
 * - 标准媒体通知、锁屏控制、耳机 / 蓝牙按键；
 * - 暴露 MediaBrowserService 与 vivo 原子随身听合作入口（com.vivo.musicwidgetmix.support.service），
 *   提供整首 LRC 推送、收藏同步、播放模式双向同步与播放列表浏览树（当前队列 / 我喜欢 / 本地下载）。
 */
@OptIn(UnstableApi::class)
class PlaybackService : MediaLibraryService() {
    private var session: MediaLibrarySession? = null
    private var jsPlayer: JsPlayer? = null
    private var lastLrcSentAt = 0L
    private var lastLrcTrackId = ""
    @Volatile private var inForeground = false

    override fun onCreate() {
        super.onCreate()
        instance = this
        WebHost.nativeLog("Service", "onCreate")
        val open = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val info = PlayerHub.notifyInfo()
        likedShown = info.liked
        canDislikeShown = info.canDislike
        val wrapped = JsPlayer(PlayerHub.player)
        jsPlayer = wrapped
        session = MediaLibrarySession.Builder(this, wrapped, callback)
            .setSessionActivity(open)
            .setMediaButtonPreferences(buttons(likedShown, canDislikeShown))
            .build()
        ensureChannel()
        // 播放出错进入 STATE_IDLE 后仍保留通知与前台服务状态，避免重试/换源瞬间掉出前台服务
        setShowNotificationForIdlePlayer(SHOW_NOTIFICATION_FOR_IDLE_PLAYER_ALWAYS)
        // 标准媒体通知：vivo / 小米 / 原生 Android 都按自己系统的样式画（封面、歌名、按钮），和其他音乐 App 一致
        setMediaNotificationProvider(
            object : DefaultMediaNotificationProvider(this, { 1001 }, CHANNEL, R.string.playback_channel) {
                // 按钮顺序：
                // - 普通曲目：爱心、上一首、播放暂停、下一首、词
                // - 推荐曲目（canDislike=true）：爱心、上一首、播放暂停、下一首、不喜欢（支持第 3 扩展槽位时再显示词）
                override fun getMediaButtons(
                    session: MediaSession,
                    playerCommands: Player.Commands,
                    mediaButtonPreferences: ImmutableList<CommandButton>,
                    showPauseButton: Boolean,
                ): ImmutableList<CommandButton> {
                    val list = super.getMediaButtons(session, playerCommands, mediaButtonPreferences, showPauseButton).toMutableList()
                    val like = list.indexOfFirst { it.sessionCommand?.customAction == ACTION_LIKE }
                    if (like > 0) list.add(0, list.removeAt(like))
                    return ImmutableList.copyOf(list)
                }
            }.apply { setSmallIcon(R.drawable.ic_notify) },
        )
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        if (!serviceStarted || action != null) {
            WebHost.nativeLog("Service", "onStartCommand action=${action ?: "none"}")
        }
        serviceStarted = true
        return super.onStartCommand(intent, flags, startId)
    }

    override fun onBind(intent: Intent?): IBinder? {
        val action = intent?.action
        WebHost.nativeLog("Service", "onBind action=$action")
        // Media3 的 MediaLibraryService.onBind 仅识别标准 MediaBrowserService action；
        // vivo 原子随身听通过 com.vivo.musicwidgetmix.support.service 绑定时，将其桥接到标准 MediaBrowserService Binder
        if (action == VIVO_SUPPORT_ACTION) {
            vivoBindCount++
            return super.onBind(Intent(intent).setAction(MEDIA_BROWSER_ACTION))
        }
        return super.onBind(intent)
    }

    /**
     * 通知卡片 / 锁屏 / 手表 / 车机自定义按钮（必须保持默认 slot，不要用 SLOT_*_SECONDARY，否则在 vivo/Android 系统卡片上消失）：
     * - canDislike == false：喜欢 + 桌面歌词（爱心、上一首、播放暂停、下一首、词）
     * - canDislike == true：喜欢 + 不喜欢 + 桌面歌词（前 2 个扩展槽位稳占喜欢与不喜欢，支持第 3 个扩展按钮的平台再展示词）
     */
    private var likedShown = false
    private var canDislikeShown = false

    private fun buttons(liked: Boolean, canDislike: Boolean): ImmutableList<CommandButton> {
        val like = CommandButton.Builder(if (liked) CommandButton.ICON_HEART_FILLED else CommandButton.ICON_HEART_UNFILLED)
            .setDisplayName(if (liked) "取消喜欢" else "喜欢")
            .setSessionCommand(SessionCommand(ACTION_LIKE, Bundle.EMPTY))
            .build()
        val lyric = CommandButton.Builder(CommandButton.ICON_UNDEFINED)
            .setCustomIconResId(R.drawable.nf_lyric)
            .setDisplayName("桌面歌词")
            .setSessionCommand(SessionCommand(ACTION_LYRIC, Bundle.EMPTY))
            .build()
        if (!canDislike) return ImmutableList.of(like, lyric)
        val dislike = CommandButton.Builder(CommandButton.ICON_UNDEFINED)
            .setCustomIconResId(R.drawable.nf_dislike)
            .setDisplayName("不喜欢")
            .setSessionCommand(SessionCommand(ACTION_DISLIKE, Bundle.EMPTY))
            .build()
        return ImmutableList.of(like, dislike, lyric)
    }

    private fun browseFolder(id: String, title: String): MediaItem = MediaItem.Builder()
        .setMediaId(id)
        .setMediaMetadata(
            MediaMetadata.Builder()
                .setTitle(title)
                .setIsBrowsable(true)
                .setIsPlayable(false)
                .setMediaType(MediaMetadata.MEDIA_TYPE_PLAYLIST)
                .build(),
        )
        .build()

    private fun browseTrackItem(t: PlayerHub.BrowseTrack): MediaItem {
        val mb = MediaMetadata.Builder()
            .setTitle(t.title)
            .setArtist(t.artist)
            .setAlbumTitle(t.album)
            .setDisplayTitle(t.title)
            .setSubtitle(t.artist)
            .setIsBrowsable(false)
            .setIsPlayable(true)
            .setMediaType(MediaMetadata.MEDIA_TYPE_MUSIC)
        if (t.artwork.startsWith("http")) mb.setArtworkUri(Uri.parse(t.artwork))
        return MediaItem.Builder()
            .setMediaId(t.mediaId)
            .setMediaMetadata(mb.build())
            .build()
    }

    private val callback = object : MediaLibrarySession.Callback {
        override fun onConnect(session: MediaSession, controller: MediaSession.ControllerInfo): MediaSession.ConnectionResult {
            val pkg = controller.packageName
            connectedPackages.add(pkg)
            WebHost.nativeLog("Service", "onConnect pkg=$pkg")
            val commands = MediaSession.ConnectionResult.DEFAULT_SESSION_AND_LIBRARY_COMMANDS.buildUpon()
                .add(SessionCommand(ACTION_LIKE, Bundle.EMPTY))
                .add(SessionCommand(ACTION_DISLIKE, Bundle.EMPTY))
                .add(SessionCommand(ACTION_LYRIC, Bundle.EMPTY))
                .add(SessionCommand(VIVO_ACTION_FAVORITE, Bundle.EMPTY))
                .add(SessionCommand(VIVO_ACTION_PLAY_MODE, Bundle.EMPTY))
                .add(SessionCommand(SessionCommand.COMMAND_CODE_SESSION_SET_RATING))
                .build()
            return MediaSession.ConnectionResult.AcceptedResultBuilder(session)
                .setAvailableSessionCommands(commands)
                .build()
        }

        override fun onCustomCommand(
            session: MediaSession,
            controller: MediaSession.ControllerInfo,
            customCommand: SessionCommand,
            args: Bundle,
        ): ListenableFuture<SessionResult> {
            WebHost.nativeLog("Service", "customCmd=${customCommand.customAction} from=${controller.packageName}")
            when (customCommand.customAction) {
                ACTION_LIKE, VIVO_ACTION_FAVORITE -> {
                    PlayerHub.acquireTransitionLock(15_000L, "custom_cmd")
                    WebHost.keepAliveForPlayback()
                    WebHost.emit("media", JSONObject().put("action", "like"))
                }
                ACTION_DISLIKE -> {
                    // 后台/熄屏点「不喜欢」会由 JS 侧 dislikeCurrent 走 prepareSwitch 切下一首并降权：
                    // 提前进入切歌过渡保活（WakeLock + WifiLock + KeepAliveWebView + 前台服务保活），
                    // 绝不在原生层调用 ExoPlayer.stop()/clearMediaItems()
                    PlayerHub.beginTransition(60_000L, "media_dislike")
                    WebHost.emit("media", JSONObject().put("action", "dislike"))
                }
                ACTION_LYRIC -> {
                    PlayerHub.acquireTransitionLock(15_000L, "custom_cmd")
                    WebHost.keepAliveForPlayback()
                    WebHost.emit("media", JSONObject().put("action", "lyric"))
                }
                VIVO_ACTION_PLAY_MODE -> {
                    PlayerHub.acquireTransitionLock(15_000L, "custom_cmd")
                    WebHost.keepAliveForPlayback()
                    WebHost.emit("media", JSONObject().put("action", "cycleMode"))
                }
                else -> return Futures.immediateFuture(SessionResult(SessionError.ERROR_NOT_SUPPORTED))
            }
            return Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
        }

        override fun onSetRating(
            session: MediaSession,
            controller: MediaSession.ControllerInfo,
            rating: Rating,
        ): ListenableFuture<SessionResult> = handleRating(controller, rating)

        override fun onSetRating(
            session: MediaSession,
            controller: MediaSession.ControllerInfo,
            mediaId: String,
            rating: Rating,
        ): ListenableFuture<SessionResult> = handleRating(controller, rating)

        private fun handleRating(controller: MediaSession.ControllerInfo, rating: Rating): ListenableFuture<SessionResult> {
            val heart = (rating as? HeartRating)?.isHeart ?: return Futures.immediateFuture(SessionResult(SessionError.ERROR_BAD_VALUE))
            WebHost.nativeLog("Service", "onSetRating heart=$heart from=${controller.packageName}")
            PlayerHub.acquireTransitionLock(15_000L, "rating")
            WebHost.keepAliveForPlayback()
            WebHost.emit("media", JSONObject().put("action", "setLike").put("liked", heart))
            return Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
        }

        override fun onGetLibraryRoot(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            params: LibraryParams?,
        ): ListenableFuture<LibraryResult<MediaItem>> {
            WebHost.nativeLog("Service", "onGetLibraryRoot pkg=${browser.packageName}")
            val root = MediaItem.Builder()
                .setMediaId(VIVO_ROOT_ID)
                .setMediaMetadata(
                    MediaMetadata.Builder()
                        .setTitle("Veya Music")
                        .setIsBrowsable(true)
                        .setIsPlayable(false)
                        .setMediaType(MediaMetadata.MEDIA_TYPE_FOLDER_MIXED)
                        .build(),
                )
                .build()
            val outExtras = Bundle().apply {
                putLong(PlayerHub.VIVO_KEY_SUPPORT_EVENT, PlayerHub.VIVO_SUPPORT_MASK)
            }
            return Futures.immediateFuture(LibraryResult.ofItem(root, LibraryParams.Builder().setExtras(outExtras).build()))
        }

        override fun onSubscribe(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            parentId: String,
            params: LibraryParams?,
        ): ListenableFuture<LibraryResult<Void>> {
            WebHost.nativeLog("Service", "onSubscribe pkg=${browser.packageName} parent=$parentId")
            return Futures.immediateFuture(LibraryResult.ofVoid(params))
        }

        override fun onGetChildren(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            parentId: String,
            page: Int,
            pageSize: Int,
            params: LibraryParams?,
        ): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> {
            WebHost.nativeLog("Service", "onGetChildren pkg=${browser.packageName} parent=$parentId page=$page size=$pageSize")
            if (parentId == VIVO_ROOT_ID) {
                val folders = ImmutableList.of(
                    browseFolder(VIVO_LIST_CURRENT, "当前播放"),
                    browseFolder(VIVO_LIST_FAVORITE, "我喜欢"),
                    browseFolder(VIVO_LIST_LOCAL, "本地下载"),
                )
                return Futures.immediateFuture(LibraryResult.ofItemList(folders, params))
            }
            val source = when (parentId) {
                VIVO_LIST_CURRENT -> PlayerHub.queueBrowseItems()
                VIVO_LIST_FAVORITE -> PlayerHub.favoriteBrowseItems()
                VIVO_LIST_LOCAL -> PlayerHub.localBrowseItems()
                else -> return Futures.immediateFuture(LibraryResult.ofItemList(ImmutableList.of(), params))
            }
            val vivoPage = params?.extras?.getInt(VIVO_KEY_PAGE, -1) ?: -1
            val effectivePage = if (vivoPage >= 0) vivoPage else page.coerceAtLeast(0)
            val effectiveSize = if (pageSize in 1..200) pageSize else 50
            val from = (effectivePage * effectiveSize).coerceAtMost(source.size)
            val to = (from + effectiveSize).coerceAtMost(source.size)
            val items = source.subList(from, to).map { browseTrackItem(it) }
            val outExtras = Bundle().apply {
                putInt(VIVO_LIST_CURRENT, source.size)
                putBoolean(VIVO_KEY_HAS_MORE, to < source.size)
            }
            return Futures.immediateFuture(
                LibraryResult.ofItemList(ImmutableList.copyOf(items), LibraryParams.Builder().setExtras(outExtras).build()),
            )
        }

        override fun onSetMediaItems(
            mediaSession: MediaSession,
            controller: MediaSession.ControllerInfo,
            mediaItems: MutableList<MediaItem>,
            startIndex: Int,
            startPositionMs: Long,
        ): ListenableFuture<MediaSession.MediaItemsWithStartPosition> {
            val firstId = mediaItems.firstOrNull()?.mediaId ?: ""
            if (firstId.startsWith("veya:")) {
                WebHost.nativeLog("Service", "playFromMediaId=$firstId from=${controller.packageName}")
                PlayerHub.acquireTransitionLock(25_000L, "play_media_id")
                WebHost.keepAliveForPlayback()
                WebHost.emit("media", JSONObject().put("action", "playMedia").put("mediaId", firstId))
                // 实际链接由页面音源异步解析后再下发 ExoPlayer，这里中止 Media3 直接设置无 URI 的条目
                return Futures.immediateFailedFuture(UnsupportedOperationException("handled_by_veya"))
            }
            return super.onSetMediaItems(mediaSession, controller, mediaItems, startIndex, startPositionMs)
        }
    }

    /** 切歌后重置歌词节流，避免新歌被上一首的 25s 冷却挡住 */
    fun onTrackChanged(trackId: String) {
        if (trackId != lastLrcTrackId) {
            lastLrcTrackId = trackId
            lastLrcSentAt = 0L
        }
    }

    /** 向 vivo 原子随身听 / 车机推送整首 LRC 的 lrc_change 事件（绝不发空 Bundle） */
    fun pushVivoLyricExtras(trackId: String, wholeLrc: String, force: Boolean) {
        val s = session ?: return
        if (wholeLrc.isBlank()) return
        val now = SystemClock.elapsedRealtime()
        if (!force && trackId == lastLrcTrackId && now - lastLrcSentAt < 25_000L) return
        val effectiveId = trackId.ifBlank { "veya-0" }
        val extras = Bundle().apply {
            putString(PlayerHub.VIVO_KEY_EXTRA_ACTION, PlayerHub.VIVO_EVENT_LRC_CHANGE)
            putString(PlayerHub.VIVO_KEY_MEDIA_ID, effectiveId)
            putString(PlayerHub.VIVO_KEY_LYRIC, wholeLrc)
            putLong(PlayerHub.VIVO_KEY_SUPPORT_EVENT, PlayerHub.VIVO_SUPPORT_MASK)
            putInt(PlayerHub.VIVO_KEY_LOOP_MODE, PlayerHub.loopModeInt())
        }
        try {
            s.setSessionExtras(extras)
            lastLrcTrackId = effectiveId
            lastLrcSentAt = now
        } catch (_: Exception) {}
    }

    fun notifyVivoListsChanged(parentIds: List<String>) {
        val s = session ?: return
        for (pid in parentIds) {
            val count = when (pid) {
                VIVO_LIST_CURRENT -> PlayerHub.queueBrowseItems().size
                VIVO_LIST_FAVORITE -> PlayerHub.favoriteBrowseItems().size
                VIVO_LIST_LOCAL -> PlayerHub.localBrowseItems().size
                else -> 0
            }
            try {
                s.notifyChildrenChanged(pid, count, null)
            } catch (_: Exception) {}
        }
    }

    fun notifyModeChanged() {
        jsPlayer?.notifyModeChanged()
    }

    fun repostNotification() {
        val s = session ?: return
        try { onUpdateNotification(s, true) } catch (_: Exception) {}
    }

    /** 页面告诉我们「喜欢」或「可不喜欢」状态变了：刷新自定义按钮（系统随之重画通知） */
    fun refreshNotification() {
        val info = PlayerHub.notifyInfo()
        val liked = info.liked
        val canDislike = info.canDislike
        if (liked == likedShown && canDislike == canDislikeShown) return
        likedShown = liked
        canDislikeShown = canDislike
        try { session?.setMediaButtonPreferences(buttons(liked, canDislike)) } catch (_: Exception) {}
    }

    /**
     * 播放通知用自己的渠道：Media3 默认建的是「低」重要性（静默通知），
     * 不少系统（vivo / OPPO 等）锁屏上不显示静默通知。这里用「默认」重要性但不响铃不振动，锁屏完整显示。
     */
    private fun ensureChannel() {
        if (android.os.Build.VERSION.SDK_INT < 26) return
        val nm = getSystemService(android.app.NotificationManager::class.java) ?: return
        if (nm.getNotificationChannel(CHANNEL) == null) {
            val ch = android.app.NotificationChannel(CHANNEL, getString(R.string.playback_channel), android.app.NotificationManager.IMPORTANCE_DEFAULT).apply {
                description = getString(R.string.playback_channel_desc)
                setSound(null, null)
                enableVibration(false)
                enableLights(false)
                setShowBadge(false)
                lockscreenVisibility = android.app.Notification.VISIBILITY_PUBLIC
            }
            nm.createNotificationChannel(ch)
        }
        // 旧版本建的 Media3 默认渠道不再使用
        if (nm.getNotificationChannel(OLD_CHANNEL) != null) nm.deleteNotificationChannel(OLD_CHANNEL)
    }

    override fun onUpdateNotification(session: MediaSession, startInForegroundRequired: Boolean) {
        val hasMedia = PlayerHub.hasMediaItem()
        val keepFg = hasMedia && (startInForegroundRequired || (inForeground && PlayerHub.isTransitioning()))
        if (keepFg != inForeground) {
            WebHost.nativeLog("Service", "fg $inForeground->$keepFg (req=$startInForegroundRequired trans=${PlayerHub.isTransitioning()} items=${PlayerHub.mediaItemCount()})")
        }
        try {
            super.onUpdateNotification(session, keepFg)
            inForeground = keepFg
        } catch (e: IllegalStateException) {
            WebHost.nativeLog("Service", "onUpdateNotification fg failed: ${e.javaClass.simpleName}: ${e.message}")
            inForeground = false
            throw e
        }
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaLibrarySession? = session

    override fun onTaskRemoved(rootIntent: Intent?) {
        val p = PlayerHub.player
        // 没在放歌且不在切歌过渡期时，划掉应用就彻底退出
        if (!PlayerHub.isPlayingOrActive() || p.mediaItemCount == 0) {
            LyricOverlay.hide(notify = true)
            stopSelf()
        }
    }

    override fun onDestroy() {
        WebHost.nativeLog("Service", "onDestroy")
        inForeground = false
        PlayerHub.endTransition("service_destroy", releaseLock = true)
        session?.release()
        session = null
        jsPlayer = null
        serviceStarted = false
        instance = null
        super.onDestroy()
    }

    /** 上一首 / 下一首 / 循环模式交给页面处理，底层 ExoPlayer 保持单向队列播放 */
    private class JsPlayer(p: Player) : ForwardingPlayer(p) {
        private val listeners = CopyOnWriteArraySet<Player.Listener>()
        private val extra = intArrayOf(
            Player.COMMAND_SEEK_TO_NEXT, Player.COMMAND_SEEK_TO_PREVIOUS,
            Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM, Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM,
            Player.COMMAND_SET_REPEAT_MODE, Player.COMMAND_SET_SHUFFLE_MODE,
        )

        override fun addListener(listener: Player.Listener) {
            listeners.add(listener)
            super.addListener(listener)
        }

        override fun removeListener(listener: Player.Listener) {
            listeners.remove(listener)
            super.removeListener(listener)
        }

        fun notifyModeChanged() {
            val rm = repeatMode
            val sh = shuffleModeEnabled
            for (l in listeners) {
                try {
                    l.onRepeatModeChanged(rm)
                    l.onShuffleModeEnabledChanged(sh)
                } catch (_: Exception) {}
            }
        }

        override fun getAvailableCommands(): Player.Commands = super.getAvailableCommands().buildUpon().addAll(*extra).build()
        override fun isCommandAvailable(command: Int) = command in extra || super.isCommandAvailable(command)
        override fun hasNextMediaItem() = true
        override fun hasPreviousMediaItem() = true
        override fun seekToNext() = send("next")
        override fun seekToNextMediaItem() = send("next")
        override fun seekToPrevious() = send("prev")
        override fun seekToPreviousMediaItem() = send("prev")

        override fun getRepeatMode(): Int = when (PlayerHub.playMode) {
            "single" -> Player.REPEAT_MODE_ONE
            "loop" -> Player.REPEAT_MODE_ALL
            else -> Player.REPEAT_MODE_OFF
        }

        override fun getShuffleModeEnabled(): Boolean = PlayerHub.playMode == "shuffle"

        override fun setRepeatMode(repeatMode: Int) {
            val nextMode = when (repeatMode) {
                Player.REPEAT_MODE_ONE -> "single"
                Player.REPEAT_MODE_ALL -> "loop"
                else -> "order"
            }
            PlayerHub.setPlayModeFromSystem(nextMode)
            PlayerHub.acquireTransitionLock(10_000L, "repeat_mode")
            WebHost.keepAliveForPlayback()
            WebHost.emit("media", JSONObject().put("action", "setMode").put("mode", nextMode))
        }

        override fun setShuffleModeEnabled(shuffleModeEnabled: Boolean) {
            val nextMode = if (shuffleModeEnabled) "shuffle" else "order"
            PlayerHub.setPlayModeFromSystem(nextMode)
            PlayerHub.acquireTransitionLock(10_000L, "shuffle_mode")
            WebHost.keepAliveForPlayback()
            WebHost.emit("media", JSONObject().put("action", "setMode").put("mode", nextMode))
        }

        /**
         * 通知被划掉时 Media3 会发「停止」。vivo 等系统允许划掉正在播放的媒体通知，一划歌就停了：
         * 正在播放时不停，把通知重新显示出来；暂停时才真的停掉、收起通知
         */
        override fun stop() {
            if (isPlaying) {
                VeyaApp.main.post { instance?.repostNotification() }
                return
            }
            super.stop()
        }

        private fun send(action: String) {
            PlayerHub.beginTransition(60_000L, "media_$action")
            WebHost.emit("media", JSONObject().put("action", action))
        }
    }

    companion object {
        private const val CHANNEL = "veya_playback"
        private const val OLD_CHANNEL = "default_channel_id"
        private const val ACTION_LIKE = "veya.like"
        private const val ACTION_DISLIKE = "veya.dislike"
        private const val ACTION_LYRIC = "veya.lyric"

        const val MEDIA_BROWSER_ACTION = "android.media.browse.MediaBrowserService"
        const val VIVO_SUPPORT_ACTION = "com.vivo.musicwidgetmix.support.service"
        const val VIVO_ACTION_FAVORITE = "vivomusicmix.media.action.FAVORITE"
        const val VIVO_ACTION_PLAY_MODE = "vivomusicmix.media.action.PLAY_MODE"
        const val VIVO_ROOT_ID = "VIVO_MUSIC_MIX_ROOT"
        const val VIVO_LIST_CURRENT = "vivomusicmix_current_list"
        const val VIVO_LIST_FAVORITE = "vivomusicmix_favorite_list"
        const val VIVO_LIST_LOCAL = "vivomusicmix_local_list"
        const val VIVO_KEY_PAGE = "vivomusicmix_key_media_page"
        const val VIVO_KEY_HAS_MORE = "vivomusicmix_key_has_more"

        var instance: PlaybackService? = null
            private set
        @Volatile private var serviceStarted = false
        @Volatile private var vivoBindCount = 0
        private val connectedPackages = CopyOnWriteArraySet<String>()

        fun diagSummary(): String =
            "running=${instance != null} started=$serviceStarted fg=${instance?.inForeground == true} vivoBinds=$vivoBindCount controllers=${connectedPackages.joinToString(",")}"

        /**
         * 开始播放时确保服务以 started 模式运行（MainActivity.onStart 的 MediaController 只是 bind，
         * 不能因为 instance != null 就跳过 startService）
         */
        fun ensure() {
            if (serviceStarted && instance != null) return
            try {
                VeyaApp.instance.startService(Intent(VeyaApp.instance, PlaybackService::class.java))
            } catch (e: Exception) {
                // 应用在后台时系统可能不允许直接 startService：交给 Media3 内部前景提升或下次回到前台时补拉
                WebHost.nativeLog("Service", "ensure startService skipped: ${e.javaClass.simpleName}")
            }
        }
    }
}
