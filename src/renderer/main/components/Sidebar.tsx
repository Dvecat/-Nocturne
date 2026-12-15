import React, { useEffect, useRef, useState } from 'react'
import {
  Check,
  ChevronDown,
  Compass,
  Edit3,
  Heart,
  Music2,
  Plus,
  RefreshCw,
  Trash2,
  X
} from 'lucide-react'
import type { AccountStatus, PlatformId, UnifiedPlaylist } from '../../../shared/types'

export const VIEW_RECOMMEND = '__recommend__'
export const VIEW_SEARCH = '__search__'

export interface SidebarProps {
  activeView: string
  playlists: UnifiedPlaylist[]
  accounts: Record<PlatformId, AccountStatus>
  isRefreshingPlaylists: boolean
  onSelectView: (viewId: string) => void
  onRefreshPlaylists: () => void
  onCreateMixedPlaylist: (name: string) => Promise<void>
  onRenamePlaylist: (playlistId: string, newName: string) => Promise<void>
  onDeletePlaylist: (playlistId: string) => Promise<void>
  onOpenLogin: (platform: PlatformId) => void
}

function cleanName(name: string): string {
  return (
    name
      .replace(/\s*\/\/.*$/g, '')
      .replace(/\s*·\s*(网易云音乐|网易云|QQ\s*音乐|QQ音乐)\s*$/i, '')
      .trim() || name
  )
}

function platformOf(playlist: UnifiedPlaylist): PlatformId | null {
  if (playlist.kind === 'netease') return 'netease'
  if (playlist.kind === 'qqmusic') return 'qqmusic'
  if (playlist.platform === 'netease' || playlist.platform === 'qqmusic') return playlist.platform
  return null
}

function favoriteFirst(list: UnifiedPlaylist[]): UnifiedPlaylist[] {
  return [...list.filter((p) => p.isFavoriteList), ...list.filter((p) => !p.isFavoriteList)]
}

