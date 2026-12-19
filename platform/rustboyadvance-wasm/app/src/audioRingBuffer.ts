// Pure stereo interleaved Float32 ring buffer with bounded-latency overrun
// dropping and smooth underrun fade-to-zero. Mirrors public/audio-worklet.js.

export class StereoAudioRingBuffer {
  readonly capacity: number; // interleaved samples (frames * 2)
  private readonly buffer: Float32Array;
  private readIndex = 0;
  private writeIndex = 0;
  private available = 0;
  private lastLeft = 0;
  private lastRight = 0;
  private overrunCount = 0;
  private underrunCount = 0;

  constructor(maxFrames = 8192) {
    if (maxFrames <= 0) {
      throw new RangeError('maxFrames must be positive');
    }
    this.capacity = maxFrames * 2;
    this.buffer = new Float32Array(this.capacity);
  }

  get availableFrames(): number {
    return this.available >>> 1;
  }

  get maxFrames(): number {
    return this.capacity >>> 1;
  }

  get overruns(): number {
    return this.overrunCount;
  }

  get underruns(): number {
    return this.underrunCount;
  }

  clear(): void {
    this.readIndex = 0;
    this.writeIndex = 0;
    this.available = 0;
    this.lastLeft = 0;
    this.lastRight = 0;
  }

  /**
   * Push interleaved stereo PCM samples ([L0, R0, L1, R1, ...]).
   * Drops oldest samples on overrun to keep audio latency bounded.
   */
  pushInterleaved(samples: Float32Array): void {
    const len = samples.length & ~1;
    if (len === 0) return;

    let offset = 0;
    let count = len;

    if (count > this.capacity) {
      offset = count - this.capacity;
      count = this.capacity;
      this.readIndex = 0;
      this.writeIndex = 0;
      this.available = 0;
      this.overrunCount += 1;
    }

    const free = this.capacity - this.available;
    if (count > free) {
      const toDrop = (count - free + 1) & ~1;
      this.readIndex = (this.readIndex + toDrop) % this.capacity;
      this.available = Math.max(0, this.available - toDrop);
      this.overrunCount += 1;
    }

    const firstPart = Math.min(count, this.capacity - this.writeIndex);
    this.buffer.set(samples.subarray(offset, offset + firstPart), this.writeIndex);
    const remaining = count - firstPart;
    if (remaining > 0) {
      this.buffer.set(samples.subarray(offset + firstPart, offset + count), 0);
    }

    this.writeIndex = (this.writeIndex + count) % this.capacity;
    this.available += count;
  }

  /**
   * Pop stereo samples into separate left/right channel buffers.
   * Applies smooth exponential decay to 0 on underrun to avoid clicks.
   */
  popStereo(leftOut: Float32Array, rightOut: Float32Array | null): void {
    const frames = leftOut.length;
    let hadUnderrun = false;

    for (let i = 0; i < frames; i++) {
      if (this.available >= 2) {
        const l = this.buffer[this.readIndex];
        const r = this.buffer[(this.readIndex + 1) % this.capacity];
        this.readIndex = (this.readIndex + 2) % this.capacity;
        this.available -= 2;
        this.lastLeft = l;
        this.lastRight = r;
        leftOut[i] = l;
        if (rightOut) rightOut[i] = r;
      } else {
        hadUnderrun = true;
        this.lastLeft *= 0.92;
        this.lastRight *= 0.92;
        leftOut[i] = this.lastLeft;
        if (rightOut) rightOut[i] = this.lastRight;
      }
    }

    if (hadUnderrun) {
      this.underrunCount += 1;
    }
  }
}

/**
 * Fallback gapless scheduler for environments without AudioWorklet.
 */
export function scheduleFallbackAudioBuffer(
  currentTime: number,
  playbackHead: number,
  bufferDuration: number,
): { startTime: number; nextPlaybackHead: number } {
  // Clamp lead time to 150ms so fallback audio never drifts far ahead.
  const maxHead = currentTime + 0.15;
  const clampedHead = Math.min(playbackHead, maxHead);
  const startTime = Math.max(currentTime, clampedHead);
  return { startTime, nextPlaybackHead: startTime + bufferDuration };
}
