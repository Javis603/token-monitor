//! An optional, checksummed index after the v2 Codex envelope. The envelope
//! and entry bytes are unchanged, so older readers can still use the shard.
//! Offsets and lazy history summaries are published atomically with the payload
//! they index. Payload, summary, and header bytes are verified with CRC32C.
use super::*;
use crate::sessions::codex::CodexTurnCoverage;
use crate::sessions::codex_dedup::Key;
use crate::SharedStr;
use std::io::{BufRead, BufReader};

const MAGIC: [u8; 8] = *b"TCXIDX05";
// summaries_len (8) + headers_len (8) + crc32c (4) + MAGIC (8)
const FOOTER_SIZE: u64 = 8 + 8 + 4 + MAGIC.len() as u64;
const LEGACY_V4_MAGIC: [u8; 8] = *b"TCXIDX04";
// index_len (8) + sha256 (32) + LEGACY_V4_MAGIC (8)
const LEGACY_V4_FOOTER_SIZE: usize = 8 + 32 + LEGACY_V4_MAGIC.len();

#[derive(Serialize, Deserialize)]
pub(super) struct IndexedEntry {
    pub(super) path: CachedPath,
    pub(super) fingerprint: SourceFingerprint,
    offset: u64,
    len: u64,
    summary_offset: u64,
    pub(super) summary_len: u64,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct CodexHistory {
    pub(crate) has_response_ids: bool,
    pub(crate) coverage: CodexTurnCoverage,
    pub(crate) missing_usage: (bool, bool),
    pub(crate) identities: Vec<CodexRowIdentity>,
    pub(crate) rows: Vec<CodexHistoryRow>,
}

#[derive(Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub(crate) struct CodexRowIdentity {
    pub(crate) client: SharedStr,
    pub(crate) model: SharedStr,
    pub(crate) provider: SharedStr,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct CodexHistoryRow {
    pub(crate) key: Option<Key>,
    pub(crate) identity: usize,
    // None means the source's current mtime, as in finalize_codex_messages.
    pub(crate) timestamp: Option<i64>,
}

fn read_slice(shard: &Path, offset: u64, len: u64) -> Option<Vec<u8>> {
    let mut reader = File::open(shard).ok()?;
    reader.seek(SeekFrom::Start(offset)).ok()?;
    let mut bytes = vec![0; usize::try_from(len).ok()?];
    reader.read_exact(&mut bytes).ok()?;
    Some(bytes)
}

impl CodexHistory {
    fn from_entry(entry: &CachedSourceEntry) -> Option<Self> {
        let incremental = entry.codex_incremental.as_ref()?;
        if entry.billing_identity_generation == 0
            || !codex_cache_entry_matches_fingerprint(entry, &entry.fingerprint)
            || entry
                .messages
                .iter()
                .any(|message| message.client == crate::sessions::codex::OPENCLAW_CLIENT_ID)
        {
            return None;
        }
        let fallback: HashSet<_> = entry.fallback_timestamp_indices.iter().copied().collect();
        let mut identities = Vec::new();
        let mut identity_indices = HashMap::new();
        let rows = entry
            .messages
            .iter()
            .enumerate()
            .map(|(index, message)| {
                let identity = CodexRowIdentity {
                    client: message.client.clone(),
                    model: message.model_id.clone(),
                    provider: message.provider_id.clone(),
                };
                let identity = *identity_indices.entry(identity.clone()).or_insert_with(|| {
                    identities.push(identity);
                    identities.len() - 1
                });
                CodexHistoryRow {
                    key: message.dedup_key.clone().map(Key::from),
                    identity,
                    timestamp: (!fallback.contains(&index)).then_some(message.timestamp),
                }
            })
            .collect();
        Some(Self {
            has_response_ids: entry
                .messages
                .iter()
                .any(|message| crate::sessions::magpie::codex_response_id(message).is_some()),
            coverage: incremental.state.turn_coverage.clone(),
            missing_usage: (
                incremental.state.is_missing_usage(),
                incremental.state.has_own_synthetic_activity,
            ),
            identities,
            rows,
        })
    }
}

impl IndexedEntry {
    pub(super) fn read_summary(&self, shard: &Path) -> Option<CodexHistory> {
        if self.summary_len == 0 {
            return None;
        }
        let bytes = read_slice(shard, self.summary_offset, self.summary_len)?;
        let mut summary: CodexHistory = bincode::options()
            .with_limit(self.summary_len)
            .deserialize(&bytes)
            .ok()?;
        if summary
            .rows
            .iter()
            .any(|row| row.identity >= summary.identities.len())
        {
            return None;
        }
        let mut last = None;
        for row in &mut summary.rows {
            if let Some(key) = &mut row.key {
                key.compact(&mut last);
            }
        }
        Some(summary)
    }

