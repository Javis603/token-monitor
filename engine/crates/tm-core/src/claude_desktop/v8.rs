// SPDX-License-Identifier: MIT
//! Structured clones in Claude Desktop's Chromium cache. The wire definitions
//! are V8's SerializationTag (src/objects/value-serializer.cc) and Blink's
//! SerializedScriptValue envelope (bindings/core/v8/serialization/trailer_reader.cc).
//! Only standalone data is supported. Host objects and transfers need browser state.

use std::collections::TryReserveError;
use std::fmt::Write;

const MAX_BIGINT_BYTES: usize = 256;
const MAX_RECORD: usize = 128 * 1024 * 1024;

#[derive(Debug, PartialEq)]
#[cfg_attr(test, derive(Clone))]
pub(super) enum V8Value {
    Null,
    Undefined,
    Hole,
    Bool(bool),
    Int(i64),
    Double(f64),
    Date(f64),
    String(String),
    BigInt(String),
    BooleanObject(bool),
    NumberObject(f64),
    StringObject(String),
    BigIntObject(String),
    ArrayBuffer(Vec<u8>),
    RegExp { source: String, flags: u32 },
    Object(Vec<(String, Self)>),
    Array(Vec<Self>),
    Set(Vec<Self>),
    Map(Vec<(Self, Self)>),
}

#[derive(Debug, PartialEq, thiserror::Error)]
pub(super) enum V8Error {
    #[error("incomplete structured clone")]
    Truncated,
    #[error("invalid structured clone envelope")]
    Header,
    #[error("invalid V8 unsigned integer")]
    Varint,
    #[error("unsupported structured clone tag {0:#04x}")]
    Unsupported(u8),
    #[error("invalid V8 string")]
    String,
    #[error("invalid structured clone container")]
    Container,
    #[error("cyclic or missing V8 object {0}")]
    Reference(u32),
    #[error("structured clone exceeds depth {cap}")]
    DepthCap { cap: usize },
    #[error("structured clone exceeds {cap} nodes")]
    NodeCap { cap: usize },
    #[error("structured clone exceeds {cap} payload bytes")]
    ByteCap { cap: usize },
    #[error("BigInt exceeds {cap} bytes")]
    LengthCap { cap: usize },
    #[error("insufficient memory for structured clone")]
    Allocation,
}

impl From<TryReserveError> for V8Error {
    fn from(_: TryReserveError) -> Self {
        Self::Allocation
    }
}

type Result<T> = std::result::Result<T, V8Error>;

#[derive(Clone, Copy)]
struct V8Limits {
    max_depth: usize,
    max_nodes: usize,
    max_bytes: usize,
}

impl Default for V8Limits {
    fn default() -> Self {
        Self {
            max_depth: 256,
            max_nodes: 4_000_000,
            max_bytes: MAX_RECORD,
        }
    }
}

struct Budget {
    limits: V8Limits,
    nodes: usize,
    bytes: usize,
}

fn push<T>(out: &mut Vec<T>, value: T) -> Result<()> {
    out.try_reserve(1)?;
    out.push(value);
    Ok(())
}

fn buffer(data: &[u8]) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    out.try_reserve_exact(data.len())?;
    out.extend_from_slice(data);
    Ok(out)
}

fn copy_items<T>(items: &[T], mut copy: impl FnMut(&T) -> Result<T>) -> Result<Vec<T>> {
    let mut out = Vec::new();
    for item in items {
        push(&mut out, copy(item)?)?;
    }
    Ok(out)
}

impl Budget {
    fn nodes(&mut self, depth: usize, count: usize) -> Result<()> {
        if depth > self.limits.max_depth {
            return Err(V8Error::DepthCap {
                cap: self.limits.max_depth,
            });
        }
        self.nodes = self.nodes.checked_sub(count).ok_or(V8Error::NodeCap {
            cap: self.limits.max_nodes,
        })?;
        Ok(())
    }

