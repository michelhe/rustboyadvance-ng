// Stereo PCM ring-buffer AudioWorkletProcessor for RustBoyAdvance.
// Receives interleaved Float32Array chunks ([L0, R0, L1, R1, ...]) over MessagePort.

class GbaAudioProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const maxFrames =
      (options && options.processorOptions && options.processorOptions.maxFrames) || 8192;
    this.capacity = maxFrames * 2; // interleaved stereo samples
    this.buffer = new Float32Array(this.capacity);
    this.readIndex = 0;
    this.writeIndex = 0;
    this.available = 0;
    this.lastLeft = 0;
    this.lastRight = 0;
    this.fadeInRemaining = 0;
    this.fadeInTotal = 96; // ~2ms smooth fade-in after clear/flush to prevent resume clicks

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (msg && msg.type === 'clear') {
        this.readIndex = 0;
        this.writeIndex = 0;
        this.available = 0;
        // Preserve lastLeft/lastRight so the underrun decay smoothly ramps to zero
        // without a single-sample discontinuity click, and arm a 2ms fade-in on resume.
        this.fadeInRemaining = this.fadeInTotal;
        return;
      }

      if (msg instanceof Float32Array) {
        this.pushInterleaved(msg);
      } else if (msg && msg.samples instanceof Float32Array) {
        this.pushInterleaved(msg.samples);
      }
    };
  }

  pushInterleaved(samples) {
    // Keep even stereo pairs
    const len = samples.length & ~1;
    if (len === 0) return;

    // If incoming chunk is larger than capacity, keep only the newest tail.
    let offset = 0;
    let count = len;
    if (count > this.capacity) {
      offset = count - this.capacity;
      count = this.capacity;
      this.readIndex = 0;
      this.writeIndex = 0;
      this.available = 0;
    }

    // Overrun protection: drop oldest samples so latency stays bounded.
    const free = this.capacity - this.available;
    if (count > free) {
      const toDrop = (count - free + 1) & ~1;
      this.readIndex = (this.readIndex + toDrop) % this.capacity;
      this.available = Math.max(0, this.available - toDrop);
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

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;

    const left = output[0];
    const right = output.length > 1 ? output[1] : null;
    const frames = left.length;

    for (let i = 0; i < frames; i++) {
      if (this.available >= 2) {
        let l = this.buffer[this.readIndex];
        let r = this.buffer[(this.readIndex + 1) % this.capacity];
        this.readIndex = (this.readIndex + 2) % this.capacity;
        this.available -= 2;
        if (this.fadeInRemaining > 0) {
          const gain = 1 - this.fadeInRemaining / this.fadeInTotal;
          l *= gain;
          r *= gain;
          this.fadeInRemaining -= 1;
        }
        this.lastLeft = l;
        this.lastRight = r;
        left[i] = l;
        if (right) right[i] = r;
      } else {
        // Gentle decay to zero on underrun to avoid hard clicks/pops.
        this.lastLeft *= 0.92;
        this.lastRight *= 0.92;
        left[i] = this.lastLeft;
        if (right) right[i] = this.lastRight;
      }
    }

    return true;
  }
}

registerProcessor('gba-audio-processor', GbaAudioProcessor);
