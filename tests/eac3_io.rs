//! I/O regression guard for multi-audio E-AC-3 (DESIGN.md Revision 6, "TIMING (rev 6)").
//!
//! An interleaved MKV with 1 H.264 video track and 3 audio tracks is converted twice: once with
//! the audio as AAC and once with the audio as E-AC-3. The flow is the one `src/wasm.rs` uses:
//! one scan, then probe and convert from that scan, every pass reading through a
//! `BufferedSource` over a counting inner source. Per-sample reads in the E-AC-3 path made the
//! E-AC-3 file read several times more bytes than the AAC one (6.96x measured before the fix).
//! This test pins the ratio: <= 1.10x bytes and <= 1.5x read calls, and checks that both
//! variants really produce four tracks, so it cannot pass vacuously.

mod common;
use common::*;
use mkv2mp4::convert::{scan_source, ConvertOptions};
use mkv2mp4::error::{Error, Result};
use mkv2mp4::source::{BufferedSource, EmptySource, Source};
use std::cell::Cell;
use std::rc::Rc;

const VIDEO_FRAMES: usize = 3000;
const VIDEO_FRAME_LEN: usize = 20_000;
const AUDIO_TRACKS: u64 = 3; // track numbers 2, 3, 4
const AUDIO_BLOCKS: usize = 3000;
const AUDIO_BLOCK_LEN: usize = 2560;
const MIN_WINDOW: usize = 64 << 10;
const MAX_WINDOW: usize = 4 << 20;
const MAX_BYTE_RATIO: f64 = 1.10;
const MAX_CALL_RATIO: f64 = 1.5;

#[derive(Clone, Copy, PartialEq, Debug)]
enum Audio {
    Aac,
    Eac3,
}

/// Bytes and read calls requested from the underlying data, shared by every pass.
#[derive(Clone)]
struct Counters {
    bytes: Rc<Cell<u64>>,
    calls: Rc<Cell<u64>>,
}
impl Counters {
    fn new() -> Self {
        Counters {
            bytes: Rc::new(Cell::new(0)),
            calls: Rc::new(Cell::new(0)),
        }
    }
    fn snapshot(&self) -> (u64, u64) {
        (self.bytes.get(), self.calls.get())
    }
}

/// Counting inner source, as in tests/io_amplification.rs.
#[derive(Clone)]
struct CountSrc<'a> {
    data: &'a [u8],
    c: Counters,
}
impl Source for CountSrc<'_> {
    fn len(&self) -> u64 {
        self.data.len() as u64
    }
    fn read_at(&mut self, offset: u64, buf: &mut [u8]) -> Result<()> {
        let o = offset as usize;
        if o + buf.len() > self.data.len() {
            return Err(Error::Io("range".into()));
        }
        buf.copy_from_slice(&self.data[o..o + buf.len()]);
        self.c.bytes.set(self.c.bytes.get() + buf.len() as u64);
        self.c.calls.set(self.c.calls.get() + 1);
        Ok(())
    }
}

fn windowed<'a>(data: &'a [u8], c: &Counters) -> BufferedSource<CountSrc<'a>> {
    BufferedSource::new_adaptive(CountSrc { data, c: c.clone() }, MIN_WINDOW, MAX_WINDOW)
}

/// Interleaved file sorted by pts like a real movie: video every 33 ms, each audio track every
/// 32 ms, 16 blocks per cluster.
fn synthetic(audio: Audio) -> Vec<u8> {
    let langs = ["eng", "fra", "spa"];
    let mut tracks = vec![TrackSpec::video(
        1,
        "V_MPEG4/ISO/AVC",
        AVCC.to_vec(),
        320,
        240,
    )];
    for k in 0..AUDIO_TRACKS {
        let number = 2 + k;
        tracks.push(match audio {
            Audio::Aac => TrackSpec::audio(number, "A_AAC", ASC_LC_48K_STEREO.to_vec(), 48000.0, 2),
            Audio::Eac3 => eac3_track(number, langs[k as usize]),
        });
    }
    let r0 = eac3_frame_bytes(&Eac3Opts {
        len: AUDIO_BLOCK_LEN,
        ..Default::default()
    });
    let mut frames = Vec::new();
    for i in 0..VIDEO_FRAMES {
        frames.push(Frame::new(
            1,
            i as i64 * 33,
            payload(1, i, VIDEO_FRAME_LEN),
            i % 30 == 0,
        ));
    }
    for k in 0..AUDIO_TRACKS {
        for i in 0..AUDIO_BLOCKS {
            let data = match audio {
                Audio::Aac => payload((2 + k) as u8, i, AUDIO_BLOCK_LEN),
                Audio::Eac3 => eac3_au(std::slice::from_ref(&r0)),
            };
            frames.push(Frame::new(2 + k, i as i64 * 32, data, true));
        }
    }
    frames.sort_by_key(|f| (f.pts_ms, f.track));
    build_mkv(
        &tracks,
        &frames,
        &MkvOpts {
            frames_per_cluster: 16,
            duration_ms: 99_000.0,
            ..Default::default()
        },
    )
}