    fn bytes(&mut self, count: usize) -> Result<()> {
        self.bytes = self.bytes.checked_sub(count).ok_or(V8Error::ByteCap {
            cap: self.limits.max_bytes,
        })?;
        Ok(())
    }

    fn text_copy(&mut self, value: &str) -> Result<String> {
        self.bytes(value.len())?;
        let mut out = String::new();
        out.try_reserve_exact(value.len())?;
        out.push_str(value);
        Ok(out)
    }

    fn number_key(&mut self, value: f64) -> Result<String> {
        if value == 0.0 {
            return self.text_copy("0");
        }
        let mut key = String::new();
        key.try_reserve_exact(25)?;
        if let Some(number) = serde_json::Number::from_f64(value) {
            // serde_json gives shortest digits with ties to even. JS omits a final
            // .0 and uses fixed notation across a wider range than serde_json.
            write!(key, "{number}").map_err(|_| V8Error::Allocation)?;
            if key.ends_with(".0") {
                key.truncate(key.len() - 2);
            } else if key.contains('e') && (1e-6..1e21).contains(&value.abs()) {
                key.clear();
                write!(key, "{value}").map_err(|_| V8Error::Allocation)?;
            }
        } else {
            // Preserve the earlier decoder's non-finite names (NaN, inf, -inf).
            write!(key, "{value}").map_err(|_| V8Error::Allocation)?;
        }
        self.bytes(key.len())?;
        Ok(key)
    }

    // The consumer needs an owned tree. Charge every allocation in both the
    // object table and expanded references, at the destination's depth.
    fn duplicate(&mut self, value: &V8Value, depth: usize) -> Result<V8Value> {
        use V8Value::*;
        self.nodes(depth, 1)?;
        let next = depth + 1;
        Ok(match value {
            Null => Null,
            Undefined => Undefined,
            Hole => Hole,
            Int(v) => Int(*v),
            Bool(v) => Bool(*v),
            Double(v) => Double(*v),
            Date(v) => Date(*v),
            NumberObject(v) => NumberObject(*v),
            BooleanObject(v) => BooleanObject(*v),
            String(s) => String(self.text_copy(s)?),
            StringObject(s) => StringObject(self.text_copy(s)?),
            BigInt(s) => BigInt(self.text_copy(s)?),
            BigIntObject(s) => BigIntObject(self.text_copy(s)?),
            RegExp { source, flags } => RegExp {
                source: self.text_copy(source)?,
                flags: *flags,
            },
            ArrayBuffer(data) => {
                self.bytes(data.len())?;
                ArrayBuffer(buffer(data)?)
            }
            Array(items) => Array(copy_items(items, |v| self.duplicate(v, next))?),
            Set(items) => Set(copy_items(items, |v| self.duplicate(v, next))?),
            Map(items) => Map(copy_items(items, |(k, v)| {
                Ok((self.duplicate(k, next)?, self.duplicate(v, next)?))
            })?),
            Object(items) => Object(copy_items(items, |(k, v)| {
                Ok((self.text_copy(k)?, self.duplicate(v, next)?))
            })?),
        })
    }
}

struct Wire<'a>(&'a [u8]);

