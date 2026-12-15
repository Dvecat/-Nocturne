import React, { useEffect, useRef, useState } from 'react'
import { LogOut, Minus, PanelLeft, RefreshCw, Search, Square, X } from 'lucide-react'
import type { AccountStatus, PlatformId } from '../../../shared/types'

export type SearchMode = 'merged' | PlatformId

export interface TitleBarProps {
  accounts: Record<PlatformId, AccountStatus>
  searchQuery: string
  searchMode: SearchMode
  isSearching: boolean
  onSearchQueryChange: (q: string) => void
  onSearchSubmit: (q: string, mode: SearchMode) => void
  onSearchModeChange: (mode: SearchMode) => void
  onClearSearch: () => void
  onLogin: (platform: PlatformId) => void
  onLogout: (platform: PlatformId) => void
  showSidebarToggle?: boolean
  sidebarOpen?: boolean
  onToggleSidebar?: () => void
}

export const TitleBar: React.FC<TitleBarProps> = ({
  accounts,
  searchQuery,
  searchMode,
  isSearching,
  onSearchQueryChange,
  onSearchSubmit,
  onSearchModeChange,
  onClearSearch,
  onLogin,
  onLogout,
  showSidebarToggle = false,
  sidebarOpen = false,
  onToggleSidebar
}) => {
  const [openMenuPlatform, setOpenMenuPlatform] = useState<PlatformId | null>(null)
  const menuWrapRef = useRef<HTMLDivElement | null>(null)
  const debounceTimerRef = useRef<number | null>(null)

  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent): void => {
      if (menuWrapRef.current && !menuWrapRef.current.contains(e.target as Node)) {
        setOpenMenuPlatform(null)
      }
    }
    window.addEventListener('mousedown', handleOutsideClick)
    return () => window.removeEventListener('mousedown', handleOutsideClick)
  }, [])

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current)
      }
    }
  }, [])

  const handleInputChange = (val: string): void => {
    onSearchQueryChange(val)
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current)
    }
    const trimmed = val.trim()
    if (!trimmed) {
      return
    }
    debounceTimerRef.current = window.setTimeout(() => {
      onSearchSubmit(trimmed, searchMode)
    }, 380)
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Enter') {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current)
      }
      const trimmed = searchQuery.trim()
      if (trimmed) {
        onSearchSubmit(trimmed, searchMode)
      }
    } else if (e.key === 'Escape' && searchQuery) {
      e.stopPropagation()
      onClearSearch()
    }
  }

  const handleAccountClick = (platform: PlatformId): void => {
    const status = accounts[platform]
    if (!status?.loggedIn) {
      setOpenMenuPlatform(null)
      onLogin(platform)
      return
    }
    setOpenMenuPlatform((prev) => (prev === platform ? null : platform))
  }

  const renderAccount = (platform: PlatformId) => {
    const acc = accounts[platform] ?? { platform, loggedIn: false }
    const isOpen = openMenuPlatform === platform
    const platformTitle = platform === 'netease' ? '网易云音乐' : 'QQ 音乐'
    const label = platform === 'netease' ? '网易云' : 'QQ 音乐'

    return (
      <div className="account-chip-wrap" key={platform}>
        <button
          type="button"
          className={`account-chip ${acc.loggedIn ? 'is-logged' : ''}`}
          onClick={() => handleAccountClick(platform)}
          title={
            acc.loggedIn
              ? `${platformTitle}：${acc.nickname || '已登录'}`
              : `登录${platformTitle}`
          }
        >
          {acc.loggedIn && acc.avatarUrl ? (
            <img src={acc.avatarUrl} alt={acc.nickname || label} className="account-avatar" />
          ) : null}
          <span className="account-name">
            {acc.loggedIn ? acc.nickname || label : label}
          </span>
          <span
            className={`account-dot ${
              acc.loggedIn ? (acc.expiredWarning ? 'is-expired' : 'is-online') : ''
            }`}
          />
        </button>

        {isOpen && acc.loggedIn && (
          <div className="account-dropdown">
            <div className="account-dropdown-meta">
              <div className="account-dropdown-title">{acc.nickname || platformTitle}</div>
              <div className="account-dropdown-sub">
                {acc.vipType || (acc.expiredWarning ? '登录已过期' : '已登录')}
              </div>
            </div>
            <button
              type="button"
              className="account-dropdown-btn"
              onClick={() => {
                setOpenMenuPlatform(null)
                onLogin(platform)
              }}
            >
              <RefreshCw size={13} />
              <span>重新登录</span>
            </button>
            <button
              type="button"
              className="account-dropdown-btn is-danger"
              onClick={() => {
                setOpenMenuPlatform(null)
                onLogout(platform)
              }}
            >
              <LogOut size={13} />
              <span>退出登录</span>
            </button>
          </div>
        )}
      </div>
    )
  }

  return (
    <header className="titlebar">
      <div className="titlebar-left">
        {showSidebarToggle && (
          <button
            type="button"
            className={`titlebar-sidebar-toggle ${sidebarOpen ? 'is-active' : ''}`}
            onClick={onToggleSidebar}
            title={sidebarOpen ? '收起侧边栏' : '展开侧边栏'}
            aria-label={sidebarOpen ? '收起侧边栏' : '展开侧边栏'}
          >
            <PanelLeft size={15} strokeWidth={1.7} />
          </button>
        )}
        <span className="titlebar-brand">Nocturne</span>
      </div>

      <div className="titlebar-search-zone">
        <div className="search-box">
          {isSearching ? (
            <RefreshCw size={14} className="titlebar-search-icon spin-anim" />
          ) : (
            <Search size={14} className="titlebar-search-icon" />
          )}
          <input
            type="text"
            className="titlebar-search-input"
            placeholder="搜索歌曲、歌手、专辑"
            value={searchQuery}
            onChange={(e) => handleInputChange(e.target.value)}
            onKeyDown={handleKeyDown}
            spellCheck={false}
          />
          {searchQuery && (
            <button
              type="button"
              className="titlebar-search-clear"
              onClick={onClearSearch}
              title="清空"
            >
              <X size={12} />
            </button>
          )}
        </div>
        <div className="titlebar-search-modes">
          <button
            type="button"
            className={`search-mode-pill ${searchMode === 'merged' ? 'is-active' : ''}`}
            onClick={() => onSearchModeChange('merged')}
          >
            全部
          </button>
          <button
            type="button"
            className={`search-mode-pill ${searchMode === 'netease' ? 'is-active' : ''}`}
            onClick={() => onSearchModeChange('netease')}
          >
            网易云
          </button>
          <button
            type="button"
            className={`search-mode-pill ${searchMode === 'qqmusic' ? 'is-active' : ''}`}
            onClick={() => onSearchModeChange('qqmusic')}
          >
            QQ 音乐
          </button>
        </div>
      </div>

      <div className="titlebar-right">
        <div className="account-capsules no-drag" ref={menuWrapRef}>
          {renderAccount('netease')}
          {renderAccount('qqmusic')}
        </div>

        <div className="window-controls">
          <button
            type="button"
            className="win-btn"
            onClick={() => window.nocturne.windowControl('minimize')}
            title="最小化"
          >
            <Minus size={14} />
          </button>
          <button
            type="button"
            className="win-btn"
            onClick={() => window.nocturne.windowControl('maximize')}
            title="最大化 / 还原"
          >
            <Square size={12} />
          </button>
          <button
            type="button"
            className="win-btn win-btn--close"
            onClick={() => window.nocturne.windowControl('close')}
            title="关闭"
          >
            <X size={14} />
          </button>
        </div>
      </div>
    </header>
  )
}
