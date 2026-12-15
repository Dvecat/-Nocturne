import React, { useEffect, useState } from 'react'
import { ChevronDown, ChevronUp, Disc, Heart, Pause, Play, RefreshCw } from 'lucide-react'
import type {
  AccountStatus,
  PlatformId,
  RecommendationPayload,
  UnifiedPlaylist,
  UnifiedTrack
} from '../../../shared/types'

export interface RecommendPageProps {
  recommendations: RecommendationPayload
  accounts: Record<PlatformId, AccountStatus>
  isRefreshing: boolean
  platform: PlatformId
  onSelectPlatform: (platform: PlatformId) => void
  isRoaming: boolean
  isRoamLoading: boolean
  onStartRoam: () => void
  onNextRoam: () => void
  currentTrack: UnifiedTrack | null
  isPlaying: boolean
  onTogglePlayCurrent: () => void
  likedUids: Set<string>
  onRefresh: () => void
  onPlayTrack: (track: UnifiedTrack, queue: UnifiedTrack[]) => void
  onPlayAll: (tracks: UnifiedTrack[]) => void
  onToggleLike: (track: UnifiedTrack) => void
  onOpenPlaylist: (playlist: UnifiedPlaylist) => void
  onOpenLogin: (platform: PlatformId) => void
  onSearchArtist: (artist: string) => void
}

function formatDuration(ms: number): string {
  if (!ms || ms <= 0) return '--:--'
  const totalSec = Math.floor(ms / 1000)
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
}