impl<'a> Wire<'a> {
    fn take(&mut self, len: usize) -> Result<&'a [u8]> {
        let (data, rest) = self.0.split_at_checked(len).ok_or(V8Error::Truncated)?;
        self.0 = rest;
        Ok(data)
    }

    fn fixed<const N: usize>(&mut self) -> Result<[u8; N]> {
        self.take(N)?.try_into().map_err(|_| V8Error::Truncated)
    }

    fn byte(&mut self) -> Result<u8> {
        let [byte] = self.fixed()?;
        Ok(byte)
    }

    fn uint(&mut self) -> Result<u32> {
        let mut n = 0;
        for shift in [0, 7, 14, 21, 28] {
            let b = self.byte()?;
            if shift == 28 && b > 15 {
                return Err(V8Error::Varint);
            }
            n |= u32::from(b & 127) << shift;
            if b < 128 {
                return Ok(n);
            }
        }
        Err(V8Error::Varint)
    }

    fn double(&mut self) -> Result<f64> {
        Ok(f64::from_le_bytes(self.fixed()?))
    }

    fn sized(&mut self) -> Result<&'a [u8]> {
        let size = self.uint()? as usize;
        self.take(size)
    }

    fn padding(&mut self) {
        while let Some(rest) = self.0.strip_prefix(&[0]) {
            self.0 = rest;
        }
    }

    fn tag(&mut self) -> Result<u8> {
        self.padding();
        self.byte()
    }

    fn end(&mut self, tag: u8) -> bool {
        self.padding();
        if let Some(rest) = self.0.strip_prefix(&[tag]) {
            self.0 = rest;
            true
        } else {
            false
        }
    }

    fn expect_count(&mut self, count: usize) -> Result<()> {
        if self.uint()? as usize != count {
            return Err(V8Error::Container);
        }
        Ok(())
    }

    fn version(&mut self) -> Result<u32> {
        if self.byte()? != 0xff {
            return Err(V8Error::Header);
        }
        self.uint()
    }

    fn envelope(&mut self) -> Result<u32> {
        let total = self.0.len();
        let version = self.version()?;
        if version >= 21 {
            if self.byte()? != 0xfe {
                return Err(V8Error::Header);
            }
            let offset =
                usize::try_from(u64::from_be_bytes(self.fixed()?)).map_err(|_| V8Error::Header)?;
            let size = u32::from_be_bytes(self.fixed()?) as usize;
            if (offset, size) != (0, 0) {
                if size == 0 || offset.checked_add(size) != Some(total) {
                    return Err(V8Error::Header);
                }
                // Offset is absolute. Never let a value borrow bytes from the trailer.
                let body = offset
                    .checked_sub(total - self.0.len())
                    .ok_or(V8Error::Header)?;
                self.0 = self.0.get(..body).ok_or(V8Error::Header)?;
            }
        }
        // Raw V8 records have one header. Older cache writers also emitted
        // two consecutive headers with matching version numbers.
        if version >= 21 || self.0.first() == Some(&0xff) {
            self.version()
        } else {
            Ok(version)
        }
    }
}

pub(super) fn deserialize_blink(bytes: &[u8]) -> Result<V8Value> {
    decode(bytes, V8Limits::default())
}

fn decode(bytes: &[u8], limits: V8Limits) -> Result<V8Value> {
    if bytes.len() > MAX_RECORD {
        return Err(V8Error::ByteCap { cap: MAX_RECORD });
    }
    let mut wire = Wire(bytes);
    let version = wire.envelope()?;
    let mut decoder = Decoder {
        wire,
        version,
        objects: Vec::new(),
        budget: Budget {
            limits,
            nodes: limits.max_nodes,
            bytes: limits.max_bytes,
        },
    };
    let root = decoder.value(0)?;
    decoder.wire.padding();
    if !decoder.wire.0.is_empty() {
        return Err(V8Error::Container);
    }
    Ok(root)
}

struct Decoder<'a> {
    wire: Wire<'a>,
    version: u32,
    objects: Vec<Option<V8Value>>,
    budget: Budget,
}

enum PropertyKey {
    Name(String),
    Number(f64),
}