struct Run {
    scan: (u64, u64),
    probe: (u64, u64),
    convert: (u64, u64),
    total: (u64, u64),
    entries: Vec<String>,
}

fn diff(a: (u64, u64), b: (u64, u64)) -> (u64, u64) {
    (b.0 - a.0, b.1 - a.1)
}

/// Scan, then probe and convert from that scan, as `src/wasm.rs` does.
fn run(bytes: &[u8]) -> Run {
    let c = Counters::new();
    let scanned = scan_source(windowed(bytes, &c), &mut |_, _| {}).expect("scan");
    let after_scan = c.snapshot();
    scanned
        .probe(windowed(bytes, &c), EmptySource, &[])
        .expect("probe");
    let after_probe = c.snapshot();
    let mut out = Vec::new();
    scanned
        .convert(
            windowed(bytes, &c),
            EmptySource,
            &[],
            &mut out,
            &ConvertOptions::default(),
            &mut |_| {},
        )
        .expect("convert");
    let after_convert = c.snapshot();
    let mp4 = Mp4::parse(out);
    Run {
        scan: after_scan,
        probe: diff(after_scan, after_probe),
        convert: diff(after_probe, after_convert),
        total: after_convert,
        entries: mp4.tracks.iter().map(|t| t.entry_type.clone()).collect(),
    }
}

fn print_run(label: &str, r: &Run) {
    eprintln!(
        "{label}: scan {} B / {} calls, probe {} B / {} calls, convert {} B / {} calls, total {} B / {} calls, output entries {:?}",
        r.scan.0, r.scan.1, r.probe.0, r.probe.1, r.convert.0, r.convert.1, r.total.0, r.total.1, r.entries
    );
}

#[test]
fn eac3_multi_audio_io_stays_close_to_aac() {
    let aac_file = synthetic(Audio::Aac);
    let eac3_file = synthetic(Audio::Eac3);
    assert!(
        aac_file.len() >= 40 << 20 && eac3_file.len() >= 40 << 20,
        "fixture must be >= 40 MB so the read windows matter: aac {} eac3 {}",
        aac_file.len(),
        eac3_file.len()
    );

    let aac = run(&aac_file);
    let eac3 = run(&eac3_file);
    print_run("AAC  ", &aac);
    print_run("EAC-3", &eac3);

    // Sanity: both variants must produce video plus three audio tracks.
    assert_eq!(aac.entries.len(), 4, "AAC output tracks: {:?}", aac.entries);
    assert_eq!(
        aac.entries.iter().filter(|e| *e == "mp4a").count(),
        3,
        "AAC output: {:?}",
        aac.entries
    );
    assert_eq!(
        eac3.entries.len(),
        4,
        "E-AC-3 output tracks: {:?}",
        eac3.entries
    );
    assert_eq!(
        eac3.entries.iter().filter(|e| *e == "ec-3").count(),
        3,
        "E-AC-3 output: {:?}",
        eac3.entries
    );

    let byte_ratio = eac3.total.0 as f64 / aac.total.0 as f64;
    let call_ratio = eac3.total.1 as f64 / aac.total.1 as f64;
    let pc_ratio = (eac3.probe.0 + eac3.convert.0) as f64 / (aac.probe.0 + aac.convert.0) as f64;
    eprintln!(
        "ratios E-AC-3/AAC: bytes {byte_ratio:.2}x (limit {MAX_BYTE_RATIO}), calls {call_ratio:.2}x (limit {MAX_CALL_RATIO}), probe+convert bytes {pc_ratio:.2}x"
    );

    assert!(
        byte_ratio <= MAX_BYTE_RATIO,
        "E-AC-3 reads {byte_ratio:.2}x the bytes of AAC ({} vs {}); limit {MAX_BYTE_RATIO}x",
        eac3.total.0,
        aac.total.0
    );
    assert!(
        call_ratio <= MAX_CALL_RATIO,
        "E-AC-3 makes {call_ratio:.2}x the read calls of AAC ({} vs {}); limit {MAX_CALL_RATIO}x",
        eac3.total.1,
        aac.total.1
    );
}

const LACE_FRAMES: usize = 3;

/// Xiph lacing of `frames` into one block.
fn xiph_block(frames: &[Vec<u8>]) -> Vec<u8> {
    let mut b = vec![(frames.len() - 1) as u8];
    for f in &frames[..frames.len() - 1] {
        let mut n = f.len();
        while n >= 255 {
            b.push(255);
            n -= 255;
        }
        b.push(n as u8);
    }
    for f in frames {
        b.extend_from_slice(f);
    }
    b
}

