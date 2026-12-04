//! E-AC-3 (Dolby Digital Plus) access-unit parser and `dec3` builder.
//! Contract: DESIGN.md (rev 5) section A. One Matroska block is one access unit: the syncframes
//! of exactly one temporal frame (independent substreams, each optionally followed by dependent
//! substreams). The parser never panics and never allocates in proportion to file contents.

/// Skip reasons shared with `codec.rs` (exact warning texts, DESIGN section A).
pub(crate) const SYNC_LOST: &str = "E-AC-3 frame sync lost";
pub(crate) const FEWER_THAN_SIX: &str =
    "E-AC-3 with fewer than 6 blocks per frame is not supported";

/// Lead-of-stream check of one E-AC-3 sample (DESIGN.md rev 6, "TIMING (rev 6)"), shared by the
/// scanner and the tests. `head` holds the first `min(6, size)` payload bytes of the sample and
/// `size` is the payload size. Returns the skip reason, or `None` when the lead is valid.
pub(crate) fn check_lead(head: &[u8], size: u64) -> Option<&'static str> {
    if size < 6 {
        return Some(SYNC_LOST);
    }
    let Some(lead) = head.get(..6) else {
        return Some(SYNC_LOST);
    };
    if lead[..2] != [0x0B, 0x77] {
        return Some(SYNC_LOST);
    }
    let fscod = lead[4] >> 6;
    let numblkscod = (lead[4] >> 4) & 0x03;
    if fscod == 3 || numblkscod != 3 {
        return Some(FEWER_THAN_SIX);
    }
    None
}

const SIZE_MISMATCH: &str = "E-AC-3 frame size mismatch";
const HEADER_TRUNCATED: &str = "E-AC-3 header truncated";
const TOO_MANY_SUBSTREAMS: &str = "E-AC-3 too many substreams";
const STREAM_TYPE: &str = "unsupported E-AC-3 stream type";
const ORPHAN_DEPENDENT: &str = "orphan dependent substream";
const MULTIPLE_FRAMES: &str = "multiple E-AC-3 frames per block";
const SUBSTREAM_ORDER: &str = "E-AC-3 substream ids out of order";
const BSID: &str = "unsupported E-AC-3 bitstream id";
const SAMPLE_RATE: &str = "unsupported E-AC-3 sample rate";

/// Access-unit size limit in bytes (DESIGN section A).
pub(crate) const MAX_AU_BYTES: u32 = 65_536;
const MAX_FRAMES: usize = 16;
const MAX_INDEPENDENT: usize = 8;
const MAX_DEPENDENT: usize = 15;
/// Sampling rates indexed by fscod (fscod 3 is rejected).
const SAMPLE_RATES: [u64; 3] = [48_000, 44_100, 32_000];
/// Channel count per acmod (ETSI TS 102 366 table 7.8).
const CHANNELS: [u32; 8] = [2, 1, 2, 3, 3, 4, 4, 5];
const FRAME_SAMPLES: u64 = 1536;

/// Result of parsing one access unit.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Eac3Au {
    /// Channels of independent substream 0 (acmod + LFE).
    pub channels: u32,
    /// True when the access unit carries at least one dependent substream.
    pub has_dependent: bool,
    /// Complete `dec3` box payload (ETSI TS 102 366 annex F.6).
    pub dec3: Vec<u8>,
}

/// One independent substream and the dependent substreams attached to it.
#[derive(Debug, Clone, Copy)]
struct Independent {
    fscod: u8,
    bsid: u8,
    bsmod: u8,
    acmod: u8,
    lfeon: u8,
    ndep: u8,
    chan_loc: u16,
}

/// BSI fields of one syncframe that the parser needs.
struct FrameInfo {
    strmtyp: u8,
    substreamid: u8,
    fscod: u8,
    numblkscod: u8,
    acmod: u8,
    lfeon: u8,
    bsid: u8,
    bsmod: u8,
    chanmap: Option<u16>,
}

/// MSB-first bit reader over one syncframe.
struct BitReader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl BitReader<'_> {
    /// Reads `n` bits; `HEADER_TRUNCATED` when the frame ends first.
    fn take(&mut self, n: usize) -> Result<u32, &'static str> {
        let mut v = 0u32;
        for _ in 0..n {
            let byte = self.data.get(self.pos / 8).ok_or(HEADER_TRUNCATED)?;
            let bit = (byte >> (7 - (self.pos % 8))) & 1;
            v = (v << 1) | u32::from(bit);
            self.pos += 1;
        }
        Ok(v)
    }

    fn flag(&mut self) -> Result<bool, &'static str> {
        Ok(self.take(1)? == 1)
    }
}

