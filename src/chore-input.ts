/**
 * Multimodal Chore Input Helpers:
 *   - Image attachments (file picker, clipboard paste, drag & drop) with safe
 *     canvas downscaling so large screenshots transfer cleanly to the service worker.
 *   - Live microphone voice dictation via Chrome's Web Speech API (`SpeechRecognition`
 *     / `webkitSpeechRecognition`) with clean start/stop toggle and permission-fallback hints.
 */

export interface ChoreImageAttachment {
  id: string;
  name: string;
  mimeType: string;
  /** Data URL (`data:image/...;base64,...`) used for thumbnail preview and AI payload. */
  dataUrl: string;
  width?: number;
  height?: number;
  sizeBytes: number;
}

export const MAX_CHORE_IMAGES = 4;
const MAX_IMAGE_DIMENSION = 1280;
const MAX_RAW_FILE_BYTES = 15 * 1024 * 1024; // 15 MB raw upload cap

const ALLOWED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

/**
 * Extracts raw base64 data and mimeType from a `ChoreImageAttachment` (or validates it).
 */
export function parseAttachmentImageData(att: {
  dataUrl?: string;
  mimeType?: string;
}): { data: string; mimeType: string } | null {
  if (!att || typeof att.dataUrl !== 'string') return null;
  const trimmed = att.dataUrl.trim();
  const dataUrlMatch = trimmed.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!dataUrlMatch) return null;

  const mimeType = dataUrlMatch[1].toLowerCase();
  if (!ALLOWED_IMAGE_MIMES.has(mimeType)) return null;

  const data = dataUrlMatch[2].replace(/\s+/g, '');
  if (!data) return null;

  return { data, mimeType };
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Failed to read image file'));
    reader.readAsDataURL(blob);
  });
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Invalid or unsupported image'));
    img.src = src;
  });
}

/**
 * Converts a user-selected/pasted/dropped image File into a compact `ChoreImageAttachment`,
 * automatically resizing oversized screenshots to fit within `MAX_IMAGE_DIMENSION`.
 */
