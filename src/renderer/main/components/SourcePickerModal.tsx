import React, { useEffect, useState } from 'react'
import { ArrowLeftRight, Check, RefreshCw, X } from 'lucide-react'
import type { ResolvedPlayback, UnifiedTrack } from '../../../shared/types'

export interface SourcePickerModalProps {
  track: UnifiedTrack | null
  currentResolved: ResolvedPlayback | null
  onClose: () => void
  onSelectCandidate: (sourceTrack: UnifiedTrack, targetCandidate: UnifiedTrack | null) => Promise<void>
}

function formatDuration(ms: number): string {
  if (!ms || ms <= 0) return '--:--'
  const totalSec = Math.floor(ms / 1000)
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
}

export const SourcePickerModal: React.FC<SourcePickerModalProps> = ({
  track,
  currentResolved,
  onClose,
  onSelectCandidate
}) => {
  const [candidates, setCandidates] = useState<UnifiedTrack[]>([])
  const [loading, setLoading] = useState(false)
  const [applyingUid, setApplyingUid] = useState<string | null>(null)

  useEffect(() => {
    if (!track) {
      setCandidates([])
      return
    }
    let cancelled = false
    setLoading(true)
    window.nocturne
      .getAlternativeCandidates(track)
      .then((list) => {
        if (!cancelled) {
          setCandidates(list || [])
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCandidates([])
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [track])

  if (!track) return null

  const handleChoose = async (candidate: UnifiedTrack | null): Promise<void> => {
    const key = candidate ? candidate.uid : '__auto__'
    setApplyingUid(key)
    try {
      await onSelectCandidate(track, candidate)
      onClose()
    } finally {
      setApplyingUid(null)
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div>
            <h3 className="modal-title">切换音源</h3>
            <p className="modal-subtitle">
              为「{track.title} — {track.artists.join(' / ')}」选择音源
            </p>
          </div>
          <button type="button" className="win-btn" onClick={onClose} title="关闭">
            <X size={15} />
          </button>
        </div>

        <div className="modal-body">
          {loading ? (
            <div className="stage-empty" style={{ minHeight: 180 }}>
              <RefreshCw size={18} className="spin-anim" />
              <span>加载中</span>
            </div>
          ) : candidates.length === 0 ? (
            <div className="stage-empty" style={{ minHeight: 180 }}>
              <span>未找到其他版本</span>
              <span>可登录对应平台账号后重试</span>
            </div>
          ) : (
            (() => {
              const qualityTags = new Set(candidates.map((c) => c.qualityTag || ''))
              const showQuality = qualityTags.size > 1
              return candidates.map((cand) => {
                const isCurrentActual =
                  currentResolved &&
                  currentResolved.actualPlatform === cand.platform &&
                  currentResolved.actualTrackId === cand.id
                const platformLabel = cand.platform === 'netease' ? '网易云音乐' : 'QQ 音乐'

                return (
                  <button
                    key={cand.uid}
                    type="button"
                    className={`candidate-item ${isCurrentActual ? 'is-selected' : ''}`}
                    disabled={applyingUid !== null}
                    onClick={() => void handleChoose(cand)}
                  >
                    <div className="candidate-main">
                      <div className="candidate-title-row">
                        <span
                          className={`candidate-dot candidate-dot--${cand.platform}`}
                          title={platformLabel}
                        />
                        <span className="candidate-title">{cand.title}</span>
                      </div>
                      <div className="candidate-meta">
                        {cand.artists.join(' / ')}
                        {cand.album ? ` · ${cand.album}` : ''}
                        {!cand.playable
                          ? ' · 不可播放'
                          : cand.previewOnly
                            ? ' · 试听'
                            : ''}
                      </div>
                    </div>

                    <div className="candidate-right">
                      {showQuality && cand.qualityTag && (
                        <span className="candidate-quality">{cand.qualityTag}</span>
                      )}
                      <span className="candidate-duration">
                        {formatDuration(cand.durationMs)}
                      </span>
                      {applyingUid === cand.uid ? (
                        <RefreshCw size={14} className="spin-anim" />
                      ) : isCurrentActual ? (
                        <Check size={14} className="candidate-check-icon" />
                      ) : (
                        <ArrowLeftRight size={13} className="candidate-swap-icon" />
                      )}
                    </div>
                  </button>
                )
              })
            })()
          )}
        </div>

        <div className="modal-footer">
          <button
            type="button"
            className="btn-ghost"
            disabled={applyingUid !== null}
            onClick={() => void handleChoose(null)}
          >
            自动选择音源
          </button>
          <button type="button" className="btn-ghost" onClick={onClose}>
            取消
          </button>
        </div>
      </div>
    </div>
  )
}
