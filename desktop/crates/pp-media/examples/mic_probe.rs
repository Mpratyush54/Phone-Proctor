//! Real-device microphone probe: records the default input device through the same capture path
//! the exam app publishes (pp_media::microphone, 48 kHz mono i16, drained in 10 ms frames), prints
//! the level once a second and writes the samples as a WAV file. Feed the file to the AI worker's
//! voice check with `python tools/voice_probe.py <file>` to see what it would hear.
//!
//!     cargo run -p pp-media --features microphone --example mic_probe -- 6 out.wav

use std::io::Write;
use std::time::{Duration, Instant};

use pp_media::microphone::Microphone;

fn main() {
    let mut args = std::env::args().skip(1);
    let seconds: u64 = args.next().and_then(|s| s.parse().ok()).unwrap_or(5);
    let out = args.next().unwrap_or_else(|| "mic_probe.wav".into());
    if !Microphone::available() {
        eprintln!("no input device");
        std::process::exit(2);
    }
    let mic = Microphone::new();
    if let Err(error) = mic.start() {
        eprintln!("microphone: {error}");
        std::process::exit(2);
    }
    let started = Instant::now();
    let mut all: Vec<i16> = Vec::new();
    let mut second: Vec<i16> = Vec::new();
    while started.elapsed() < Duration::from_secs(seconds) {
        if let Some(chunk) = mic.read() {
            second.extend_from_slice(&chunk.samples);
            all.extend_from_slice(&chunk.samples);
        }
        if second.len() >= pp_media::frame::AUDIO_RATE as usize {
            report(&second);
            second.clear();
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    mic.stop();
    report(&second);
    println!("total {} samples ({:.2} s of audio in {:.2} s)", all.len(), all.len() as f64 / pp_media::frame::AUDIO_RATE as f64, started.elapsed().as_secs_f64());
    write_wav(&out, &all).expect("write wav");
    println!("wrote {out}");
}

fn report(samples: &[i16]) {
    if samples.is_empty() {
        return;
    }
    let peak = samples.iter().map(|s| (*s as i32).abs()).max().unwrap_or(0);
    let rms = (samples.iter().map(|s| (*s as f64 / 32768.0).powi(2)).sum::<f64>() / samples.len() as f64).sqrt();
    println!("{} samples  peak {peak}  rms {:.5} ({:.1} dBFS)", samples.len(), rms, 20.0 * rms.max(1e-9).log10());
}

fn write_wav(path: &str, samples: &[i16]) -> std::io::Result<()> {
    let mut f = std::fs::File::create(path)?;
    let data = samples.len() as u32 * 2;
    f.write_all(b"RIFF")?;
    f.write_all(&(36 + data).to_le_bytes())?;
    f.write_all(b"WAVEfmt ")?;
    f.write_all(&16u32.to_le_bytes())?;
    f.write_all(&1u16.to_le_bytes())?;
    f.write_all(&1u16.to_le_bytes())?;
    f.write_all(&pp_media::frame::AUDIO_RATE.to_le_bytes())?;
    f.write_all(&(pp_media::frame::AUDIO_RATE * 2).to_le_bytes())?;
    f.write_all(&2u16.to_le_bytes())?;
    f.write_all(&16u16.to_le_bytes())?;
    f.write_all(b"data")?;
    f.write_all(&data.to_le_bytes())?;
    for s in samples {
        f.write_all(&s.to_le_bytes())?;
    }
    Ok(())
}