/// Reads the BSI fields of one syncframe (`frame` is exactly the declared frame bytes).
/// Bit layout per DESIGN section A (after acmod: lfeon, bsid, dialnorm, compr, ...).
fn parse_frame(frame: &[u8]) -> Result<FrameInfo, &'static str> {
    let mut r = BitReader {
        data: frame,
        pos: 0,
    };
    r.take(16)?; // syncword
    let strmtyp = r.take(2)? as u8;
    if strmtyp == 2 || strmtyp == 3 {
        return Err(STREAM_TYPE);
    }
    let substreamid = r.take(3)? as u8;
    r.take(11)?; // frmsiz, already used for the frame length
    let fscod = r.take(2)? as u8;
    let numblkscod = r.take(2)? as u8;
    let acmod = r.take(3)? as u8;
    let lfeon = r.take(1)? as u8;
    let bsid = r.take(5)? as u8;
    r.take(5)?; // dialnorm
    if r.flag()? {
        r.take(8)?; // compr
    }
    if acmod == 0 {
        r.take(5)?; // dialnorm2
        if r.flag()? {
            r.take(8)?; // compr2
        }
    }
    let mut chanmap = None;
    if strmtyp == 1 && r.flag()? {
        chanmap = Some(r.take(16)? as u16);
    }
    let mut bsmod = 0u8;
    // Mixing metadata (mixmdate == 1) is not parsed: bsmod then reads as 0 (documented limit).
    if !r.flag()? && r.flag()? {
        bsmod = r.take(3)? as u8;
    }
    Ok(FrameInfo {
        strmtyp,
        substreamid,
        fscod,
        numblkscod,
        acmod,
        lfeon,
        bsid,
        bsmod,
        chanmap,
    })
}

/// Parses one E-AC-3 access unit (the whole Matroska block) and builds its `dec3` payload.
/// `Err` is the skip reason for the track.
pub(crate) fn parse_eac3_au(data: &[u8]) -> Result<Eac3Au, &'static str> {
    let mut inds: Vec<Independent> = Vec::new();
    let mut frames = 0usize;
    let mut total_bytes = 0u64;
    let mut pos = 0usize;
    while pos < data.len() {
        let rest = data.get(pos..).unwrap_or(&[]);
        let first = pos == 0;
        let lost = if first { SYNC_LOST } else { SIZE_MISMATCH };
        if rest.get(..2) != Some(&[0x0B, 0x77][..]) {
            return Err(lost);
        }
        let (Some(&b2), Some(&b3)) = (rest.get(2), rest.get(3)) else {
            return Err(lost);
        };
        if frames == MAX_FRAMES {
            return Err(TOO_MANY_SUBSTREAMS);
        }
        let frmsiz = (usize::from(b2 & 0x07) << 8) | usize::from(b3);
        let flen = (frmsiz + 1) * 2;
        let frame = rest.get(..flen).ok_or(SIZE_MISMATCH)?;
        let info = parse_frame(frame)?;
        if info.strmtyp == 0 {
            push_independent(&mut inds, &info)?;
        } else {
            attach_dependent(&mut inds, &info)?;
        }
        check_common(&info, first)?;
        total_bytes += flen as u64;
        frames += 1;
        pos += flen;
    }
    let Some(first_ind) = inds.first().copied() else {
        return Err(SYNC_LOST);
    };
    let dec3 = build_dec3(&inds, total_bytes, first_ind.fscod)?;
    Ok(Eac3Au {
        channels: channels_of(&first_ind),
        has_dependent: inds.iter().any(|i| i.ndep > 0),
        dec3,
    })
}

/// Stores a new independent substream; ids must be 0, 1, 2, ... in order.
fn push_independent(inds: &mut Vec<Independent>, info: &FrameInfo) -> Result<(), &'static str> {
    if info.substreamid == 0 && !inds.is_empty() {
        return Err(MULTIPLE_FRAMES);
    }
    if inds.len() >= MAX_INDEPENDENT {
        return Err(TOO_MANY_SUBSTREAMS);
    }
    if usize::from(info.substreamid) != inds.len() {
        return Err(SUBSTREAM_ORDER);
    }
    inds.push(Independent {
        fscod: info.fscod,
        bsid: info.bsid,
        bsmod: info.bsmod,
        acmod: info.acmod,
        lfeon: info.lfeon,
        ndep: 0,
        chan_loc: 0,
    });
    Ok(())
}

/// Attaches a dependent substream to the most recent independent substream.
fn attach_dependent(inds: &mut [Independent], info: &FrameInfo) -> Result<(), &'static str> {
    let owner = inds.last_mut().ok_or(ORPHAN_DEPENDENT)?;
    if usize::from(owner.ndep) >= MAX_DEPENDENT {
        return Err(TOO_MANY_SUBSTREAMS);
    }
    owner.ndep += 1;
    if let Some(map) = info.chanmap {
        owner.chan_loc |= (map >> 5) & 0x1f;
    }
    Ok(())
}

