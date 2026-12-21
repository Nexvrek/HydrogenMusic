<script setup lang="ts">
import { computed, ref } from 'vue'
import { open } from '@tauri-apps/plugin-dialog'
import { dialogExtensions } from '@/services/mediaExtensions'
import { convertFileSrc } from '@tauri-apps/api/core'
import { formatTime } from '@/utils/formatTime'
import { trackKey } from '@/utils/trackKey'
import { navigateToAlbum, navigateToArtist } from '@/utils/navigation'
import { usePluginRegistryStore } from '@/stores/pluginRegistryStore'
import { useNoticeStore } from '@/stores/noticeStore'
import { useLikeStore } from '@/stores/likeStore'
import { usePlaylistStore } from '@/stores/playlistStore'
import { usePlayerStore } from '@/stores/playerStore'
import { useLibraryStore } from '@/stores/libraryStore'
import ScrollArea from '@/components/shared/ScrollArea.vue'
import SourceBadge from '@/components/library/SourceBadge.vue'
import { useRowListMotion } from '@/composables/useRowListMotion'
import { useDeferredRows } from '@/composables/useDeferredRows'
import { debugFileLog } from '@/utils/debug'
import type { Track } from '@/types/track'

/** "从列表移除"的语义按列表类型判别：音乐库删条目，喜欢列表取消喜欢，歌单视图从歌单移除。判别联合让"歌单模式没给目标 id"在类型上写不出来，不用运行时兜底静默吞掉漏传 */
export type RemoveContext =
  | { mode: 'library' }
  | { mode: 'like' }
  | { mode: 'playlist'; playlistId: string }

const props = withDefaults(defineProps<{
  tracks: Track[]
  /** 当前播放曲目的 trackKey（平台命名空间），见 utils/trackKey.ts */
  currentTrackKey?: string
  removeContext?: RemoveContext
  /** 搜索、筛选等切换到另一份列表时重开一次入场 */
  motionKey?: string
  /** 右键菜单当前目标，独立于播放高亮 */
  contextKey?: string | null
}>(), {
  currentTrackKey: undefined,
  removeContext: () => ({ mode: 'library' as const }),
  motionKey: '',
  contextKey: null,
})

const contextTrackKey = computed(() => props.contextKey)

const emit = defineEmits<{
  play: [track: Track, index: number]
  rowsSettled: []
  contextTrack: [payload: { track: Track; index: number; event: MouseEvent; remove: () => void; unavailableLocal: boolean }]
}>()

const player = usePlayerStore()
const library = useLibraryStore()
const registry = usePluginRegistryStore()
const notice = useNoticeStore()
const like = useLikeStore()
const playlistStore = usePlaylistStore()
const songScrollRef = ref<InstanceType<typeof ScrollArea> | null>(null)
// 滚动元素是 ScrollArea 内部的内容层，入场编排与分帧放行都按它测量
const songScrollEl = computed(() => songScrollRef.value?.el ?? null)
// 大歌单分帧挂载：首帧只渲染前缀切片，其余行空闲分批放行（占位块保滚动高度）。切歌单时本组件随 song-page 的 key 重建，放行数天然从头再来。hold 引用下方 motion 的入场状态：闭包只在空闲回调里求值，声明顺序无碍
const { renderCount } = useDeferredRows(
  () => props.tracks.length,
  songScrollEl,
  () => entrancePending.value || entranceActive.value,
)
const renderedTracks = computed(() => props.tracks.slice(0, renderCount.value))
const {
  entrancePending,
  entranceActive,
  isEntering,
  isWaiting,
  isAlternateEntrance,
  entranceStyle,
  prepareRemoval,
  clearRemoval,
} = useRowListMotion(
  // 入场编排的世界观是已渲染的行：视口范围按它 clamp，别把动画排给还没放行的索引
  () => renderedTracks.value.length,
  songScrollEl,
  undefined,
  () => props.motionKey,
)

/** 跳转要有个活着的插件来提供详情页。本地文件没有这种东西，插件被卸载或停用之后同样没有，两种情况对用户是同一件事：这条歌当下没有可查的信息源。所以提示统一，不区分原因 */
function canJump(track: Track): boolean {
  if (track.source === 'local') return false
  return registry.usable.some(p => p.id === track.source)
}

