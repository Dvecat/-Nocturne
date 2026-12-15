# Nocturne 更新日志（CHANGELOG）

格式：按最近一次请求倒序记录；完整逐行差异与交接说明见 `handover/HANDOVER.md`、`handover/nocturne-v2.patch`。

---

## 2026-12-15 · 顶栏/侧边栏融合与顶部环境光方向修正

### 修改文件

```text
src/renderer/main/styles/atelier.css
src/renderer/main/App.tsx
```

### 变更

- 环境光底层提升为整个主窗口的最底层（`inset: 0` 全窗口），覆盖标题栏与侧边栏背后。
- 顶部标题栏完全透明：`background: transparent`，去掉底部分割线与毛玻璃，让封面光从窗口最顶端自然贯穿。
- 侧边栏取消实色硬块，改为无高强模糊的深色微透底：`rgba(12,12,15,0.58)`，右侧分割线弱化为 `1px solid rgba(255,255,255,0.04)`，底层封面色温隐约透出。
- 主底色调整为 `#141418`；环境光改为从窗口正上方偏中位置向四周扩散：
  - 环境光层铺满全宽（left/right 0、top 0、height 82%），顶部峰值 `opacity: 0.26`（实际约 0.25）
  - `mask-image: radial-gradient(ellipse 88% 100% at 50% -8%, ... transparent 84%)`
  - 移除原先偏右侧的底部辉光；切歌过渡仍为 `background-color 0.8s ease, opacity 0.8s ease`
- 保留：底部实色通栏播放栏（`#18181C`）、干净歌曲列表、当前行音浪、全屏歌词页、桌面歌词与全部后端逻辑。

```css
/* atelier.css：顶栏透明 + 侧边栏微透 + 顶部居中弥散光 */
html, body, #root { background: #141418; }
.nocturne-shell { background: #141418; }
.titlebar {
  background: transparent;
  border-bottom: none;
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
.sidebar {
  background: rgba(12, 12, 15, 0.58);
  border-right: 1px solid rgba(255, 255, 255, 0.04);
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
.nocturne-ambient { position: absolute; inset: 0; z-index: 0; overflow: hidden; pointer-events: none; }
.nocturne-ambient-glow {
  position: absolute;
  border-radius: 50%;
  background-color: #16161a;
  filter: blur(100px);
  transition: background-color 0.8s ease, opacity 0.8s ease;
}
.nocturne-ambient-glow--top {
  left: 0;
  right: 0;
  top: 0;
  height: 82%;
  border-radius: 0;
  opacity: 0.26;
  filter: none;
  -webkit-mask-image: radial-gradient(
    ellipse 88% 100% at 50% -8%,
    rgba(0, 0, 0, 0.95) 0%,
    rgba(0, 0, 0, 0.58) 32%,
    rgba(0, 0, 0, 0.2) 62%,
    transparent 84%
  );
  mask-image: radial-gradient(
    ellipse 88% 100% at 50% -8%,
    rgba(0, 0, 0, 0.95) 0%,
    rgba(0, 0, 0, 0.58) 32%,
    rgba(0, 0, 0, 0.2) 62%,
    transparent 84%
  );
}
```

```tsx
// App.tsx：仅保留全局顶部环境光层（移除右侧底部光斑）
<div className="nocturne-ambient" aria-hidden="true">
  <div
    className="nocturne-ambient-glow nocturne-ambient-glow--top"
    style={{ backgroundColor: ambientColor }}
  />
  <div className="nocturne-ambient-veil" />
</div>
```

### 验证

```text
shell / 主内容区 / 顶栏背后底色：rgb(20,20,24) = #141418
标题栏：background rgba(0,0,0,0)；border-bottom none；backdrop-filter none
侧边栏：rgba(12,12,15,0.58)；backdrop-filter none；border-right 1px rgba(255,255,255,0.04)
环境光：仅 1 层 .nocturne-ambient-glow；x=0 / y=0 / width=1264 / height=640（82%）
        opacity 0.26；mask = radial-gradient(88% 100% at 50% -8%, ... transparent 84%)；
        transition background-color 0.8s, opacity 0.8s
底部播放栏：仍为 #18181C 通栏（rgb(24,24,28)），未被修改
主页面 JS 无错误
```

