//! E-AC-3 (Dolby Digital Plus) support and multi-audio handling: DESIGN.md rev 4, "Tests" items 1-8.
//! Public API only, through the builders in tests/common/mod.rs. Written before the implementation:
//! tests that need E-AC-3 support or alternate_group fail at runtime until that lands.
//! dec3 expectations are hand-derived bit by bit (see the comment next to each byte array).

mod common;
use common::*;
use mkv2mp4::convert::{convert, probe, ConvertOptions, ConvertReport};
use mkv2mp4::error::Result;
use mkv2mp4::mkv::TrackKind;
use mkv2mp4::source::{SliceSource, Source};
use std::cell::Cell;
use std::rc::Rc;

// ---------------------------------------------------------------- fixtures

fn r0() -> Vec<u8> {
    eac3_frame_bytes(&Eac3Opts::default())
}

fn avc_track() -> TrackSpec {
    TrackSpec::video(1, "V_MPEG4/ISO/AVC", AVCC.to_vec(), 320, 240)
}

fn aac_track() -> TrackSpec {
    TrackSpec::audio(2, "A_AAC", ASC_LC_48K_STEREO.to_vec(), 48000.0, 2)
}

fn video_frame() -> Frame {
    Frame::new(1, 0, payload(1, 0, 20), true)
}

/// Audio-only file: one E-AC-3 track (number 2), one access unit per sample, 32 ms apart.
fn eac3_only(aus: &[Vec<u8>]) -> (Mp4, ConvertReport) {
    let frames: Vec<Frame> = aus
        .iter()
        .enumerate()
        .map(|(i, au)| Frame::new(2, i as i64 * 32, au.clone(), true))
        .collect();
    ok_convert(&build_mkv(
        &[eac3_track(2, "eng")],
        &frames,
        &MkvOpts::default(),
    ))
}

fn eac3_of(mp4: &Mp4) -> &TrackInfo {
    mp4.tracks
        .iter()
        .find(|t| t.entry_type == "ec-3")
        .expect("an ec-3 track in the output")
}

fn dec3_of(mp4: &Mp4) -> Vec<u8> {
    eac3_of(mp4)
        .entry_child(&mp4.data, "dec3", 28)
        .expect("dec3 box")
}

fn channels_of(mp4: &Mp4) -> u16 {
    be16(&mp4.data, eac3_of(mp4).entry.payload + 16)
}

// ---------------------------------------------------------------- 1. reference frame

#[test]
fn eac3_builder_reference_frame_header_bytes() {
    let f = r0();
    assert_eq!(f.len(), 40);
    assert_eq!(&f[..6], &[0x0B, 0x77, 0x00, 0x13, 0x3F, 0x80]);
}

#[test]
fn eac3_entry_for_reference_frame() {
    let frames: Vec<Frame> = (0..4)
        .map(|i| Frame::new(2, i * 32, eac3_au(&[r0()]), true))
        .collect();
    let (mp4, rep) = ok_convert(&build_mkv(
        &[eac3_track(2, "eng")],
        &frames,
        &MkvOpts::default(),
    ));
    let a = &mp4.tracks[0];
    assert_eq!((a.entry_type.as_str(), a.timescale), ("ec-3", 48000));
    // data_rate 10 (40 bytes * 8 * 48000 / 1536 = 10000 bps), num_ind_sub-1 0, fscod 0, bsid 16,
    // asvc 0, bsmod 0, acmod 7, lfeon 1, num_dep_sub 0, reserved 0.
    assert_eq!(
        a.entry_child(&mp4.data, "dec3", 28).unwrap(),
        vec![0x00, 0x50, 0x20, 0x0F, 0x00]
    );
    assert_eq!(channels_of(&mp4), 6);
    assert_eq!(a.durations(), vec![1536; 4]);
    assert_eq!(rep.audio_codecs, vec!["eac3"]);
}

// ---------------------------------------------------------------- 2. optional fields

#[test]
fn eac3_compr_dialnorm_and_infomdate_bsmod_2() {
    let f = eac3_frame_bytes(&Eac3Opts {
        dialnorm: 27,
        compr: Some(0x5A),
        infomdate: true,
        bsmod: 2,
        ..Default::default()
    });
    let (mp4, _) = eac3_only(&[eac3_au(&[f])]);
    // Same as R0 except bsmod = 2: byte 3 is asvc 0 | bsmod 010 | acmod 111 | lfeon 1 = 0010 1111.
    assert_eq!(dec3_of(&mp4), vec![0x00, 0x50, 0x20, 0x2F, 0x00]);
    assert_eq!(channels_of(&mp4), 6);
}

#[test]
fn eac3_mixmdate_hides_bsmod_and_reads_zero() {
    let f = eac3_frame_bytes(&Eac3Opts {
        mixmdate: true,
        bsmod: 2,
        infomdate: true,
        ..Default::default()
    });
    let (mp4, _) = eac3_only(&[eac3_au(&[f])]);
    // mixmdate=1 means bsmod is not readable: the dec3 bsmod field must be 0.
    assert_eq!(dec3_of(&mp4), vec![0x00, 0x50, 0x20, 0x0F, 0x00]);
}

