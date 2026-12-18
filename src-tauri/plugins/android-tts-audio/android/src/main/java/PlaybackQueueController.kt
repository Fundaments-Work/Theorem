package work.fundamentals.theorem.ttsaudio

import android.media.AudioManager
import java.util.ArrayDeque

enum class PlaybackKind {
    NONE,
    TTS,
    AUDIOBOOK,
}

enum class FocusAction {
    NONE,
    PAUSE_TRANSIENT,
    PAUSE_PERMANENT,
    RESUME_FROM_TRANSIENT,
}

data class QueuedNarrationPage(
    val text: String,
    val utteranceId: String? = null,
)

/**
 * Pure-Kotlin state machine for Android background TTS queueing,
 * audio-focus transitions, and noisy/headphone disconnect handling.
 */
class PlaybackQueueController {
    private val queue = ArrayDeque<QueuedNarrationPage>()

    var kind: PlaybackKind = PlaybackKind.NONE
        private set
    var title: String = "Theorem"
        private set
    var author: String = ""
        private set
    var isPlaying: Boolean = false
        private set
    var pausedByTransientFocusLoss: Boolean = false
        private set
    var backgroundAdvanceCount: Int = 0
        private set

    fun startSession(newKind: PlaybackKind, sessionTitle: String?, sessionAuthor: String?) {
        kind = newKind
        title = sessionTitle?.takeIf { it.isNotBlank() } ?: "Theorem"
        author = sessionAuthor?.trim().orEmpty()
        isPlaying = true
        pausedByTransientFocusLoss = false
    }

    fun setPlaying(playing: Boolean) {
        isPlaying = playing
        if (playing) {
            pausedByTransientFocusLoss = false
        }
    }

    fun replaceQueue(pages: List<QueuedNarrationPage>) {
        queue.clear()
        for (page in pages) {
            if (page.text.isNotBlank()) {
                queue.addLast(page)
            }
        }
    }

    fun appendPage(page: QueuedNarrationPage) {
        if (page.text.isNotBlank()) {
            queue.addLast(page)
        }
    }

    fun popNextPage(): QueuedNarrationPage? {
        val next = if (queue.isEmpty()) null else queue.removeFirst()
        if (next != null) {
            backgroundAdvanceCount += 1
        }
        return next
    }

    fun queueSize(): Int = queue.size

    fun clearAll() {
        queue.clear()
        isPlaying = false
        pausedByTransientFocusLoss = false
        kind = PlaybackKind.NONE
        backgroundAdvanceCount = 0
    }

    fun onAudioFocusChange(focusChange: Int): FocusAction {
        return when (focusChange) {
            AudioManager.AUDIOFOCUS_LOSS -> {
                val shouldPause = isPlaying
                isPlaying = false
                pausedByTransientFocusLoss = false
                if (shouldPause) FocusAction.PAUSE_PERMANENT else FocusAction.NONE
            }
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT,
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
                if (isPlaying) {
                    isPlaying = false
                    pausedByTransientFocusLoss = true
                    FocusAction.PAUSE_TRANSIENT
                } else {
                    FocusAction.NONE
                }
            }
            AudioManager.AUDIOFOCUS_GAIN -> {
                if (pausedByTransientFocusLoss) {
                    isPlaying = true
                    pausedByTransientFocusLoss = false
                    FocusAction.RESUME_FROM_TRANSIENT
                } else {
                    FocusAction.NONE
                }
            }
            else -> FocusAction.NONE
        }
    }

    fun onBecomingNoisy(): Boolean {
        if (!isPlaying) return false
        isPlaying = false
        pausedByTransientFocusLoss = false
        return true
    }
}