---

## 2026-12-15 · 底部栏回归通栏 + 去毛玻璃 + 顶部封面弥散光增强

### 修改文件

```text
src/renderer/main/styles/atelier.css
src/renderer/main/App.tsx
```

### 变更

- 撤销上一版悬浮圆角播放条：底栏恢复紧贴窗口底部的通栏一体布局，去掉 12px 外边距、16px 圆角、悬浮阴影、发白边框。
- 常驻主框架全部改回实色、去掉多余毛玻璃：
  - 左侧边栏 `#111114`（无 `backdrop-filter`、无半透明底）
  - 右侧主内容区底色 `#151519`（主窗口 shell / 标题栏同一底色）
  - 底部播放栏 `#18181C`，仅保留顶部 `1px solid rgba(255,255,255,0.06)` 细线
  - 标题栏同样改为实色无毛玻璃
  - 毛玻璃只保留给临时浮层：切换音源弹窗遮罩 / 卡片恢复 `blur`，队列抽屉恢复传实色
- 顶部封面弥散光增强：主内容区顶部从封面主色向下做径向/线性柔和渐变，顶部浓度约 `0.3`，平滑衰减融入 `#151519`；切歌颜色过渡 `0.8s ease`。无播放时取当前歌单封面（歌单详情 / 推荐页日推首歌封面 / 推荐歌单首封面兜底）。
- 保留上一版干净的歌曲列表：无「网易 / QQ」灰框胶囊、行悬停圆角高亮 + 封面播放浮层、当前行 3 柱跳动音浪与封面提亮色歌名不变。

```css
/* atelier.css：主框架实色 */
.nocturne-shell { background: #151519; }
.titlebar { background: #151519; backdrop-filter: none; -webkit-backdrop-filter: none; }
.sidebar { background: #111114; backdrop-filter: none; -webkit-backdrop-filter: none; padding: 12px 0 16px; }
.track-stage { padding: 24px 32px 24px; background: transparent; }
.playerbar {
  position: relative;
  height: 76px;
  margin: 0;
  padding: 0;
  background: #18181c;
  border: none;
  border-top: 1px solid rgba(255, 255, 255, 0.06);
  border-radius: 0;
  box-shadow: none;
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
```

```css
/* atelier.css：顶部封面弥散光（正文底色 #151519） */
.nocturne-ambient-glow {
  position: absolute;
  border-radius: 50%;
  background-color: #16161a;
  filter: blur(100px);
  transform: translateZ(0);
  pointer-events: none;
  will-change: background-color, opacity;
  transition: background-color 0.8s ease, opacity 0.8s ease;
}
.nocturne-ambient-glow--top {
  left: var(--sidebar-w);
  right: 0;
  top: 0;
  height: 72%;
  border-radius: 0;
  opacity: 0.3;
  filter: none;
  -webkit-mask-image: radial-gradient(
    ellipse 95% 115% at 58% 0%,
    rgba(0, 0, 0, 0.98) 0%,
    rgba(0, 0, 0, 0.62) 38%,
    rgba(0, 0, 0, 0.18) 68%,
    transparent 86%
  );
  mask-image: radial-gradient(
    ellipse 95% 115% at 58% 0%,
    rgba(0, 0, 0, 0.98) 0%,
    rgba(0, 0, 0, 0.62) 38%,
    rgba(0, 0, 0, 0.18) 68%,
    transparent 86%
  );
}
```

```tsx
// App.tsx：无播放时取当前歌单封面的兜底
const currentViewPlaylist =
  activeView === VIEW_RECOMMEND || activeView === VIEW_SEARCH
    ? null
    : activePlaylistDetail.playlist ?? playlists.find((p) => p.id === activeView) ?? null
const ambientCoverUrl =
  currentTrack?.coverUrl ||
  currentViewPlaylist?.coverUrl ||
  recommendations.daily[0]?.coverUrl ||
  recommendations.playlists[0]?.coverUrl ||
  ''
```

### 验证

