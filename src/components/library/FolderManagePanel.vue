<script setup lang="ts">
// 文件夹管理面板：扫描目录的添加/移出和扫描黑名单都在这里管；父子目录按层级展示，父行有展开箭头（图标复刻原版 LocalMusicList 的文件夹/箭头 SVG）。
// 移除分情况：子根条目与空目录一键即删（影响小、随时能加回来）；含曲目的顶层根按路径全删、影响面大，先弹确认框摊开后果再删。黑名单可以加多个文件/文件夹，下次扫描跳过，已入库的曲目不受影响。
import { ref, computed } from 'vue'
import { open as openDialog } from '@tauri-apps/plugin-dialog'
import CenterPanel from '@/components/shared/CenterPanel.vue'
import ActionConfirmDialog from '@/components/shared/ActionConfirmDialog.vue'
import { useLibraryStore } from '@/stores/libraryStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useNoticeStore } from '@/stores/noticeStore'
import { useLikeStore } from '@/stores/likeStore'
import { usePlaylistStore } from '@/stores/playlistStore'
import { isPathInsideFolder, windowsPathKey } from '@/utils/fsPath'
import { trackKey } from '@/utils/trackKey'
import { errorFileLog } from '@/utils/debug'

const library = useLibraryStore()
const settings = useSettingsStore()
const notice = useNoticeStore()
const like = useLikeStore()
const playlistStore = usePlaylistStore()

// addFiles 由父视图处理：文件选择 dialog 和过滤器已在 LocalLibrary 的"添加文件"按钮实现，不复制一份
defineProps<{ open: boolean }>()
defineEmits<{ close: []; addFiles: [] }>()

// 层级展示：列表本质是"用户添加记录"，树与相对路径段纯属展示组织。真递归任意层，每行只显示相对最近父级多出来的路径段；扫描逻辑不受展示影响。存储仍是平数组，这里按"最近祖先"算树后扁平化渲染（Vue 单层 v-for + 缩进）
interface FolderRow {
  path: string
  /** 相对最近父级的路径段；顶层显示完整路径 */
  label: string
  depth: number
  hasChildren: boolean
  parentPath: string | null
}

const folderRows = computed<FolderRow[]>(() => {
  const all = [...settings.scanFolders]
  // 最近祖先：在列表内找"包含我的最长路径"
  const parentOf = new Map<string, string | null>()
  for (const path of all) {
    let parent: string | null = null
    for (const other of all) {
      if (other === path || !isPathInsideFolder(path, other)) continue
      if (parent === null || other.length > parent.length) parent = other
    }
    parentOf.set(path, parent)
  }
  const childrenOf = (parent: string | null) =>
    all.filter(p => parentOf.get(p) === parent)
      .sort((a, b) => a.localeCompare(b))
  const rows: FolderRow[] = []
  const walk = (parent: string | null, depth: number) => {
    for (const path of childrenOf(parent)) {
      const label = parent === null
        ? path
        : path.slice(parent.length).replace(/^[\\/]+/, '')
      rows.push({
        path,
        label,
        depth,
        hasChildren: childrenOf(path).length > 0,
        parentPath: parent,
      })
      walk(path, depth + 1)
    }
  }
  walk(null, 0)
  return rows
})

// 展开状态（默认展开；点击箭头折叠）；折叠的祖先隐藏整棵子树
const collapsed = ref<Set<string>>(new Set())

const visibleRows = computed(() =>
  folderRows.value.filter(row => {
    let parent = row.parentPath
    while (parent !== null) {
      if (collapsed.value.has(parent)) return false
      parent = folderRows.value.find(r => r.path === parent)?.parentPath ?? null
    }
    return true
  }),
)

function toggleExpand(path: string) {
  const next = new Set(collapsed.value)
  if (next.has(path)) next.delete(path)
  else next.add(path)
  collapsed.value = next
}

/** 该目录下的库内曲目数（移除影响范围提示） */
function trackCountUnder(path: string): number {
  return library.tracks.filter(t => isPathInsideFolder(t.filePath, path)).length
}

// 选的目录刚好就是黑名单条目时弹确认框，让用户自己选"移除黑名单并添加"还是取消（取消就什么都不动）。选的目录在黑名单条目里面（不相等）的不弹框：显式扫描根 > 黑名单，覆盖该根的条目扫描时自动不生效，条目留着对其他路径还有用，不需要真删掉什么
const pendingBlacklistedFolder = ref<string | null>(null)

async function addFolder() {
  const selected = await openDialog({ directory: true, multiple: false, title: '添加音乐文件夹' })
  if (typeof selected !== 'string') return
  const selectedKey = windowsPathKey(selected)
  if (settings.scanBlacklist.some(b => windowsPathKey(b) === selectedKey)) {
    pendingBlacklistedFolder.value = selected
    return
  }
  await library.scanFolder(selected, { reimport: true })
}