#[test]
fn eac3_dual_mono_acmod0_fields_before_bsmod() {
    let f = eac3_frame_bytes(&Eac3Opts {
        acmod: 0,
        lfeon: false,
        dialnorm2: 9,
        compr2: Some(0x77),
        infomdate: true,
        bsmod: 5,
        ..Default::default()
    });
    let (mp4, _) = eac3_only(&[eac3_au(&[f])]);
    // acmod 000 lfeon 0 (2 channels), bsmod 101: byte 3 = asvc 0 | bsmod 101 | acmod 000 | lfeon 0.
    assert_eq!(dec3_of(&mp4), vec![0x00, 0x50, 0x20, 0x50, 0x00]);
    assert_eq!(channels_of(&mp4), 2);
}

#[test]
fn eac3_acmod1_mono_channel_count() {
    let f = eac3_frame_bytes(&Eac3Opts {
        acmod: 1,
        lfeon: false,
        ..Default::default()
    });
    let (mp4, _) = eac3_only(&[eac3_au(&[f])]);
    // acmod 001 (1 channel), lfeon 0: byte 3 = 0000 0010.
    assert_eq!(dec3_of(&mp4), vec![0x00, 0x50, 0x20, 0x02, 0x00]);
    assert_eq!(channels_of(&mp4), 1);
}

#[test]
fn eac3_acmod2_with_lfe_channel_count() {
    let f = eac3_frame_bytes(&Eac3Opts {
        acmod: 2,
        lfeon: true,
        ..Default::default()
    });
    let (mp4, _) = eac3_only(&[eac3_au(&[f])]);
    // acmod 010 (2 channels) + lfeon 1: byte 3 = 0000 0101.
    assert_eq!(dec3_of(&mp4), vec![0x00, 0x50, 0x20, 0x05, 0x00]);
    assert_eq!(channels_of(&mp4), 3);
}

// ---------------------------------------------------------------- 3. independent + dependent AU

#[test]
fn eac3_au_independent_plus_dependent_over_4096_bytes() {
    let ind = eac3_frame_bytes(&Eac3Opts {
        len: 2048,
        ..Default::default()
    });
    let dep = eac3_frame_bytes(&Eac3Opts {
        strmtyp: 1,
        len: 2300,
        chanmap: Some(0x0040),
        ..Default::default()
    });
    let (mp4, rep) = eac3_only(&[eac3_au(&[ind, dep])]);
    let a = eac3_of(&mp4);
    assert_eq!(a.sizes, vec![4348], "the whole access unit is kept");
    // data_rate = floor((2048 + 2300) / 4) = 1087 = 0 0100 0011 1111 (13 bits) | num_ind_sub-1 = 000.
    // Independent record: fscod 00 | bsid 10000 | res 0 | asvc 0 | bsmod 000 | acmod 111 | lfeon 1 |
    //   res 000 | num_dep_sub 0001 | chan_loc 000000010 (= chanmap 0x0040 >> 5 = 2, OR-ed in).
    assert_eq!(dec3_of(&mp4), vec![0x21, 0xF8, 0x20, 0x0F, 0x02, 0x02]);
    assert_eq!(channels_of(&mp4), 6);
    assert_eq!(a.durations(), vec![1536]);
    assert_eq!(rep.audio_codecs, vec!["eac3"]);
}

// ---------------------------------------------------------------- 4. two independent substreams

#[test]
fn eac3_two_independent_substreams_two_records() {
    let s0 = eac3_frame_bytes(&Eac3Opts::default());
    let s1 = eac3_frame_bytes(&Eac3Opts {
        substreamid: 1,
        acmod: 2,
        lfeon: false,
        ..Default::default()
    });
    let (mp4, _) = eac3_only(&[eac3_au(&[s0, s1])]);
    // data_rate = (40 + 40) / 4 = 20 = 0 0000 0001 0100 | num_ind_sub-1 = 001 -> 00 A1.
    // Record 0 (R0): 20 0F 00. Record 1: fscod 00 | bsid 10000 | 0 | 0 | 000 | acmod 010 | lfeon 0 |
    //   000 | num_dep_sub 0000 | reserved 0 -> 20 04 00.
    assert_eq!(
        dec3_of(&mp4),
        vec![0x00, 0xA1, 0x20, 0x0F, 0x00, 0x20, 0x04, 0x00]
    );
    assert_eq!(
        channels_of(&mp4),
        6,
        "channel count from independent substream 0"
    );
}

// ---------------------------------------------------------------- 5. track-local skips

/// Audio-video-AAC file whose E-AC-3 track (number 3) carries `sample` as its only access unit.
fn skip_file(sample: Vec<u8>) -> Vec<u8> {
    let frames = vec![
        video_frame(),
        Frame::new(2, 0, payload(2, 0, 64), true),
        Frame::new(2, 21, payload(2, 1, 64), true),
        Frame::new(3, 0, sample, true),
    ];
    build_mkv(
        &[avc_track(), aac_track(), eac3_track(3, "eng")],
        &frames,
        &MkvOpts::default(),
    )
}

fn assert_others_kept(mp4: &Mp4, rep: &ConvertReport) {
    assert_eq!(mp4.tracks.len(), 2, "video and AAC kept, E-AC-3 absent");
    assert_eq!(mp4.tracks[0].entry_type, "avc1");
    assert_eq!(mp4.tracks[1].entry_type, "mp4a");
    assert!(
        rep.audio_codecs.iter().all(|c| c.as_str() != "eac3"),
        "{:?}",
        rep.audio_codecs
    );
}

