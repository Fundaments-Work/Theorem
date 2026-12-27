//! Vocabulary terms.

use super::*;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqliteVocabularyTerm {
    pub id: Box<str>,
    pub term: Box<str>,
    pub normalized_term: Box<str>,
    pub language: Box<str>,
    pub phonetic: Option<Box<str>>,
    pub audio_url: Option<Box<str>>,
    pub meanings_json: Box<str>,
    pub provider_history_json: Box<str>,
    pub source_book_id: Option<Box<str>>,
    pub context_sentence: Option<Box<str>>,
    pub created_at: i64,
    pub updated_at: Option<i64>,
    #[serde(default)]
    pub lookup_count: Option<i64>,
    #[serde(default)]
    pub tags_json: Option<Box<str>>,
    #[serde(default)]
    pub contexts_json: Option<Box<str>>,
}

fn map_vocabulary_row(row: &rusqlite::Row) -> rusqlite::Result<SqliteVocabularyTerm> {
    Ok(SqliteVocabularyTerm {
        id: row.get::<_, String>(0)?.into_boxed_str(),
        term: row.get::<_, String>(1)?.into_boxed_str(),
        normalized_term: row.get::<_, String>(2)?.into_boxed_str(),
        language: row.get::<_, String>(3)?.into_boxed_str(),
        phonetic: row.get::<_, Option<String>>(4)?.map(|s| s.into_boxed_str()),
        audio_url: row.get::<_, Option<String>>(5)?.map(|s| s.into_boxed_str()),
        meanings_json: row.get::<_, String>(6)?.into_boxed_str(),
        provider_history_json: row.get::<_, String>(7)?.into_boxed_str(),
        source_book_id: row.get::<_, Option<String>>(8)?.map(|s| s.into_boxed_str()),
        context_sentence: row.get::<_, Option<String>>(9)?.map(|s| s.into_boxed_str()),
        created_at: row.get(10)?,
        updated_at: row.get(11)?,
        lookup_count: row.get(12)?,
        tags_json: row
            .get::<_, Option<String>>(13)?
            .map(|s| s.into_boxed_str()),
        contexts_json: row
            .get::<_, Option<String>>(14)?
            .map(|s| s.into_boxed_str()),
    })
}

const VOCABULARY_COLUMNS: &str = "id, term, normalized_term, language, phonetic, audio_url,
     meanings_json, provider_history_json, source_book_id, context_sentence,
     created_at, updated_at, lookup_count, tags_json, contexts_json";

/// The stored term with this id, or else the one for the same word and
/// language: two devices that look a word up offline give it different ids.
pub(super) fn find_vocabulary_term(
    connection: &Connection,
    id: &str,
    normalized_term: &str,
    language: &str,
) -> rusqlite::Result<Option<SqliteVocabularyTerm>> {
    connection
        .prepare_cached(&format!(
            "SELECT {VOCABULARY_COLUMNS} FROM vocabulary
             WHERE id = ?1 OR (normalized_term = ?2 AND language = ?3)
             ORDER BY id = ?1 DESC, created_at LIMIT 1"
        ))?
        .query_row(params![id, normalized_term, language], map_vocabulary_row)
        .optional()
}

pub fn sqlite_get_vocabulary_terms_inner(
    connection: &Connection,
) -> rusqlite::Result<Vec<SqliteVocabularyTerm>> {
    let mut stmt = connection.prepare(&format!(
        "SELECT {VOCABULARY_COLUMNS} FROM vocabulary ORDER BY created_at DESC"
    ))?;

    let rows = stmt.query_map([], map_vocabulary_row)?;
    let mut terms = Vec::new();
    for row in rows {
        terms.push(row?);
    }
    Ok(terms)
}

pub fn sqlite_save_vocabulary_term_inner(
    connection: &Connection,
    term: &SqliteVocabularyTerm,
) -> rusqlite::Result<()> {
    connection.execute(
        r#"
        INSERT INTO vocabulary (
            id, term, normalized_term, language, phonetic, audio_url,
            meanings_json, provider_history_json, source_book_id,
            context_sentence, created_at, updated_at,
            lookup_count, tags_json, contexts_json
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
        ON CONFLICT(id) DO UPDATE SET
            term = excluded.term,
            normalized_term = excluded.normalized_term,
            language = excluded.language,
            phonetic = excluded.phonetic,
            audio_url = excluded.audio_url,
            meanings_json = excluded.meanings_json,
            provider_history_json = excluded.provider_history_json,
            source_book_id = excluded.source_book_id,
            context_sentence = excluded.context_sentence,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at,
            lookup_count = excluded.lookup_count,
            tags_json = excluded.tags_json,
            contexts_json = excluded.contexts_json
        "#,
        params![
            &term.id[..],
            &term.term[..],
            &term.normalized_term[..],
            &term.language[..],
            term.phonetic.as_deref(),
            term.audio_url.as_deref(),
            &term.meanings_json[..],
            &term.provider_history_json[..],
            term.source_book_id.as_deref(),
            term.context_sentence.as_deref(),
            term.created_at,
            term.updated_at,
            term.lookup_count,
            term.tags_json.as_deref(),
            term.contexts_json.as_deref(),
        ],
    )?;
    Ok(())
}

pub fn sqlite_delete_vocabulary_term_inner(
    connection: &Connection,
    term_id: &str,
) -> rusqlite::Result<()> {
    connection.execute("DELETE FROM vocabulary WHERE id = ?1", params![term_id])?;
    Ok(())
}

pub fn sqlite_get_vocabulary_terms(app: AppHandle) -> Result<Vec<SqliteVocabularyTerm>, AppError> {
    with_connection(&app, sqlite_get_vocabulary_terms_inner)
}

pub fn sqlite_save_vocabulary_term(
    app: AppHandle,
    term: SqliteVocabularyTerm,
) -> Result<(), AppError> {
    with_connection(&app, |conn| sqlite_save_vocabulary_term_inner(conn, &term))
}

pub fn sqlite_delete_vocabulary_term(app: AppHandle, term_id: String) -> Result<(), AppError> {
    with_connection(&app, |conn| {
        sqlite_delete_vocabulary_term_inner(conn, &term_id)
    })
}