```text
shell / 主内容区底色 rgb(21,21,25) = #151519；标题栏同色且 backdrop-filter none ✔
侧边栏 rgb(17,17,20) = #111114，无 blur；padding 12px 0 16px ✔
底部播放栏：#18181C；position relative；x=0 宽 1264 高 76 紧贴底边；
              margin 0；radius 0；shadow none；无 backdrop-filter；
              顶边 1px solid rgba(255,255,255,0.06) ✔
内容区 padding 24px 32px 24px；侧栏底 16px ✔
顶部弥散光：blur 100px 基础层 + top filter none；top opacity 0.3；mask radial 渐变；
           transition background-color 0.8s, opacity 0.8s；当前无播放取到封面色 rgb(219,182,247) ✔
主页面 JS 无错误；推荐页每日 33 行正常渲染 ✔
```

---

## 2026-12-15 · 主界面鲜活度与空间层次

### 修改文件

```text
src/renderer/main/App.tsx
src/renderer/main/components/RecommendPage.tsx
src/renderer/main/components/TrackStage.tsx
src/renderer/main/styles/atelier.css
```

### 1. 主界面同源封面环境光

- 主界面底层改为两团封面弥散光（右侧主内容区顶部 / 底部边缘）：`filter: blur(100px)`，顶部 `opacity: 0.22`、底部 `opacity: 0.16`，`transition: background-color 0.8s ease, opacity 0.8s ease`。
- 颜色继续来自 `/api/lyric/cover-color`（当前播放歌曲封面主色，经饱和度/明度校准），切歌时随封面主色自然过渡；无歌时炭灰兜底。
- `--cover-accent` 同步下发到主界面 CSS，用于当前播放行的歌名高亮。

```tsx
// App.tsx：封面主色读取 + 环境光与高亮色状态
const [ambientColor, setAmbientColor] = useState('#16161A')
const [coverAccent, setCoverAccent] = useState('#F2F2F4')

useEffect(() => {
  const url = currentTrack?.coverUrl
  if (!url) {
    setAmbientColor('#16161A')
    setCoverAccent('#F2F2F4')
    return
  }
  let cancelled = false
  fetch('/api/lyric/cover-color?url=' + encodeURIComponent(url), { cache: 'no-store' })
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => {
      if (cancelled || !data) return
      const color = String(data.color || '')
      if (/^#[0-9a-fA-F]{6}$/.test(color)) {
        setAmbientColor(color)
        setCoverAccent(color)
      } else {
        setAmbientColor('#16161A')
        setCoverAccent('#F2F2F4')
      }
    })
    .catch(() => {
      if (!cancelled) {
        setAmbientColor('#16161A')
        setCoverAccent('#F2F2F4')
      }
    })
  return () => {
    cancelled = true
  }
}, [currentTrack?.coverUrl])
```

```tsx
// App.tsx：主界面底层
<div
  className="nocturne-shell"
  style={{ '--cover-accent': coverAccent } as React.CSSProperties}
>
  <div className="nocturne-ambient" aria-hidden="true">
    <div
      className="nocturne-ambient-glow nocturne-ambient-glow--top"
      style={{ backgroundColor: ambientColor }}
    />
    <div
      className="nocturne-ambient-glow nocturne-ambient-glow--bottom"
      style={{ backgroundColor: ambientColor }}
    />
    <div className="nocturne-ambient-veil" />
  </div>
```

```css
/* atelier.css：右侧主内容区顶部 / 底部环境光 */
.nocturne-ambient-glow {
  position: absolute;
  border-radius: 50%;
  background-color: #16161a;
  filter: blur(100px);
  transform: translateZ(0);
  pointer-events: none;
  will-change: background-color, opacity;
  transition: background-color 0.8s ease, opacity 0.8s ease;
}
.nocturne-ambient-glow--top {
  left: calc(var(--sidebar-w) - 80px);
  right: -12%;
  top: -36%;
  height: 62%;
  opacity: 0.22;
  -webkit-mask-image: linear-gradient(180deg, rgba(0, 0, 0, 0.95), transparent 86%);
  mask-image: linear-gradient(180deg, rgba(0, 0, 0, 0.95), transparent 86%);
}
.nocturne-ambient-glow--bottom {
  left: calc(var(--sidebar-w) + 6%);
  right: -8%;
  bottom: -40%;
  height: 58%;
  opacity: 0.16;
  -webkit-mask-image: linear-gradient(0deg, rgba(0, 0, 0, 0.95), transparent 84%);
  mask-image: linear-gradient(0deg, rgba(0, 0, 0, 0.95), transparent 84%);
}
```

