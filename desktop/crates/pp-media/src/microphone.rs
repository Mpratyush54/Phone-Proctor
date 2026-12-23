//! Microphone capture for the live microphone track (only when the exam policy asks for audio and the
//! candidate consented). The device is opened on its own thread (audio streams are not `Send` on
//! every OS) only while the track is published, and closed as soon as it is withdrawn. Audio is
//! down-mixed to mono and resampled to 48 kHz; the publisher drains it in 10 ms frames.

use std::collections::VecDeque;
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::frame::{AudioChunk, AUDIO_CHUNK, AUDIO_RATE};

/// At most this much unsent audio is kept (older audio is dropped, never sent late).
const MAX_BUFFERED: usize = AUDIO_RATE as usize / 2;

/// Down-mix interleaved samples to mono and resample them to 48 kHz (linear interpolation), keeping
/// the fractional position between calls so chunks join without clicks.
pub struct Resampler {
    rate: u32,
    channels: usize,
    position: f64,
    last: f32,
}

impl Resampler {
    pub fn new(rate: u32, channels: usize) -> Resampler {
        Resampler { rate: rate.max(1), channels: channels.max(1), position: 0.0, last: 0.0 }
    }

    pub fn push(&mut self, interleaved: &[f32], out: &mut Vec<i16>) {
        let mono: Vec<f32> = interleaved.chunks(self.channels).map(|frame| frame.iter().sum::<f32>() / frame.len() as f32).collect();
        let step = self.rate as f64 / AUDIO_RATE as f64;
        // position is measured from the sample before this chunk (`last`).
        while self.position < mono.len() as f64 {
            let i = self.position.floor() as usize;
            let frac = (self.position - i as f64) as f32;
            let a = if i == 0 { self.last } else { mono[i - 1] };
            let b = mono[i];
            let value = a + (b - a) * frac;
            out.push((value.clamp(-1.0, 1.0) * i16::MAX as f32) as i16);
            self.position += step;
        }
        self.position -= mono.len() as f64;
        if let Some(last) = mono.last() {
            self.last = *last;
        }
    }
}

enum Command {
    Start(mpsc::Sender<Result<(), String>>),
    Stop,
}

/// The default input device, opened on demand.
pub struct Microphone {
    commands: mpsc::Sender<Command>,
    buffer: Arc<Mutex<VecDeque<i16>>>,
}

impl Default for Microphone {
    fn default() -> Self {
        Self::new()
    }
}

impl Microphone {
    pub fn new() -> Microphone {
        let (commands, rx) = mpsc::channel();
        let buffer = Arc::new(Mutex::new(VecDeque::new()));
        let shared = buffer.clone();
        std::thread::Builder::new().name("microphone".into()).spawn(move || device_thread(rx, shared)).expect("microphone thread");
        Microphone { commands, buffer }
    }

    /// Whether this computer has an input device at all.
    pub fn available() -> bool {
        use cpal::traits::HostTrait;
        cpal::default_host().default_input_device().is_some()
    }

    pub fn start(&self) -> Result<(), String> {
        let (tx, rx) = mpsc::channel();
        self.commands.send(Command::Start(tx)).map_err(|_| "microphone thread stopped".to_string())?;
        rx.recv_timeout(Duration::from_secs(10)).map_err(|_| "the microphone did not open in time".to_string())?
    }

    pub fn stop(&self) {
        let _ = self.commands.send(Command::Stop);
        self.buffer.lock().unwrap().clear();
    }

    /// All whole 10 ms frames captured since the last read, or None when there are none yet.
    pub fn read(&self) -> Option<AudioChunk> {
        let mut buffer = self.buffer.lock().unwrap();
        let whole = buffer.len() / AUDIO_CHUNK * AUDIO_CHUNK;
        if whole == 0 {
            return None;
        }
        Some(AudioChunk { samples: buffer.drain(..whole).collect() })
    }
}