async function confirmAddBlacklistedFolder() {
  const path = pendingBlacklistedFolder.value
  pendingBlacklistedFolder.value = null
  if (path === null) return
  await library.scanFolder(path, { reimport: true, removeExactBlacklist: true })
}

// 移除分情况：子根条目（曲目保留）与空目录保持一键；含曲目的顶层根按路径全删、影响面大（误触一下歌没一大半），弹确认框把曲目数/级联子根/歌单波及摊开再删
const pendingRemoveFolder = ref<{
  path: string
  tracks: number
  playlists: number
  children: number
} | null>(null)

function requestRemoveFolder(row: FolderRow) {
  // 子根：移除仅摘掉列表条目，曲目归父根所有一首不少
  if (row.parentPath !== null) {
    void library.removeFolder(row.path)
    return
  }
  const tracks = library.tracks.filter(t => isPathInsideFolder(t.filePath, row.path))
  if (tracks.length === 0) {
    void library.removeFolder(row.path)
    return
  }
  const keys = new Set(tracks.map(t => trackKey(t)))
  const playlists = playlistStore.playlists.filter(p => p.keys.some(k => keys.has(k))).length
    + (tracks.some(t => like.isLiked(t)) ? 1 : 0)
  const children = folderRows.value.filter(
    r => r.path !== row.path && isPathInsideFolder(r.path, row.path),
  ).length
  pendingRemoveFolder.value = { path: row.path, tracks: tracks.length, playlists, children }
}

function confirmRemoveFolder() {
  const pending = pendingRemoveFolder.value
  pendingRemoveFolder.value = null
  if (pending) void library.removeFolder(pending.path)
}

// 单曲移除与歌曲行“从列表移除”同一条提醒规则：波及歌单时在动作发生时告知影响面与恢复路径
function removeExtraFile(path: string) {
  const key = windowsPathKey(path)
  const target = library.tracks.find(t => t.source === 'local' && windowsPathKey(t.filePath) === key)
  const affected = target
    ? playlistStore.countContaining(trackKey(target)) + (like.isLiked(target) ? 1 : 0)
    : 0
  library.removeExtraFile(path)
  if (affected > 0) {
    notice.push(`已从音乐库移除，它也会从 ${affected} 个歌单中消失（重新添加同一文件可恢复）`)
  }
}

const removeFolderMessage = computed(() => {
  const pending = pendingRemoveFolder.value
  if (!pending) return ''
  let text = `将从音乐库移除该目录下 ${pending.tracks} 首歌曲记录`
  if (pending.children > 0) text += `，并级联移除 ${pending.children} 个子目录条目`
  if (pending.playlists > 0) text += `；其中部分歌曲在 ${pending.playlists} 个歌单中，条目将一并消失`
  return text
})

// ── 扫描黑名单 ──

async function addBlacklistFolder() {
  const selected = await openDialog({ directory: true, multiple: false, title: '添加黑名单文件夹' })
  if (typeof selected !== 'string') return
  await appendBlacklist([selected])
}

async function addBlacklistFiles() {
  const selected = await openDialog({ multiple: true, title: '添加黑名单文件' })
  if (!selected) return
  const paths = Array.isArray(selected) ? selected : [selected]
  await appendBlacklist(paths)
}

async function appendBlacklist(paths: string[]) {
  try {
    // 读改写段要串行，快速操作时不能拿旧快照互相覆盖
    await settings.runExclusive(async () => {
      // 已经是扫描根的目录不让加黑名单：显式添加就是白名单意图，同一路径挂两种相反意图说不通，明确拒绝并告诉用户（静默丢弃是事故温床）
      const rootKeys = new Set(settings.scanFolders.map(windowsPathKey))
      const conflicted = paths.filter(p => rootKeys.has(windowsPathKey(p)))
      if (conflicted.length > 0) {
        notice.push('已添加为扫描目录的路径不能加入黑名单（先移除扫描目录）', { type: 'error' })
      }
      // 等价路径判重：按身份键比较，大小写/斜杠差异不重复入列
      const known = new Set(settings.scanBlacklist.map(windowsPathKey))
      const fresh = paths.filter(
        p => !known.has(windowsPathKey(p)) && !rootKeys.has(windowsPathKey(p)),
      )
      if (fresh.length === 0) return
      await settings.update({ scanBlacklist: [...settings.scanBlacklist, ...fresh] })
    })
  } catch (e) {
    // 保存失败不能没动静，用户会以为加上了
    void errorFileLog('library', 'blacklist-append-failed', { error: String(e) })
    notice.push('黑名单保存失败，条目未添加', { type: 'error' })
  }
}

