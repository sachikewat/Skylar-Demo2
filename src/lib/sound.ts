export type NotificationSoundKind =
  | 'alert-high'
  | 'alert-medium'
  | 'alert-low'
  | 'notification'
  | 'success'
  | 'warning'
  | 'error';

const SOUND_PREF_KEY = 'ble_alert_sound_enabled';
const ALERT_STYLE_KEY = 'ble_alert_sound_style';
export const alertStyles = { tone: 'Alarm tone', voice: 'Spoken alert', both: 'Alarm and voice' } as const;
export type AlertStyle = keyof typeof alertStyles;

export function getAlertStyle(): AlertStyle {
  try {
    const style = localStorage.getItem(ALERT_STYLE_KEY);
    return style === 'voice' || style === 'both' ? style : 'tone';
  } catch {
    return 'tone';
  }
}

export function setAlertStyle(style: AlertStyle) {
  try { localStorage.setItem(ALERT_STYLE_KEY, style); } catch { /* Browser storage is optional. */ }
}

export function playWarehouseAlert(kind: NotificationSoundKind, message: string) {
  if (!getSoundEnabled()) return;
  const style = getAlertStyle();
  const speech = window.speechSynthesis;
  const canSpeak = speech && typeof SpeechSynthesisUtterance !== 'undefined';
  if (style !== 'voice' || !canSpeak) playNotificationSound(kind);
  if (style !== 'tone' && canSpeak) {
    speech.cancel();
    speech.speak(new SpeechSynthesisUtterance(message.slice(0, 160)));
  }
}

let sharedAudioCtx: AudioContext | null = null;
let listenersInstalled = false;
let lastPlayedAt = 0;

function getAudioContextClass(): typeof AudioContext | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return win.AudioContext || win.webkitAudioContext || null;
}

function getOrCreateContext(): AudioContext | null {
  const Ctor = getAudioContextClass();
  if (!Ctor) return null;
  if (!sharedAudioCtx) {
    try {
      sharedAudioCtx = new Ctor();
    } catch {
      return null;
    }
  }
  return sharedAudioCtx;
}

export function getSoundEnabled(): boolean {
  try {
    const val = localStorage.getItem(SOUND_PREF_KEY);
    return val !== '0';
  } catch {
    return true;
  }
}

export function setSoundEnabled(enabled: boolean): void {
  if (!enabled) window.speechSynthesis?.cancel();
  try {
    localStorage.setItem(SOUND_PREF_KEY, enabled ? '1' : '0');
  } catch {
    // ignore storage failures
  }
}

export function installAudioUnlockListeners(): void {
  if (typeof window === 'undefined' || listenersInstalled) return;
  listenersInstalled = true;

  const unlock = () => {
    const ctx = getOrCreateContext();
    if (ctx && ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
  };

  window.addEventListener('pointerdown', unlock, { passive: true });
  window.addEventListener('keydown', unlock, { passive: true });
  window.addEventListener('touchstart', unlock, { passive: true });
}

function scheduleTone(
  ctx: AudioContext,
  freq: number,
  startOffsetSec: number,
  durationSec: number,
  peakGain: number,
  type: OscillatorType = 'sine',
) {
  const startTime = ctx.currentTime + startOffsetSec;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();

  osc.type = type;
  osc.frequency.setValueAtTime(freq, startTime);

  gain.gain.setValueAtTime(0.0001, startTime);
  gain.gain.exponentialRampToValueAtTime(peakGain, startTime + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, startTime + durationSec);

  osc.connect(gain);
  gain.connect(ctx.destination);

  osc.start(startTime);
  osc.stop(startTime + durationSec + 0.02);
}

export function playNotificationSound(
  kind: NotificationSoundKind,
  options?: { force?: boolean },
): boolean {
  if (!options?.force && !getSoundEnabled()) return false;

  const now = Date.now();
  if (!options?.force && now - lastPlayedAt < 450) {
    return false;
  }

  const ctx = getOrCreateContext();
  if (!ctx) return false;

  lastPlayedAt = now;

  const playNotes = () => {
    if (kind === 'alert-high' || kind === 'error') {
      // Crisp urgent two-pulse attention chime
      scheduleTone(ctx, 880, 0, 0.14, 0.16, 'triangle');
      scheduleTone(ctx, 1174.66, 0.12, 0.18, 0.16, 'sine');
      scheduleTone(ctx, 880, 0.34, 0.14, 0.14, 'triangle');
      scheduleTone(ctx, 1174.66, 0.46, 0.22, 0.15, 'sine');
    } else if (kind === 'alert-medium' || kind === 'warning') {
      // Clear rising two-tone alert chime
      scheduleTone(ctx, 659.25, 0, 0.14, 0.13, 'triangle');
      scheduleTone(ctx, 880, 0.13, 0.22, 0.14, 'sine');
    } else if (kind === 'success') {
      // Soft positive two-note chime
      scheduleTone(ctx, 587.33, 0, 0.11, 0.1, 'sine');
      scheduleTone(ctx, 783.99, 0.1, 0.18, 0.11, 'sine');
    } else {
      // Gentle standard notification chime
      scheduleTone(ctx, 659.25, 0, 0.12, 0.1, 'sine');
      scheduleTone(ctx, 783.99, 0.11, 0.18, 0.11, 'sine');
    }
  };

  if (ctx.state === 'suspended') {
    void ctx
      .resume()
      .then(playNotes)
      .catch(() => {});
  } else {
    playNotes();
  }
  return true;
}