/// Checks shared by every syncframe: bitstream id, and (first access unit only) sample rate
/// and block count.
fn check_common(info: &FrameInfo, first: bool) -> Result<(), &'static str> {
    if !(11..=16).contains(&info.bsid) {
        return Err(BSID);
    }
    if !first {
        return Ok(());
    }
    if info.fscod == 3 {
        return Err(SAMPLE_RATE);
    }
    if info.numblkscod != 3 {
        return Err(FEWER_THAN_SIX);
    }
    Ok(())
}

fn channels_of(ind: &Independent) -> u32 {
    let base = CHANNELS.get(usize::from(ind.acmod)).copied().unwrap_or(0);
    base + u32::from(ind.lfeon)
}

/// Builds the dec3 payload: data_rate, num_ind_sub - 1, then one record per independent
/// substream, zero-padded to a whole byte. `inds` must not be empty.
fn build_dec3(inds: &[Independent], total_bytes: u64, fscod: u8) -> Result<Vec<u8>, &'static str> {
    let rate = SAMPLE_RATES.get(usize::from(fscod)).copied().unwrap_or(0);
    // data_rate (kbps) = total bits of the access unit * fs / 1536 / 1000, clamped to 13 bits.
    let bits = total_bytes.saturating_mul(8).saturating_mul(rate);
    let data_rate = (bits / (FRAME_SAMPLES * 1000)).min(8191);
    let num_ind = inds.len().saturating_sub(1);
    let mut w = BitWriter::default();
    w.put(data_rate as u32, 13);
    w.put(num_ind as u32, 3);
    for ind in inds {
        w.put(u32::from(ind.fscod), 2);
        w.put(u32::from(ind.bsid), 5);
        w.put(0, 1); // reserved
        w.put(0, 1); // asvc
        w.put(u32::from(ind.bsmod), 3);
        w.put(u32::from(ind.acmod), 3);
        w.put(u32::from(ind.lfeon), 1);
        w.put(0, 3); // reserved
        w.put(u32::from(ind.ndep), 4);
        if ind.ndep > 0 {
            w.put(u32::from(ind.chan_loc), 9);
        } else {
            w.put(0, 1); // reserved
        }
    }
    Ok(w.finish())
}

/// MSB-first bit writer; `finish` leaves the last byte zero-padded.
#[derive(Default)]
struct BitWriter {
    buf: Vec<u8>,
    bits: usize,
}

impl BitWriter {
    fn put(&mut self, v: u32, n: usize) {
        for i in (0..n).rev() {
            if self.bits.is_multiple_of(8) {
                self.buf.push(0);
            }
            if (v >> i) & 1 == 1 {
                let last = self.buf.len() - 1;
                self.buf[last] |= 0x80 >> (self.bits % 8);
            }
            self.bits += 1;
        }
    }

    fn finish(self) -> Vec<u8> {
        self.buf
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Independent syncframe of `len` bytes: fscod 0, 6 blocks, acmod 7, lfe 1, bsid 16.
    fn frame(len: usize) -> Vec<u8> {
        let mut f = vec![0u8; len];
        f[..6].copy_from_slice(&[0x0B, 0x77, 0x00, 0x00, 0x3F, 0x80]);
        let words = (len / 2 - 1) as u16;
        f[2] = (words >> 8) as u8 & 0x07;
        f[3] = words as u8;
        f
    }

    #[test]
    fn reference_frame_dec3() {
        let au = parse_eac3_au(&frame(40)).expect("valid");
        assert_eq!(au.dec3, vec![0x00, 0x50, 0x20, 0x0F, 0x00]);
        assert_eq!(au.channels, 6);
        assert!(!au.has_dependent);
    }

    #[test]
    fn data_rate_uses_sampling_rate_of_fscod() {
        // 40 bytes at 44.1 kHz: 40 * 8 * 44100 / 1536000 = 9.18 -> 9.
        let mut f = frame(40);
        f[4] = (f[4] & 0x3F) | (1 << 6);
        let au = parse_eac3_au(&f).expect("valid");
        assert_eq!(&au.dec3[..2], &[0x00, 0x48]);
    }

    #[test]
    fn empty_and_bad_sync_are_skipped() {
        assert_eq!(parse_eac3_au(&[]), Err(SYNC_LOST));
        assert_eq!(parse_eac3_au(&[0x0C, 0x77, 0, 0, 0, 0]), Err(SYNC_LOST));
    }
}
