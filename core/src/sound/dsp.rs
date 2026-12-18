use super::StereoSample;

use serde::{Deserialize, Serialize};

const PI: f32 = std::f32::consts::PI;

/// Cutoff frequency (Hz) for the 1st-order output DC-blocking high-pass filter.
/// Matches the GBA's AC-coupled output capacitor (~14 Hz, comparable to mGBA's blip_buf HPF).
const DC_BLOCK_CUTOFF_HZ: f32 = 14.0;

pub trait Resampler {
    fn feed(&mut self, s: &StereoSample<f32>, output: &mut Vec<StereoSample<f32>>);
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct CosineResampler {
    last_in_sample: StereoSample<f32>,
    phase: f32,
    pub in_freq: f32,
    out_freq: f32,
}

#[inline]
fn cosine_interpolation(y1: f32, y2: f32, phase: f32) -> f32 {
    let mu2 = (1.0 - (PI * phase).cos()) / 2.0;
    y1 * (1.0 - mu2) + y2 * mu2
}

impl Resampler for CosineResampler {
    fn feed(&mut self, s: &StereoSample<f32>, output: &mut Vec<StereoSample<f32>>) {
        while self.phase < 1.0 {
            let left = cosine_interpolation(self.last_in_sample[0], s[0], self.phase);
            let right = cosine_interpolation(self.last_in_sample[1], s[1], self.phase);
            output.push([left, right]);
            self.phase += self.in_freq / self.out_freq;
        }
        self.phase -= 1.0;
        self.last_in_sample = *s;
    }
}

impl CosineResampler {
    pub fn new(in_freq: f32, out_freq: f32) -> CosineResampler {
        CosineResampler {
            last_in_sample: Default::default(),
            phase: 0.0,
            in_freq,
            out_freq,
        }
    }
}

/// First-order stereo DC-blocking high-pass filter modeling the GBA's AC-coupled output capacitor.
///
/// Transfer function: `H(z) = (1 - z^-1) / (1 - r * z^-1)`, implemented via capacitor charge state:
/// `out = x - cap; cap = x - out * r`.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct DcBlocker {
    capacitor: StereoSample<f32>,
    charge_factor: f32,
}

impl DcBlocker {
    pub fn new(sample_rate: f32) -> Self {
        let charge_factor = (-2.0 * PI * DC_BLOCK_CUTOFF_HZ / sample_rate.max(1.0)).exp();
        Self {
            capacitor: [0.0, 0.0],
            charge_factor,
        }
    }

    #[inline]
    pub fn process(&mut self, sample: StereoSample<f32>) -> StereoSample<f32> {
        let mut out = [0.0f32; 2];
        for ch in 0..2 {
            let y = sample[ch] - self.capacitor[ch];
            self.capacitor[ch] = sample[ch] - y * self.charge_factor;
            out[ch] = y;
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cosine_interpolation_advances_monotonically_from_y1_to_y2() {
        let y1 = 10.0;
        let y2 = 20.0;
        assert!((cosine_interpolation(y1, y2, 0.0) - 10.0).abs() < 1e-6);
        assert!((cosine_interpolation(y1, y2, 0.5) - 15.0).abs() < 1e-6);
        assert!((cosine_interpolation(y1, y2, 1.0) - 20.0).abs() < 1e-6);

        let mut prev = cosine_interpolation(y1, y2, 0.0);
        for i in 1..=16 {
            let cur = cosine_interpolation(y1, y2, i as f32 / 16.0);
            assert!(cur >= prev, "interpolation must be monotonic y1 -> y2");
            prev = cur;
        }
    }

    #[test]
    fn cosine_resampler_preserves_monotonic_ramp() {
        let mut resampler = CosineResampler::new(32768.0, 44100.0);
        let mut out = Vec::new();
        for i in 0..64 {
            let v = i as f32 * 10.0;
            resampler.feed(&[v, -v], &mut out);
        }
        // Skip first 2 startup samples (from 0 -> 0) and verify strict monotonicity.
        for w in out[2..].windows(2) {
            assert!(
                w[1][0] >= w[0][0] - 1e-4,
                "ramp reversed: {} -> {}",
                w[0][0],
                w[1][0]
            );
            assert!(
                w[1][1] <= w[0][1] + 1e-4,
                "negative ramp reversed: {} -> {}",
                w[0][1],
                w[1][1]
            );
        }
    }

    #[test]
    fn dc_blocker_removes_dc_and_passes_audio_tone() {
        let sr = 44100.0;
        let mut hpf = DcBlocker::new(sr);

        // Feed pure DC = 100.0 for 0.25s => output must decay close to 0.
        let mut last = [0.0, 0.0];
        for _ in 0..(sr as usize / 4) {
            last = hpf.process([100.0, -50.0]);
        }
        assert!(last[0].abs() < 1e-2, "DC did not decay: {}", last[0]);
        assert!(last[1].abs() < 1e-2, "DC did not decay: {}", last[1]);

        // Feed 440 Hz sine + 200.0 DC offset => DC mean vanishes while sine amplitude stays > 99%.
        let mut hpf2 = DcBlocker::new(sr);
        let mut tail = Vec::new();
        for i in 0..(sr as usize / 2) {
            let s = 200.0 + 100.0 * (2.0 * PI * 440.0 * i as f32 / sr).sin();
            let y = hpf2.process([s, s]);
            if i >= sr as usize / 4 {
                tail.push(y[0]);
            }
        }
        let mean = tail.iter().sum::<f32>() / tail.len() as f32;
        let peak = tail.iter().map(|v| v.abs()).fold(0.0f32, f32::max);
        assert!(mean.abs() < 0.5, "DC offset remained: {}", mean);
        assert!(
            peak > 99.0 && peak < 101.0,
            "440Hz tone attenuated: {}",
            peak
        );
    }
}
