import { describe, expect, it, vi } from 'vitest';
import { CanvasVideoRecorder, detectVideoRecorderCapabilities } from '../videoRecorder';

describe('CanvasVideoRecorder capability detection and unsupported fallback', () => {
  it('returns clear unsupported message without throwing when captureStream or MediaRecorder is absent (iOS Safari)', () => {
    const noCapture = detectVideoRecorderCapabilities({} as HTMLCanvasElement, undefined);
    expect(noCapture.supported).toBe(false);
    expect(noCapture.reason).toContain('Download Debug Info');

    const withCaptureNoRecorder = detectVideoRecorderCapabilities(
      { captureStream: () => ({ getTracks: () => [] }) as unknown as MediaStream },
      undefined,
    );
    expect(withCaptureNoRecorder.supported).toBe(false);
    expect(withCaptureNoRecorder.reason).toContain('MediaRecorder');

    const recorder = new CanvasVideoRecorder(
      {} as HTMLCanvasElement,
      undefined,
    );
    const startResult = recorder.start();
    expect(startResult.ok).toBe(false);
    if (!startResult.ok) {
      expect(startResult.error).toContain('Download Debug Info');
    }
  });

  it('gracefully rejects when MediaRecorder reports zero supported MIME types', () => {
    class FakeRecorder {
      static isTypeSupported = () => false;
    }

    const caps = detectVideoRecorderCapabilities(
      { captureStream: () => ({ getTracks: () => [] }) as unknown as MediaStream },
      FakeRecorder as unknown as typeof MediaRecorder,
    );
    expect(caps.supported).toBe(false);
    expect(caps.reason).toContain('WebM/MP4');
  });

  it('records chunks and stops tracks cleanly when MediaRecorder is supported', async () => {
    const stopTrack = vi.fn();
    const fakeStream = { getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream;
    const fakeCanvas = { captureStream: vi.fn(() => fakeStream) } as unknown as HTMLCanvasElement;

    class MockMediaRecorder {
      static isTypeSupported = (mime: string) => mime === 'video/webm;codecs=vp8';
      state: RecordingState = 'inactive';
      ondataavailable: ((ev: BlobEvent) => void) | null = null;
      onstop: ((ev: Event) => void) | null = null;

      start(): void {
        this.state = 'recording';
        this.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2, 3])]) } as BlobEvent);
      }

      stop(): void {
        this.state = 'inactive';
        this.onstop?.(new Event('stop'));
      }
    }

    const recorder = new CanvasVideoRecorder(
      fakeCanvas,
      MockMediaRecorder as unknown as typeof MediaRecorder,
    );

    expect(recorder.getCapabilities().mimeType).toBe('video/webm;codecs=vp8');
    expect(recorder.start()).toEqual({ ok: true });
    expect(recorder.isRecording()).toBe(true);

    const clip = await recorder.stopAndCollect();
    expect(clip).not.toBeNull();
    expect(clip!.extension).toBe('webm');
    expect(clip!.blob.size).toBe(3);
    expect(stopTrack).toHaveBeenCalledTimes(1);
    expect(recorder.isRecording()).toBe(false);
  });
});