/// Exact warning text, for cases whose reason string is fixed by DESIGN section A.
fn expect_eac3_skip(sample: Vec<u8>, reason: &str) {
    let (mp4, rep) = ok_convert(&skip_file(sample));
    let want = format!("track 3 (A_EAC3) skipped: {reason}");
    assert!(
        rep.warnings.contains(&want),
        "want {want:?}, got {:?}",
        rep.warnings
    );
    assert_others_kept(&mp4, &rep);
}

/// Only the prefix, for cases DESIGN does not give an exact reason string for.
fn expect_eac3_skip_any(sample: Vec<u8>) {
    let (mp4, rep) = ok_convert(&skip_file(sample));
    assert!(
        rep.warnings
            .iter()
            .any(|w| w.starts_with("track 3 (A_EAC3) skipped: ")),
        "{:?}",
        rep.warnings
    );
    assert_others_kept(&mp4, &rep);
}

#[test]
fn eac3_skip_bad_syncword_keeps_other_tracks() {
    let mut f = r0();
    f[0] = 0x0C;
    expect_eac3_skip_any(f);
}

#[test]
fn eac3_skip_sample_shorter_than_header_keeps_other_tracks() {
    expect_eac3_skip_any(vec![0x0B, 0x77, 0x00]);
}

#[test]
fn eac3_skip_frame_overrunning_sample() {
    // frame declares 40 bytes, the sample holds 30
    expect_eac3_skip(r0()[..30].to_vec(), "E-AC-3 frame size mismatch");
}

#[test]
fn eac3_skip_trailing_garbage_after_last_frame() {
    let mut s = r0();
    s.extend([1, 2, 3]);
    expect_eac3_skip(s, "E-AC-3 frame size mismatch");
}

#[test]
fn eac3_skip_access_unit_over_65536_bytes() {
    // 17 frames of 4096 bytes = 69632 bytes (16 frames would be exactly 65536)
    let mut frames = vec![eac3_frame_bytes(&Eac3Opts {
        len: 4096,
        ..Default::default()
    })];
    for _ in 0..16 {
        frames.push(eac3_frame_bytes(&Eac3Opts {
            strmtyp: 1,
            len: 4096,
            ..Default::default()
        }));
    }
    expect_eac3_skip(eac3_au(&frames), "E-AC-3 access unit too large");
}

#[test]
fn eac3_skip_more_than_16_substreams() {
    // 1 independent + 16 dependent frames = 17 syncframes
    let mut frames = vec![eac3_frame_bytes(&Eac3Opts {
        len: 16,
        ..Default::default()
    })];
    for _ in 0..16 {
        frames.push(eac3_frame_bytes(&Eac3Opts {
            strmtyp: 1,
            len: 16,
            ..Default::default()
        }));
    }
    expect_eac3_skip(eac3_au(&frames), "E-AC-3 too many substreams");
}

#[test]
fn eac3_skip_stream_type_2_and_3() {
    for strmtyp in [2u8, 3] {
        let f = eac3_frame_bytes(&Eac3Opts {
            strmtyp,
            ..Default::default()
        });
        expect_eac3_skip(eac3_au(&[f]), "unsupported E-AC-3 stream type");
    }
}

#[test]
fn eac3_skip_dependent_substream_first() {
    let f = eac3_frame_bytes(&Eac3Opts {
        strmtyp: 1,
        ..Default::default()
    });
    expect_eac3_skip(eac3_au(&[f]), "orphan dependent substream");
}

#[test]
fn eac3_skip_independent_ids_out_of_order() {
    let a = eac3_frame_bytes(&Eac3Opts::default());
    let b = eac3_frame_bytes(&Eac3Opts {
        substreamid: 2,
        ..Default::default()
    });
    expect_eac3_skip_any(eac3_au(&[a, b]));
}

#[test]
fn eac3_skip_second_independent_substream_id_0() {
    let a = eac3_frame_bytes(&Eac3Opts::default());
    let b = eac3_frame_bytes(&Eac3Opts::default());
    expect_eac3_skip(eac3_au(&[a, b]), "multiple E-AC-3 frames per block");
}

#[test]
fn eac3_skip_bsid_8_and_17() {
    for bsid in [8u8, 17] {
        let f = eac3_frame_bytes(&Eac3Opts {
            bsid,
            ..Default::default()
        });
        expect_eac3_skip(eac3_au(&[f]), "unsupported E-AC-3 bitstream id");
    }
}

#[test]
fn eac3_skip_reduced_sample_rate_fscod_3() {
    // numblkscod field kept at 3 so that the only defect is fscod == 3
    let f = eac3_frame_bytes(&Eac3Opts {
        fscod: 3,
        ..Default::default()
    });
    expect_eac3_skip(eac3_au(&[f]), "unsupported E-AC-3 sample rate");
}

#[test]
fn eac3_skip_first_au_fewer_than_six_blocks() {
    for numblkscod in [0u8, 1, 2] {
        let f = eac3_frame_bytes(&Eac3Opts {
            numblkscod,
            ..Default::default()
        });
        expect_eac3_skip(
            eac3_au(&[f]),
            "E-AC-3 with fewer than 6 blocks per frame is not supported",
        );
    }
}

#[test]
fn eac3_skip_truncated_compr_section() {
    // acmod 0 with compre=1: compr occupies bits 51..58, dialnorm2 59..63, compr2e at bit 64.
    // An 8-byte frame ends at bit 64, so the header is cut inside the compr section.
    // (A cut exactly inside compr itself is not representable: frames are 16-bit aligned.)
    let f = eac3_frame_bytes(&Eac3Opts {
        acmod: 0,
        compr: Some(0x40),
        compr2: Some(0x11),
        len: 8,
        ..Default::default()
    });
    expect_eac3_skip(eac3_au(&[f]), "E-AC-3 header truncated");
}

