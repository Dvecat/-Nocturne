import type { PlatformId } from '../../../shared/types'

/**
 * Pure Web Audio API Darkroom Ambient & Mixing Engine
 * - Midnight Rain Synthesizer (stereo pink/brown noise + gust LFO + dual filters)
 * - Vintage Vinyl Crackle Synthesizer (warm analog floor + stochastic dust micro-impulses)
 * - Darkroom Nocturne Felt-Piano / Pad Fallback Synth (Ryuichi Sakamoto / Satie inspired minor-9th voicings)
 * - CORS-safe <audio> smooth fade-in/out & cross-platform loudness trim controller
 */

const PLATFORM_LOUDNESS_TRIM: Record<PlatformId, number> = {
  netease: 0.96,
  qqmusic: 0.92
}

// Melancholic darkroom minor-9th / maj7 chord progression (MIDI notes)
// Dm9 -> Bbmaj7(#11) -> Gm9 -> Asus4(b9)
const NOCTURNE_CHORDS: number[][] = [
  [50, 57, 60, 64, 65], // D3, A3, C4, E4, F4
  [46, 53, 57, 60, 64], // Bb2, F3, A3, C4, E4
  [43, 50, 53, 58, 60], // G2, D3, F3, Bb3, C4
  [45, 52, 55, 57, 60]  // A2, E3, G3, A3, C4
]

function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12)
}

export class DarkroomAmbientEngine {
  private ctx: AudioContext | null = null
  private masterAmbientGain: GainNode | null = null

  // Rain nodes
  private rainLevel = 0
  private rainSource: AudioBufferSourceNode | null = null
  private rainGain: GainNode | null = null
  private rainLfo: OscillatorNode | null = null

  // Vinyl nodes
  private vinylLevel = 0
  private vinylSource: AudioBufferSourceNode | null = null
  private vinylGain: GainNode | null = null

  // Fallback darkroom synth state
  private fallbackSynthGain: GainNode | null = null
  private fallbackTimer: number | null = null
  private fallbackActive = false
  private chordIndex = 0
  private fallbackVolume = 0.28