impl Decoder<'_> {
    fn value(&mut self, depth: usize) -> Result<V8Value> {
        let tag = self.wire.tag()?;
        if tag == b'^' {
            let id = self.wire.uint()?;
            let target = self
                .objects
                .get(id as usize)
                .and_then(Option::as_ref)
                .ok_or(V8Error::Reference(id))?;
            return self.budget.duplicate(target, depth);
        }
        self.budget.nodes(depth, 1)?;
        use V8Value::*;
        Ok(match tag {
            b'_' => Undefined,
            b'0' => Null,
            b'-' => Hole,
            b'T' | b'F' => Bool(tag == b'T'),
            b'U' => Int(self.wire.uint()?.into()),
            b'I' => {
                let code = i64::from(self.wire.uint()?);
                Int((code >> 1) ^ -(code & 1))
            }
            b'N' => Double(self.wire.double()?),
            b'Z' => BigInt(self.bigint()?),
            b'S' | b'c' | b'"' => String(self.text(tag)?),
            _ => return self.receiver(tag, depth),
        })
    }

    fn receiver(&mut self, tag: u8, depth: usize) -> Result<V8Value> {
        // IDs follow encounter order. A slot stays empty until all children
        // are complete, so a back edge to an ancestor fails like a missing ID.
        let id = self.objects.len();
        push(&mut self.objects, None)?;
        let next = depth + 1;
        let value = match tag {
            b'o' => self.object(next),
            b'A' => self.dense(next),
            b'a' => self.sparse(next),
            b';' => self.map(next),
            b'\'' => self.set(next),
            _ => self.boxed(tag),
        }?;
        self.objects[id] = Some(self.budget.duplicate(&value, depth)?);
        Ok(value)
    }

    fn boxed(&mut self, tag: u8) -> Result<V8Value> {
        use V8Value::*;
        Ok(match tag {
            b'D' => Date(self.wire.double()?),
            b'x' | b'y' => BooleanObject(tag == b'y'),
            b'n' => NumberObject(self.wire.double()?),
            b'z' => BigIntObject(self.bigint()?),
            b's' => StringObject(self.string_payload()?),
            b'R' => RegExp {
                source: self.string_payload()?,
                flags: self.wire.uint()?,
            },
            b'B' => {
                let data = self.wire.sized()?;
                self.budget.bytes(data.len())?;
                ArrayBuffer(buffer(data)?)
            }
            _ => return Err(V8Error::Unsupported(tag)),
        })
    }

    fn map(&mut self, depth: usize) -> Result<V8Value> {
        let mut entries = Vec::new();
        while !self.wire.end(b':') {
            let key = self.value(depth)?;
            push(&mut entries, (key, self.value(depth)?))?;
        }
        self.wire.expect_count(entries.len() * 2)?;
        Ok(V8Value::Map(entries))
    }

    fn set(&mut self, depth: usize) -> Result<V8Value> {
        let mut entries = Vec::new();
        while !self.wire.end(b',') {
            push(&mut entries, self.value(depth)?)?;
        }
        self.wire.expect_count(entries.len())?;
        Ok(V8Value::Set(entries))
    }

    fn key(&mut self, depth: usize) -> Result<PropertyKey> {
        match self.value(depth)? {
            V8Value::String(s) => Ok(PropertyKey::Name(s)),
            // Both wire integer types are 32-bit and fit exactly in f64.
            V8Value::Int(i) => Ok(PropertyKey::Number(i as f64)),
            V8Value::Double(n) => Ok(PropertyKey::Number(n)),
            _ => Err(V8Error::Container),
        }
    }

    fn object(&mut self, depth: usize) -> Result<V8Value> {
        let mut fields = Vec::new();
        while !self.wire.end(b'{') {
            let key = match self.key(depth)? {
                PropertyKey::Name(s) => s,
                PropertyKey::Number(n) => self.budget.number_key(n)?,
            };
            push(&mut fields, (key, self.value(depth)?))?;
        }
        self.wire.expect_count(fields.len())?;
        Ok(V8Value::Object(fields))
    }

    fn array_len(&mut self) -> Result<usize> {
        let len = self.wire.uint()? as usize;
        // Each position needs a node in both the returned value and the table.
        if len > self.budget.nodes / 2 {
            return Err(V8Error::NodeCap {
                cap: self.budget.limits.max_nodes,
            });
        }
        Ok(len)
    }

    fn dense(&mut self, depth: usize) -> Result<V8Value> {
        let len = self.array_len()?;
        if len > self.wire.0.len() {
            return Err(V8Error::Truncated);
        }
        let mut items = Vec::new();
        for _ in 0..len {
            push(&mut items, self.value(depth)?)?;
        }
        // Extra named properties don't appear in the JSON array. Parse
        // them anyway since later values may refer to their object IDs.
        let mut count = 0;
        while !self.wire.end(b'$') {
            self.key(depth)?;
            self.value(depth)?;
            count += 1;
        }
        self.wire.expect_count(count)?;
        self.wire.expect_count(len)?;
        Ok(V8Value::Array(items))
    }

    fn sparse(&mut self, depth: usize) -> Result<V8Value> {
        let len = self.array_len()?;
        let mut present = Vec::new();
        let mut count = 0;
        while !self.wire.end(b'@') {
            let key = self.key(depth)?;
            let item = self.value(depth)?;
            if let PropertyKey::Number(i) = key {
                if (0.0..len as f64).contains(&i) && i.fract() == 0.0 {
                    push(&mut present, (i as usize, item))?;
                }
            }
            count += 1;
        }
        self.wire.expect_count(count)?;
        self.wire.expect_count(len)?;
        let mut items = Vec::new();
        if len > 0 {
            self.budget.nodes(depth, len)?;
            items.try_reserve_exact(len)?;
            items.resize_with(len, || V8Value::Hole);
            for (index, value) in present {
                items[index] = value;
            }
        }
        Ok(V8Value::Array(items))
    }

    fn string_payload(&mut self) -> Result<String> {
        let tag = if self.version < 12 {
            b'S'
        } else {
            self.wire.tag()?
        };
        self.text(tag)
    }

    fn text(&mut self, tag: u8) -> Result<String> {
        let data = self.wire.sized()?;
        // Reserve the worst-case UTF-8 size, including replacement characters
        // for unpaired JS surrogates. All slices are bounded by MAX_RECORD.
        let capacity = match tag {
            b'S' => data.len() * 3,
            b'"' => data.len() * 2,
            b'c' if data.len().is_multiple_of(2) => data.len() / 2 * 3,
            _ => return Err(V8Error::String),
        };
        self.budget.bytes(capacity)?;
        let mut out = String::new();
        out.try_reserve_exact(capacity)?;
        match tag {
            b'S' => {
                for chunk in data.utf8_chunks() {
                    out.push_str(chunk.valid());
                    if !chunk.invalid().is_empty() {
                        out.push(char::REPLACEMENT_CHARACTER);
                    }
                }
            }
            b'"' => out.extend(data.iter().copied().map(char::from)),
            _ => {
                let units = data
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .copied()
                    .map(u16::from_le_bytes);
                out.extend(
                    char::decode_utf16(units).map(|r| r.unwrap_or(char::REPLACEMENT_CHARACTER)),
                );
            }
        }
        Ok(out)
    }

    fn bigint(&mut self) -> Result<String> {
        let bits = self.wire.uint()?;
        let len = (bits >> 1) as usize;
        if len > MAX_BIGINT_BYTES {
            return Err(V8Error::LengthCap {
                cap: MAX_BIGINT_BYTES,
            });
        }
        let data = self.wire.take(len)?;
        // Base 10^9 limbs keep conversion bounded and allow nine decimal
        // digits per formatted chunk. Each limb holds at least 29 bits.
        const BASE: u64 = 1_000_000_000;
        let mut limbs = [0u32; (MAX_BIGINT_BYTES * 8).div_ceil(29)];
        let mut used = 1;
        for &byte in data.iter().rev() {
            let mut carry = u64::from(byte);
            for limb in &mut limbs[..used] {
                let n = u64::from(*limb) * 256 + carry;
                *limb = (n % BASE) as u32;
                carry = n / BASE;
            }
            if carry != 0 {
                limbs[used] = carry as u32;
                used += 1;
            }
        }
        let capacity = used * 9 + 1;
        self.budget.bytes(capacity)?;
        let mut out = String::new();
        out.try_reserve_exact(capacity)?;
        let leading = limbs[used - 1];
        if bits & 1 != 0 && leading != 0 {
            out.push('-');
        }
        write!(out, "{leading}").map_err(|_| V8Error::Allocation)?;
        for limb in limbs[..used - 1].iter().rev() {
            write!(out, "{limb:09}").map_err(|_| V8Error::Allocation)?;
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use V8Value::*;

    fn record(body: &[u8]) -> Vec<u8> {
        [b"\xff\x0f".as_slice(), body].concat()
    }

    fn read(body: &[u8]) -> V8Value {
        deserialize_blink(&record(body)).unwrap()
    }

    fn reject_prefixes(bytes: &[u8]) {
        for end in 0..bytes.len() {
            assert!(
                deserialize_blink(&bytes[..end]).is_err(),
                "accepted prefix of {end} bytes"
            );
        }
    }

    #[test]
    fn raw_and_double_headers_and_blink_trailer() {
        let body = record(b"o\"\x01x\0c\x02\x16\x04{\x01");
        let expected = Object(vec![("x".into(), String("Ж".into()))]);
        for version in [15, 20, 21] {
            let mut bytes = vec![255, version];
            if version == 21 {
                bytes.push(254);
                bytes.extend([0; 12]);
            }
            bytes.extend(&body);
            assert_eq!(deserialize_blink(&bytes).unwrap(), expected);
            reject_prefixes(&bytes);
        }

        let mut bytes = vec![255, 21, 254];
        bytes.extend((15 + body.len() as u64).to_be_bytes());
        bytes.extend(6u32.to_be_bytes());
        bytes.extend(&body);
        bytes.extend([0xa0, 0, 0, 0, 1, b'b']);
        assert_eq!(deserialize_blink(&bytes).unwrap(), expected);
        reject_prefixes(&bytes);
        for (offset, size) in [
            (0, 6),
            (14, 6),
            (u64::MAX, 6),
            (16, u32::MAX),
            (15 + body.len() as u64 - 1, 7),
        ] {
            bytes[3..11].copy_from_slice(&offset.to_be_bytes());
            bytes[11..15].copy_from_slice(&size.to_be_bytes());
            assert!(deserialize_blink(&bytes).is_err());
        }
        for bad in [
            b"\xff\x15\xff\x0fT".as_slice(),
            b"T",
            b"\xff\x0fTF",
            b"\xff\x0f\\b",
        ] {
            assert!(deserialize_blink(bad).is_err());
        }
    }

    #[test]
    fn integer_extremes_and_string_encodings() {
        assert_eq!(read(b"U\xff\xff\xff\xff\x0f"), Int(u32::MAX.into()));
        assert_eq!(read(b"I\xff\xff\xff\xff\x0f"), Int(i32::MIN.into()));
        assert_eq!(read(b"I\xfe\xff\xff\xff\x0f"), Int(i32::MAX.into()));
        assert_eq!(read(b"I\x01"), Int(-1));
        assert_eq!(read(b"N\0\0\0\0\0\0\xf8\x3f"), Double(1.5));
        assert_eq!(read(b"\"\x02\x80\xff"), String("\u{80}ÿ".into()));
        assert_eq!(read(b"S\x04\xe2\x82\xac\xff"), String("€�".into()));
        assert_eq!(
            read(b"c\x08\x00\xdc=\xd8\x80\xde\x00\xd8"),
            String("�🚀�".into())
        );
        assert!(deserialize_blink(&record(b"c\x01X")).is_err());
    }

    #[test]
    fn node_serializes_large_object_indexes_as_doubles() {
        // node:v8.serialize({ [index]: true }) for 2**31 and 2**32 - 2.
        for (bytes, key) in [
            (b"\xff\x0foN\0\0\0\0\0\0\xe0\x41T{\x01", "2147483648"),
            (
                b"\xff\x0foN\0\0\xc0\xff\xff\xff\xef\x41T{\x01",
                "4294967294",
            ),
        ] {
            assert_eq!(
                deserialize_blink(bytes).unwrap(),
                Object(vec![(key.into(), Bool(true))])
            );
            reject_prefixes(bytes);
            let limits = V8Limits {
                max_bytes: 19,
                ..V8Limits::default()
            };
            assert_eq!(decode(bytes, limits), Err(V8Error::ByteCap { cap: 19 }));
        }
    }

    #[test]
    fn double_property_names_follow_javascript_number_formatting() {
        for (number, expected) in [
            (-0.0_f64, "0"),
            (-17.0, "-17"),
            (-0.125, "-0.125"),
            (0.000001, "0.000001"),
            (1e-7, "1e-7"),
            (1e20, "100000000000000000000"),
            (1e21, "1e+21"),
            (1_250_040_323_039_727.0 + 0.25, "1250040323039727.2"),
            (f64::NAN, "NaN"),
            (f64::INFINITY, "inf"),
            (f64::NEG_INFINITY, "-inf"),
        ] {
            let mut bytes = b"oN".to_vec();
            bytes.extend(number.to_le_bytes());
            bytes.extend(b"T{\x01");
            assert_eq!(read(&bytes), Object(vec![(expected.into(), Bool(true))]));
        }
    }

    #[test]
    fn double_array_properties_only_fill_integral_in_bounds_sparse_indexes() {
        let mut dense = b"A\x01TN".to_vec();
        dense.extend(2147483648_f64.to_le_bytes());
        dense.extend(b"F$\x01\x01");
        assert_eq!(read(&dense), Array(vec![Bool(true)]));

        let mut sparse = b"a\x03".to_vec();
        for key in [-0.0_f64, 2.0, -1.0, 1.5, 4294967294.0] {
            sparse.push(b'N');
            sparse.extend(key.to_le_bytes());
            sparse.push(b'T');
        }
        sparse.extend(b"@\x05\x03");
        assert_eq!(read(&sparse), Array(vec![Bool(true), Hole, Bool(true)]));
    }

    #[test]
    fn bigint_magnitude_sign_and_byte_limit() {
        assert_eq!(read(b"Z\0"), BigInt("0".into()));
        assert_eq!(read(b"Z\x03\0"), BigInt("0".into()));
        assert_eq!(read(b"Z\x03*"), BigInt("-42".into()));
        assert_eq!(
            read(b"z\x10\xff\xff\xff\xff\xff\xff\xff\xff"),
            BigIntObject(u64::MAX.to_string())
        );
        for tag in [b'z', b'Z'] {
            for sign in [0, 1] {
                let mut bytes = record(&[tag, 0x80 | sign, 4]);
                bytes.extend([255; MAX_BIGINT_BYTES]);
                let decimal = match deserialize_blink(&bytes).unwrap() {
                    BigInt(s) | BigIntObject(s) => s,
                    other => panic!("{other:?}"),
                };
                assert_eq!(decimal.starts_with('-'), sign == 1);
                assert_eq!(decimal.trim_start_matches('-').len(), 617);
                assert!(decimal.ends_with("596230655"));
                bytes[3] += 2;
                assert_eq!(
                    deserialize_blink(&bytes),
                    Err(V8Error::LengthCap { cap: 256 })
                );
            }
        }
    }

    #[test]
    fn collection_counts_holes_boxed_types_and_object_ids() {
        let bytes = record(
            b"A\x06;oI\x04T{\x01'xy_,\x03:\x02^\x02^\x03a\x03I\x02F@\x01\x03-0\"\x01kT$\x01\x06",
        );
        let object = Object(vec![("2".into(), Bool(true))]);
        let set = Set(vec![BooleanObject(false), BooleanObject(true), Undefined]);
        assert_eq!(
            deserialize_blink(&bytes).unwrap(),
            Array(vec![
                Map(vec![(object.clone(), set.clone())]),
                object,
                set,
                Array(vec![Hole, Bool(false), Hole]),
                Hole,
                Null,
            ])
        );
        reject_prefixes(&bytes);

        let mut body = b"A\x07".to_vec();
        for tag in [b'D', b'n'] {
            body.push(tag);
            body.extend(42.5f64.to_le_bytes());
        }
        body.extend(b"s\"\x01aR\"\x01b\x03B\x02ab^\x03^\x05$\x00\x07");
        assert_eq!(
            read(&body),
            Array(vec![
                Date(42.5),
                NumberObject(42.5),
                StringObject("a".into()),
                RegExp {
                    source: "b".into(),
                    flags: 3
                },
                ArrayBuffer(b"ab".to_vec()),
                StringObject("a".into()),
                ArrayBuffer(b"ab".to_vec())
            ])
        );
        reject_prefixes(&record(&body));
    }

    #[test]
    fn bad_lengths_counts_and_references_fail() {
        for body in [
            b"U\xff\xff\xff\xff\x10".as_slice(),
            b"U\x80\x80\x80\x80\x80\x00",
            b"U\x80",
            b"o{\x01",
            b"oTT{\x01",
            b";T:\x01",
            b";TF:\x01",
            b"'F,\0",
            b"A\x01T$\0\x02",
            b"A\0$\x01\0",
            b"a\x01@\0\x02",
            b"^\0",
            b"A\x01^\0$\0\x01",
            b"oS\x01x'^\0,\x01{\x01",
            b";^\x01T:\x02",
            b"\x7f",
        ] {
            assert!(deserialize_blink(&record(body)).is_err(), "{body:?}");
        }
        for tag in [b'A', b'a', b'c', b'"', b'S', b'B', b'Z', b'z', b'^'] {
            assert!(deserialize_blink(&record(&[tag, 255, 255, 255, 255, 15])).is_err());
        }
    }

    #[test]
    fn object_registration_and_expansion_share_budgets() {
        for (body, nodes, bytes) in [
            (b"A\x01A\x01T$\0\x01$\0\x01".as_slice(), 8, 0),
            (b"A\x01oS\x01kS\x01v{\x01$\0\x01", 9, 10),
            (b"A\x02B\x03abc^\x01$\0\x02", 7, 15),
        ] {
            let data = record(body);
            let limits = V8Limits {
                max_nodes: nodes,
                max_bytes: bytes,
                ..V8Limits::default()
            };
            assert!(decode(&data, limits).is_ok());
            assert!(matches!(
                decode(
                    &data,
                    V8Limits {
                        max_nodes: nodes - 1,
                        ..limits
                    }
                ),
                Err(V8Error::NodeCap { .. })
            ));
            if bytes > 0 {
                assert!(matches!(
                    decode(
                        &data,
                        V8Limits {
                            max_bytes: bytes - 1,
                            ..limits
                        }
                    ),
                    Err(V8Error::ByteCap { .. })
                ));
            }
        }
        let mut data = record(b"A\x10o{\0");
        for id in 1..16 {
            data.extend([b'A', 2, b'^', id, b'^', id, b'$', 0, 2]);
        }
        data.extend([b'$', 0, 16]);
        let limits = V8Limits {
            max_nodes: 500,
            ..V8Limits::default()
        };
        assert_eq!(decode(&data, limits), Err(V8Error::NodeCap { cap: 500 }));
    }

    #[test]
    fn depth_counts_both_syntactic_nesting_and_expanded_references() {
        for (open, close) in [
            (b"A\x01".as_slice(), b"$\0\x01".as_slice()),
            (b"oS\x01x", b"{\x01"),
            (b";T", b":\x02"),
            (b"a\x01I\0", b"@\x01\x01"),
        ] {
            for n in [256, 257] {
                let mut blob = record(&open.repeat(n));
                blob.push(b'T');
                blob.extend(close.repeat(n));
                if n == 256 {
                    assert!(deserialize_blink(&blob).is_ok());
                } else {
                    assert_eq!(
                        deserialize_blink(&blob),
                        Err(V8Error::DepthCap { cap: 256 })
                    );
                }
            }
        }
        let data = record(b"A\x02A\x01T$\0\x01A\x01^\x01$\0\x01$\0\x02");
        let limits = V8Limits {
            max_depth: 2,
            ..V8Limits::default()
        };
        assert_eq!(decode(&data, limits), Err(V8Error::DepthCap { cap: 2 }));
        assert!(decode(
            &data,
            V8Limits {
                max_depth: 3,
                ..limits
            }
        )
        .is_ok());
    }
}
