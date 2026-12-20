import { scheduleFallbackAudioBuffer } from './audioRingBuffer';

// 1-sample silent PCM WAV (44100 Hz, 8-bit mono) to bypass the iOS hardware Silent switch.
const SILENT_WAV_DATA_URI =
  'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';

export type AudioEngineState =
  | 'uninitialized'
  | 'suspended'
  | 'interrupted'
  | 'running'
  | 'muted'
  | 'error';

export type AudioRawContextState = AudioContextState | 'interrupted' | 'uninitialized';

export type AudioStateListener = (state: AudioEngineState) => void;
export type AudioRawTransitionListener = (
  prev: AudioRawContextState,
  next: AudioRawContextState,
) => void;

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
  private rewindMuted = false;
  private fastForwardMuted = false;
  private volume = 1.0;
  private fallbackSources = new Set<AudioBufferSourceNode>();
  private readonly listeners = new Set<AudioStateListener>();
  private readonly rawTransitionListeners = new Set<AudioRawTransitionListener>();
  private lastRawContextState: AudioRawContextState = 'uninitialized';

  onStateChange(listener: AudioStateListener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => this.listeners.delete(listener);
  }

  onRawStateTransition(listener: AudioRawTransitionListener): () => void {
    this.rawTransitionListeners.add(listener);
    return () => this.rawTransitionListeners.delete(listener);
  }

  getRawContextState(): AudioRawContextState {
    if (!this.ctx) return 'uninitialized';
    return this.ctx.state as AudioRawContextState;
  }

  needsUserGestureToResume(): boolean {
    const raw = this.getRawContextState();
    return raw === 'suspended' || raw === 'interrupted';
  }

  private emitState(): void {
    const raw = this.getRawContextState();
    if (raw !== this.lastRawContextState) {
      const prev = this.lastRawContextState;
      this.lastRawContextState = raw;
      for (const listener of this.rawTransitionListeners) {
        listener(prev, raw);
      }
    }
    const state = this.getState();
    for (const listener of this.listeners) {
      listener(state);
    }
  }

  getState(): AudioEngineState {
    if (!this.ctx) return 'uninitialized';
    if (this.muted) return 'muted';
    const raw = this.ctx.state as AudioRawContextState;
    if (raw === 'running') return 'running';
    if (raw === 'suspended') return 'suspended';
    if (raw === 'interrupted') return 'interrupted';
    return 'error';
  }

  getSampleRate(): number {
    return this.ctx?.sampleRate ?? 48_000;
  }

  isMuted(): boolean {
    return this.muted;
  }

  isRewindMuted(): boolean {
    return this.rewindMuted;
  }

  isFastForwardMuted(): boolean {
    return this.fastForwardMuted;
  }

  private isTransientMuted(): boolean {
    return this.rewindMuted || this.fastForwardMuted;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.applyGain();
    this.emitState();
  }

  private applyTransientMuteTransition(wasMuted: boolean, nowMuted: boolean): void {
    if (!wasMuted && nowMuted) {
      this.rampGain(0, 0.008);
      this.clearBuffer();
    } else if (wasMuted && !nowMuted) {
      this.clearBuffer();
      const target = this.muted ? 0 : this.volume;
      this.rampGain(target, 0.012);
    } else if (nowMuted) {
      // Already transiently muted (e.g. direct handoff between Fast-Forward and Rewind):
      // keep gain at 0 and flush buffer without an audible unmute/remute blip.
      this.clearBuffer();
    }
  }

  /**
   * Smoothly mutes and flushes audio during gameplay rewind without altering the user's
   * persisted mute preference. Uses a short linear ramp on both entry and resume to
   * prevent clicks, pops, or stale ring-buffer crackle.
   */
  setRewindMuted(rewindMuted: boolean): void {
    if (this.rewindMuted === rewindMuted) {
      if (rewindMuted) {
        this.clearBuffer();
      }
      return;
    }
    const wasMuted = this.isTransientMuted();
    this.rewindMuted = rewindMuted;
    const nowMuted = this.isTransientMuted();
    this.applyTransientMuteTransition(wasMuted, nowMuted);
  }

  /**
   * Smoothly mutes and flushes audio during fast-forward without altering the user's
   * persisted mute preference. Reuses the 8ms fade-out / 12ms fade-in ramp + ring-buffer
   * clear pattern so fast-forward press, hold (2x/3x/4x/unlimited), Rewind preemption,
   * and release are completely pop-free on desktop and iOS Safari AudioWorklet.
   */
  setFastForwardMuted(fastForwardMuted: boolean): void {
    if (this.fastForwardMuted === fastForwardMuted) {
      if (fastForwardMuted) {
        this.clearBuffer();
      }
      return;
    }
    const wasMuted = this.isTransientMuted();
    this.fastForwardMuted = fastForwardMuted;
    const nowMuted = this.isTransientMuted();
    this.applyTransientMuteTransition(wasMuted, nowMuted);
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
    const target = this.muted || this.isTransientMuted() ? 0 : this.volume;
    this.gainNode.gain.setTargetAtTime(target, this.ctx.currentTime, 0.01);
  }

  private rampGain(target: number, durationSec: number): void {
    if (!this.gainNode || !this.ctx) return;
    const now = this.ctx.currentTime;
    const param = this.gainNode.gain;
    if (
      typeof param.cancelScheduledValues === 'function' &&
      typeof param.setValueAtTime === 'function' &&
      typeof param.linearRampToValueAtTime === 'function'
    ) {
      param.cancelScheduledValues(now);
      param.setValueAtTime(param.value, now);
      param.linearRampToValueAtTime(target, now + durationSec);
    } else {
      param.setTargetAtTime(target, now, Math.max(0.004, durationSec / 2));
    }
  }

  /**
   * Must be called synchronously inside a direct user gesture (click / touchend / pointerup)
   * so iOS Safari unlocks both the Web Audio context and the playback audio session.
   */
  unlockFromUserGesture(): Promise<void> {
    this.configureIosAudioSession('playback');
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
      this.gainNode.gain.value = this.muted || this.isTransientMuted() ? 0 : this.volume;
      this.gainNode.connect(this.ctx.destination);
      this.ctx.onstatechange = () => this.emitState();
      this.emitState();
    }

    const rawState = this.ctx.state as AudioRawContextState;
    const resumePromise =
      rawState !== 'running' && rawState !== 'closed'
        ? this.ctx.resume().catch(() => {
            // Safari may still keep suspended/interrupted until next gesture; surface via state.
          })
        : Promise.resolve();

    const workletPromise = this.ensureWorkletLoaded();

    return Promise.all([resumePromise, workletPromise]).then(() => {
      this.emitState();
    });
  }

  private configureIosAudioSession(type: 'playback' | 'auto'): void {
    try {
      const nav = navigator as NavigatorWithAudioSession;
      if (nav.audioSession && 'type' in nav.audioSession) {
        nav.audioSession.type = type;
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
        audio.loop = false;
        audio.preload = 'auto';
        audio.src = SILENT_WAV_DATA_URI;
        this.silentAudioEl = audio;
      }
      const playPromise = this.silentAudioEl.play();
      if (playPromise && typeof playPromise.then === 'function') {
        playPromise
          .then(() => {
            this.silentUnlocked = true;
            try {
              this.silentAudioEl?.pause();
            } catch {
              // Ignore pause errors
            }
          })
          .catch(() => {
            // Ignore if browser blocks; we will retry on next user gesture.
          });
      }
    } catch {
      // Ignore fallback failures.
    }
  }

  private stopSilentUnlockAudio(): void {
    this.silentUnlocked = false;
    if (!this.silentAudioEl) return;
    try {
      this.silentAudioEl.pause();
      this.silentAudioEl.currentTime = 0;
    } catch {
      // Ignore media element errors on teardown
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
    if (this.isTransientMuted()) return;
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
    this.fallbackSources.add(source);
    source.onended = () => {
      this.fallbackSources.delete(source);
    };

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
    for (const src of this.fallbackSources) {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // Ignore already-stopped source nodes
      }
    }
    this.fallbackSources.clear();
    this.fallbackPlaybackHead = 0;
  }

  async suspend(): Promise<void> {
    this.clearBuffer();
    this.stopSilentUnlockAudio();
    // Release the iOS 'playback' audio session assertion so WebKit can fully suspend in background.
    this.configureIosAudioSession('auto');
    if (this.ctx) {
      const rawState = this.ctx.state as AudioRawContextState;
      if (rawState === 'running' || rawState === 'interrupted') {
        try {
          await this.ctx.suspend();
        } catch {
          // Ignore suspend errors on teardown
        }
      }
    }
    this.emitState();
  }

  async resume(): Promise<void> {
    if (this.ctx) {
      const rawState = this.ctx.state as AudioRawContextState;
      if (rawState === 'suspended' || rawState === 'interrupted') {
        this.configureIosAudioSession('playback');
        try {
          await this.ctx.resume();
        } catch {
          // Safari may require a fresh user tap; UI shows the tap-to-resume pill.
        }
      }
    }
    this.emitState();
  }
}
