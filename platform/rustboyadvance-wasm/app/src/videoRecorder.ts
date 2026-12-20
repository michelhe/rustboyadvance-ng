export interface VideoRecorderCapabilities {
  supported: boolean;
  mimeType: string | null;
  extension: 'webm' | 'mp4';
  reason: string | null;
}

export interface RecordedClip {
  blob: Blob;
  mimeType: string;
  extension: 'webm' | 'mp4';
  durationMs: number;
}

const CANDIDATE_MIME_TYPES: ReadonlyArray<{ mime: string; ext: 'webm' | 'mp4' }> = [
  { mime: 'video/webm;codecs=vp9', ext: 'webm' },
  { mime: 'video/webm;codecs=vp8', ext: 'webm' },
  { mime: 'video/webm', ext: 'webm' },
  { mime: 'video/mp4;codecs=avc1.42E01E', ext: 'mp4' },
  { mime: 'video/mp4', ext: 'mp4' },
];

type MediaRecorderCtor = typeof MediaRecorder;

export function detectVideoRecorderCapabilities(
  canvas: Pick<HTMLCanvasElement, 'captureStream'> | null | undefined,
  recorderCtor: MediaRecorderCtor | undefined = typeof MediaRecorder !== 'undefined'
    ? MediaRecorder
    : undefined,
): VideoRecorderCapabilities {
  if (!canvas || typeof canvas.captureStream !== 'function') {
    return {
      supported: false,
      mimeType: null,
      extension: 'webm',
      reason:
        'Canvas video capture is not supported in this browser. Use "Download Debug Info" for PNG screenshots and deterministic replay.',
    };
  }

  if (typeof recorderCtor !== 'function') {
    return {
      supported: false,
      mimeType: null,
      extension: 'webm',
      reason:
        'MediaRecorder video recording is unavailable in this browser. Use "Download Debug Info" for PNG screenshots and replay.',
    };
  }

  if (typeof recorderCtor.isTypeSupported === 'function') {
    for (const candidate of CANDIDATE_MIME_TYPES) {
      try {
        if (recorderCtor.isTypeSupported(candidate.mime)) {
          return {
            supported: true,
            mimeType: candidate.mime,
            extension: candidate.ext,
            reason: null,
          };
        }
      } catch {
        // Ignore browser quirks
      }
    }
    return {
      supported: false,
      mimeType: null,
      extension: 'webm',
      reason:
        'No supported WebM/MP4 video codec was reported by MediaRecorder on this device. Use "Download Debug Info" instead.',
    };
  }

  return {
    supported: true,
    mimeType: 'video/webm',
    extension: 'webm',
    reason: null,
  };
}

/**
 * Secondary video-only gameplay clip recorder using `canvas.captureStream()` + `MediaRecorder`.
 * Degrades cleanly without throwing on unsupported browsers (such as iOS Safari).
 */
export class CanvasVideoRecorder {
  private readonly canvas: HTMLCanvasElement;
  private readonly recorderCtor: MediaRecorderCtor | undefined;
  private recorder: MediaRecorder | null = null;
  private stream: MediaStream | null = null;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private activeMimeType = 'video/webm';
  private activeExtension: 'webm' | 'mp4' = 'webm';

  constructor(
    canvas: HTMLCanvasElement,
    recorderCtor: MediaRecorderCtor | undefined = typeof MediaRecorder !== 'undefined'
      ? MediaRecorder
      : undefined,
  ) {
    this.canvas = canvas;
    this.recorderCtor = recorderCtor;
  }

  getCapabilities(): VideoRecorderCapabilities {
    return detectVideoRecorderCapabilities(this.canvas, this.recorderCtor);
  }

  isRecording(): boolean {
    return this.recorder !== null && this.recorder.state === 'recording';
  }

  getElapsedMs(): number {
    if (!this.isRecording()) return 0;
    return Math.max(0, Date.now() - this.startedAt);
  }

  start(fps = 60): { ok: true } | { ok: false; error: string } {
    if (this.isRecording()) {
      return { ok: true };
    }
    const caps = this.getCapabilities();
    if (!caps.supported || !this.recorderCtor) {
      return {
        ok: false,
        error: caps.reason ?? 'Video recording is not supported on this browser.',
      };
    }

    try {
      const stream = this.canvas.captureStream(fps);
      const options: MediaRecorderOptions = caps.mimeType ? { mimeType: caps.mimeType } : {};
      const recorder = new this.recorderCtor(stream, options);
      this.chunks = [];
      this.activeMimeType = caps.mimeType ?? 'video/webm';
      this.activeExtension = caps.extension;
      this.stream = stream;
      this.recorder = recorder;
      this.startedAt = Date.now();

      recorder.ondataavailable = (ev: BlobEvent) => {
        if (ev.data && ev.data.size > 0) {
          this.chunks.push(ev.data);
        }
      };

      recorder.start(1000);
      return { ok: true };
    } catch (err) {
      this.cleanupStream();
      return {
        ok: false,
        error: `Could not start video recording: ${String(err)}`,
      };
    }
  }

  async stopAndCollect(): Promise<RecordedClip | null> {
    const recorder = this.recorder;
    if (!recorder) return null;

    const durationMs = Math.max(0, Date.now() - this.startedAt);
    const mimeType = this.activeMimeType;
    const extension = this.activeExtension;

    this.recorder = null;

    if (recorder.state !== 'inactive') {
      await new Promise<void>((resolve) => {
        const prevOnStop = recorder.onstop;
        recorder.onstop = (ev) => {
          if (typeof prevOnStop === 'function') {
            prevOnStop.call(recorder, ev);
          }
          resolve();
        };
        try {
          recorder.stop();
        } catch {
          resolve();
        }
        // Halt canvas captureStream tracks immediately so GPU readback stops even if
        // MediaRecorder delivers its final onstop event asynchronously.
        this.cleanupStream();
      });
    } else {
      this.cleanupStream();
    }

    const blob = new Blob(this.chunks, { type: mimeType });
    this.chunks = [];
    return {
      blob,
      mimeType,
      extension,
      durationMs,
    };
  }

  abort(): void {
    if (this.recorder && this.recorder.state !== 'inactive') {
      try {
        this.recorder.stop();
      } catch {
        // Ignore
      }
    }
    this.recorder = null;
    this.chunks = [];
    this.cleanupStream();
  }

  private cleanupStream(): void {
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore
        }
      }
      this.stream = null;
    }
  }
}