export async function prepareImageAttachment(file: File): Promise<ChoreImageAttachment> {
  if (!file.type || !ALLOWED_IMAGE_MIMES.has(file.type.toLowerCase())) {
    throw new Error(`Unsupported image type "${file.type || 'unknown'}". Use PNG, JPEG, WebP, or GIF.`);
  }
  if (file.size > MAX_RAW_FILE_BYTES) {
    throw new Error(`Image "${file.name}" is too large (max 15 MB).`);
  }

  const rawDataUrl = await readBlobAsDataUrl(file);
  const id = `img-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const name = file.name || `pasted-image-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.png`;

  // Keep small GIFs untouched (avoid losing animation/palette)
  if (file.type === 'image/gif' && file.size <= 1_500_000) {
    return {
      id,
      name,
      mimeType: 'image/gif',
      dataUrl: rawDataUrl,
      sizeBytes: file.size,
    };
  }

  try {
    const img = await loadImageElement(rawDataUrl);
    const { naturalWidth: w, naturalHeight: h } = img;
    const needsResize = w > MAX_IMAGE_DIMENSION || h > MAX_IMAGE_DIMENSION || file.size > 900_000;

    if (!needsResize) {
      return {
        id,
        name,
        mimeType: file.type.toLowerCase(),
        dataUrl: rawDataUrl,
        width: w,
        height: h,
        sizeBytes: file.size,
      };
    }

    const scale = Math.min(1, MAX_IMAGE_DIMENSION / Math.max(w, h));
    const targetW = Math.max(1, Math.round(w * scale));
    const targetH = Math.max(1, Math.round(h * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return {
        id,
        name,
        mimeType: file.type.toLowerCase(),
        dataUrl: rawDataUrl,
        width: w,
        height: h,
        sizeBytes: file.size,
      };
    }

    ctx.drawImage(img, 0, 0, targetW, targetH);
    const outMime = file.type === 'image/png' && targetW * targetH < 500_000 ? 'image/png' : 'image/jpeg';
    const outDataUrl = canvas.toDataURL(outMime, 0.85);
    const approxBytes = Math.round((outDataUrl.length * 3) / 4);

    return {
      id,
      name,
      mimeType: outMime,
      dataUrl: outDataUrl,
      width: targetW,
      height: targetH,
      sizeBytes: approxBytes,
    };
  } catch {
    return {
      id,
      name,
      mimeType: file.type.toLowerCase(),
      dataUrl: rawDataUrl,
      sizeBytes: file.size,
    };
  }
}

export function extractImageFilesFromClipboard(clipboardData: DataTransfer | null): File[] {
  if (!clipboardData) return [];
  const files: File[] = [];
  for (const item of Array.from(clipboardData.items || [])) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      const f = item.getAsFile();
      if (f) files.push(f);
    }
  }
  return files;
}

export function formatBytesCompact(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ─── Voice Dictation Controller (Web Speech API) ───────────────────

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: SpeechRecognitionResultLike;
  };
}

interface SpeechRecognitionErrorEventLike {
  error: string;
  message?: string;
}

interface SpeechRecognitionInstanceLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((ev: SpeechRecognitionErrorEventLike) => void) | null;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionInstanceLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  const w = globalThis as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function isVoiceDictationSupported(): boolean {
  return getSpeechRecognitionCtor() !== null;
}

/**
 * Queries Chrome's microphone permission state for this extension origin without
 * triggering a prompt (helps popup/sidepanel redirect smoothly to a setup tab).
 */
export async function checkMicrophonePermissionState(): Promise<
  'granted' | 'denied' | 'prompt' | 'unknown'
> {
  try {
    if (typeof navigator === 'undefined' || !navigator.permissions?.query) {
      return 'unknown';
    }
    const status = await navigator.permissions.query({
      name: 'microphone' as PermissionName,
    });
    if (status.state === 'granted' || status.state === 'denied' || status.state === 'prompt') {
      return status.state;
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

export interface VoiceDictationOptions {
  /** Called with committed final text + current interim phrase. */
  onTranscript: (finalChunk: string, interimText: string) => void;
  onStateChange: (listening: boolean) => void;
  onError: (message: string, code: string) => void;
  lang?: string;
}

export class VoiceDictationController {
  private recognition: SpeechRecognitionInstanceLike | null = null;
  private listening = false;
  private readonly opts: VoiceDictationOptions;

  constructor(opts: VoiceDictationOptions) {
    this.opts = opts;
  }

  isListening(): boolean {
    return this.listening;
  }

  toggle(): void {
    if (this.listening) {
      this.stop();
    } else {
      this.start();
    }
  }

  start(): void {
    if (this.listening) return;
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      this.opts.onError('Voice dictation is not supported in this browser.', 'unsupported');
      return;
    }

    const rec = new Ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = this.opts.lang || navigator.language || 'en-US';

    rec.onstart = () => {
      this.listening = true;
      this.opts.onStateChange(true);
    };

    rec.onresult = (ev) => {
      let finalChunk = '';
      let interimText = '';
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const res = ev.results[i];
        const piece = res?.[0]?.transcript ?? '';
        if (res.isFinal) {
          finalChunk += piece;
        } else {
          interimText += piece;
        }
      }
      this.opts.onTranscript(finalChunk, interimText);
    };

    rec.onerror = (ev) => {
      const code = ev?.error || 'unknown';
      this.listening = false;
      this.opts.onStateChange(false);

      if (code === 'aborted') return;
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        this.opts.onError(
          'Microphone permission was denied. Open the full Chores Workspace tab to allow microphone access.',
          code,
        );
      } else if (code === 'audio-capture') {
        this.opts.onError('No microphone detected. Check your system audio input.', code);
      } else if (code === 'no-speech') {
        this.opts.onError('No speech detected — try speaking a bit closer to your mic.', code);
      } else {
        this.opts.onError(`Voice input error (${code}).`, code);
      }
    };

    rec.onend = () => {
      this.listening = false;
      this.recognition = null;
      this.opts.onStateChange(false);
    };

    this.recognition = rec;
    try {
      rec.start();
    } catch (err) {
      this.listening = false;
      this.recognition = null;
      this.opts.onStateChange(false);
      this.opts.onError(
        err instanceof Error ? err.message : 'Could not start microphone dictation.',
        'start-failed',
      );
    }
  }

  stop(): void {
    if (!this.recognition) {
      if (this.listening) {
        this.listening = false;
        this.opts.onStateChange(false);
      }
      return;
    }
    try {
      this.recognition.stop();
    } catch {
      // ignore
    }
  }
}