function explainNoJump() {
  notice.push('缺乏信息源')
}

function jumpToArtist(track: Track, artistId: string) {
  // 跳转是低频动作，进出各留一条痕：跳不动时日志能分清是没触发、被信息源闸门拦下还是发起了导航
  void debugFileLog('library', 'jump-artist', {
    source: track.source,
    artistId,
    usable: canJump(track),
  })
  if (!canJump(track)) return explainNoJump()
  navigateToArtist(artistId, track.source)
}

function jumpToAlbum(track: Track, albumId: string) {
  void debugFileLog('library', 'jump-album', {
    source: track.source,
    albumId,
    usable: canJump(track),
  })
  if (!canJump(track)) return explainNoJump()
  navigateToAlbum(albumId, track.source)
}

// 当前打开菜单的歌曲，按 trackKey 标识（跨平台建键规范，别退回裸 id）
const menuTrackKey = ref<string | null>(null)
// 菜单进入"选歌单"二级列表的标记，随菜单开合复位
const pickingPlaylist = ref(false)

function toggleMenu(key: string, e: MouseEvent) {
  e.stopPropagation()
  menuTrackKey.value = menuTrackKey.value === key ? null : key
  pickingPlaylist.value = false
}

function closeMenu() {
  menuTrackKey.value = null
  pickingPlaylist.value = false
}

/** 菜单二级列表里点了某个歌单：追加进去并告知结果，重复添加是无效操作只报状态 */
function addToPlaylist(playlistId: string, track: Track) {
  const target = playlistStore.playlists.find(p => p.id === playlistId)
  const result = playlistStore.addTrack(playlistId, track)
  closeMenu()
  if (!target) return
  notice.push(result === 'added' ? `已添加到「${target.name}」` : `已在「${target.name}」里`)
}

async function pickCover(track: Track) {
  closeMenu()
  const extensions = await dialogExtensions('image')
  if (!extensions) return
  const selected = await open({
    multiple: false,
    title: '选择曲绘',
    filters: [{ name: '图片', extensions }],
  })
  if (!selected) return
  // 存原始路径（持久化后跨会话有效），显示时由 currentCover 转 asset URL
  player.setCustomCover(track, selected as string)
}

// 这里不放"选择视频"入口：离线 MV 导入必须走带校验的唯一流程（services/offlineMvImport），当前唯一入口在歌曲播放器的 MV 编辑面板

/** 菜单里那项"从列表移除"。文案不变，动作看当前是哪个列表：在音乐库里就是把文件条目从库里删掉，在喜欢列表里"移除"只可能是取消喜欢：那些云端曲目压根不在音乐库里，删无可删 */
function removeTrack(track: Track) {
  closeMenu()
  const ctx = props.removeContext
  if (ctx.mode === 'like') {
    like.unlike(track)
    return
  }
  if (ctx.mode === 'playlist') {
    playlistStore.removeTrack(ctx.playlistId, trackKey(track))
    return
  }
  // 库是本地音乐的唯一管理器，移除即全局隐藏该索引。动作保持一键不加确认框，但波及歌单（含内置喜欢）时在动作发生的这一刻告知影响面与恢复路径
  const affected = playlistStore.countContaining(trackKey(track)) + (like.isLiked(track) ? 1 : 0)
  library.removeTrack(track.id)
  if (affected > 0) {
    notice.push(`已从音乐库移除，它也会从 ${affected} 个歌单中消失（重新添加同一文件可恢复）`)
  }
}

function finishRemoval(el: Element) {
  clearRemoval(el)
  emit('rowsSettled')
}

</script>

