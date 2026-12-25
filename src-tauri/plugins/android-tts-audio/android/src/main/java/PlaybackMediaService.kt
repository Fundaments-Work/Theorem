package work.fundamentals.theorem.ttsaudio

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Looper
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.SimpleBasePlayer
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import android.util.Log
import java.io.File

/**
 * Foreground Media3 MediaSessionService backing both companion audiobooks
 * (ExoPlayer) and TTS immersion narration (lock-screen controls + wake lock +
 * audio focus + headset unplug pause).
 */
class PlaybackMediaService : MediaSessionService() {

    companion object {
        private const val TAG = "PlaybackMediaService"
        const val CHANNEL_ID = "theorem_media_playback"
        const val NOTIFICATION_ID = 4107

        @Volatile
        var instance: PlaybackMediaService? = null
            private set

        @Volatile
        var activeCallbacks: ServiceCallbacks? = null

        val queueController = PlaybackQueueController()
        private val pendingActions = mutableListOf<(PlaybackMediaService) -> Unit>()

        fun ensureStarted(context: Context) {
            val intent = Intent(context, PlaybackMediaService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun runWhenReady(context: Context, block: (PlaybackMediaService) -> Unit) {
            val current = instance
            if (current != null) {
                block(current)
                return
            }
            synchronized(pendingActions) {
                pendingActions.add(block)
            }
            ensureStarted(context)
        }
    }

    interface ServiceCallbacks {
        fun onRemoteTtsPlay()
        fun onRemoteTtsPause()
        fun onRemoteTtsSkipNext()
        fun onRemoteTtsSkipPrevious()
        fun onAudiobookEnded()
        fun onAudiobookError()
    }

    private lateinit var audioManager: AudioManager
    private lateinit var exoPlayer: ExoPlayer
    private lateinit var ttsPlayer: TtsControlPlayer
    private var mediaSession: MediaSession? = null
    private var focusRequest: AudioFocusRequest? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var noisyReceiverRegistered = false
    private var pendingStartPositionMs: Long? = null

    private val noisyReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) {
                if (queueController.onBecomingNoisy()) {
                    if (queueController.kind == PlaybackKind.AUDIOBOOK) {
                        exoPlayer.pause()
                    } else if (queueController.kind == PlaybackKind.TTS) {
                        activeCallbacks?.onRemoteTtsPause()
                    }
                    releaseWakeLock()
                    syncNotification()
                }
            }
        }
    }

    private val focusListener = AudioManager.OnAudioFocusChangeListener { focusChange ->
        when (queueController.onAudioFocusChange(focusChange)) {
            FocusAction.PAUSE_PERMANENT, FocusAction.PAUSE_TRANSIENT -> {
                if (queueController.kind == PlaybackKind.AUDIOBOOK) {
                    exoPlayer.pause()
                } else if (queueController.kind == PlaybackKind.TTS) {
                    activeCallbacks?.onRemoteTtsPause()
                }
                releaseWakeLock()
                syncNotification()
            }
            FocusAction.RESUME_FROM_TRANSIENT -> {
                if (queueController.kind == PlaybackKind.AUDIOBOOK) {
                    exoPlayer.play()
                } else if (queueController.kind == PlaybackKind.TTS) {
                    activeCallbacks?.onRemoteTtsPlay()
                }
                acquireWakeLock()
                syncNotification()
            }
            FocusAction.NONE -> {}
        }
    }

    override fun onCreate() {
        super.onCreate()
        instance = this
        createNotificationChannel()
        audioManager = getSystemService(Context.AUDIO_SERVICE) as AudioManager

        val media3Attrs = androidx.media3.common.AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_SPEECH)
            .build()

        exoPlayer = ExoPlayer.Builder(this)
            .setAudioAttributes(media3Attrs, true)
            .setHandleAudioBecomingNoisy(true)
            .build()

        exoPlayer.addListener(object : Player.Listener {
            override fun onPlaybackStateChanged(playbackState: Int) {
                if (playbackState == Player.STATE_READY) {
                    val pendingMs = pendingStartPositionMs
                    if (pendingMs != null) {
                        pendingStartPositionMs = null
                        seekAudiobookMs(pendingMs)
                    }
                } else if (playbackState == Player.STATE_ENDED) {
                    queueController.setPlaying(false)
                    releaseWakeLock()
                    activeCallbacks?.onAudiobookEnded()
                    syncNotification()
                }
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) {
                if (queueController.kind == PlaybackKind.AUDIOBOOK) {
                    queueController.setPlaying(isPlaying)
                    if (isPlaying) acquireWakeLock() else releaseWakeLock()
                    syncNotification()
                }
            }

            override fun onPlayerError(error: androidx.media3.common.PlaybackException) {
                if (queueController.kind == PlaybackKind.AUDIOBOOK) {
                    queueController.setPlaying(false)
                    releaseWakeLock()
                    activeCallbacks?.onAudiobookError()
                }
            }
        })

        ttsPlayer = TtsControlPlayer(Looper.getMainLooper())
        mediaSession = MediaSession.Builder(this, exoPlayer).build()

        if (!noisyReceiverRegistered) {
            registerReceiver(
                noisyReceiver,
                IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY),
            )
            noisyReceiverRegistered = true
        }

        val queued = synchronized(pendingActions) {
            val copy = pendingActions.toList()
            pendingActions.clear()
            copy
        }
        for (action in queued) {
            action(this)
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        promoteToForeground()
        return super.onStartCommand(intent, flags, startId)
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? {
        return mediaSession
    }

    fun activateTtsSession(title: String?, author: String?) {
        queueController.startSession(PlaybackKind.TTS, title, author)
        if (exoPlayer.isPlaying) exoPlayer.pause()
        requestAudioFocus()
        acquireWakeLock()
        mediaSession?.let { session ->
            if (session.player !== ttsPlayer) {
                session.player = ttsPlayer
            }
        }
        ttsPlayer.refreshMetadata(queueController.title, queueController.author, true)
        promoteToForeground()
    }

    fun updateTtsPlaying(playing: Boolean) {
        queueController.setPlaying(playing)
        if (playing) {
            requestAudioFocus()
            acquireWakeLock()
        } else {
            releaseWakeLock()
        }
        ttsPlayer.refreshMetadata(queueController.title, queueController.author, playing)
        syncNotification()
    }

    fun stopTtsSession() {
        // A stale TTS stop must not tear down an active audiobook session or
        // its foreground notification.
        if (queueController.kind == PlaybackKind.AUDIOBOOK) return
        queueController.clearAll()
        releaseWakeLock()
        abandonAudioFocus()
        ttsPlayer.refreshMetadata("Theorem", "", false)
        stopForegroundCompat(true)
    }

    fun openAudiobook(sources: List<String>, title: String?, author: String?, startPositionSec: Double? = null) {
        queueController.startSession(PlaybackKind.AUDIOBOOK, title, author)
        queueController.setPlaying(false)
        mediaSession?.let { session ->
            if (session.player !== exoPlayer) {
                session.player = exoPlayer
            }
        }
        val metadata = MediaMetadata.Builder()
            .setTitle(queueController.title)
            .setArtist(queueController.author)
            .build()
        val items = sources.map { raw ->
            val uri = if (raw.startsWith("http://") || raw.startsWith("https://") || raw.startsWith("content://") || raw.startsWith("file://")) {
                Uri.parse(raw)
            } else {
                Uri.fromFile(File(raw))
            }
            MediaItem.Builder().setUri(uri).setMediaMetadata(metadata).build()
        }
        val startMs = startPositionSec
            ?.takeIf { it.isFinite() && it > 0.0 }
            ?.let { (it.coerceAtMost(7.0 * 24 * 3600) * 1000.0).toLong() }
        if (startMs != null && startMs > 0L) {
            if (items.size > 1) {
                pendingStartPositionMs = startMs
                exoPlayer.setMediaItems(items)
            } else {
                pendingStartPositionMs = null
                exoPlayer.setMediaItems(items, 0, startMs)
            }
        } else {
            pendingStartPositionMs = null
            exoPlayer.setMediaItems(items)
        }
        exoPlayer.prepare()
        promoteToForeground()
    }

    fun playAudiobook() {
        requestAudioFocus()
        acquireWakeLock()
        exoPlayer.play()
        queueController.setPlaying(true)
        syncNotification()
    }

    fun pauseAudiobook() {
        exoPlayer.pause()
        queueController.setPlaying(false)
        releaseWakeLock()
        syncNotification()
    }

    private fun seekAudiobookMs(targetMs: Long) {
        val clampedMs = targetMs.coerceAtLeast(0L)
        val timeline = exoPlayer.currentTimeline
        val count = timeline.windowCount
        if (count <= 1) {
            exoPlayer.seekTo(clampedMs)
            return
        }
        val window = androidx.media3.common.Timeline.Window()
        var remaining = clampedMs
        for (i in 0 until count) {
            timeline.getWindow(i, window)
            val dur = window.durationMs
            if (dur == C.TIME_UNSET || dur <= 0L || i == count - 1 || remaining < dur) {
                exoPlayer.seekTo(i, remaining.coerceAtLeast(0L))
                return
            }
            remaining -= dur
        }
    }

    fun seekAudiobookSeconds(seconds: Double) {
        val ms = (seconds.coerceAtLeast(0.0) * 1000.0).toLong()
        seekAudiobookMs(ms)
    }

    fun setAudiobookRate(rate: Double) {
        val safeRate = rate.toFloat().let { if (it.isFinite() && it > 0f) it.coerceIn(0.25f, 4f) else 1f }
        exoPlayer.playbackParameters = PlaybackParameters(safeRate)
    }

    fun closeAudiobook() {
        pendingStartPositionMs = null
        exoPlayer.stop()
        exoPlayer.clearMediaItems()
        queueController.clearAll()
        releaseWakeLock()
        abandonAudioFocus()
        stopForegroundCompat(true)
    }

    fun audiobookSnapshot(): Map<String, Any> {
        val state = exoPlayer.playbackState
        val ready = state == Player.STATE_READY || state == Player.STATE_ENDED
        val timeline = exoPlayer.currentTimeline
        val count = timeline.windowCount
        val currentIdx = exoPlayer.currentMediaItemIndex.coerceIn(0, (count - 1).coerceAtLeast(0))
        var offsetMs = 0L
        var totalMs = 0L
        var allDurationsKnown = count > 0
        if (count > 1) {
            val window = androidx.media3.common.Timeline.Window()
            for (i in 0 until count) {
                timeline.getWindow(i, window)
                val dur = window.durationMs
                if (dur == C.TIME_UNSET || dur < 0L) {
                    allDurationsKnown = false
                } else {
                    totalMs += dur
                    if (i < currentIdx) offsetMs += dur
                }
            }
        }
        val posMs = offsetMs + exoPlayer.currentPosition.coerceAtLeast(0L)
        val posSec = posMs / 1000.0
        val durSec = if (count > 1 && allDurationsKnown && totalMs > 0L) {
            totalMs / 1000.0
        } else {
            val durMs = exoPlayer.duration
            if (durMs != C.TIME_UNSET && durMs > 0L) durMs / 1000.0 else 0.0
        }
        return mapOf(
            "ready" to ready,
            // playWhenReady reflects the play intent while ExoPlayer is still
            // buffering; isPlaying alone would flicker pause on startup.
            "playing" to (exoPlayer.playWhenReady && state != Player.STATE_ENDED),
            "finished" to (state == Player.STATE_ENDED),
            "position" to posSec,
            "duration" to durSec,
        )
    }

    private fun promoteToForeground() {
        val notification = buildNotification()
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
                )
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
        } catch (error: Exception) {
            // A denied/failed foreground start must not crash the whole app.
            Log.e(TAG, "Could not promote playback service to foreground: ${error.message}", error)
            stopSelf()
        }
    }

    private fun syncNotification() {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        try {
            nm.notify(NOTIFICATION_ID, buildNotification())
        } catch (error: Exception) {
            Log.w(TAG, "Could not refresh playback notification: ${error.message}")
        }
    }

    private fun buildNotification(): android.app.Notification {
        val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
        val pendingIntent = if (launchIntent != null) {
            PendingIntent.getActivity(
                this,
                0,
                launchIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        } else {
            null
        }
        val subtitle = if (queueController.kind == PlaybackKind.TTS) {
            if (queueController.isPlaying) "Reading aloud" else "Paused"
        } else {
            if (queueController.isPlaying) "Playing audiobook" else "Paused"
        }
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setContentTitle(queueController.title)
            .setContentText(if (queueController.author.isNotBlank()) "${queueController.author} · $subtitle" else subtitle)
            .setOngoing(queueController.isPlaying)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setContentIntent(pendingIntent)
            .build()
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "Theorem Playback",
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = "Background narration and audiobook lock-screen controls"
                setShowBadge(false)
            }
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.createNotificationChannel(channel)
        }
    }

    private fun requestAudioFocus() {
        val attrs = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val req = focusRequest ?: AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(attrs)
                .setAcceptsDelayedFocusGain(false)
                .setOnAudioFocusChangeListener(focusListener)
                .build()
                .also { focusRequest = it }
            audioManager.requestAudioFocus(req)
        } else {
            @Suppress("DEPRECATION")
            audioManager.requestAudioFocus(
                focusListener,
                AudioManager.STREAM_MUSIC,
                AudioManager.AUDIOFOCUS_GAIN,
            )
        }
    }

    private fun abandonAudioFocus() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            focusRequest?.let { audioManager.abandonAudioFocusRequest(it) }
        } else {
            @Suppress("DEPRECATION")
            audioManager.abandonAudioFocus(focusListener)
        }
    }

    private fun acquireWakeLock() {
        val lock = wakeLock ?: run {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Theorem::PlaybackWakeLock").also {
                wakeLock = it
            }
        }
        if (!lock.isHeld) {
            lock.acquire(60 * 60 * 1000L) // bounded 60-minute safety cap
        }
    }

    private fun releaseWakeLock() {
        wakeLock?.let {
            if (it.isHeld) it.release()
        }
    }

    private fun stopForegroundCompat(removeNotification: Boolean) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(if (removeNotification) STOP_FOREGROUND_REMOVE else STOP_FOREGROUND_DETACH)
        } else {
            @Suppress("DEPRECATION")
            stopForeground(removeNotification)
        }
    }

    override fun onDestroy() {
        if (noisyReceiverRegistered) {
            unregisterReceiver(noisyReceiver)
            noisyReceiverRegistered = false
        }
        abandonAudioFocus()
        releaseWakeLock()
        mediaSession?.release()
        mediaSession = null
        exoPlayer.release()
        instance = null
        super.onDestroy()
    }

    private inner class TtsControlPlayer(looper: Looper) : SimpleBasePlayer(looper) {
        private var mediaTitle: String = "Theorem"
        private var mediaAuthor: String = ""
        private var playWhenReadyFlag: Boolean = false

        fun refreshMetadata(title: String, author: String, playing: Boolean) {
            mediaTitle = title
            mediaAuthor = author
            playWhenReadyFlag = playing
            invalidateState()
        }

        override fun getState(): State {
            val metadata = MediaMetadata.Builder()
                .setTitle(mediaTitle)
                .setArtist(mediaAuthor)
                .build()
            val item = MediaItemData.Builder("theorem-tts")
                .setMediaMetadata(metadata)
                .build()
            return State.Builder()
                .setAvailableCommands(
                    Player.Commands.Builder()
                        .addAll(
                            Player.COMMAND_PLAY_PAUSE,
                            Player.COMMAND_SEEK_TO_NEXT,
                            Player.COMMAND_SEEK_TO_PREVIOUS,
                            Player.COMMAND_GET_CURRENT_MEDIA_ITEM,
                            Player.COMMAND_GET_METADATA,
                        )
                        .build(),
                )
                .setPlayWhenReady(playWhenReadyFlag, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
                .setPlaybackState(Player.STATE_READY)
                .setPlaylist(listOf(item))
                .build()
        }

        override fun handleSetPlayWhenReady(playWhenReady: Boolean): ListenableFuture<*> {
            if (playWhenReady) {
                activeCallbacks?.onRemoteTtsPlay()
            } else {
                activeCallbacks?.onRemoteTtsPause()
            }
            return Futures.immediateVoidFuture()
        }

        override fun handleSeek(
            mediaItemIndex: Int,
            positionMs: Long,
            seekCommand: Int,
        ): ListenableFuture<*> {
            when (seekCommand) {
                Player.COMMAND_SEEK_TO_NEXT, Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM ->
                    activeCallbacks?.onRemoteTtsSkipNext()
                Player.COMMAND_SEEK_TO_PREVIOUS, Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM ->
                    activeCallbacks?.onRemoteTtsSkipPrevious()
            }
            return Futures.immediateVoidFuture()
        }
    }
}