#[test]
fn eac3_skip_truncated_chanmap_in_dependent_frame() {
    // dependent frame of 8 bytes: chanmape at bit 50, chanmap bits 51..66, cut at bit 64.
    let ind = eac3_frame_bytes(&Eac3Opts::default());
    let dep = eac3_frame_bytes(&Eac3Opts {
        strmtyp: 1,
        chanmap: Some(0x0040),
        len: 8,
        ..Default::default()
    });
    expect_eac3_skip(eac3_au(&[ind, dep]), "E-AC-3 header truncated");
}

#[test]
fn eac3_skip_truncated_infomdate_bsmod_in_dependent_frame() {
    // dependent frame of 8 bytes: compr bits 51..58, chanmape 59 (0), mixmdate 60 (0),
    // infomdate 61 (1), bsmod bits 62..64: the last bit of bsmod falls past the frame end.
    let ind = eac3_frame_bytes(&Eac3Opts::default());
    let dep = eac3_frame_bytes(&Eac3Opts {
        strmtyp: 1,
        compr: Some(0x40),
        infomdate: true,
        bsmod: 5,
        len: 8,
        ..Default::default()
    });
    expect_eac3_skip(eac3_au(&[ind, dep]), "E-AC-3 header truncated");
}

// ---------------------------------------------------------------- 6. laced E-AC-3