### 2. 底部播放条改为悬浮毛玻璃胶囊

- 取消贴底通栏实心黑条，改为 `left/right: 12px; bottom: 12px` 的悬浮圆角毛玻璃条。
- 列表 / 侧边栏内容从胶囊背后滚过；`track-stage` 与 `sidebar` 底部补齐内边距避免最后一项被遮挡；队列抽屉同步抬高到胶囊上方。

```css
/* atelier.css */
.playerbar {
  position: absolute;
  left: 12px;
  right: 12px;
  bottom: 12px;
  height: 76px;
  min-height: 76px;
  margin: 0;
  padding: 0;
  display: block;
  background: rgba(24, 24, 28, 0.72);
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 16px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(28px) saturate(160%);
  -webkit-backdrop-filter: blur(28px) saturate(160%);
  z-index: 40;
}
.player-progress-hit {
  border-radius: 16px 16px 0 0;
  overflow: hidden;
}
.track-stage {
  padding: 24px 32px calc(var(--playerbar-h) + 40px);
}
.sidebar {
  padding: 12px 0 calc(var(--playerbar-h) + 40px);
}
.queue-drawer {
  bottom: calc(var(--playerbar-h) + 12px);
  right: 12px;
  border-radius: 12px;
}
```

### 3. 歌曲列表去表格化 + 灵动微交互

- 去掉歌曲行里的「网易 / QQ」灰色胶囊边框：行内来源标签改为纯文字微标，静默时极淡，行悬停时轻淡提亮；其他位置（如切换音源弹窗）保留原标签样式。
- 行悬停：整行 `border-radius: 8px`、`background: rgba(255,255,255,0.06)`，封面变暗并浮现 `rgba(0,0,0,0.34)` 半透明播放三角按钮（点击直接播放 / 当前曲暂停）。
- 正在播放行：序号位改为 3 柱跳动音浪（已有 `eq-bars` 动画），歌名与音浪使用当前封面提亮色 `var(--cover-accent)`；当前行悬停时仍保留音浪不替换成按钮。
- 表头去掉底部分隔线，降低“后台表格感”。
- 推荐页每日推荐行同步获得圆角悬停、封面播放浮层、当前行音浪与封面高亮色，不改变平台切换 / 每日推荐 / 推荐歌单 / 播放逻辑。

```css
/* atelier.css：行与封面微交互 */
.track-row {
  border-radius: 8px;
  transition: background-color 0.15s ease;
}
.track-row:hover {
  background: rgba(255, 255, 255, 0.06);
}
.track-row.is-active {
  background: rgba(255, 255, 255, 0.05);
  border-radius: 8px;
}
.track-row.is-active:hover {
  background: rgba(255, 255, 255, 0.07);
}
.track-row.is-active .track-title {
  color: var(--cover-accent, #f2f2f4);
  transition: color 0.3s ease;
}
.track-cover-play {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  padding: 0;
  border-radius: 4px;
  background: rgba(0, 0, 0, 0.34);
  color: rgba(255, 255, 255, 0.92);
  opacity: 0;
  pointer-events: none;
  cursor: pointer;
  transition: opacity 0.15s ease;
}
.track-row:hover .track-cover-play,
.recommend-row:hover .track-cover-play {
  opacity: 1;
  pointer-events: auto;
}
.track-row:hover .track-cover-img,
.recommend-row:hover .recommend-row-cover img {
  filter: brightness(0.8);
}
.track-row .source-tag,
.queue-item .source-tag {
  height: auto;
  padding: 0;
  border: none;
  border-radius: 0;
  background: transparent;
  color: rgba(255, 255, 255, 0.22);
}
.track-row:hover .source-tag,
.queue-item:hover .source-tag {
  color: rgba(255, 255, 255, 0.72);
}
.track-table-header {
  padding: 0 12px 6px;
  border-bottom: none;
}
```