async function removeBlacklistEntry(path: string) {
  const removedKey = windowsPathKey(path)
  try {
    await settings.runExclusive(async () => {
      await settings.update({
        scanBlacklist: settings.scanBlacklist.filter(p => windowsPathKey(p) !== removedKey),
      })
    })
  } catch (e) {
    void errorFileLog('library', 'blacklist-remove-failed', { error: String(e) })
    notice.push('黑名单保存失败，条目未移除', { type: 'error' })
  }
}

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() || path
}
</script>

<template>
  <CenterPanel
    :open="open"
    code="DIR 01"
    subtitle="LOCAL FOLDER MANAGEMENT"
    title="文件夹管理"
    tagline="扫描目录、单独添加的文件与扫描黑名单都在这里管"
    @close="$emit('close')"
  >
    <div class="panel-section">
      <div class="section-head">
        <span class="section-label">扫描目录</span>
        <button class="mini-btn" @click="addFolder" :disabled="library.scanning">{{ library.scanning ? '扫描中...' : '+ 添加' }}</button>
      </div>
      <!-- 删被父目录覆盖的子根只是从列表拿掉、曲目保留，跟顶层根的"按路径全删"不一样，所以文案和行内标记两个渠道都说明一下 -->
      <p class="section-hint">移除顶层目录将从音乐库移除其下曲目（不删除硬盘文件）；被父目录覆盖的子目录仅从列表移除，曲目保留</p>
      <div class="folder-list" v-if="folderRows.length > 0">
        <div
          class="folder-row"
          v-for="row in visibleRows"
          :key="row.path"
          :style="{ paddingLeft: `${row.depth * 22}px` }"
        >
          <!-- 展开箭头：仅含子目录的行显示（图标复刻原版，展开态指向下） -->
          <button
            v-if="row.hasChildren"
            class="expand-btn"
            :class="{ open: !collapsed.has(row.path) }"
            @click="toggleExpand(row.path)"
          >
            <svg viewBox="0 0 1024 1024"><path d="M533.333333 605.866667L341.333333 413.866667l29.866667-29.866667 162.133333 162.133333L695.466667 384l29.866666 29.866667-192 192z" fill="currentColor"></path></svg>
          </button>
          <span v-else class="expand-spacer"></span>
          <!-- 文件夹图标（复刻原版 LocalMusicList） -->
          <svg class="folder-icon" viewBox="0 0 1024 1024"><path d="M418.133333 298.666667l-42.666666-42.666667H213.333333v512h640V298.666667H418.133333zM896 298.666667v512H170.666667V213.333333h226.133333l42.666667 42.666667H896v42.666667z m-298.666667 341.333333h170.666667v42.666667h-170.666667v-42.666667z" fill="currentColor"></path></svg>
          <!-- 子行只显示相对父级多出来的路径段；子根曲目数标"随父"，移除该行不删曲目 -->
          <span class="folder-path">{{ row.label }}</span>
          <span class="folder-count">{{ trackCountUnder(row.path) }} 首<template v-if="row.parentPath !== null"> · 随父</template></span>
          <button class="remove-btn" @click="requestRemoveFolder(row)">−</button>
        </div>
      </div>
      <p class="section-empty" v-else>尚未添加扫描目录</p>
    </div>

    <div class="panel-section">
      <div class="section-head">
        <span class="section-label">单独添加的文件</span>
        <button class="mini-btn" @click="$emit('addFiles')" :disabled="library.scanning">+ 添加</button>
      </div>
      <p class="section-hint">通过"添加文件"导入的单曲；移除将从音乐库删除该曲目（不删除硬盘文件）</p>
      <div class="folder-list" v-if="library.extraFiles.length > 0">
        <div class="folder-row" v-for="entry in library.extraFiles" :key="entry">
          <span class="expand-spacer"></span>
          <!-- 音符图标（区别于文件夹行） -->
          <svg class="folder-icon" viewBox="0 0 1024 1024"><path d="M682.666667 128v426.666667a128 128 0 1 0 42.666666 95.573333V298.666667h128V128h-170.666666z m-128 512a170.666667 170.666667 0 1 1-42.666667-112.64V170.666667h256v85.333333h-128v384h-85.333333z" fill="currentColor"></path></svg>
          <span class="folder-path">{{ baseName(entry) }} <span class="path-dim">{{ entry }}</span></span>
          <button class="remove-btn" @click="removeExtraFile(entry)">−</button>
        </div>
      </div>
      <p class="section-empty" v-else>没有单独添加的文件</p>
    </div>

    <div class="panel-section">
      <div class="section-head">
        <span class="section-label">扫描黑名单</span>
        <div class="head-actions">
          <button class="mini-btn" @click="addBlacklistFiles">+ 文件</button>
          <button class="mini-btn" @click="addBlacklistFolder">+ 文件夹</button>
        </div>
      </div>
      <p class="section-hint">黑名单中的文件与文件夹在下次扫描时跳过</p>
      <div class="folder-list" v-if="settings.scanBlacklist.length > 0">
        <div class="folder-row" v-for="entry in settings.scanBlacklist" :key="entry">
          <span class="expand-spacer"></span>
          <span class="folder-path blacklist" :title-text="entry">{{ baseName(entry) }} <span class="path-dim">{{ entry }}</span></span>
          <button class="remove-btn" @click="removeBlacklistEntry(entry)">−</button>
        </div>
      </div>
      <p class="section-empty" v-else>黑名单为空</p>
    </div>

    <!-- 黄色 QUERY 级确认框（内部 Teleport 到 body，浮层不受面板尺寸限制） -->
    <ActionConfirmDialog
      :open="pendingBlacklistedFolder !== null"
      title="该文件夹在扫描黑名单中"
      :message="`“${pendingBlacklistedFolder ?? ''}”当前是扫描黑名单条目。是否将其从黑名单移除，并作为扫描目录添加到音乐库？`"
      note="取消则不做任何更改；黑名单其余条目不受影响。"
      confirm-label="移除并添加"
      cancel-label="取消"
      code="LIB / 01"
      @confirm="confirmAddBlacklistedFolder"
      @cancel="pendingBlacklistedFolder = null"
    />

    <!-- 含曲目的顶层根移除确认：影响面大的操作要拦一道，把后果摊开 -->
    <ActionConfirmDialog
      :open="pendingRemoveFolder !== null"
      title="移除扫描目录"
      :message="removeFolderMessage"
      :note="`${pendingRemoveFolder?.path ?? ''}（不删除硬盘文件，重新添加目录可恢复）`"
      confirm-label="移除"
      confirm-danger
      cancel-label="取消"
      code="LIB / 02"
      @confirm="confirmRemoveFolder"
      @cancel="pendingRemoveFolder = null"
    />
  </CenterPanel>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