export const RecommendPage: React.FC<RecommendPageProps> = ({
  recommendations,
  accounts,
  isRefreshing,
  platform,
  onSelectPlatform,
  isRoaming,
  isRoamLoading,
  onStartRoam,
  onNextRoam,
  currentTrack,
  isPlaying,
  onTogglePlayCurrent,
  likedUids,
  onRefresh,
  onPlayTrack,
  onPlayAll,
  onToggleLike,
  onOpenPlaylist,
  onOpenLogin,
  onSearchArtist
}) => {
  const { daily, playlists } = recommendations
  const [showAllDaily, setShowAllDaily] = useState(false)
  useEffect(() => {
    setShowAllDaily(false)
  }, [platform])
  const visibleDaily = showAllDaily ? daily : daily.slice(0, 8)
  const hasMoreDaily = daily.length > 8
  const platformLabel = platform === 'netease' ? '网易云音乐' : 'QQ 音乐'
  const platformLoggedIn = Boolean(accounts[platform]?.loggedIn)
  const otherPlatform: PlatformId = platform === 'netease' ? 'qqmusic' : 'netease'
  const otherPlatformLabel = otherPlatform === 'netease' ? '网易云音乐' : 'QQ 音乐'

  return (
    <main className="track-stage recommend-page">
      <div className="recommend-head">
        <div className="recommend-head-titles">
          <h2 className="recommend-title">推荐</h2>
          <div className="recommend-platform-switch" role="group" aria-label="推荐平台">
            <button
              type="button"
              className={`recommend-platform-btn ${platform === 'netease' ? 'is-active' : ''}`}
              onClick={() => onSelectPlatform('netease')}
            >
              网易云音乐
            </button>
            <button
              type="button"
              className={`recommend-platform-btn ${platform === 'qqmusic' ? 'is-active' : ''}`}
              onClick={() => onSelectPlatform('qqmusic')}
            >
              QQ音乐
            </button>
          </div>
        </div>
        <div className="recommend-head-actions">
          <button
            type="button"
            className={`recommend-roam-btn ${isRoaming ? 'is-roaming' : ''}`}
            onClick={isRoaming ? onNextRoam : onStartRoam}
            disabled={isRoamLoading || !platformLoggedIn}
            title={isRoaming ? '私人漫游：下一首' : '开启私人漫游'}
          >
            <Play size={11} fill="currentColor" />
            私人漫游
          </button>
          <button
            type="button"
            className="recommend-refresh-btn"
            onClick={onRefresh}
            title="刷新推荐（重拉漫游并换一批歌单）"
            disabled={isRefreshing}
          >
            <RefreshCw size={15} className={isRefreshing ? 'spin-anim' : ''} />
          </button>
        </div>
      </div>

      {!platformLoggedIn ? (
        <div className="recommend-empty">
          <div className="recommend-empty-title">登录{platformLabel}后查看推荐</div>
          <div className="recommend-empty-sub">每张推荐和私人漫游都来自你已登录的音乐账号</div>
          <div className="recommend-empty-actions">
            <button
              type="button"
              className="recommend-login-btn"
              onClick={() => onOpenLogin(platform)}
            >
              登录{platformLabel}
            </button>
            {!accounts[otherPlatform].loggedIn && (
              <button
                type="button"
                className="recommend-login-btn"
                onClick={() => onOpenLogin(otherPlatform)}
              >
                登录{otherPlatformLabel}
              </button>
            )}
          </div>
        </div>
      ) : (
        <>
          <section className="recommend-section">
            <div className="recommend-section-head">
              <h3 className="recommend-section-title">
                每日推荐
                <span className="recommend-section-count">{daily.length} 首</span>
              </h3>
              {daily.length > 0 && (
                <button
                  type="button"
                  className="recommend-play-all"
                  onClick={() => onPlayAll(daily)}
                >
                  <Play size={12} fill="currentColor" />
                  播放全部
                </button>
              )}
            </div>
            {daily.length > 0 ? (
              <>
                <div className="recommend-daily">
                  {visibleDaily.map((track, idx) => {
                  const isCurrent = currentTrack?.uid === track.uid
                  const isLiked = likedUids.has(track.uid) || Boolean(track.liked)
                  return (
                    <div
                      key={`${track.uid}-${idx}`}
                      className={`recommend-row ${isCurrent ? 'is-active' : ''}`}
                      role="button"
                      tabIndex={0}
                      onClick={() => onPlayTrack(track, daily)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') onPlayTrack(track, daily)
                      }}
                    >
                      <div className="recommend-row-index">
                        {isCurrent ? (
                          <span className={`eq-bars ${!isPlaying ? 'is-paused' : ''}`}>
                            <span className="eq-bar" />
                            <span className="eq-bar" />
                            <span className="eq-bar" />
                          </span>
                        ) : (
                          String(idx + 1).padStart(2, '0')
                        )}
                      </div>
                      <div className="recommend-row-cover">
                        {track.coverUrl ? (
                          <img src={track.coverUrl} alt="" loading="lazy" />
                        ) : (
                          <Disc size={16} />
                        )}
                        <button
                          type="button"
                          className="track-cover-play"
                          onClick={(e) => {
                            e.stopPropagation()
                            if (isCurrent) {
                              onTogglePlayCurrent()
                            } else {
                              onPlayTrack(track, daily)
                            }
                          }}
                          onDoubleClick={(e) => e.stopPropagation()}
                          title={isCurrent ? (isPlaying ? '暂停' : '播放') : '播放'}
                        >
                          {isCurrent && isPlaying ? (
                            <Pause size={14} fill="currentColor" />
                          ) : (
                            <Play size={14} fill="currentColor" />
                          )}
                        </button>
                      </div>
                      <div className="recommend-row-main">
                        <span className="recommend-row-title" title={track.title}>
                          {track.title}
                        </span>
                        <span className="recommend-row-artists">
                          {track.artists.map((artist, ai) => (
                            <React.Fragment key={`${artist}-${ai}`}>
                              {ai > 0 && <span className="artist-sep"> / </span>}
                              <button
                                type="button"
                                className="artist-link"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  onSearchArtist(artist)
                                }}
                                title={`查看 ${artist} 的歌曲`}
                              >
                                {artist}
                              </button>
                            </React.Fragment>
                          ))}
                        </span>
                      </div>
                      <div className="recommend-row-album" title={track.album || ''}>
                        {track.album || ''}
                      </div>
                      <button
                        type="button"
                        className={`recommend-row-heart ${isLiked ? 'is-liked' : ''}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          onToggleLike(track)
                        }}
                        title={isLiked ? '取消喜欢' : '喜欢'}
                      >
                        <Heart size={14} fill={isLiked ? 'currentColor' : 'none'} />
                      </button>
                      <div className="recommend-row-duration">
                        {formatDuration(track.durationMs)}
                      </div>
                    </div>
                  )
                })}
                </div>
                {hasMoreDaily && (
                  <div className="recommend-daily-more">
                    <button
                      type="button"
                      className="recommend-more-btn"
                      onClick={() => setShowAllDaily((prev) => !prev)}
                    >
                      {showAllDaily ? (
                        <>
                          <ChevronUp size={13} />
                          收起列表
                        </>
                      ) : (
                        <>
                          <ChevronDown size={13} />
                          展开全部 {daily.length} 首
                        </>
                      )}
                    </button>
                  </div>
                )}
              </>
            ) : (
              <div className="recommend-inline-empty">暂无每日推荐</div>
            )}
          </section>

          <section className="recommend-section">
            <div className="recommend-section-head">
              <h3 className="recommend-section-title">
                推荐歌单
                <span className="recommend-section-count">{playlists.length} 个</span>
              </h3>
            </div>
            {playlists.length > 0 ? (
              <div className="recommend-playlist-grid">
                {playlists.map((pl, idx) => (
                  <button
                    key={`${pl.id}-${idx}`}
                    type="button"
                    className="recommend-playlist-card"
                    onClick={() => onOpenPlaylist(pl)}
                    title={pl.name}
                  >
                    <div className="recommend-playlist-cover">
                      {pl.coverUrl ? (
                        <img src={pl.coverUrl} alt="" loading="lazy" />
                      ) : (
                        <Disc size={30} />
                      )}
                    </div>
                    <div className="recommend-playlist-name">{pl.name}</div>
                    <div className="recommend-playlist-meta">
                      {pl.description ? `${pl.description} · ` : ''}
                      {pl.trackCount > 0 ? `${pl.trackCount} 首` : '歌单'}
                    </div>
                  </button>
                ))}
              </div>
            ) : (
              <div className="recommend-inline-empty">暂无推荐歌单</div>
            )}
          </section>
        </>
      )}
    </main>
  )
}
