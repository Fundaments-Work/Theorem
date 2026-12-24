use tauri::{
    plugin::{Builder, TauriPlugin},
    AppHandle, Runtime,
};

#[cfg(target_os = "android")]
use tauri::Manager;

#[cfg(target_os = "android")]
const PLUGIN_IDENTIFIER: &str = "work.fundamentals.theorem.ttsaudio";

#[cfg(target_os = "android")]
struct TtsAudioPluginState<R: Runtime> {
    handle: tauri::plugin::PluginHandle<R>,
}

#[cfg(target_os = "android")]
fn get_audio_state<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<tauri::State<'_, TtsAudioPluginState<R>>, String> {
    app.try_state::<TtsAudioPluginState<R>>()
        .ok_or_else(|| "Android TTS plugin is not initialized.".to_string())
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("android-tts-audio")
        .setup(|app, api| {
            #[cfg(not(target_os = "android"))]
            {
                let _ = (&app, &api);
            }
            #[cfg(target_os = "android")]
            {
                let handle = api.register_android_plugin(PLUGIN_IDENTIFIER, "TtsAudioPlugin")?;
                app.manage(TtsAudioPluginState { handle });
            }
            Ok(())
        })
        .build()
}

/// One `speak` request: the page text plus how to say it.
#[derive(serde::Serialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct SpeakRequest {
    pub text: String,
    /// Engine voice name; empty for the engine's default.
    pub voice: String,
    /// Speech rate (1.0 = normal), applied on every speak.
    pub speed: Option<f32>,
    /// BCP 47 language of the book; the engine's default when absent or unavailable.
    pub lang: Option<String>,
    /// Echoed in the utterance events so the app can ignore stale ones.
    pub utterance_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queued_pages: Option<Vec<String>>,
}

/// Speaks the request; resolves with `{ pieces, languageWarning? }`.
#[cfg(target_os = "android")]
pub fn tts_speak<R: Runtime>(
    app: &AppHandle<R>,
    request: SpeakRequest,
) -> Result<serde_json::Value, String> {
    let state = get_audio_state(app)?;
    state
        .handle
        .run_mobile_plugin::<serde_json::Value>("speak", request)
        .map_err(|error| error.to_string())
}

#[cfg(not(target_os = "android"))]
pub fn tts_speak<R: Runtime>(
    _app: &AppHandle<R>,
    _request: SpeakRequest,
) -> Result<serde_json::Value, String> {
    Ok(serde_json::Value::Null)
}

#[cfg(target_os = "android")]
pub fn tts_stop<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let state = get_audio_state(app)?;
    state
        .handle
        .run_mobile_plugin::<serde_json::Value>("stop", serde_json::json!({}))
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(not(target_os = "android"))]
pub fn tts_stop<R: Runtime>(_app: &AppHandle<R>) -> Result<(), String> {
    Ok(())
}

#[cfg(target_os = "android")]
pub fn tts_get_voices<R: Runtime>(app: &AppHandle<R>) -> Result<Vec<serde_json::Value>, String> {
    let state = get_audio_state(app)?;
    let result: serde_json::Value = state
        .handle
        .run_mobile_plugin("getVoices", serde_json::json!({}))
        .map_err(|error| error.to_string())?;
    let voices_json = result["voicesJson"].as_str().unwrap_or("[]");
    serde_json::from_str(voices_json).map_err(|e| format!("Failed to parse voices: {e}"))
}

#[cfg(not(target_os = "android"))]
pub fn tts_get_voices<R: Runtime>(_app: &AppHandle<R>) -> Result<Vec<serde_json::Value>, String> {
    Ok(Vec::new())
}

#[cfg(target_os = "android")]
pub fn tts_get_engines<R: Runtime>(app: &AppHandle<R>) -> Result<serde_json::Value, String> {
    let state = get_audio_state(app)?;
    state
        .handle
        .run_mobile_plugin("getEngines", serde_json::json!({}))
        .map_err(|error| error.to_string())
}

#[cfg(not(target_os = "android"))]
pub fn tts_get_engines<R: Runtime>(_app: &AppHandle<R>) -> Result<serde_json::Value, String> {
    Ok(serde_json::json!({ "enginesJson": "[]", "currentEngine": "" }))
}

#[cfg(target_os = "android")]
pub fn tts_set_engine<R: Runtime>(
    app: &AppHandle<R>,
    engine: String,
) -> Result<serde_json::Value, String> {
    let state = get_audio_state(app)?;
    state
        .handle
        .run_mobile_plugin("setEngine", serde_json::json!({ "engine": engine }))
        .map_err(|error| error.to_string())
}

#[cfg(not(target_os = "android"))]
pub fn tts_set_engine<R: Runtime>(
    _app: &AppHandle<R>,
    _engine: String,
) -> Result<serde_json::Value, String> {
    Ok(serde_json::json!({ "engine": "" }))
}

#[cfg(target_os = "android")]
pub fn tts_synthesize_to_file<R: Runtime>(
    app: &AppHandle<R>,
    text: String,
    voice: String,
    file_name: String,
) -> Result<serde_json::Value, String> {
    let state = get_audio_state(app)?;
    state
        .handle
        .run_mobile_plugin(
            "synthesizeToFile",
            serde_json::json!({ "text": text, "voice": voice, "fileName": file_name }),
        )
        .map_err(|error| error.to_string())
}

#[cfg(not(target_os = "android"))]
pub fn tts_synthesize_to_file<R: Runtime>(
    _app: &AppHandle<R>,
    _text: String,
    _voice: String,
    _file_name: String,
) -> Result<serde_json::Value, String> {
    Ok(serde_json::json!({ "done": false }))
}

