import { scheduleFallbackAudioBuffer } from './audioRingBuffer';

// 1-sample silent PCM WAV (44100 Hz, 8-bit mono) to bypass the iOS hardware Silent switch.
const SILENT_WAV_DATA_URI =
  'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';

export type AudioEngineState = 'uninitialized' | 'suspended' | 'running' | 'muted' | 'error';

export type AudioStateListener = (state: AudioEngineState) => void;

interface AudioSessionLike {
  type: string;
}

type NavigatorWithAudioSession = Navigator & {
  audioSession?: AudioSessionLike;
};

type WindowWithWebkitAudio = Window & {
  webkitAudioContext?: typeof AudioContext;
};

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private workletLoading: Promise<void> | null = null;
  private useFallback = false;
  private fallbackPlaybackHead = 0;
  private silentAudioEl: HTMLAudioElement | null = null;
  private silentUnlocked = false;
  private muted = false;
  private volume = 1.0;
  private readonly listeners = new Set<AudioStateListener>();

  onStateChange(listener: AudioStateListener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => this.listeners.delete(listener);
  }

  private emitState(): void {
    const state = this.getState();
    for (const listener of this.listeners) {
      listener(state);
    }
  }

  getState(): AudioEngineState {
    if (!this.ctx) return 'uninitialized';
    if (this.muted) return 'muted';
    if (this.ctx.state === 'running') return 'running';
    if (this.ctx.state === 'suspended') return 'suspended';
    return 'error';
  }

  getSampleRate(): number {
    return this.ctx?.sampleRate ?? 48_000;
  }

  isMuted(): boolean {
    return this.muted;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.applyGain();
    this.emitState();
  }

  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(1, volume));
    this.applyGain();
  }

  getVolume(): number {
    return this.volume;
  }

  private applyGain(): void {
    if (!this.gainNode || !this.ctx) return;
    const target = this.muted ? 0 : this.volume;
    this.gainNode.gain.setTargetAtTime(target, this.ctx.currentTime, 0.01);
  }

  /**
   * Must be called synchronously inside a direct user gesture (click / touchend / pointerup)
   * so iOS Safari unlocks both the Web Audio context and the playback audio session.
   */
  unlockFromUserGesture(): Promise<void> {
    this.configureIosAudioSession();
    this.unlockIosSilentSwitch();

    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext || (window as WindowWithWebkitAudio).webkitAudioContext;
      if (!AudioCtx) {
        this.emitState();
        return Promise.resolve();
      }
      this.ctx = new AudioCtx({ latencyHint: 'interactive' });
      this.gainNode = this.ctx.createGain();
      this.gainNode.gain.value = this.muted ? 0 : this.volume;
      this.gainNode.connect(this.ctx.destination);
      this.ctx.onstatechange = () => this.emitState();
    }

    const resumePromise =
      this.ctx.state !== 'running'
        ? this.ctx.resume().catch(() => {
            // Safari may still keep suspended until next gesture; surface via state.
          })
        : Promise.resolve();

    const workletPromise = this.ensureWorkletLoaded();

    return Promise.all([resumePromise, workletPromise]).then(() => {
      this.emitState();
    });
  }

  private configureIosAudioSession(): void {
    try {
      const nav = navigator as NavigatorWithAudioSession;
      if (nav.audioSession && 'type' in nav.audioSession) {
        nav.audioSession.type = 'playback';
      }
    } catch {
      // Feature-detected; ignore unsupported browsers.
    }
  }

  private unlockIosSilentSwitch(): void {
    if (this.silentUnlocked) return;
    try {
      if (!this.silentAudioEl) {
        const audio = document.createElement('audio');
        audio.setAttribute('playsinline', '');
        audio.setAttribute('webkit-playsinline', '');
        audio.preload = 'auto';
        audio.src = SILENT_WAV_DATA_URI;
        this.silentAudioEl = audio;
      }
      const playPromise = this.silentAudioEl.play();
      if (playPromise && typeof playPromise.then === 'function') {
        playPromise
          .then(() => {
            this.silentUnlocked = true;
          })
          .catch(() => {
            // Ignore if browser blocks; we will retry on next user gesture.
          });
      }
    } catch {
      // Ignore fallback failures.
    }
  }

  private ensureWorkletLoaded(): Promise<void> {
    if (!this.ctx || !this.gainNode) return Promise.resolve();
    if (this.workletNode || this.useFallback) return Promise.resolve();
    if (this.workletLoading) return this.workletLoading;

    if (!this.ctx.audioWorklet || typeof AudioWorkletNode === 'undefined') {
      this.useFallback = true;
      return Promise.resolve();
    }

    const workletUrl = new URL('./audio-worklet.js', window.location.href).href;
    const ctx = this.ctx;
    const gain = this.gainNode;

    this.workletLoading = ctx.audioWorklet
      .addModule(workletUrl)
      .then(() => {
        if (this.ctx !== ctx) return;
        const maxFrames = Math.max(4096, Math.round(ctx.sampleRate * 0.14)); // ~140ms cap
        this.workletNode = new AudioWorkletNode(ctx, 'gba-audio-processor', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
          processorOptions: { maxFrames },
        });
        this.workletNode.connect(gain);
      })
      .catch(() => {
        this.useFallback = true;
      })
      .finally(() => {
        this.workletLoading = null;
      });

    return this.workletLoading;
  }

  pushSamples(samples: Float32Array): void {
    if (samples.length < 2 || !this.ctx || !this.gainNode) return;
    if (this.ctx.state !== 'running') return;

    if (this.workletNode) {
      // Zero-copy transfer of the JS-owned Float32Array buffer to the AudioWorklet thread.
      this.workletNode.port.postMessage(samples, [samples.buffer]);
      return;
    }

    if (this.useFallback) {
      this.playFallbackSamples(samples);
    }
  }

  private playFallbackSamples(samples: Float32Array): void {
    if (!this.ctx || !this.gainNode) return;
    const frameCount = samples.length >>> 1;
    if (frameCount === 0) return;

    const audioBuffer = this.ctx.createBuffer(2, frameCount, this.ctx.sampleRate);
    const left = audioBuffer.getChannelData(0);
    const right = audioBuffer.getChannelData(1);
    for (let i = 0; i < frameCount; i++) {
      left[i] = samples[i * 2];
      right[i] = samples[i * 2 + 1];
    }

    const source = this.ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(this.gainNode);

    const { startTime, nextPlaybackHead } = scheduleFallbackAudioBuffer(
      this.ctx.currentTime,
      this.fallbackPlaybackHead,
      audioBuffer.duration,
    );
    this.fallbackPlaybackHead = nextPlaybackHead;
    source.start(startTime);
  }

  clearBuffer(): void {
    if (this.workletNode) {
      this.workletNode.port.postMessage({ type: 'clear' });
    }
    this.fallbackPlaybackHead = 0;
  }

  async suspend(): Promise<void> {
    this.clearBuffer();
    if (this.ctx && this.ctx.state === 'running') {
      try {
        await this.ctx.suspend();
      } catch {
        // Ignore suspend errors on teardown
      }
    }
    this.emitState();
  }

  async resume(): Promise<void> {
    if (this.ctx && this.ctx.state === 'suspended') {
      this.configureIosAudioSession();
      try {
        await this.ctx.resume();
      } catch {
        // Safari may require a fresh user tap; UI shows the tap-to-resume pill.
      }
    }
    this.emitState();
  }
}
