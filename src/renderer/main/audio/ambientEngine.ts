import type { PlatformId } from '../../../shared/types'

/**
 * Clean Studio Audio Output Engine for Nocturne
 * - Real-time gentle RMS loudness leveling (targets ~-16 dBFS, bounded -6 dB to +4.5 dB)
 * - Transparent peak safety limiter (-2 dB threshold, prevents digital clipping)
 * - Sample-accurate hardware-clock gentle fade-in (280ms) & fade-out (140ms)
 *   (100% immune to background / minimized tab throttling, zero zipper noise)
 * - Click-free perceptual master volume smoothing
 */

const PLATFORM_BASE_TRIM: Record<PlatformId, number> = {
  netease: 1.0,
  qqmusic: 0.97
}

// Target comfortable loudness (~-16 dBFS RMS)
const TARGET_RMS = 0.158
const SILENCE_FLOOR_RMS = 0.004 // ~-48 dBFS: pause auto-gain during quiet intros/outros
const MIN_LEVEL_GAIN = 0.5 // -6 dB max attenuation for brickwalled tracks
const MAX_LEVEL_GAIN = 1.68 // +4.5 dB max boost for quiet acoustic/classical tracks
const LEVEL_POLL_MS = 100
const LEVEL_SMOOTH_TAU_SEC = 1.8

export class CleanAudioEngine {
  private ctx: AudioContext | null = null
  private sourceNode: MediaElementAudioSourceNode | null = null
  private analyser: AnalyserNode | null = null
  private trimGain: GainNode | null = null
  private limiter: DynamicsCompressorNode | null = null
  private fadeGain: GainNode | null = null
  private masterGain: GainNode | null = null
  private pcmBuf: Float32Array<ArrayBuffer> | null = null
  private levelTimerId: number | null = null

  private audioEl: HTMLAudioElement | null = null
  private userVolume = 0.35
  private muted = false
  private currentPlatform: PlatformId = 'netease'
  private currentLevelGain = 1.0
  private graphReady = false
  private fadingOut = false
  private lastResumeAttempt = 0
  private listenersBound = false

  private tryRecoverAudioContext(): void {
    if (!this.ctx || !this.audioEl || this.audioEl.paused) return
    if (this.ctx.state === 'running') return
    const now = performance.now()
    if (now - this.lastResumeAttempt < 450) return
    this.lastResumeAttempt = now
    void this.ctx.resume().catch(() => {})
  }