/// Xiph lacing of several frames into one block (as in tests/laced_audio.rs).
fn xiph_lace(frames: &[Vec<u8>]) -> Vec<u8> {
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

// SPEC CHANGE (DESIGN rev 7): real MKVs lace E-AC-3; previously asserted skip.
/// One laced E-AC-3 block on track `number`; `kind` is the lacing type (1 Xiph, 2 fixed, 3 EBML).
fn laced_eac3(number: u64, pts_ms: i64, frames: &[Vec<u8>], kind: u8) -> Frame {
    let data = match kind {
        1 => xiph_lace(frames),
        2 => fixed_lace(frames),
        _ => ebml_lace(frames),
    };
    let mut f = Frame::new(number, pts_ms, data, true);
    f.lace = true;
    f.lace_kind = kind;
    f
}

/// Fixed-size lacing: count byte, then the frames (all of equal size).
fn fixed_lace(frames: &[Vec<u8>]) -> Vec<u8> {
    let mut b = vec![(frames.len() - 1) as u8];
    for f in frames {
        b.extend_from_slice(f);
    }
    b
}

/// EBML lacing: count byte, first size as unsigned vint, then signed vint size deltas.
fn ebml_lace(frames: &[Vec<u8>]) -> Vec<u8> {
    let mut b = vec![(frames.len() - 1) as u8];
    b.extend(size_vint(frames[0].len() as u64));
    for w in frames[..frames.len() - 1].windows(2) {
        b.extend(signed_vint(w[1].len() as i64 - w[0].len() as i64));
    }
    for f in frames {
        b.extend_from_slice(f);
    }
    b
}

fn signed_vint(d: i64) -> Vec<u8> {
    for len in 1..=8usize {
        let bias = (1i64 << (7 * len - 1)) - 1;
        if (-bias..=bias).contains(&d) {
            let v = ((d + bias) as u64) | (1u64 << (7 * len));
            return v.to_be_bytes()[8 - len..].to_vec();
        }
    }
    panic!("delta too large")
}

/// Video plus `audio` frames on `tracks`; probe and convert must agree. Returns the output.
fn convert_with_video(tracks: Vec<TrackSpec>, audio: Vec<Frame>) -> (Mp4, ConvertReport) {
    let mut all = vec![video_frame()];
    all.extend(audio);
    let mut specs = vec![avc_track()];
    specs.extend(tracks);
    let mkv = build_mkv(&specs, &all, &MkvOpts::default());
    let (mp4, rep) = ok_convert(&mkv);
    let p = probe(SliceSource(&mkv)).expect("probe");
    assert_eq!(p.output_size, rep.output_size, "probe output size");
    assert_eq!(p.warnings, rep.warnings, "probe warnings");
    assert_eq!(p.tracks.len(), mp4.tracks.len(), "probe track count");
    for (pt, mt) in p.tracks.iter().zip(&mp4.tracks) {
        assert_eq!(pt.sample_count, mt.sizes.len() as u64, "probe sample count");
    }
    (mp4, rep)
}

/// Track 2 kept as `n` samples of 1536 samples each at 48 kHz, with the R0 dec3 box, and no
/// warning about track 2.
fn assert_kept_at_1536(mp4: &Mp4, rep: &ConvertReport, n: usize) {
    let a = eac3_of(mp4);
    assert_eq!(a.sizes.len(), n, "every laced frame is one sample");
    assert_eq!(a.timescale, 48000);
    assert_eq!(a.durations(), vec![1536; n]);
    assert_eq!(dec3_of(mp4), vec![0x00, 0x50, 0x20, 0x0F, 0x00]);
    assert!(
        rep.warnings.iter().all(|w| !w.starts_with("track 2 (")),
        "{:?}",
        rep.warnings
    );
    assert_eq!(rep.audio_codecs, vec!["eac3"]);
}

// SPEC CHANGE (DESIGN rev 7): real MKVs lace E-AC-3; previously asserted skip.
#[test]
fn eac3_laced_xiph_with_default_duration_is_kept() {
    let mut t = eac3_track(2, "eng");
    t.default_duration_ns = Some(32_000_000);
    let blocks: Vec<Frame> = (0..10i64)
        .map(|b| laced_eac3(2, b * 96, &[r0(), r0(), r0()], 1))
        .collect();
    let (mp4, rep) = convert_with_video(vec![t], blocks);
    assert_kept_at_1536(&mp4, &rep, 30);
}

// SPEC CHANGE (DESIGN rev 7): real MKVs lace E-AC-3; previously asserted skip.
#[test]
fn eac3_laced_ebml_and_fixed_are_kept() {
    // Fixed-size lacing needs equal frame sizes; EBML also gets sizes that differ (40, 42, 40).
    let equal = vec![r0(), r0(), r0()];
    let varied = vec![
        r0(),
        eac3_frame_bytes(&Eac3Opts {
            len: 42,
            ..Default::default()
        }),
        r0(),
    ];
    for (kind, frames) in [(2u8, equal), (3u8, varied)] {
        let mut t = eac3_track(2, "eng");
        t.default_duration_ns = Some(32_000_000);
        let blocks: Vec<Frame> = (0..10i64)
            .map(|b| laced_eac3(2, b * 96, &frames, kind))
            .collect();
        let (mp4, rep) = convert_with_video(vec![t], blocks);
        assert_kept_at_1536(&mp4, &rep, 30);
    }
}

// SPEC CHANGE (DESIGN rev 7): real MKVs lace E-AC-3; previously asserted skip.
#[test]
fn eac3_laced_with_block_duration_is_kept() {
    let blocks: Vec<Frame> = (0..10i64)
        .map(|b| {
            let mut f = laced_eac3(2, b * 96, &[r0(), r0(), r0()], 1);
            f.group = true;
            f.duration_ms = Some(96);
            f
        })
        .collect();
    let (mp4, rep) = convert_with_video(vec![eac3_track(2, "eng")], blocks);
    assert_kept_at_1536(&mp4, &rep, 30);
}

// SPEC CHANGE (DESIGN rev 7): real MKVs lace E-AC-3; previously asserted skip.
#[test]
fn eac3_laced_without_any_duration_uses_fixed_frame_length() {
    let blocks: Vec<Frame> = (0..10i64)
        .map(|b| laced_eac3(2, b * 96, &[r0(), r0(), r0()], 1))
        .collect();
    let (mp4, rep) = convert_with_video(vec![eac3_track(2, "eng")], blocks);
    assert_kept_at_1536(&mp4, &rep, 30);
}

/// One laced E-AC-3 block (track 2) beside an AAC track (3): track 2 must be skipped with exactly
/// `reason`, video and AAC kept.
fn expect_laced_eac3_skip(block: Frame, reason: &str) {
    let mut t = eac3_track(2, "eng");
    t.default_duration_ns = Some(32_000_000);
    let mut audio = vec![block];
    audio.extend((0..3i64).map(|i| Frame::new(3, i * 21, payload(3, i as usize, 64), true)));
    let (mp4, rep) = convert_with_video(vec![t, aac_track_numbered(3)], audio);
    let want = format!("track 2 (A_EAC3) skipped: {reason}");
    assert!(
        rep.warnings.contains(&want),
        "want {want:?}, got {:?}",
        rep.warnings
    );
    assert_eq!(
        mp4.tracks
            .iter()
            .map(|t| t.entry_type.as_str())
            .collect::<Vec<_>>(),
        vec!["avc1", "mp4a"],
        "E-AC-3 absent, video and AAC kept"
    );
}

// SPEC CHANGE (DESIGN rev 7): real MKVs lace E-AC-3; previously asserted skip.
#[test]
fn eac3_laced_bad_frame_inside_block_skips_track() {
    let mut bad_sync = r0();
    bad_sync[0] = 0x0C;
    expect_laced_eac3_skip(laced_eac3(2, 0, &[r0(), bad_sync], 1), SYNC_LOST);
    let fewer_blocks = eac3_frame_bytes(&Eac3Opts {
        numblkscod: 0,
        ..Default::default()
    });
    expect_laced_eac3_skip(laced_eac3(2, 0, &[r0(), fewer_blocks], 1), FEWER_THAN_SIX);
}

// SPEC CHANGE (DESIGN rev 7): real MKVs lace E-AC-3; previously asserted skip.
#[test]
fn eac3_laced_multi_audio_three_tracks_kept() {
    let mut tracks = Vec::new();
    let mut audio = Vec::new();
    for (n, lang) in [(2u64, "eng"), (3, "fra"), (4, "deu")] {
        let mut t = eac3_track(n, lang);
        t.default_duration_ns = Some(32_000_000);
        tracks.push(t);
        audio.extend((0..10i64).map(|b| laced_eac3(n, b * 96, &[r0(), r0(), r0()], 1)));
    }
    audio.sort_by_key(|f| (f.pts_ms, f.track));
    let (mp4, rep) = convert_with_video(tracks, audio);
    assert_eq!(
        mp4.tracks.iter().map(|t| t.id).collect::<Vec<_>>(),
        vec![1, 2, 3, 4]
    );
    for t in &mp4.tracks[1..] {
        assert_eq!(t.entry_type, "ec-3");
        assert_eq!(t.sizes.len(), 30, "every laced frame kept");
        assert_eq!(t.durations(), vec![1536; 30]);
    }
    assert_eq!(
        mp4.tracks[1..]
            .iter()
            .map(|t| t.language.as_str())
            .collect::<Vec<_>>(),
        vec!["eng", "fra", "deu"]
    );
    assert_eq!(alt_groups(&mp4), vec![0, 1, 1, 1]);
    assert!(
        rep.warnings.iter().all(|w| !w.contains("A_EAC3")),
        "{:?}",
        rep.warnings
    );
    assert_eq!(rep.audio_codecs, vec!["eac3"; 3]);
}

// Unchanged behaviour: a malformed lace header is still skipped as laced.
#[test]
fn eac3_laced_malformed_lace_header_still_skipped_as_laced() {
    // Xiph count byte says 3 frames, but the size of frame 1 never ends (0xFF, then end of block).
    let mut block = Frame::new(2, 0, vec![0x02, 0xFF], true);
    block.lace = true;
    block.lace_kind = 1;
    expect_laced_eac3_skip(block, "laced blocks are not supported");
}

// ---------------------------------------------------------------- 7. timing (DESIGN rev 4)

/// `n` one-AU samples at 32 ms spacing on track 2; sample `bad.0` is replaced by `bad.1`.
fn timing_frames(n: usize, bad: Option<(usize, Vec<u8>)>) -> Vec<Frame> {
    (0..n)
        .map(|i| {
            let au = match &bad {
                Some((k, b)) if *k == i => b.clone(),
                _ => eac3_au(&[r0()]),
            };
            Frame::new(2, i as i64 * 32, au, true)
        })
        .collect()
}

/// Video plus E-AC-3 track 2 built from `frames`; the E-AC-3 track must be skipped with `reason`.
fn assert_eac3_track_skipped(frames: Vec<Frame>, default_ms: Option<u64>, reason: &str) {
    let mut t = eac3_track(2, "eng");
    t.default_duration_ns = default_ms.map(|ms| ms * 1_000_000);
    let mut all = vec![video_frame()];
    all.extend(frames);
    let (mp4, rep) = ok_convert(&build_mkv(&[avc_track(), t], &all, &MkvOpts::default()));
    let want = format!("track 2 (A_EAC3) skipped: {reason}");
    assert!(
        rep.warnings.contains(&want),
        "want {want:?}, got {:?}",
        rep.warnings
    );
    assert_eq!(mp4.tracks.len(), 1, "only the video track remains");
    assert!(mp4.tracks.iter().all(|t| t.entry_type != "ec-3"));
}

const FEWER_THAN_SIX: &str = "E-AC-3 with fewer than 6 blocks per frame is not supported";
const SYNC_LOST: &str = "E-AC-3 frame sync lost";

fn one_block() -> Vec<u8> {
    eac3_au(&[eac3_frame_bytes(&Eac3Opts {
        numblkscod: 0,
        ..Default::default()
    })])
}

#[test]
fn eac3_timing_six_block_samples_have_1536_durations() {
    let mut all = vec![video_frame()];
    all.extend(timing_frames(20, None));
    let (mp4, rep) = ok_convert(&build_mkv(
        &[avc_track(), eac3_track(2, "eng")],
        &all,
        &MkvOpts::default(),
    ));
    let a = eac3_of(&mp4);
    assert_eq!(a.durations(), vec![1536; 20]);
    assert_eq!(a.media_duration, 20 * 1536);
    assert!(
        rep.warnings.iter().all(|w| !w.contains("A_EAC3")),
        "{:?}",
        rep.warnings
    );
}

#[test]
fn eac3_timing_one_block_last_sample_skips_track_with_and_without_default_duration() {
    for default_ms in [None, Some(32)] {
        assert_eac3_track_skipped(
            timing_frames(2, Some((1, one_block()))),
            default_ms,
            FEWER_THAN_SIX,
        );
    }
}

#[test]
fn eac3_timing_one_block_in_middle_skips_track() {
    assert_eac3_track_skipped(
        timing_frames(50, Some((25, one_block()))),
        None,
        FEWER_THAN_SIX,
    );
}

#[test]
fn eac3_timing_middle_bad_syncword_skips_track() {
    let mut bad = r0();
    bad[0] = 0x00;
    assert_eac3_track_skipped(
        timing_frames(50, Some((10, eac3_au(&[bad])))),
        None,
        SYNC_LOST,
    );
}

#[test]
fn eac3_timing_middle_sample_under_six_bytes_skips_track() {
    let bad = vec![0x0B, 0x77, 0x00, 0x00];
    assert_eac3_track_skipped(timing_frames(50, Some((10, bad))), None, SYNC_LOST);
}

#[test]
fn eac3_timing_middle_fscod_3_skips_track() {
    let bad = eac3_au(&[eac3_frame_bytes(&Eac3Opts {
        fscod: 3,
        ..Default::default()
    })]);
    assert_eac3_track_skipped(timing_frames(50, Some((10, bad))), None, FEWER_THAN_SIX);
}

#[test]
fn eac3_timing_one_second_gap_is_preserved() {
    let pts = [0i64, 32, 64, 1064, 1096, 1128];
    let mut all = vec![video_frame()];
    all.extend(
        pts.iter()
            .map(|p| Frame::new(2, *p, eac3_au(&[r0()]), true)),
    );
    let (mp4, _) = ok_convert(&build_mkv(
        &[avc_track(), eac3_track(2, "eng")],
        &all,
        &MkvOpts::default(),
    ));
    let a = eac3_of(&mp4);
    assert_eq!(a.sizes.len(), pts.len());
    let pres = a.presentation_ms();
    assert!(pres[0].abs() < 1.0, "{pres:?}");
    assert!(
        (pres[3] - 1064.0).abs() < 1.0,
        "the 1 s gap must be kept: {pres:?}"
    );
}

#[test]
fn eac3_timing_unsorted_timestamps_handled_like_aac() {
    let pts: [i64; 8] = [0, 64, 32, 96, 160, 128, 192, 224];
    let size = |i: usize| 40 + 2 * i; // distinct, even frame lengths
    let eac3: Vec<Frame> = pts
        .iter()
        .enumerate()
        .map(|(i, p)| {
            let f = eac3_frame_bytes(&Eac3Opts {
                len: size(i),
                ..Default::default()
            });
            Frame::new(2, *p, eac3_au(&[f]), true)
        })
        .collect();
    let aac: Vec<Frame> = pts
        .iter()
        .enumerate()
        .map(|(i, p)| Frame::new(2, *p, payload(2, i, size(i)), true))
        .collect();
    let mut e_all = vec![video_frame()];
    e_all.extend(eac3);
    let mut a_all = vec![video_frame()];
    a_all.extend(aac);
    let (e_mp4, _) = ok_convert(&build_mkv(
        &[avc_track(), eac3_track(2, "eng")],
        &e_all,
        &MkvOpts::default(),
    ));
    let (a_mp4, _) = ok_convert(&build_mkv(
        &[avc_track(), aac_track()],
        &a_all,
        &MkvOpts::default(),
    ));
    let a_track = a_mp4
        .tracks
        .iter()
        .find(|t| t.entry_type == "mp4a")
        .expect("aac track");
    assert_eq!(eac3_of(&e_mp4).sizes.len(), 8);
    assert_eq!(eac3_of(&e_mp4).sizes, a_track.sizes);
}

/// Counts every `read_at` call made by the converter.
struct CountingSource<'a> {
    inner: SliceSource<'a>,
    reads: Rc<Cell<usize>>,
}
impl Source for CountingSource<'_> {
    fn len(&self) -> u64 {
        self.inner.len()
    }
    fn read_at(&mut self, offset: u64, buf: &mut [u8]) -> Result<()> {
        self.reads.set(self.reads.get() + 1);
        self.inner.read_at(offset, buf)
    }
}