<template>
  <div class="song-list" @click="closeMenu">
    <div class="song-header">
      <span class="col-index">#</span>
      <span class="col-title">标题</span>
      <span class="col-artist">歌手</span>
      <span class="col-album">专辑</span>
      <span class="col-source">来源</span>
      <span class="col-duration">时长</span>
      <span class="col-menu"></span>
    </div>
    <ScrollArea class="song-scroll" ref="songScrollRef">
      <!-- key=motionKey：搜索/过滤切换是"换一份列表"不是增删行，旧树整体瞬时清场再由入场编排铺竹简。不换 key 的话 keyed diff 会给退出视野的行播移除动画（清过滤时旧行若排在分帧首批之外就"消失"了），与入场动画叠着跑 -->
      <TransitionGroup
        name="song-row-remove"
        :key="motionKey"
        :duration="{ enter: 0, leave: 500 }"
        @before-leave="prepareRemoval"
        @after-leave="finishRemoval"
        @leave-cancelled="clearRemoval"
      >
        <div
          v-for="(track, index) in renderedTracks"
          :key="trackKey(track)"
          :data-row-index="index"
          class="song-row"
          :class="{
            active: trackKey(track) === currentTrackKey,
            unavailable: !!track.unavailable || track.playable === false,
            'context-target': trackKey(track) === contextTrackKey,
            'entrance-pending': entrancePending,
            'entrance-waiting': isWaiting(index),
            'row-slide-in': isEntering(index),
            'row-slide-in-alt': isAlternateEntrance(index),
          }"
          :style="entranceStyle(index)"
          @dblclick="emit('play', track, index)"
          @contextmenu.prevent="emit('contextTrack', { track, index, event: $event, remove: () => removeTrack(track), unavailableLocal: track.source === 'local' && !!track.unavailable })"
        >
          <span class="col-index">{{ index + 1 }}</span>
          <span class="col-title">
            {{ track.title }}
            <!-- 原因由插件给，本体不认识 VIP、版权这些概念，拿到什么显示什么 -->
            <span class="reason-badge" v-if="track.unplayableReason">{{ track.unplayableReason }}</span>
          </span>
          <!-- 云端曲目带结构化 id 才跳得动；本地文件与插件不在场时点了给提示，不做成看着能点其实没反应 -->
          <span class="col-artist">
            <template v-if="track.artists?.length">
              <template v-for="(ar, i) in track.artists" :key="ar.id">
                <span class="jump-link" @click.stop="jumpToArtist(track, ar.id)">{{ ar.name }}</span>
                <span v-if="i < track.artists.length - 1"> / </span>
              </template>
            </template>
            <span class="jump-link" v-else @click.stop="explainNoJump">{{ track.artist }}</span>
          </span>
          <span class="col-album">
            <span
              class="jump-link"
              @click.stop="track.albumInfo ? jumpToAlbum(track, track.albumInfo.id) : explainNoJump()"
            >{{ track.album }}</span>
          </span>
          <span class="col-source"><SourceBadge :track="track" /></span>
          <span class="col-duration">{{ formatTime(track.duration) }}</span>
          <span class="col-menu">
            <button class="menu-btn" @click="toggleMenu(trackKey(track), $event)">···</button>
            <!-- 下拉菜单 -->
            <Transition name="menu-fade">
              <div class="dropdown" v-if="menuTrackKey === trackKey(track)" @click.stop>
                <!-- 二级：选歌单。歌单为空时给一句去处提示而不是空菜单 -->
                <template v-if="pickingPlaylist">
                  <button
                    class="dropdown-item"
                    v-for="p in playlistStore.playlists"
                    :key="p.id"
                    @click="addToPlaylist(p.id, track)"
                  >{{ p.name }}</button>
                  <span class="dropdown-hint" v-if="playlistStore.playlists.length === 0">还没有歌单</span>
                </template>
                <template v-else>
                  <button class="dropdown-item" @click="pickCover(track)">选择曲绘</button>
                  <button class="dropdown-item" @click.stop="pickingPlaylist = true">添加到歌单</button>
                  <button class="dropdown-item danger" @click="removeTrack(track)">从列表移除</button>
                </template>
              </div>
            </Transition>
          </span>
        </div>
      </TransitionGroup>
      <!-- 未放行行的占位：撑住总高度让滚动条比例稳定，滚近时被真实行替换 -->
      <div
        class="rows-placeholder"
        v-if="renderCount < tracks.length"
        :style="{ height: `${(tracks.length - renderCount) * 44}px` }"
      ></div>
    </ScrollArea>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.song-list {
  width: 100%;
  // 剩余空间语义：song-page 里前面还有维度行和数量行两个兄弟，height 100% 是"父级全高"，会让盒子底部沉出视口约它们俩的高度被裁掉
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;

  .song-header,
  .song-row {
    display: flex;
    align-items: center;
    padding: 0 20px;
    gap: 8px;
  }

  .song-header {
    // 行在 ScrollArea 里，内容区右侧给滚动条轨道留了 $scroll-track-width；表头在滚动区外，补同样的空才和各列对齐（否则来源、时长整体偏右）
    padding-right: calc(20px + #{$scroll-track-width});
    height: 36px;
    font: 12px $font-cn-bold;
    opacity: 0.4;
    border-bottom: 1px solid rgba(0, 0, 0, 0.06);
    flex-shrink: 0;
  }

  .song-scroll {
    flex: 1;
  }

  .song-scroll :deep(.scroll-content) {
    overflow-x: hidden;
    // 底部悬浮的横条播放器会盖住最后几行，滚动内容留出它的高度
    padding-bottom: 135px;
  }

  .song-row {
    position: relative;
    height: 44px;
    font: 13px $font-cn-bold;
    cursor: default;
    transition: background 0.1s;

    &:hover {
      background: rgba(0, 0, 0, 0.03);

      .menu-btn { opacity: 0.4; }
      // 按钮自身 hover 变实写在行 hover 上下文里，特异性天然压过上一条
      .menu-btn:hover { opacity: 1; }
    }

    &.active {
      background: rgba(0, 0, 0, 0.06);
      .col-title { color: $color-accent; }
    }

    &.context-target {
      background: rgba(0, 0, 0, 0.08);

      &::before {
        content: '';
        position: absolute;
        left: 0;
        top: 8px;
        bottom: 8px;
        width: 3px;
        background: #eedb4d;
      }
    }

    // 不可用曲目（快捷方式模型的标灰）：整行压暗，仍可交互，双击走核对弹框。插件判定不可播的云端曲目走同一套压暗，用户不需要区分是文件没了还是没权限
    &.unavailable {
      .col-index, .col-title, .col-artist, .col-album, .col-source, .col-duration {
        color: rgba(0, 0, 0, 0.3);
        opacity: 1;
      }
    }
  }

  .song-row.entrance-pending { opacity: 0; }

  // 视口以下还没轮到的行保持隐形，滚进视口才开始；整轮结束后统一释放
  .song-row.entrance-waiting {
    opacity: 0;
  }

  // 竹简层叠展开：每行贴着上一行底边从顶部展开（scaleY origin top）并向两侧展宽，级联让任意瞬间呈上宽下窄的展开形。只动 transform/opacity（合成器属性），布局零重排：margin/height 参与动画时几百行列表每帧 reflow 必掉帧
  .song-row.row-slide-in {
    // 时长必须与 useRowListMotion 的 ENTER_DURATION_MS 一致（结算时机按它算）
    animation: song-row-unfurl-a 0.6s cubic-bezier(0.16, 1, 0.3, 1) both;
    animation-delay: var(--row-enter-delay);
    transform-origin: center top;
    will-change: transform, opacity;

    // 堆叠阴影独立成覆盖层只调透明度（box-shadow 逐帧重绘也偏贵）：顶部一道压痕随铺平散去，表现被上层竹片压住的深度
    &::before {
      content: '';
      position: absolute;
      inset: 0;
      pointer-events: none;
      background: linear-gradient(to bottom, rgba(0, 0, 0, 0.30), rgba(0, 0, 0, 0) 55%);
      // 浓淡由主动画 keyframes 里的 --row-shade 直接驱动：压痕没有自己的时间轴，与展开进度物理同源，重排重播怎么折腾都不会残留
      opacity: var(--row-shade, 0);
    }
  }

  .song-row.row-slide-in.row-slide-in-alt {
    animation-name: song-row-unfurl-b;
  }

  .song-row.row-remove-motion.song-row-remove-leave-active {
    overflow: hidden;
    pointer-events: none;
    transition: height 0.3s 0.2s cubic-bezier(0.7, 0, 1, 1);

    &::after {
      content: '';
      position: absolute;
      inset: 0;
      z-index: 2;
      pointer-events: none;
      box-shadow: inset 0 0 0 0 black;
      transition: box-shadow 0.2s cubic-bezier(0.16, 1, 0.3, 1);
    }
  }

  .song-row.row-remove-motion.song-row-remove-leave-to {
    height: 0;

    &::after { box-shadow: inset 0 0 0 22px black; }
  }

  .col-index {
    width: 36px;
    flex-shrink: 0;
    text-align: center;
    font-family: $font-en-title;
    font-size: 12px;
    opacity: 0.4;
  }

  .col-title {
    flex: 3;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  .col-artist {
    flex: 2;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    // 浅色走 color 不走 opacity：jump-link 的 hover 是改 color 提到全黑，opacity 压出来的浅色会把 hover 的颜色变化整个乘没
    color: rgba(0, 0, 0, 0.6);
  }

  // 不可播原因跟在歌名后面，描边小方框。文案长度由插件决定，不写死宽度
  .reason-badge {
    margin-left: 8px;
    padding: 0 3px;
    border: 0.5px solid rgba(0, 0, 0, 0.45);
    font: 9px $font-cn-bold;
    line-height: 14px;
    display: inline-block;
    vertical-align: middle;
    white-space: nowrap;
    opacity: 0.75;
  }

  // 歌手与专辑一律可点：跳不动的那些点了会说明原因，而不是让用户对着看起来一样的两行猜哪个能点
  .jump-link {
    cursor: pointer;
    transition: color 0.15s;

    &:hover { color: rgba(0, 0, 0, 1); }
  }

  .col-album {
    flex: 2;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    // 同 col-artist：浅色走 color，hover 的颜色变化才有效
    color: rgba(0, 0, 0, 0.6);
  }

  .col-duration {
    width: 48px;
    flex-shrink: 0;
    text-align: right;
    font-family: $font-en-title;
    font-size: 12px;
    opacity: 0.4;
  }

  .col-source {
    width: 64px;
    flex-shrink: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    opacity: 0.5;
    // 表头文字与各行图标同在列内居中，图标才对得上"来源"两个字
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .col-menu {
    width: 32px;
    flex-shrink: 0;
    position: relative;

    .menu-btn {
      font: 14px $font-en-title;
      letter-spacing: -10px;
      opacity: 0;
      padding: 2px 4px;
      transition: opacity 0.15s;
    }

    .dropdown {
      position: absolute;
      top: 100%;
      right: 0;
      min-width: 120px;
      background: rgba(255, 255, 255, 0.95);
      backdrop-filter: blur(12px);
      border: 1px solid rgba(0, 0, 0, 0.1);
      // 组件内部层序（A 域）：压过后面几行和删除动画的遮罩（2）就够，出不了内容区
      z-index: 3;
      padding: 4px 0;

      .dropdown-item {
        display: block;
        width: 100%;
        text-align: left;
        font: 12px $font-cn-bold;
        padding: 8px 14px;
        color: black;
        transition: all 0.15s;

        &:hover {
          background: black;
          color: white;
        }

        &.danger:hover {
          background: #c42b1c;
          color: white;
        }

        &.danger {
          color: #c42b1c;
        }
      }

      .dropdown-hint {
        display: block;
        font: 12px $font-cn-bold;
        padding: 8px 14px;
        color: rgba(0, 0, 0, 0.35);
      }
    }
  }
}

// 压痕浓度变量 --row-shade 的 @property 注册在全局样式（global.scss）：本地与在线两份曲目表共用，路由懒加载下不能依赖某个组件先加载

// a/b 是同一动画的两份副本：同一行入场中被重排时切换名字强制重播。--row-shade 不设中段锚点：与 scale 吃同一条先快后慢曲线，浓度严格等于铺平进度（行铺平多少阴影就散多少），末尾随曲线长尾慢慢收干净
@keyframes song-row-unfurl-a {
  from {
    opacity: 0;
    transform: scale(0.72, 0.35);
    --row-shade: 1;
  }
  15% { opacity: 1; }
  to {
    opacity: 1;
    transform: scale(1, 1);
    --row-shade: 0;
  }
}

@keyframes song-row-unfurl-b {
  from {
    opacity: 0;
    transform: scale(0.72, 0.35);
    --row-shade: 1;
  }
  15% { opacity: 1; }
  to {
    opacity: 1;
    transform: scale(1, 1);
    --row-shade: 0;
  }
}

.menu-fade-enter-active { transition: all 0.15s; }
.menu-fade-leave-active { transition: all 0.1s; }
.menu-fade-enter-from,
.menu-fade-leave-to { opacity: 0; transform: translateY(-4px); }
</style>
