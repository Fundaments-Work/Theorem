package work.fundamentals.theorem.ttsaudio

import android.media.AudioManager
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PlaybackQueueControllerTest {
    @Test
    fun queuesUpcomingPagesAndAdvancesInBackground() {
        val controller = PlaybackQueueController()
        controller.startSession(PlaybackKind.TTS, "Deep Work", "Cal Newport")
        controller.replaceQueue(
            listOf(
                QueuedNarrationPage("Page two prose."),
                QueuedNarrationPage("   "),
                QueuedNarrationPage("Chapter two prose."),
            ),
        )
        assertEquals(2, controller.queueSize())
        assertEquals("Page two prose.", controller.popNextPage()?.text)
        assertEquals("Chapter two prose.", controller.popNextPage()?.text)
        assertNull(controller.popNextPage())
        assertEquals(2, controller.backgroundAdvanceCount)
    }

    @Test
    fun handlesPhoneCallFocusLossAndBecomingNoisyCleanly() {
        val controller = PlaybackQueueController()
        controller.startSession(PlaybackKind.AUDIOBOOK, "Sherlock Holmes", "Arthur Conan Doyle")
        assertTrue(controller.isPlaying)

        // Incoming phone call (transient loss) pauses and resumes when call ends.
        assertEquals(
            FocusAction.PAUSE_TRANSIENT,
            controller.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT),
        )
        assertFalse(controller.isPlaying)
        assertTrue(controller.pausedByTransientFocusLoss)

        assertEquals(
            FocusAction.RESUME_FROM_TRANSIENT,
            controller.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN),
        )
        assertTrue(controller.isPlaying)
        assertFalse(controller.pausedByTransientFocusLoss)

        // Headset unplug (AUDIO_BECOMING_NOISY) pauses without auto-resuming.
        assertTrue(controller.onBecomingNoisy())
        assertFalse(controller.isPlaying)
        assertEquals(
            FocusAction.NONE,
            controller.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN),
        )
    }
}