#[test]
fn eac3_timing_source_read_count_is_bounded() {
    let n: usize = 2000;
    let mut all = vec![video_frame()];
    all.extend(timing_frames(n, None));
    let mkv = build_mkv(
        &[avc_track(), eac3_track(2, "eng")],
        &all,
        &MkvOpts::default(),
    );
    let reads = Rc::new(Cell::new(0usize));
    let mut out = Vec::new();
    convert(
        CountingSource {
            inner: SliceSource(&mkv),
            reads: Rc::clone(&reads),
        },
        &mut out,
        &ConvertOptions::default(),
        &mut |_| {},
    )
    .expect("convert");
    let mp4 = Mp4::parse(out);
    assert_eq!(eac3_of(&mp4).sizes.len(), n, "every access unit kept");
    assert!(
        reads.get() <= n + 64,
        "source reads {} for {n} samples (limit {})",
        reads.get(),
        n + 64
    );
}

// ---------------------------------------------------------------- 8. multi-audio

fn alt_groups(mp4: &Mp4) -> Vec<u16> {
    mp4.tracks.iter().map(|t| t.alternate_group).collect()
}

#[test]
fn multi_audio_three_eac3_languages_counts_ids_and_alternate_group() {
    let mut all = vec![video_frame()];
    for n in 2..=4u64 {
        all.extend((0..5).map(|i| Frame::new(n, i * 32, eac3_au(&[r0()]), true)));
    }
    let mkv = build_mkv(
        &[
            avc_track(),
            eac3_track(2, "eng"),
            eac3_track(3, "fra"),
            eac3_track(4, "deu"),
        ],
        &all,
        &MkvOpts::default(),
    );
    let (mp4, rep) = ok_convert(&mkv);
    assert_eq!(mp4.tracks.len(), 4);
    assert_eq!(
        mp4.tracks.iter().map(|t| t.id).collect::<Vec<_>>(),
        vec![1, 2, 3, 4]
    );
    for t in &mp4.tracks[1..] {
        assert_eq!(t.entry_type, "ec-3");
        assert_eq!(t.sizes.len(), 5, "every audio sample kept");
    }
    assert_eq!(
        mp4.tracks[1..]
            .iter()
            .map(|t| t.language.as_str())
            .collect::<Vec<_>>(),
        vec!["eng", "fra", "deu"]
    );
    assert_eq!(alt_groups(&mp4), vec![0, 1, 1, 1]);
    assert_eq!(rep.audio_codecs, vec!["eac3"; 3]);
}