```tsx
// TrackStage.tsx：封面浮层播放按钮
<button
  type="button"
  className="track-cover-play"
  onClick={(e) => {
    e.stopPropagation()
    if (isActive) {
      onTogglePlayCurrent()
    } else {
      onPlayTrack(track, tracks)
    }
  }}
  onDoubleClick={(e) => e.stopPropagation()}
  title={isActive ? (isPlaying ? '暂停' : '播放') : '播放'}
>
  {isActive && isPlaying ? (
    <Pause size={14} fill="currentColor" />
  ) : (
    <Play size={14} fill="currentColor" />
  )}
</button>
```

```tsx
// RecommendPage.tsx：每日推荐行当前曲音浪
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
```

### 验证

```text
主页面 JS 无错误
环境光：2 个 .nocturne-ambient-glow；blur(100px)；opacity 0.22 / 0.16；
        transition background-color 0.8s, opacity 0.8s ✔
播放条：position absolute; left/right/bottom 12px; height 76px; radius 16px;
        bg rgba(24,24,28,0.72); backdrop-filter blur(28px) saturate(1.6);
        border 1px solid rgba(255,255,255,0.1); shadow 0 12px 32px rgba(0,0,0,0.5) ✔
内容区底部 padding-bottom 116px；侧边栏底部 padding-bottom 116px ✔
推荐行：33 行；33 个封面播放按钮默认 opacity 0；行圆角 8px；悬停过渡存在 ✔
```

---

## 2026-12-15 · 推荐页顶部精简

### 修改文件

```text
src/renderer/main/components/RecommendPage.tsx
src/renderer/main/App.tsx
src/renderer/main/styles/atelier.css
preview.png
```

### 变更

- 删除「私人漫游」通栏灰色大卡片（DOM 节点 `.roam-card` 与全部 `.roam-card*` / `.roam-btn*` / `roam-pulse` 样式彻底移除）。
- 标题行下方直接紧跟「每日推荐」；标题行右侧新增紧凑胶囊按钮：

```tsx
// RecommendPage.tsx：标题行右侧胶囊按钮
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
```

```css
/* atelier.css */
.recommend-head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.recommend-roam-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 14px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.03);
  color: #f2f2f4;
  font-size: 12px;
  cursor: pointer;
  transition: background-color 0.15s ease, border-color 0.15s ease;
}
.recommend-roam-btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.08);
  border-color: rgba(255, 255, 255, 0.26);
}
.recommend-roam-btn.is-roaming {
  border-color: rgba(255, 255, 255, 0.32);
  background: rgba(255, 255, 255, 0.08);
}
```

### 验证

```text
document.querySelector('.roam-card') === null  ✔
标题行后第一个元素：recommend-section（每日推荐） ✔
recommend-roam-btn：私人漫游 / height 30px / radius 999px / 1px border ✔
平台切换 网易云音乐 / QQ音乐、每日推荐 33 行、推荐歌单 13 张保持不变 ✔
```

---

## 2026-12-15 · 会话内更早改动（摘要）

```text
主界面：暗黑极简单色 UI（#121215 画布 / 220px 平台分组侧栏 / 48px 顶栏 / 76px 播放栏 /
        Windows 风格窗口按钮 / 无装饰文案 / 歌手名可点击搜索 / 来源切换弹窗）
全屏歌词页：重写为极简单色；双封面模糊流光背景；顶部 56px 拖动区；右上角 译 + 收起（无 ×）；
        歌手点击收起并双源搜索；来源标签可点击换源；200ms 关闭淡出
桌面悬浮歌词：透明无边框；紧凑窗口 576×144（1920 屏内容区约 560×105）；悬停边界；
        胶囊工具条；锁定态 26px 解锁圆钮全局鼠标轮询；逐字扫色 + 封面动态取色 + 3 预设色
        （localStorage 持久化）；长歌词自动缩字号；托盘 / Ctrl+Alt+L 解锁 / 重置居中
推荐页：真实网易云日推 + 推荐歌单 + 私人 FM 漫游 + QQ 音乐电台/推荐歌单切源；
        私人漫游无限续播；真刷新（新漫游批次 + 随机换歌单）；删除假数据与空壳入口
宿主：单实例互斥、托盘、全局热键、歌词窗口置顶/穿透/尺寸、封面取色接口、桥接 API 更新
```

完整交接技术说明与全部代码摘录见 `handover/HANDOVER.md`；原版 → 当前版本的完整逐行差异见 `handover/nocturne-v2.patch`。