    pub(super) fn read_payload(&self, shard: &Path) -> Option<CachedSourceEntry> {
        let bytes = read_slice(shard, self.offset, self.len)?;
        let (mut entry, ids): (CachedSourceEntry, Vec<Option<String>>) = bincode::options()
            .with_limit(self.len)
            .deserialize(&bytes)
            .ok()?;
        if ids.len() != entry.messages.len() {
            return None;
        }
        for (message, id) in entry.messages.iter_mut().zip(ids) {
            message.codex_response_id = id;
        }
        (entry.path == self.path
            && entry.fingerprint == self.fingerprint
            && entry.matches_identity(CacheIdentity::for_client(ClientId::Codex)))
        .then_some(entry)
    }
}

pub(super) fn can_upgrade(path: &Path, entries: &[CachedSourceEntry]) -> bool {
    // Summaries and headers repeat only a subset of the envelope plus a byte
    // range per entry. Keep large legacy shards on the compatible decoder when
    // upgrading would exceed `MAX_CACHE_SHARD_BYTES`.
    path.metadata().is_ok_and(|metadata| {
        metadata.len() * 2 + entries.len() as u64 * 40 + FOOTER_SIZE <= MAX_CACHE_SHARD_BYTES
    })
}

pub(super) fn encode(
    envelope: &CachedShardEnvelope,
    entries: &[CachedSourceEntry],
    limit: u64,
) -> Option<Vec<u8>> {
    // Bincode encodes a Vec as a length followed by consecutive elements. The
    // first length here is the envelope's byte vector, the second the nested
    // vector of entries. This is the same layout the v2 decoder reads.
    let start = bincode::options()
        .serialized_size(&(
            envelope.format_version,
            &envelope.parser_namespace,
            envelope.parser_version,
            envelope.payload.len() as u64,
            entries.len() as u64,
        ))
        .ok()?;
    let envelope_end = bincode::options().serialized_size(envelope).ok()?;
    let max_trailing = limit.checked_sub(envelope_end.checked_add(FOOTER_SIZE)?)?;

    let mut offset = start;
    let mut out = Vec::new();
    let mut index = Vec::with_capacity(entries.len());

    for entry in entries {
        let ids: Vec<_> = entry
            .messages
            .iter()
            .map(|message| message.codex_response_id.as_deref())
            .collect();
        let len = bincode::options().serialized_size(&(entry, ids)).ok()?;
        let (summary_offset, summary_len) = if let Some(history) = CodexHistory::from_entry(entry) {
            let start_len = out.len() as u64;
            let remaining = max_trailing.checked_sub(start_len)?;
            bincode::options()
                .with_limit(remaining)
                .serialize_into(&mut out, &history)
                .ok()?;
            (
                envelope_end.checked_add(start_len)?,
                out.len() as u64 - start_len,
            )
        } else {
            (0, 0)
        };
        index.push(IndexedEntry {
            path: entry.path.clone(),
            fingerprint: entry.fingerprint.clone(),
            offset,
            len,
            summary_offset,
            summary_len,
        });
        offset = offset.checked_add(len)?;
    }
    if offset != envelope_end {
        return None;
    }

    let summaries_len = out.len() as u64;
    bincode::options()
        .with_limit(max_trailing.checked_sub(summaries_len)?)
        .serialize_into(&mut out, &index)
        .ok()?;
    let headers_len = out.len() as u64 - summaries_len;

    let crc = crc32c::crc32c_append(crc32c::crc32c(&envelope.payload), &out);
    out.extend_from_slice(&summaries_len.to_le_bytes());
    out.extend_from_slice(&headers_len.to_le_bytes());
    out.extend_from_slice(&crc.to_le_bytes());
    out.extend_from_slice(&MAGIC);
    Some(out)
}

// The bulk reader also handles index misses and reads before shard rewrites.
// It accepts an unindexed v2 envelope (no trailing bytes) or a verified v5/v4
// indexed shard, and rejects damaged trailing footers so corrupted shards are
// rebuilt from live sources instead of carried forward.
pub(super) fn valid_envelope_checksum(shard: &[u8], payload: &[u8]) -> bool {
    let Some(start) = payload.as_ptr().addr().checked_sub(shard.as_ptr().addr()) else {
        return false;
    };
    let Some(payload_end) = start.checked_add(payload.len()) else {
        return false;
    };
    if payload_end > shard.len() {
        return false;
    }
    if payload_end == shard.len() {
        return true;
    }
    if let Some((body, footer)) = shard
        .split_last_chunk::<{ FOOTER_SIZE as usize }>()
        .filter(|(_, footer)| footer[20..] == MAGIC)
    {
        let Some(trailing_len) = body.len().checked_sub(payload_end) else {
            return false;
        };
        let summaries_len = u64::from_le_bytes(footer[0..8].try_into().unwrap());
        let headers_len = u64::from_le_bytes(footer[8..16].try_into().unwrap());
        return summaries_len.checked_add(headers_len) == Some(trailing_len as u64)
            && body.get(start..).is_some_and(|covered| {
                covered.len() >= payload.len()
                    && crc32c::crc32c(covered).to_le_bytes() == footer[16..20]
            });
    }
    if let Some((body, footer)) = shard
        .split_last_chunk::<LEGACY_V4_FOOTER_SIZE>()
        .filter(|(_, footer)| footer[40..] == LEGACY_V4_MAGIC)
    {
        let Some(trailing_len) = body.len().checked_sub(payload_end) else {
            return false;
        };
        let index_len = u64::from_le_bytes(footer[0..8].try_into().unwrap());
        return index_len == trailing_len as u64
            && body.get(start..).is_some_and(|covered| {
                covered.len() >= payload.len()
                    && Sha256::digest(covered).as_slice() == &footer[8..40]
            });
    }
    false
}

pub(super) fn read(
    path: &Path,
    identity: CacheIdentity,
    shard: &CacheShardKey,
    keep_history: bool,
) -> Option<Vec<IndexedEntry>> {
    let mut reader = BufReader::with_capacity(64 * 1024, File::open(path).ok()?);
    let size = reader.get_ref().metadata().ok()?.len();
    if !(FOOTER_SIZE..=MAX_CACHE_SHARD_BYTES).contains(&size) {
        return None;
    }
    reader.seek(SeekFrom::Start(size - FOOTER_SIZE)).ok()?;
    let mut footer = [0; FOOTER_SIZE as usize];
    reader.read_exact(&mut footer).ok()?;
    if footer[20..] != MAGIC {
        return None;
    }
    let summaries_len = u64::from_le_bytes(footer[0..8].try_into().ok()?);
    let headers_len = u64::from_le_bytes(footer[8..16].try_into().ok()?);
    let expected_crc = u32::from_le_bytes(footer[16..20].try_into().ok()?);

    let headers_start = size.checked_sub(FOOTER_SIZE)?.checked_sub(headers_len)?;
    let summaries_start = headers_start.checked_sub(summaries_len)?;

    reader.seek(SeekFrom::Start(0)).ok()?;
    let (format, namespace, parser, payload_len): (u32, String, u32, u64) = bincode::options()
        .with_limit(summaries_start)
        .deserialize_from(&mut reader)
        .ok()?;
    let payload_start = reader.stream_position().ok()?;
    if format != CODEX_CACHE_FORMAT_VERSION
        || namespace != identity.namespace
        || parser != identity.parser_version
        || payload_len.checked_add(payload_start)? != summaries_start
    {
        return None;
    }
    let count: u64 = bincode::options()
        .with_limit(payload_len)
        .deserialize_from(&mut reader)
        .ok()?;
    let mut expected_offset = reader.stream_position().ok()?;

    // Verify payload, lazy summary, and header bytes with CRC32C without
    // deserializing historical rows.
    reader.seek(SeekFrom::Start(payload_start)).ok()?;
    let mut crc = 0u32;
    {
        let mut body = (&mut reader).take(payload_len.checked_add(summaries_len)?);
        while let chunk @ [_, ..] = body.fill_buf().ok()? {
            let n = chunk.len();
            crc = crc32c::crc32c_append(crc, chunk);
            body.consume(n);
        }
        if body.limit() != 0 {
            return None;
        }
    }
    let mut headers_bytes = vec![0; usize::try_from(headers_len).ok()?];
    reader.read_exact(&mut headers_bytes).ok()?;
    if crc32c::crc32c_append(crc, &headers_bytes) != expected_crc {
        return None;
    }

    let mut entries: Vec<IndexedEntry> = bincode::options()
        .with_limit(headers_len)
        .deserialize(&headers_bytes)
        .ok()?;
    drop(headers_bytes);
    if entries.len() as u64 != count {
        return None;
    }

    let mut paths = HashSet::with_capacity(entries.len());
    let mut expected_summary_offset = summaries_start;
    for entry in &mut entries {
        let key = CacheKey::new(identity, &entry.path.to_path_buf());
        if key.shard() != *shard
            || !paths.insert(key)
            || entry.offset != expected_offset
            || entry.len == 0
        {
            return None;
        }
        expected_offset = expected_offset.checked_add(entry.len)?;
        if entry.summary_len > 0 {
            if entry.summary_offset != expected_summary_offset {
                return None;
            }
            expected_summary_offset = expected_summary_offset.checked_add(entry.summary_len)?;
        } else if entry.summary_offset != 0 {
            return None;
        }
        if !keep_history {
            entry.summary_offset = 0;
            entry.summary_len = 0;
        }
    }
    (expected_offset == summaries_start && expected_summary_offset == headers_start)
        .then_some(entries)
}