#[test]
fn multi_audio_h264_aac_opus_eac3() {
    let mut all = vec![video_frame()];
    all.extend((0..5).map(|i| Frame::new(2, i * 21, payload(2, i as usize, 64), true)));
    all.extend((0..5).map(|i| Frame::new(3, i * 20, vec![0xF8, 1, 2], true)));
    all.extend((0..5).map(|i| Frame::new(4, i * 32, eac3_au(&[r0()]), true)));
    let opus = TrackSpec::audio(3, "A_OPUS", opus_head(2, 312, 48000, 0, 0, &[]), 48000.0, 2);
    let mkv = build_mkv(
        &[avc_track(), aac_track(), opus, eac3_track(4, "eng")],
        &all,
        &MkvOpts::default(),
    );
    let (mp4, _) = ok_convert(&mkv);
    assert_eq!(
        mp4.tracks
            .iter()
            .map(|t| t.entry_type.as_str())
            .collect::<Vec<_>>(),
        vec!["avc1", "mp4a", "Opus", "ec-3"]
    );
    assert_eq!(alt_groups(&mp4), vec![0, 1, 1, 1]);
}

#[test]
fn multi_audio_dts_dropped_others_kept_with_exact_warning() {
    let mut all = vec![video_frame()];
    all.extend((0..3).map(|i| Frame::new(2, i * 32, eac3_au(&[r0()]), true)));
    all.push(Frame::new(3, 0, payload(3, 0, 20), true));
    all.extend((0..3).map(|i| Frame::new(4, i * 21, payload(4, i as usize, 64), true)));
    let dts = TrackSpec::audio(3, "A_DTS", vec![], 48000.0, 6);
    let mkv = build_mkv(
        &[
            avc_track(),
            eac3_track(2, "eng"),
            dts,
            aac_track_numbered(4),
        ],
        &all,
        &MkvOpts::default(),
    );
    let (mp4, rep) = ok_convert(&mkv);
    assert!(
        rep.warnings
            .contains(&"track 3 (A_DTS) skipped: unsupported codec".to_string()),
        "{:?}",
        rep.warnings
    );
    assert_eq!(
        mp4.tracks
            .iter()
            .map(|t| t.entry_type.as_str())
            .collect::<Vec<_>>(),
        vec!["avc1", "ec-3", "mp4a"]
    );
    assert_eq!(alt_groups(&mp4), vec![0, 1, 1]);
}

