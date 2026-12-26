//! The shapes a card's outcomes cross in, for the exports in lib.rs.

use crate::rules::{FieldChange, Outcome, OutcomeTrait};
use serde::ser::{SerializeMap, SerializeSeq};
use serde::{Serialize, Serializer};

/// An outcome as `{ p, arg, traits?, set }`: `traits` lists held traits by
/// index and new ones as `[code, arg]`; `set` is what the card changed, in
/// the order the card sets them. The facade builds the employee from them.
impl Serialize for Outcome {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut m = s.serialize_map(None)?;
        m.serialize_entry("p", &self.probability)?;
        m.serialize_entry("arg", &self.arg.as_deref())?;
        if let Some(traits) = &self.traits {
            m.serialize_entry("traits", &OutcomeTraits(traits))?;
        }
        m.serialize_entry("set", &FieldChanges(&self.set))?;
        m.end()
    }
}
struct OutcomeTraits<'a>(&'a [OutcomeTrait]);
impl Serialize for OutcomeTraits<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut q = s.serialize_seq(Some(self.0.len()))?;
        for item in self.0 {
            match item {
                OutcomeTrait::Held(i) => q.serialize_element(&(*i as f64))?,
                OutcomeTrait::New { trait_id, arg } => {
                    q.serialize_element(&(trait_id.code(), arg.as_deref()))?
                }
            }
        }
        q.end()
    }
}
/// `{ [name]: value }`, in the order set.
struct FieldChanges<'a>(&'a [FieldChange]);
impl Serialize for FieldChanges<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut m = s.serialize_map(Some(self.0.len()))?;
        for change in self.0 {
            m.serialize_entry(change.name, &change.value)?;
        }
        m.end()
    }
}