// 壳（遮罩/header/纸面）由 CenterPanel 提供，这里只写正文分区
.panel-section {
  padding: 16px 0 12px;

  & + .panel-section {
    border-top: 1px solid rgba(0, 0, 0, 0.12);
  }
}

.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 4px;

  .section-label {
    font: 13px $font-cn-bold;
  }

  .head-actions {
    display: flex;
    gap: 6px;
  }
}

.mini-btn {
  font: 11px $font-cn-bold;
  padding: 3px 10px;
  background: transparent;
  border: 1px solid rgba(0, 0, 0, 0.25);
  color: black;
  cursor: pointer;
  transition: all 0.3s cubic-bezier(0.3, 0, 0.12, 1);

  &:hover { background: black; border-color: black; color: white; }
  &:disabled { opacity: 0.4; pointer-events: none; }
}

.section-hint {
  margin: 0 0 8px;
  font: 11px $font-cn-bold;
  opacity: 0.35;
}

.section-empty {
  margin: 6px 0 0;
  font: 12px $font-cn-bold;
  opacity: 0.25;
}

.folder-list {
  display: flex;
  flex-direction: column;
}

.folder-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 0;
  border-bottom: 1px solid rgba(0, 0, 0, 0.04);

  // 层级缩进由行内 style 按 depth 计算（真递归任意层）

  .expand-btn {
    width: 18px;
    height: 18px;
    padding: 0;
    background: none;
    border: none;
    cursor: pointer;
    color: black;
    flex-shrink: 0;

    svg {
      width: 18px;
      height: 18px;
      transition: transform 0.25s cubic-bezier(0.3, 0, 0.12, 1);
      transform: rotate(-90deg); // 折叠：指向右
    }

    &.open svg { transform: rotate(0deg); } // 展开：指向下（原版展开 rotate 逻辑）
  }

  .expand-spacer {
    width: 18px;
    flex-shrink: 0;
  }

  .folder-icon {
    width: 16px;
    height: 16px;
    flex-shrink: 0;
    color: black;
  }

  .folder-path {
    flex: 1;
    font: 12px $font-cn-bold;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;

    .path-dim {
      opacity: 0.35;
      margin-left: 6px;
      font-size: 11px;
    }
  }

  .folder-count {
    font: 11px $font-en-title;
    opacity: 0.4;
    flex-shrink: 0;
  }

  .remove-btn {
    width: 22px;
    height: 22px;
    padding: 0;
    background: none;
    border: 1px solid rgba(196, 43, 28, 0.55);
    color: #c42b1c;
    font-size: 14px;
    line-height: 1;
    cursor: pointer;
    flex-shrink: 0;
    transition: all 0.25s;

    &:hover { background: #c42b1c; border-color: #c42b1c; color: white; }
  }
}
</style>