fn aac_track_numbered(number: u64) -> TrackSpec {
    TrackSpec::audio(number, "A_AAC", ASC_LC_48K_STEREO.to_vec(), 48000.0, 2)
}

#[test]
fn multi_audio_two_audio_tracks_share_alternate_group_1() {
    let mut all = vec![video_frame()];
    all.extend((0..3).map(|i| Frame::new(2, i * 32, eac3_au(&[r0()]), true)));
    all.extend((0..3).map(|i| Frame::new(3, i * 21, payload(3, i as usize, 64), true)));
    let mkv = build_mkv(
        &[avc_track(), eac3_track(2, "eng"), aac_track_numbered(3)],
        &all,
        &MkvOpts::default(),
    );
    let (mp4, _) = ok_convert(&mkv);
    assert_eq!(mp4.tracks.len(), 3, "video and two audio tracks");
    assert_eq!(alt_groups(&mp4), vec![0, 1, 1]);
}

#[test]
fn multi_audio_single_audio_track_has_alternate_group_0() {
    let mut all = vec![video_frame()];
    all.extend((0..3).map(|i| Frame::new(2, i * 32, eac3_au(&[r0()]), true)));
    let mkv = build_mkv(
        &[avc_track(), eac3_track(2, "eng")],
        &all,
        &MkvOpts::default(),
    );
    let (mp4, _) = ok_convert(&mkv);
    assert_eq!(mp4.tracks.len(), 2, "video and one E-AC-3 track");
    assert_eq!(alt_groups(&mp4), vec![0, 0]);
}

#[test]
fn multi_audio_video_only_file_has_alternate_group_0() {
    let mkv = build_mkv(&[avc_track()], &[video_frame()], &MkvOpts::default());
    let (mp4, _) = ok_convert(&mkv);
    assert_eq!(alt_groups(&mp4), vec![0]);
}

#[test]
fn multi_audio_probe_and_convert_agree_on_three_eac3() {
    let mut all = vec![video_frame()];
    for n in 2..=4u64 {
        all.extend((0..5).map(|i| Frame::new(n, i * 32, eac3_au(&[r0()]), true)));
    }
    let mkv = build_mkv(
        &[
            avc_track(),
            eac3_track(2, "eng"),
            eac3_track(3, "fra"),
            eac3_track(4, "deu"),
        ],
        &all,
        &MkvOpts::default(),
    );
    let p = probe(SliceSource(&mkv)).expect("probe");
    let (mp4, r) = ok_convert(&mkv);
    assert_eq!(p.output_size, r.output_size, "output size");
    assert_eq!(p.output_size, mp4.data.len() as u64, "output size vs bytes");
    assert_eq!(p.warnings, r.warnings, "warnings");
    assert_eq!(p.tracks.len(), mp4.tracks.len(), "track count");
    for (pt, mt) in p.tracks.iter().zip(&mp4.tracks) {
        assert_eq!(pt.sample_count, mt.sizes.len() as u64, "sample count");
        assert_eq!(pt.language, mt.language, "language");
    }
    let audio: Vec<String> = p
        .tracks
        .iter()
        .filter(|t| t.kind == TrackKind::Audio)
        .map(|t| t.codec.clone())
        .collect();
    assert_eq!(audio, vec!["eac3".to_string(); 3]);
    assert_eq!(audio, r.audio_codecs);
}