/// Like `synthetic`, but every audio block carries `LACE_FRAMES` Xiph-laced frames: the same
/// audio frames and bytes, in one block every 96 ms.
fn synthetic_laced(audio: Audio) -> Vec<u8> {
    let langs = ["eng", "fra", "spa"];
    let mut tracks = vec![TrackSpec::video(
        1,
        "V_MPEG4/ISO/AVC",
        AVCC.to_vec(),
        320,
        240,
    )];
    for k in 0..AUDIO_TRACKS {
        let number = 2 + k;
        tracks.push(match audio {
            Audio::Aac => TrackSpec::audio(number, "A_AAC", ASC_LC_48K_STEREO.to_vec(), 48000.0, 2),
            Audio::Eac3 => eac3_track(number, langs[k as usize]),
        });
    }
    let r0 = eac3_frame_bytes(&Eac3Opts {
        len: AUDIO_BLOCK_LEN,
        ..Default::default()
    });
    let mut frames = Vec::new();
    for i in 0..VIDEO_FRAMES {
        frames.push(Frame::new(
            1,
            i as i64 * 33,
            payload(1, i, VIDEO_FRAME_LEN),
            i % 30 == 0,
        ));
    }
    for k in 0..AUDIO_TRACKS {
        let track = 2 + k;
        for b in 0..AUDIO_BLOCKS / LACE_FRAMES {
            let parts: Vec<Vec<u8>> = (0..LACE_FRAMES)
                .map(|j| {
                    let i = b * LACE_FRAMES + j;
                    match audio {
                        Audio::Aac => payload(track as u8, i, AUDIO_BLOCK_LEN),
                        Audio::Eac3 => eac3_au(std::slice::from_ref(&r0)),
                    }
                })
                .collect();
            let mut f = Frame::new(track, b as i64 * 96, xiph_block(&parts), true);
            f.lace = true;
            f.lace_kind = 1;
            frames.push(f);
        }
    }
    frames.sort_by_key(|f| (f.pts_ms, f.track));
    build_mkv(
        &tracks,
        &frames,
        &MkvOpts {
            frames_per_cluster: 16,
            duration_ms: 99_000.0,
            ..Default::default()
        },
    )
}

/// Same limits as `eac3_multi_audio_io_stays_close_to_aac`, with the audio tracks Xiph-laced
/// (3 frames per block) in both the AAC and the E-AC-3 variant.
#[test]
fn eac3_laced_io_stays_close_to_aac() {
    let aac_file = synthetic_laced(Audio::Aac);
    let eac3_file = synthetic_laced(Audio::Eac3);
    assert!(
        aac_file.len() >= 40 << 20 && eac3_file.len() >= 40 << 20,
        "fixture must be >= 40 MB so the read windows matter: aac {} eac3 {}",
        aac_file.len(),
        eac3_file.len()
    );

    let aac = run(&aac_file);
    let eac3 = run(&eac3_file);
    print_run("AAC laced  ", &aac);
    print_run("EAC-3 laced", &eac3);

    assert_eq!(aac.entries.len(), 4, "AAC output tracks: {:?}", aac.entries);
    assert_eq!(
        aac.entries.iter().filter(|e| *e == "mp4a").count(),
        3,
        "AAC output: {:?}",
        aac.entries
    );
    assert_eq!(
        eac3.entries.len(),
        4,
        "E-AC-3 laced output tracks: {:?}",
        eac3.entries
    );
    assert_eq!(
        eac3.entries.iter().filter(|e| *e == "ec-3").count(),
        3,
        "E-AC-3 laced output: {:?}",
        eac3.entries
    );

    let byte_ratio = eac3.total.0 as f64 / aac.total.0 as f64;
    let call_ratio = eac3.total.1 as f64 / aac.total.1 as f64;
    eprintln!(
        "laced ratios E-AC-3/AAC: bytes {byte_ratio:.2}x (limit {MAX_BYTE_RATIO}), calls {call_ratio:.2}x (limit {MAX_CALL_RATIO})"
    );
    assert!(
        byte_ratio <= MAX_BYTE_RATIO,
        "laced E-AC-3 reads {byte_ratio:.2}x the bytes of laced AAC ({} vs {}); limit {MAX_BYTE_RATIO}x",
        eac3.total.0,
        aac.total.0
    );
    assert!(
        call_ratio <= MAX_CALL_RATIO,
        "laced E-AC-3 makes {call_ratio:.2}x the read calls of laced AAC ({} vs {}); limit {MAX_CALL_RATIO}x",
        eac3.total.1,
        aac.total.1
    );
}
