//! Scan-local deduplication for Codex messages and historical index rows.
//! The cache still encodes keys as strings. A bounded date filter still needs
//! earlier winners to suppress children replaying their parents' usage.

use serde::{Deserialize, Serialize};
use std::collections::{hash_map::Entry, HashMap};
use std::sync::Arc;

// The index and live messages must compete under exactly the same key. A
// rollout usually repeats one session/provider/model prefix for every row.
// Keep just the previous prefix per source, never intern unique message keys
// in the process-wide string pool.
#[derive(Debug, PartialEq, Eq, Deserialize)]
#[serde(from = "String")]
pub(crate) enum Key {
    Text(String),
    Total(Arc<str>, [u32; 4]),
}

impl From<String> for Key {
    fn from(key: String) -> Self {
        Self::Text(key)
    }
}

impl Serialize for Key {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Text(key) => serializer.serialize_str(key),
            Self::Total(prefix, [i, o, c, r]) => {
                serializer.collect_str(&format_args!("{prefix}:{i}:{o}:{c}:{r}"))
            }
        }
    }
}

impl Key {
    // Only shorten canonical unsigned decimal counters. Everything else
    // (including larger counters and older fallback keys) stays byte-exact.
    fn split(key: &str) -> Option<(&str, [u32; 4])> {
        if !key.starts_with("codex:token_count-total:") {
            return None;
        }
        let mut pieces = key.rsplitn(5, ':');
        let mut counts = [0; 4];
        for count in counts.iter_mut().rev() {
            let digits = pieces.next()?;
            if digits.starts_with('+') || (digits.len() > 1 && digits.starts_with('0')) {
                return None;
            }
            *count = digits.parse().ok()?;
        }
        Some((pieces.next()?, counts))
    }

    pub(crate) fn from_message(key: &str, last: &mut Option<Arc<str>>) -> Self {
        Self::total(key, last).unwrap_or_else(|| Self::Text(key.to_owned()))
    }

    pub(crate) fn compact(&mut self, last: &mut Option<Arc<str>>) {
        if let Self::Text(key) = self {
            if let Some(total) = Self::total(key, last) {
                *self = total;
            }
        }
    }

    fn total(key: &str, last: &mut Option<Arc<str>>) -> Option<Self> {
        let (prefix, counts) = Self::split(key)?;
        if last.as_deref() != Some(prefix) {
            *last = Some(Arc::from(prefix));
        }
        Some(Self::Total(last.clone()?, counts))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Winner {
    Message(usize),
    Historical(usize),
}

// Keep counters grouped by rollout so a growing table never has to move
// the entire corpus of historical keys at once.
#[derive(Default)]
pub(crate) struct Seen {
    totals: HashMap<Arc<str>, HashMap<[u32; 4], Option<Winner>>>,
    other: HashMap<String, Option<Winner>>,
}

impl Seen {
    // An earlier winner can be outside the report window (no position).
    pub(crate) fn claim(&mut self, key: Key) -> Result<&mut Option<Winner>, Option<Winner>> {
        fn claim_slot<K>(
            entry: Entry<'_, K, Option<Winner>>,
        ) -> Result<&mut Option<Winner>, Option<Winner>> {
            match entry {
                Entry::Vacant(slot) => Ok(slot.insert(None)),
                Entry::Occupied(slot) => Err(*slot.get()),
            }
        }
        match key {
            Key::Total(prefix, counts) => {
                claim_slot(self.totals.entry(prefix).or_default().entry(counts))
            }
            Key::Text(text) => claim_slot(self.other.entry(text)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bincode::Options;

    fn indexed(text: &str) -> Key {
        let bytes = bincode::options().serialize(&Some(text)).unwrap();
        let mut key = bincode::options()
            .deserialize::<Option<Key>>(&bytes)
            .unwrap()
            .unwrap();
        key.compact(&mut None);
        assert_eq!(bincode::options().serialize(&Some(&key)).unwrap(), bytes);
        key
    }

    #[test]
    fn indexed_and_live_keys_keep_the_same_first_winner_in_either_order() {
        let text = "codex:token_count-total:origin:provider:vendor:model:10:3:2:0";
        let cached = indexed(text);
        let live = Key::from_message(text, &mut None);
        assert!(matches!(cached, Key::Total(_, [10, 3, 2, 0])));
        let mut seen = Seen::default();
        seen.claim(cached).unwrap();
        assert_eq!(seen.claim(live), Err(None));

        let mut seen = Seen::default();
        *seen.claim(Key::from_message(text, &mut None)).unwrap() = Some(Winner::Message(0));
        assert_eq!(seen.claim(indexed(text)), Err(Some(Winner::Message(0))));
    }

    #[test]
    fn only_byte_identical_keys_collapse() {
        let mut seen = Seen::default();
        let mut last = None;
        for (i, text) in [
            "codex:token_count-total:a:p:m:1:2:3:0",
            "codex:token_count-total:b:p:m:1:2:3:0",
            "codex:token_count-total:a:q:m:1:2:3:0",
            "codex:token_count-total:a:p:n:1:2:3:0",
            "codex:token_count-total:a:p:m:2:2:3:0",
            "codex:token_count-total:a:p:m:1:3:3:0",
            "codex:token_count-total:a:p:m:1:2:4:0",
            "codex:token_count-total:a:p:m:1:2:3:1",
            "codex:token_count-total:a:p:m:1:2:3:00",
            "codex:token_count-total:a:p:m:1:2:3:+0",
            "codex:token_count-total:a:p:m:1:2:3:-1",
            "codex:token_count-total:a:p:m:1:2:3:4294967295",
            "codex:token_count-total:a:p:m:1:2:3:4294967296",
            "codex:token_count-total:partial",
            "codex:token_count:1:2:3:0",
            "codex:usage-fallback:1:2:3:0",
            "",
        ]
        .into_iter()
        .enumerate()
        {
            *seen.claim(Key::from_message(text, &mut last)).unwrap() = Some(Winner::Message(i));
            assert_eq!(
                seen.claim(indexed(text)),
                Err(Some(Winner::Message(i))),
                "{text}"
            );
        }
    }
}