export const Sidebar: React.FC<SidebarProps> = ({
  activeView,
  playlists,
  accounts,
  isRefreshingPlaylists,
  onSelectView,
  onRefreshPlaylists,
  onCreateMixedPlaylist,
  onRenamePlaylist,
  onDeletePlaylist,
  onOpenLogin
}) => {
  const [isCreating, setIsCreating] = useState(false)
  const [newPlaylistName, setNewPlaylistName] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingName, setEditingName] = useState('')
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})
  const createInputRef = useRef<HTMLInputElement | null>(null)
  const editInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (isCreating) {
      createInputRef.current?.focus()
    }
  }, [isCreating])

  useEffect(() => {
    if (editingId) {
      editInputRef.current?.focus()
      editInputRef.current?.select()
    }
  }, [editingId])

  const neteasePlaylists = favoriteFirst(
    playlists.filter((p) => p.kind !== 'mixed' && platformOf(p) === 'netease')
  )
  const qqPlaylists = favoriteFirst(
    playlists.filter((p) => p.kind !== 'mixed' && platformOf(p) === 'qqmusic')
  )
  const mixedPlaylists = playlists.filter((p) => p.kind === 'mixed')

  const toggleGroup = (key: string): void => {
    setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  const submitCreate = async (): Promise<void> => {
    const name = newPlaylistName.trim()
    if (!name) {
      setIsCreating(false)
      setNewPlaylistName('')
      return
    }
    await onCreateMixedPlaylist(name)
    setNewPlaylistName('')
    setIsCreating(false)
  }

  const submitRename = async (playlistId: string): Promise<void> => {
    const trimmed = editingName.trim()
    if (trimmed) {
      await onRenamePlaylist(playlistId, trimmed)
    }
    setEditingId(null)
    setEditingName('')
  }

  const renderPlaylistItem = (pl: UnifiedPlaylist): React.ReactNode => {
    const isEditing = editingId === pl.id
    if (isEditing) {
      return (
        <div key={pl.id} className="sidebar-inline-form">
          <input
            ref={editInputRef}
            type="text"
            className="sidebar-inline-input"
            value={editingName}
            onChange={(e) => setEditingName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                void submitRename(pl.id)
              } else if (e.key === 'Escape') {
                setEditingId(null)
              }
            }}
          />
          <button
            type="button"
            className="sidebar-mini-action"
            onClick={() => void submitRename(pl.id)}
            title="保存"
          >
            <Check size={13} />
          </button>
          <button
            type="button"
            className="sidebar-mini-action"
            onClick={() => setEditingId(null)}
            title="取消"
          >
            <X size={13} />
          </button>
        </div>
      )
    }

    return (
      <div
        key={pl.id}
        role="button"
        tabIndex={0}
        className={`sidebar-item ${activeView === pl.id ? 'is-active' : ''}`}
        onClick={() => onSelectView(pl.id)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') onSelectView(pl.id)
        }}
      >
        <span className="sidebar-item-main">
          {pl.isFavoriteList ? (
            <Heart size={14} className="sidebar-item-icon" />
          ) : (
            <Music2 size={14} className="sidebar-item-icon" />
          )}
          <span className="sidebar-item-name">{cleanName(pl.name)}</span>
        </span>
        <span className="sidebar-item-count hide-on-hover">{pl.trackCount}</span>
        {pl.kind === 'mixed' && (
          <span className="sidebar-item-actions" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="sidebar-mini-action"
              onClick={() => {
                setEditingId(pl.id)
                setEditingName(pl.name)
              }}
              title="重命名"
            >
              <Edit3 size={12} />
            </button>
            <button
              type="button"
              className="sidebar-mini-action is-danger"
              onClick={() => void onDeletePlaylist(pl.id)}
              title="删除"
            >
              <Trash2 size={12} />
            </button>
          </span>
        )}
      </div>
    )
  }

  const renderPlatformGroup = (
    platform: PlatformId,
    title: string,
    badge: string,
    list: UnifiedPlaylist[]
  ): React.ReactNode => {
    const collapsed = Boolean(collapsedGroups[platform])
    const loggedIn = Boolean(accounts[platform]?.loggedIn)
    return (
      <div className="sidebar-platform-group" key={platform}>
        <button
          type="button"
          className="sidebar-group-header"
          onClick={() => toggleGroup(platform)}
          aria-expanded={!collapsed}
        >
          <span className="sidebar-group-label">
            <ChevronDown
              size={12}
              className={`sidebar-group-chevron ${collapsed ? 'is-collapsed' : ''}`}
            />
            <span className="sidebar-platform-badge">{badge}</span>
            <span className="sidebar-group-name">{title}</span>
          </span>
          <span className="sidebar-group-count">{list.length}</span>
        </button>
        {!collapsed && (
          <div className="sidebar-group-body">
            {!loggedIn ? (
              <button
                type="button"
                className="sidebar-empty-hint"
                onClick={() => onOpenLogin(platform)}
              >
                登录以同步歌单
              </button>
            ) : list.length === 0 ? (
              <div className="sidebar-empty-hint" style={{ cursor: 'default' }}>
                暂无歌单
              </div>
            ) : (
              list.map(renderPlaylistItem)
            )}
          </div>
        )}
      </div>
    )
  }

  return (
    <aside className="sidebar">
      <div className="sidebar-section sidebar-section--primary">
        <button
          type="button"
          className={`sidebar-item ${activeView === VIEW_RECOMMEND ? 'is-active' : ''}`}
          onClick={() => onSelectView(VIEW_RECOMMEND)}
        >
          <span className="sidebar-item-main">
            <Compass size={15} className="sidebar-item-icon" />
            <span className="sidebar-item-name">推荐</span>
          </span>
        </button>
        <button
          type="button"
          className={`sidebar-item ${activeView === 'liked:merged' ? 'is-active' : ''}`}
          onClick={() => onSelectView('liked:merged')}
        >
          <span className="sidebar-item-main">
            <Heart size={15} className="sidebar-item-icon" />
            <span className="sidebar-item-name">我喜欢</span>
          </span>
        </button>
      </div>

      <div className="sidebar-section">
        <div className="sidebar-section-header">
          <span className="sidebar-section-title">歌单</span>
          <span className="sidebar-header-actions">
            <button
              type="button"
              className="sidebar-icon-btn"
              onClick={onRefreshPlaylists}
              title="刷新歌单"
            >
              <RefreshCw size={12} className={isRefreshingPlaylists ? 'spin-anim' : ''} />
            </button>
            <button
              type="button"
              className="sidebar-icon-btn"
              onClick={() => {
                setIsCreating(true)
                setNewPlaylistName('')
              }}
              title="新建歌单"
            >
              <Plus size={13} />
            </button>
          </span>
        </div>

        {renderPlatformGroup('netease', '网易云音乐', '云', neteasePlaylists)}
        {renderPlatformGroup('qqmusic', 'QQ 音乐', 'Q', qqPlaylists)}

        {(mixedPlaylists.length > 0 || isCreating) && (
          <div className="sidebar-platform-group">
            <div className="sidebar-group-header sidebar-group-header--static">
              <span className="sidebar-group-label">
                <span className="sidebar-group-name">本地歌单</span>
              </span>
              <span className="sidebar-group-count">{mixedPlaylists.length}</span>
            </div>
            <div className="sidebar-group-body">
              {isCreating && (
                <div className="sidebar-inline-form">
                  <input
                    ref={createInputRef}
                    type="text"
                    className="sidebar-inline-input"
                    placeholder="歌单名称"
                    value={newPlaylistName}
                    onChange={(e) => setNewPlaylistName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        void submitCreate()
                      } else if (e.key === 'Escape') {
                        setIsCreating(false)
                        setNewPlaylistName('')
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="sidebar-mini-action"
                    onClick={() => void submitCreate()}
                    title="确定"
                  >
                    <Check size={13} />
                  </button>
                  <button
                    type="button"
                    className="sidebar-mini-action"
                    onClick={() => {
                      setIsCreating(false)
                      setNewPlaylistName('')
                    }}
                    title="取消"
                  >
                    <X size={13} />
                  </button>
                </div>
              )}
              {mixedPlaylists.map(renderPlaylistItem)}
            </div>
          </div>
        )}
      </div>
    </aside>
  )
}