#[cfg(target_os = "android")]
pub fn tts_set_narration_queue<R: Runtime>(
    app: &AppHandle<R>,
    pages: Vec<String>,
) -> Result<serde_json::Value, String> {
    let state = get_audio_state(app)?;
    state
        .handle
        .run_mobile_plugin("setNarrationQueue", serde_json::json!({ "pages": pages }))
        .map_err(|error| error.to_string())
}

#[cfg(not(target_os = "android"))]
pub fn tts_set_narration_queue<R: Runtime>(
    _app: &AppHandle<R>,
    _pages: Vec<String>,
) -> Result<serde_json::Value, String> {
    Ok(serde_json::json!({ "queued": 0 }))
}

#[cfg(target_os = "android")]
pub fn android_audiobook_open<R: Runtime>(
    app: &AppHandle<R>,
    path: String,
    parts: Option<Vec<String>>,
    title: Option<String>,
    author: Option<String>,
    start_position_sec: Option<f64>,
) -> Result<u32, String> {
    let state = get_audio_state(app)?;
    let res: serde_json::Value = state
        .handle
        .run_mobile_plugin(
            "audiobookOpen",
            serde_json::json!({
                "path": path,
                "parts": parts,
                "title": title,
                "author": author,
                "startPositionSec": start_position_sec,
            }),
        )
        .map_err(|error| error.to_string())?;
    Ok(res["id"].as_u64().unwrap_or(1) as u32)
}

#[cfg(not(target_os = "android"))]
pub fn android_audiobook_open<R: Runtime>(
    _app: &AppHandle<R>,
    _path: String,
    _parts: Option<Vec<String>>,
    _title: Option<String>,
    _author: Option<String>,
    _start_position_sec: Option<f64>,
) -> Result<u32, String> {
    Err("android_audiobook_open is only available on Android".to_string())
}

#[cfg(target_os = "android")]
pub fn android_audiobook_snapshot<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<serde_json::Value, String> {
    let state = get_audio_state(app)?;
    state
        .handle
        .run_mobile_plugin("audiobookSnapshot", serde_json::json!({}))
        .map_err(|error| error.to_string())
}

#[cfg(not(target_os = "android"))]
pub fn android_audiobook_snapshot<R: Runtime>(
    _app: &AppHandle<R>,
) -> Result<serde_json::Value, String> {
    Ok(
        serde_json::json!({ "ready": false, "playing": false, "finished": false, "position": 0.0, "duration": 0.0 }),
    )
}

#[cfg(target_os = "android")]
pub fn android_audiobook_play<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let state = get_audio_state(app)?;
    state
        .handle
        .run_mobile_plugin::<serde_json::Value>("audiobookPlay", serde_json::json!({}))
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(not(target_os = "android"))]
pub fn android_audiobook_play<R: Runtime>(_app: &AppHandle<R>) -> Result<(), String> {
    Ok(())
}

#[cfg(target_os = "android")]
pub fn android_audiobook_pause<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let state = get_audio_state(app)?;
    state
        .handle
        .run_mobile_plugin::<serde_json::Value>("audiobookPause", serde_json::json!({}))
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(not(target_os = "android"))]
pub fn android_audiobook_pause<R: Runtime>(_app: &AppHandle<R>) -> Result<(), String> {
    Ok(())
}

#[cfg(target_os = "android")]
pub fn android_audiobook_seek<R: Runtime>(app: &AppHandle<R>, seconds: f64) -> Result<(), String> {
    let state = get_audio_state(app)?;
    state
        .handle
        .run_mobile_plugin::<serde_json::Value>(
            "audiobookSeek",
            serde_json::json!({ "seconds": seconds }),
        )
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(not(target_os = "android"))]
pub fn android_audiobook_seek<R: Runtime>(
    _app: &AppHandle<R>,
    _seconds: f64,
) -> Result<(), String> {
    Ok(())
}

#[cfg(target_os = "android")]
pub fn android_audiobook_set_rate<R: Runtime>(app: &AppHandle<R>, rate: f64) -> Result<(), String> {
    let state = get_audio_state(app)?;
    state
        .handle
        .run_mobile_plugin::<serde_json::Value>(
            "audiobookSetRate",
            serde_json::json!({ "rate": rate }),
        )
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(not(target_os = "android"))]
pub fn android_audiobook_set_rate<R: Runtime>(
    _app: &AppHandle<R>,
    _rate: f64,
) -> Result<(), String> {
    Ok(())
}

#[cfg(target_os = "android")]
pub fn android_audiobook_close<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let state = get_audio_state(app)?;
    state
        .handle
        .run_mobile_plugin::<serde_json::Value>("audiobookClose", serde_json::json!({}))
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(not(target_os = "android"))]
pub fn android_audiobook_close<R: Runtime>(_app: &AppHandle<R>) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::SpeakRequest;

    /// Field names must match `SpeakArgs` in TtsAudioPlugin.kt.
    #[test]
    fn speak_request_matches_the_kotlin_args() {
        let request = SpeakRequest {
            text: "Bonjour.".into(),
            voice: String::new(),
            speed: Some(1.5),
            lang: Some("fr".into()),
            utterance_id: Some("theorem-1".into()),
            ..Default::default()
        };
        assert_eq!(
            serde_json::to_value(&request).unwrap(),
            serde_json::json!({
                "text": "Bonjour.",
                "voice": "",
                "speed": 1.5,
                "lang": "fr",
                "utteranceId": "theorem-1",
            })
        );
        let empty = serde_json::to_value(SpeakRequest::default()).unwrap();
        assert_eq!(empty["speed"], serde_json::Value::Null);
        assert_eq!(empty["lang"], serde_json::Value::Null);
    }
}