  private ensureGraph(): boolean {
    if (this.graphReady && this.ctx) {
      if (this.ctx.state === 'suspended') {
        void this.ctx.resume().catch(() => {})
      }
      return true
    }
    if (!this.audioEl || typeof window === 'undefined') return false

    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
      if (!AudioCtx) return false

      const ctx = new AudioCtx({ latencyHint: 'playback' })
      const source = ctx.createMediaElementSource(this.audioEl)

      // Pre-gain loudness meter (reads raw track level before trim)
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 2048
      analyser.smoothingTimeConstant = 0.85

      const trimGain = ctx.createGain()
      trimGain.gain.value = PLATFORM_BASE_TRIM[this.currentPlatform] ?? 1.0

      // Gentle transparent safety limiter to catch peaks cleanly
      const limiter = ctx.createDynamicsCompressor()
      limiter.threshold.value = -2.0
      limiter.knee.value = 6.0
      limiter.ratio.value = 4.0
      limiter.attack.value = 0.004
      limiter.release.value = 0.12

      const fadeGain = ctx.createGain()
      fadeGain.gain.value = 1.0

      const masterGain = ctx.createGain()
      masterGain.gain.value = this.computeMasterGain()

      // Clean 32-bit float audio chain:
      // source -> analyser (tap)
      // source -> trimGain -> limiter -> fadeGain -> masterGain -> destination
      source.connect(analyser)
      source.connect(trimGain)
      trimGain.connect(limiter)
      limiter.connect(fadeGain)
      fadeGain.connect(masterGain)
      masterGain.connect(ctx.destination)

      // Keep <audio> element at full digital scale; masterGain handles volume cleanly
      this.audioEl.volume = 1.0
      this.audioEl.muted = false

      this.ctx = ctx
      this.sourceNode = source
      this.analyser = analyser
      this.trimGain = trimGain
      this.limiter = limiter
      this.fadeGain = fadeGain
      this.masterGain = masterGain
      this.pcmBuf = new Float32Array(new ArrayBuffer(analyser.fftSize * 4))
      this.graphReady = true

      // Auto-recover if a fullscreen game or audio device switch suspends/interrupts AudioContext
      ctx.addEventListener('statechange', () => {
        if (this.audioEl && !this.audioEl.paused && ctx.state !== 'running') {
          this.tryRecoverAudioContext()
        }
      })

      if (!this.listenersBound) {
        this.listenersBound = true
        this.audioEl.addEventListener('playing', () => this.tryRecoverAudioContext())
        document.addEventListener('visibilitychange', () => this.tryRecoverAudioContext())
      }

      this.startLoudnessMonitor()
      return true
    } catch {
      this.graphReady = false
      return false
    }
  }

  private computeMasterGain(): number {
    if (this.muted || this.userVolume <= 0.001) return 0
    // Smooth perceptual volume curve
    return Math.max(0, Math.min(1, Math.pow(this.userVolume, 1.45)))
  }

  private applyMasterVolume(instant = false): void {
    const target = this.computeMasterGain()
    if (this.graphReady && this.ctx && this.masterGain) {
      const now = this.ctx.currentTime
      this.masterGain.gain.cancelScheduledValues(now)
      if (instant) {
        this.masterGain.gain.setValueAtTime(target, now)
      } else {
        // 20ms exponential smoothing prevents zipper/crackle noise on volume drag
        this.masterGain.gain.setTargetAtTime(target, now, 0.02)
      }
      return
    }
    if (this.audioEl) {
      this.audioEl.volume = target
    }
  }

  private startLoudnessMonitor(): void {
    if (this.levelTimerId !== null) return
    this.levelTimerId = window.setInterval(() => {
      if (!this.graphReady || !this.ctx || !this.analyser || !this.trimGain || !this.pcmBuf) {
        return
      }
      if (!this.audioEl || this.audioEl.paused) {
        return
      }
      if (this.ctx.state !== 'running') {
        this.tryRecoverAudioContext()
        return
      }
      // Safety guard: never leave audio muted if a fullscreen game interrupted a fade ramp
      if (!this.fadingOut && this.fadeGain && this.fadeGain.gain.value < 0.05) {
        const now = this.ctx.currentTime
        this.fadeGain.gain.cancelScheduledValues(now)
        this.fadeGain.gain.setTargetAtTime(1.0, now, 0.05)
      }
      this.analyser.getFloatTimeDomainData(this.pcmBuf)
      let sumSq = 0
      for (let i = 0; i < this.pcmBuf.length; i++) {
        const s = this.pcmBuf[i]
        sumSq += s * s
      }
      const rms = Math.sqrt(sumSq / this.pcmBuf.length)
      if (rms < SILENCE_FLOOR_RMS) {
        // Ignore silence / quiet intros so we never boost background hiss
        return
      }

      const rawDesired = (TARGET_RMS / rms) * (PLATFORM_BASE_TRIM[this.currentPlatform] ?? 1.0)
      const clampedDesired = Math.max(MIN_LEVEL_GAIN, Math.min(MAX_LEVEL_GAIN, rawDesired))

      // Exponential moving average with slow musical time constant (~1.8s)
      const alpha = LEVEL_POLL_MS / 1000 / LEVEL_SMOOTH_TAU_SEC
      this.currentLevelGain += (clampedDesired - this.currentLevelGain) * alpha

      const now = this.ctx.currentTime
      this.trimGain.gain.setTargetAtTime(this.currentLevelGain, now, 0.25)
    }, LEVEL_POLL_MS)
  }

  public attachAudioElement(el: HTMLAudioElement): void {
    this.audioEl = el
    if (!this.ensureGraph()) {
      this.applyMasterVolume(true)
    }
  }

  public setPlatformTrim(platform: PlatformId): void {
    this.currentPlatform = platform
    const base = PLATFORM_BASE_TRIM[platform] ?? 1.0
    this.currentLevelGain = base
    if (this.graphReady && this.ctx && this.trimGain) {
      const now = this.ctx.currentTime
      this.trimGain.gain.cancelScheduledValues(now)
      this.trimGain.gain.setTargetAtTime(base, now, 0.15)
    }
  }

  public setMasterVolume(volume: number): void {
    this.userVolume = Math.max(0, Math.min(1, volume))
    if (this.userVolume > 0 && this.muted) {
      this.muted = false
    }
    this.applyMasterVolume()
  }

  public getMasterVolume(): number {
    return this.userVolume
  }

  public setMuted(muted: boolean): void {
    this.muted = muted
    this.applyMasterVolume()
  }

  public isMuted(): boolean {
    return this.muted
  }

  /**
   * Gentle hardware-clock fade-in (default 280ms).
   * Runs directly on the audio thread — never stalls when window is minimized/backgrounded.
   */
  public fadeInAudio(durationMs = 280): void {
    this.fadingOut = false
    const ready = this.ensureGraph()
    if (ready && this.ctx && this.fadeGain) {
      if (this.ctx.state === 'suspended') {
        void this.ctx.resume().catch(() => {})
      }
      const now = this.ctx.currentTime
      const sec = Math.max(0.05, Math.min(0.6, durationMs / 1000))
      this.fadeGain.gain.cancelScheduledValues(now)
      this.fadeGain.gain.setValueAtTime(0.001, now)
      this.fadeGain.gain.linearRampToValueAtTime(1.0, now + sec)
      return
    }
    this.applyMasterVolume(true)
  }

  /**
   * Gentle hardware-clock fade-out (default 140ms) before track switch or pause.
   */
  public fadeOutAudio(durationMs = 140): Promise<void> {
    if (!this.audioEl || this.audioEl.paused) {
      if (this.graphReady && this.ctx && this.fadeGain) {
        const now = this.ctx.currentTime
        this.fadeGain.gain.cancelScheduledValues(now)
        this.fadeGain.gain.setValueAtTime(1.0, now)
      }
      return Promise.resolve()
    }

    const ready = this.ensureGraph()
    if (ready && this.ctx && this.fadeGain) {
      this.fadingOut = true
      const now = this.ctx.currentTime
      const sec = Math.max(0.04, Math.min(0.35, durationMs / 1000))
      this.fadeGain.gain.cancelScheduledValues(now)
      this.fadeGain.gain.setValueAtTime(Math.max(0.001, this.fadeGain.gain.value), now)
      this.fadeGain.gain.linearRampToValueAtTime(0.001, now + sec)
      return new Promise((resolve) => {
        window.setTimeout(() => {
          this.fadingOut = false
          resolve()
        }, Math.round(sec * 1000))
      })
    }

    return Promise.resolve()
  }

  // Kept as clean no-ops for interface compatibility with legacy callers
  public setRainLevel(_level: number): void {}
  public getRainLevel(): number {
    return 0
  }
  public setVinylLevel(_level: number): void {}
  public getVinylLevel(): number {
    return 0
  }
  public startFallbackSynth(_withRain = false): void {}
  public stopFallbackSynth(): void {}
  public isFallbackSynthActive(): boolean {
    return false
  }
}

export const ambientEngine = new CleanAudioEngine()