  // HTMLAudioElement fade & cross-platform loudness equalization
  private audioEl: HTMLAudioElement | null = null
  private userVolume = 0.8
  private muted = false
  private currentPlatform: PlatformId = 'netease'
  private fadeMultiplier = 1
  private fadeTimerId: number | null = null
  private fadeSafetyId: number | null = null
  private visibilityBound = false

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
      this.ctx = new AudioCtx()
      this.masterAmbientGain = this.ctx.createGain()
      this.masterAmbientGain.gain.value = 0.9
      this.masterAmbientGain.connect(this.ctx.destination)
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {
        // Will resume on next user gesture
      })
    }
    return this.ctx
  }

  // ============================================================================
  // <audio> Element Attachment, Smooth Crossfade & Platform Loudness Balance
  // ============================================================================

  public attachAudioElement(el: HTMLAudioElement): void {
    this.audioEl = el
    this.applyEffectiveAudioVolume()
    if (!this.visibilityBound && typeof document !== 'undefined') {
      this.visibilityBound = true
      document.addEventListener('visibilitychange', () => {
        if (document.hidden && this.audioEl && !this.audioEl.paused && this.fadeMultiplier < 1) {
          this.clearFadeTimers()
          this.fadeMultiplier = 1
          this.applyEffectiveAudioVolume()
        }
      })
    }
  }

  private clearFadeTimers(): void {
    if (this.fadeTimerId !== null) {
      window.clearInterval(this.fadeTimerId)
      this.fadeTimerId = null
    }
    if (this.fadeSafetyId !== null) {
      window.clearTimeout(this.fadeSafetyId)
      this.fadeSafetyId = null
    }
  }

  public setPlatformTrim(platform: PlatformId): void {
    this.currentPlatform = platform
    this.applyEffectiveAudioVolume()
  }

  public setMasterVolume(volume: number): void {
    this.userVolume = Math.max(0, Math.min(1, volume))
    if (this.userVolume > 0 && this.muted) {
      this.muted = false
    }
    this.applyEffectiveAudioVolume()
  }

  public getMasterVolume(): number {
    return this.userVolume
  }

  public setMuted(muted: boolean): void {
    this.muted = muted
    this.applyEffectiveAudioVolume()
  }

  public isMuted(): boolean {
    return this.muted
  }

  private applyEffectiveAudioVolume(): void {
    if (!this.audioEl) return
    if (this.muted || this.userVolume <= 0.001) {
      this.audioEl.volume = 0
      return
    }
    // Perceptual curve + cross-platform loudness normalization + fade envelope
    const perceptual = Math.pow(this.userVolume, 1.32)
    const trim = PLATFORM_LOUDNESS_TRIM[this.currentPlatform] ?? 0.95
    const target = Math.max(0, Math.min(1, perceptual * trim * this.fadeMultiplier))
    this.audioEl.volume = target
  }

  public fadeInAudio(durationMs = 420): void {
    this.clearFadeTimers()
    // Never dip volume when window is hidden/minimized (prevents background volume drop)
    if (typeof document !== 'undefined' && document.hidden) {
      this.fadeMultiplier = 1
      this.applyEffectiveAudioVolume()
      return
    }
    const start = performance.now()
    const from = 0.25
    this.fadeMultiplier = from
    this.applyEffectiveAudioVolume()

    const finish = (): void => {
      this.clearFadeTimers()
      this.fadeMultiplier = 1
      this.applyEffectiveAudioVolume()
    }

    this.fadeTimerId = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) {
        finish()
        return
      }
      const progress = Math.min(1, (performance.now() - start) / durationMs)
      this.fadeMultiplier = from + (1 - from) * (1 - Math.pow(1 - progress, 3))
      this.applyEffectiveAudioVolume()
      if (progress >= 1) {
        finish()
      }
    }, 16)

    // Hard guarantee: volume ALWAYS reaches 1.0 even if timers are throttled
    this.fadeSafetyId = window.setTimeout(finish, durationMs + 120)
  }

  public fadeOutAudio(durationMs = 240): Promise<void> {
    this.clearFadeTimers()
    if (
      !this.audioEl ||
      this.audioEl.paused ||
      (typeof document !== 'undefined' && document.hidden)
    ) {
      this.fadeMultiplier = 1
      this.applyEffectiveAudioVolume()
      return Promise.resolve()
    }

    return new Promise((resolve) => {
      const start = performance.now()
      const startMult = this.fadeMultiplier
      let done = false

      const finish = (): void => {
        if (done) return
        done = true
        this.clearFadeTimers()
        this.fadeMultiplier = 0
        this.applyEffectiveAudioVolume()
        resolve()
      }

      this.fadeTimerId = window.setInterval(() => {
        const progress = Math.min(1, (performance.now() - start) / durationMs)
        this.fadeMultiplier = startMult * (1 - progress)
        this.applyEffectiveAudioVolume()
        if (progress >= 1) {
          finish()
        }
      }, 16)

      this.fadeSafetyId = window.setTimeout(finish, durationMs + 80)
    })
  }

  // ============================================================================
  // 1. Midnight Rain Synthesizer (Pink/Brown Stereo Noise + Dual Filters + Gust LFO)
  // ============================================================================

  public setRainLevel(level: number): void {
    this.rainLevel = Math.max(0, Math.min(1, level))
    if (this.rainLevel <= 0.005) {
      if (this.rainGain && this.ctx) {
        this.rainGain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.18)
      }
      return
    }

    const ctx = this.ensureContext()
    if (!this.rainSource || !this.rainGain) {
      this.setupRainGraph(ctx)
    }
    if (this.rainGain) {
      // Gentle perceptual curve capped so rain always sits tastefully under music
      const gainVal = Math.pow(this.rainLevel, 1.35) * 0.34
      this.rainGain.gain.setTargetAtTime(gainVal, ctx.currentTime, 0.22)
    }
  }

  public getRainLevel(): number {
    return this.rainLevel
  }

  private setupRainGraph(ctx: AudioContext): void {
    const durationSec = 6
    const length = ctx.sampleRate * durationSec
    const buffer = ctx.createBuffer(2, length, ctx.sampleRate)

    for (let ch = 0; ch < 2; ch++) {
      const data = buffer.getChannelData(ch)
      // Paul Kellet pink noise state + brown noise integration
      let b0 = 0,
        b1 = 0,
        b2 = 0,
        b3 = 0,
        b4 = 0,
        b5 = 0,
        b6 = 0
      let brown = 0

      for (let i = 0; i < length; i++) {
        const white = Math.random() * 2 - 1
        b0 = 0.99886 * b0 + white * 0.0555179
        b1 = 0.99332 * b1 + white * 0.0750759
        b2 = 0.969 * b2 + white * 0.153852
        b3 = 0.8665 * b3 + white * 0.3104856
        b4 = 0.55 * b4 + white * 0.5329522
        b5 = -0.7616 * b5 - white * 0.016898
        const pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.09
        b6 = white * 0.115926

        brown = (brown + 0.02 * white) / 1.02
        const sample = pink * 0.62 + brown * 1.45

        // Crossfade loop edges seamlessly over 4000 samples
        data[i] = sample
      }

      // Seamless loop edge smoothing
      const fadeSamples = 4096
      for (let i = 0; i < fadeSamples; i++) {
        const alpha = i / fadeSamples
        data[i] = data[i] * alpha + data[length - fadeSamples + i] * (1 - alpha)
      }
    }

    const src = ctx.createBufferSource()
    src.buffer = buffer
    src.loop = true

    // Window-pane muffled lowpass + patter bandpass
    const lowpass = ctx.createBiquadFilter()
    lowpass.type = 'lowpass'
    lowpass.frequency.value = 1350
    lowpass.Q.value = 0.55

    const highpass = ctx.createBiquadFilter()
    highpass.type = 'highpass'
    highpass.frequency.value = 135

    const bandpass = ctx.createBiquadFilter()
    bandpass.type = 'bandpass'
    bandpass.frequency.value = 820
    bandpass.Q.value = 0.65

    // Subtle slow wind-gust modulation on lowpass cutoff
    const lfo = ctx.createOscillator()
    lfo.type = 'sine'
    lfo.frequency.value = 0.085
    const lfoDepth = ctx.createGain()
    lfoDepth.gain.value = 260
    lfo.connect(lfoDepth)
    lfoDepth.connect(lowpass.frequency)

    const rainGain = ctx.createGain()
    rainGain.gain.value = 0

    src.connect(highpass)
    highpass.connect(lowpass)
    lowpass.connect(rainGain)

    // Parallel gentle droplet mid-sheen
    highpass.connect(bandpass)
    const dropletGain = ctx.createGain()
    dropletGain.gain.value = 0.35
    bandpass.connect(dropletGain)
    dropletGain.connect(rainGain)

    rainGain.connect(this.masterAmbientGain!)

    src.start()
    lfo.start()

    this.rainSource = src
    this.rainGain = rainGain
    this.rainLfo = lfo
  }

  // ============================================================================
  // 2. Vintage Vinyl Crackle & Analog Warmth Synthesizer
  // ============================================================================

  public setVinylLevel(level: number): void {
    this.vinylLevel = Math.max(0, Math.min(1, level))
    if (this.vinylLevel <= 0.005) {
      if (this.vinylGain && this.ctx) {
        this.vinylGain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.16)
      }
      return
    }

    const ctx = this.ensureContext()
    if (!this.vinylSource || !this.vinylGain) {
      this.setupVinylGraph(ctx)
    }
    if (this.vinylGain) {
      const gainVal = Math.pow(this.vinylLevel, 1.25) * 0.28
      this.vinylGain.gain.setTargetAtTime(gainVal, ctx.currentTime, 0.2)
    }
  }

  public getVinylLevel(): number {
    return this.vinylLevel
  }

  private setupVinylGraph(ctx: AudioContext): void {
    const durationSec = 7
    const sr = ctx.sampleRate
    const length = sr * durationSec
    const buffer = ctx.createBuffer(2, length, sr)

    for (let ch = 0; ch < 2; ch++) {
      const data = buffer.getChannelData(ch)
      let lpState = 0
      let crackleEnv = 0

      for (let i = 0; i < length; i++) {
        // Warm low-level analog turntable rumble/hiss
        const white = Math.random() * 2 - 1
        lpState = lpState * 0.92 + white * 0.08
        const warmFloor = lpState * 0.085 + white * 0.012

        // Sparse stochastic dust crackles & micro-pops
        const roll = Math.random()
        if (roll < 0.00028) {
          // Occasional soft dust pop
          crackleEnv = 0.38 + Math.random() * 0.34
        } else if (roll < 0.0019) {
          // Delicate surface micro-crackle
          crackleEnv = Math.max(crackleEnv, 0.1 + Math.random() * 0.15)
        }

        const crackleSample = crackleEnv * (Math.random() * 2 - 0.6)
        crackleEnv *= 0.84 // Fast ~0.3ms impulse decay

        data[i] = Math.tanh(warmFloor + crackleSample)
      }
    }

    const src = ctx.createBufferSource()
    src.buffer = buffer
    src.loop = true

    // Analog warm EQ curve (roll off sub boom and harsh >3.6kHz digital fizz)
    const hp = ctx.createBiquadFilter()
    hp.type = 'highpass'
    hp.frequency.value = 210

    const lp = ctx.createBiquadFilter()
    lp.type = 'lowpass'
    lp.frequency.value = 3400
    lp.Q.value = 0.7

    const warmthPeak = ctx.createBiquadFilter()
    warmthPeak.type = 'peaking'
    warmthPeak.frequency.value = 1450
    warmthPeak.Q.value = 0.9
    warmthPeak.gain.value = 2.5

    const vinylGain = ctx.createGain()
    vinylGain.gain.value = 0

    src.connect(hp)
    hp.connect(warmthPeak)
    warmthPeak.connect(lp)
    lp.connect(vinylGain)
    vinylGain.connect(this.masterAmbientGain!)

    src.start()

    this.vinylSource = src
    this.vinylGain = vinylGain
  }

  // ============================================================================
  // 3. Darkroom Nocturne Felt-Piano / Ambient Pad Fallback Synth
  // ============================================================================

  public isFallbackSynthActive(): boolean {
    return this.fallbackActive
  }

  public startFallbackSynth(autoRain = true): void {
    const ctx = this.ensureContext()
    if (!this.fallbackSynthGain) {
      this.fallbackSynthGain = ctx.createGain()
      this.fallbackSynthGain.gain.value = this.fallbackVolume

      // Lush darkroom tape-delay / ambient echo tail
      const dryGain = ctx.createGain()
      dryGain.gain.value = 0.8

      const delayL = ctx.createDelay(2.0)
      delayL.delayTime.value = 0.46
      const delayR = ctx.createDelay(2.0)
      delayR.delayTime.value = 0.68

      const feedback = ctx.createGain()
      feedback.gain.value = 0.36

      const echoFilter = ctx.createBiquadFilter()
      echoFilter.type = 'lowpass'
      echoFilter.frequency.value = 920

      this.fallbackSynthGain.connect(dryGain)
      dryGain.connect(this.masterAmbientGain!)

      this.fallbackSynthGain.connect(echoFilter)
      echoFilter.connect(delayL)
      delayL.connect(delayR)
      delayR.connect(feedback)
      feedback.connect(echoFilter)

      const wetGain = ctx.createGain()
      wetGain.gain.value = 0.42
      delayL.connect(wetGain)
      delayR.connect(wetGain)
      wetGain.connect(this.masterAmbientGain!)
    }

    this.fallbackSynthGain.gain.cancelScheduledValues(ctx.currentTime)
    this.fallbackSynthGain.gain.setTargetAtTime(this.fallbackVolume, ctx.currentTime, 0.25)

    // Gently bring in subtle night rain if currently silent
    if (autoRain && this.rainLevel < 0.15) {
      this.setRainLevel(0.28)
    }

    if (this.fallbackActive) return
    this.fallbackActive = true

    this.triggerNocturneChord()
    this.fallbackTimer = window.setInterval(() => {
      if (this.fallbackActive) {
        this.triggerNocturneChord()
      }
    }, 4800)
  }

  public stopFallbackSynth(): void {
    this.fallbackActive = false
    if (this.fallbackTimer !== null) {
      window.clearInterval(this.fallbackTimer)
      this.fallbackTimer = null
    }
    if (this.fallbackSynthGain && this.ctx) {
      this.fallbackSynthGain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.35)
    }
  }

  private triggerNocturneChord(): void {
    if (!this.ctx || !this.fallbackSynthGain || !this.fallbackActive) return
    const ctx = this.ctx
    const chord = NOCTURNE_CHORDS[this.chordIndex % NOCTURNE_CHORDS.length]
    this.chordIndex++

    const now = ctx.currentTime
    chord.forEach((midi, idx) => {
      // Slight arpeggiated human strum timing (55ms apart)
      const noteStart = now + idx * 0.065
      const freq = midiToFreq(midi)

      // Felt-piano fundamental (sine) + warm upper harmonic (soft detuned triangle)
      const oscMain = ctx.createOscillator()
      oscMain.type = 'sine'
      oscMain.frequency.setValueAtTime(freq, noteStart)

      const oscWarm = ctx.createOscillator()
      oscWarm.type = 'triangle'
      oscWarm.frequency.setValueAtTime(freq, noteStart)
      oscWarm.detune.setValueAtTime((idx % 2 === 0 ? 1 : -1) * 4.5, noteStart)

      const voiceFilter = ctx.createBiquadFilter()
      voiceFilter.type = 'lowpass'
      voiceFilter.frequency.setValueAtTime(760, noteStart)
      voiceFilter.frequency.exponentialRampToValueAtTime(280, noteStart + 4.4)

      const env = ctx.createGain()
      const peakGain = idx === 0 ? 0.15 : 0.11
      env.gain.setValueAtTime(0.0001, noteStart)
      env.gain.linearRampToValueAtTime(peakGain, noteStart + 0.14)
      env.gain.exponentialRampToValueAtTime(0.0008, noteStart + 5.1)

      const triMix = ctx.createGain()
      triMix.gain.value = 0.28

      oscMain.connect(voiceFilter)
      oscWarm.connect(triMix)
      triMix.connect(voiceFilter)
      voiceFilter.connect(env)
      env.connect(this.fallbackSynthGain!)

      oscMain.start(noteStart)
      oscWarm.start(noteStart)
      oscMain.stop(noteStart + 5.3)
      oscWarm.stop(noteStart + 5.3)
    })
  }

  public dispose(): void {
    this.stopFallbackSynth()
    try {
      this.rainSource?.stop()
      this.rainLfo?.stop()
      this.vinylSource?.stop()
      this.ctx?.close()
    } catch {
      // Ignore already stopped nodes
    }
  }
}

export const ambientEngine = new DarkroomAmbientEngine()