fn device_thread(rx: mpsc::Receiver<Command>, buffer: Arc<Mutex<VecDeque<i16>>>) {
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    let mut stream: Option<cpal::Stream> = None;
    while let Ok(command) = rx.recv() {
        match command {
            Command::Stop => stream = None,
            Command::Start(reply) => {
                if stream.is_some() {
                    let _ = reply.send(Ok(()));
                    continue;
                }
                let opened = (|| -> Result<cpal::Stream, String> {
                    let device = cpal::default_host().default_input_device().ok_or("no microphone")?;
                    let config = device.default_input_config().map_err(|e| e.to_string())?;
                    let format = config.sample_format();
                    let config: cpal::StreamConfig = config.into();
                    let resampler = Arc::new(Mutex::new(Resampler::new(config.sample_rate.0, config.channels as usize)));
                    let sink = buffer.clone();
                    let feed = move |samples: &[f32]| {
                        let mut out = Vec::with_capacity(samples.len());
                        resampler.lock().unwrap().push(samples, &mut out);
                        let mut b = sink.lock().unwrap();
                        b.extend(out);
                        let excess = b.len().saturating_sub(MAX_BUFFERED);
                        b.drain(..excess);
                    };
                    let error = |e: cpal::StreamError| log::warn!("microphone: {e}");
                    let stream = match format {
                        cpal::SampleFormat::F32 => device.build_input_stream(&config, move |d: &[f32], _: &_| feed(d), error, None),
                        cpal::SampleFormat::I16 => device.build_input_stream(&config, move |d: &[i16], _: &_| feed(&d.iter().map(|s| *s as f32 / 32768.0).collect::<Vec<_>>()), error, None),
                        cpal::SampleFormat::U16 => device.build_input_stream(&config, move |d: &[u16], _: &_| feed(&d.iter().map(|s| (*s as f32 - 32768.0) / 32768.0).collect::<Vec<_>>()), error, None),
                        other => return Err(format!("unsupported microphone format {other:?}")),
                    }
                    .map_err(|e| e.to_string())?;
                    stream.play().map_err(|e| e.to_string())?;
                    Ok(stream)
                })();
                match opened {
                    Ok(s) => {
                        stream = Some(s);
                        let _ = reply.send(Ok(()));
                    }
                    Err(e) => {
                        let _ = reply.send(Err(e));
                    }
                }
            }
        }
    }
    drop(stream);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forty_eight_khz_mono_passes_through_one_sample_late() {
        let mut r = Resampler::new(48_000, 1);
        let mut out = vec![];
        r.push(&[0.25, 0.5, -0.5, 1.0], &mut out);
        r.push(&[0.0], &mut out);
        assert_eq!(out, vec![0, 8191, 16383, -16383, 32767]);
    }

    #[test]
    fn stereo_is_mixed_down_and_44_1_khz_resampled_to_the_right_length() {
        let mut r = Resampler::new(44_100, 2);
        let mut out = vec![];
        let second: Vec<f32> = (0..44_100).flat_map(|i| { let v = (i as f32 / 44_100.0 * 440.0 * std::f32::consts::TAU).sin() * 0.5; [v, v] }).collect();
        for chunk in second.chunks(882) {
            r.push(chunk, &mut out);
        }
        assert!((47_990..=48_010).contains(&out.len()), "{}", out.len());
        assert!(out.iter().all(|s| s.abs() <= 16_400), "the mix keeps the level");
        let mut left_only = vec![];
        let mut mix = Resampler::new(48_000, 2);
        mix.push(&[1.0, 0.0], &mut left_only);
        mix.push(&[1.0, 0.0], &mut left_only);
        assert_eq!(left_only, vec![0, 16383]);
    }

    #[test]
    fn sixteen_khz_is_upsampled_three_times() {
        let mut r = Resampler::new(16_000, 1);
        let mut out = vec![];
        r.push(&[0.3; 160], &mut out);
        assert_eq!(out.len(), 480);
    }
}
