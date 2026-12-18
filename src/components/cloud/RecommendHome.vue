<script setup lang="ts">
// 插件推荐首页：未选中任何歌单时右侧内容区的默认画面。
//
// 布局照抄原版首页：第一栏是轮播位、每日推荐卡与最新歌曲，往下是推荐歌单、推荐歌手、推荐专辑三栏卡片墙。轮播位是可选分区，插件不给就不画；原版第五栏排行榜是平台特有的榜单，不做。
//
// 尺寸沿用原版那套比例，但基准是容器宽度（cqw）而不是视口宽度：原版首页整页全宽，我们这块右侧内容区还被侧边栏切掉一截，照抄 vw 会溢出；这一页是随宽度缩放的卡片墙，与播放器里那套按 vh 缩放的规矩不是一回事。
//
// 四栏按分区 kind 渲染，插件给不了的类型就不返回、那一栏不画，不按数组顺序认栏（少返回一区会让后面全体错位且不报错）。
//
// 数据进插件时拉一次就缓存在组件里：推荐内容本来就不是实时的，每次回首页都重拉是白花的网络。组件由 CloudMusic 用 v-show 常驻，切歌单再回来直接是缓存；切插件或登出会随 cloud-view 整体重建，缓存自然清空，不需要额外的失效逻辑

import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ScrollArea from '@/components/shared/ScrollArea.vue'
import { useBannerCarousel } from '@/composables/useBannerCarousel'
import { useNoticeStore } from '@/stores/noticeStore'
import { errorFileLog } from '@/utils/debug'
import { trackKey } from '@/utils/trackKey'
import type { BannerVM, CloudProvider, RecommendSectionVM } from '@/types/cloudProvider'
import type { CloudTrackVM } from '@/types/cloudTrack'
import type { OnlineMvSummaryVM } from '@/types/cloudVM'

const props = defineProps<{
  provider: CloudProvider
  /** 已登录才拉个性化推荐；未登录时纯匿名插件只有公共推荐 */
  loggedIn: boolean
  /** 当前该不该露面。不用 v-show：那是 display 开关，离场一瞬间就没了，看不到退场动画，更没法在入场半途改主意。这里让元素一直在，靠 transform 把它挪出视口，进出都是同一条可打断的过渡 */
  visible: boolean
  contextKey?: string | null
}>()

const emit = defineEmits<{
  (e: 'select-playlist', id: string): void
  /** 进入该歌单并从头播放（每日推荐卡上的播放键） */
  (e: 'play-playlist', id: string): void
  (e: 'select-artist', id: string): void
  (e: 'select-album', id: string): void
  /** 整栏进队列，从点的那首开始 */
  (e: 'play-tracks', payload: { section: RecommendSectionVM; index: number }): void
  /** 轮播位指向某一首歌：只播这一首 */
  (e: 'play-banner-track', payload: { section: RecommendSectionVM; track: CloudTrackVM }): void
  /** 轮播位指向一支 MV：交给根级在线 MV 播放器，与 MV 列表那条路同一个入口 */
  (e: 'play-banner-mv', summary: OnlineMvSummaryVM): void
  (e: 'context-track', payload: { section: RecommendSectionVM; track: CloudTrackVM; index: number; event: MouseEvent; kind: 'latest' | 'banner' }): void
}>()

const sections = ref<RecommendSectionVM[]>([])
const loading = ref(true)

// ── 栏目进出场 ──
//
// 用 transition 而不是 animation：animation 一旦跑起来就只能等它放完，中途撤掉 class 会瞬间跳回原位。transition 改目标值时是从当前计算值接着走，所以滑到一半点进歌单，栏目会从半路顺势退回去，而不是先滑完再消失。
//
// risen 与 visible 差一帧：起始态得先在 DOM 里落地，同一帧内设置终值不会触发过渡
const risen = ref(false)
let riseFrame = 0

// 离场位移得把已经滚过的量补进去。transform 量的是相对布局位置的偏移，而首页滚过 S 之后第一栏的布局位置在视口上方 S 处，只挪 100vh 它会停在容器顶下方 100vh - S 的地方：S 超过标题栏那几十像素就还在容器里，而且元素没卸载、又盖在详情视图上面，于是整段隐藏期它都在下一页底部冒着头。卡片墙布局位置更靠下所以出得去，只有第一栏中招。只在离场那一刻采样：隐藏期间它不接管指针，滚动位置不会再变，回来时从同一个起点升起
const scrollArea = ref<InstanceType<typeof ScrollArea> | null>(null)
const riseScroll = ref(0)

watch(
  () => props.visible && !loading.value,
  ready => {
    cancelAnimationFrame(riseFrame)
    if (!ready) {
      riseScroll.value = scrollArea.value?.el?.scrollTop ?? 0
      risen.value = false
      return
    }
    riseFrame = requestAnimationFrame(() => { risen.value = true })
  },
  { immediate: true },
)

function sectionOf(kind: RecommendSectionVM['kind']) {
  return computed(() => sections.value.find(s => s.kind === kind) ?? null)
}

const daily = sectionOf('daily')
const latest = sectionOf('latest')
const banner = sectionOf('banner')
const dailyPlaylist = computed(() => daily.value?.playlists?.[0] ?? null)
const latestTracks = computed(() => latest.value?.tracks ?? [])
const banners = computed(() => banner.value?.banners ?? [])

// ── 轮播 ──（位移、接缝与倒计时方块都在 useBannerCarousel，定时器随组件卸载一起清掉）
const {
  bannerIndex,
  bannerOffset,
  bannerTransition,
  timerFlip,
  timerFilling,
  begin: beginBanners,
  selectBanner,
  startBannerRotation,
  stopBannerRotation,
} = useBannerCarousel(() => banners.value.length)

function isContextBanner(item: BannerVM | undefined): boolean {
  return !!item && item.target?.kind === 'track' && props.contextKey === trackKey(item.target.track)
}

function bannerClickable(item: BannerVM) {
  // MV 要插件解析播放地址，没声明这个能力的插件那张图只能当展示位
  if (item.target?.kind === 'mv') return props.provider.getOnlineMvPlayback !== undefined
  return item.target !== null || item.url !== null
}

/** 站内目标优先走应用内跳转，只有落不进本体抽象的（活动页专题）才交给浏览器 */
async function openBanner(item: BannerVM) {
  if (item.target) {
    const target = item.target
    if (target.kind === 'playlist') emit('select-playlist', target.id)
    else if (target.kind === 'album') emit('select-album', target.id)
    else if (target.kind === 'artist') emit('select-artist', target.id)
    else if (target.kind === 'mv') {
      if (!bannerClickable(item)) return
      // 轮播位没有 MV 名，加载期先空着；真正的标题与海报由 getOnlineMvPlayback 带回来。封面先用这张轮播图，好让打开那一下接得上用户点的东西
      emit('play-banner-mv', { id: target.id, name: '', coverSmall: item.imageUrl, byline: null })
    }
    else emit('play-banner-track', { section: banner.value!, track: target.track })
    return
  }
  if (!item.url) return
  try {
    const { openUrl } = await import('@tauri-apps/plugin-opener')
    await openUrl(item.url)
  } catch (error) {
    void errorFileLog('cloud', 'banner-open-failed', {
      error: String(error instanceof Error ? error.message : error),
    })
    if (disposed) return
    // 点了之后系统浏览器没起来，看起来就是"点了没反应"：被点的那张红震，再发通知
    shakeBanner(item.id)
    useNoticeStore().push('无法打开链接', { type: 'error' })
  }
}

// 外链打开失败时被点的那张图红震一下。同一张连点也要每次都震，所以先摘掉再隔一帧挂上
const BANNER_SHAKE_MS = 500 // 与样式里 banner-shake 的时长一致
const shakingBannerId = ref<string | null>(null)
let shakeTimer: ReturnType<typeof setTimeout> | null = null
let shakeFrame = 0

function shakeBanner(id: string) {
  if (shakeTimer) clearTimeout(shakeTimer)
  cancelAnimationFrame(shakeFrame)
  shakingBannerId.value = null
  shakeFrame = requestAnimationFrame(() => {
    shakingBannerId.value = id
    shakeTimer = setTimeout(() => { shakingBannerId.value = null }, BANNER_SHAKE_MS)
  })
}

// 卡片墙那三栏结构相同，只有内容类型与封面形状不同，一张表驱动
const CARD_WALLS = [
  { kind: 'playlists', en: 'RECOMMENDED SONG LIST', round: false },
  { kind: 'artists', en: 'RECOMMENDED ARTISTS', round: true },
  { kind: 'albums', en: 'NEWEST ALBUM', round: false },
] as const

interface WallCard {
  id: string
  name: string
  cover: string
  sub: string
}

const walls = computed(() =>
  CARD_WALLS.map(wall => {
    const section = sections.value.find(s => s.kind === wall.kind) ?? null
    if (!section) return null
    let cards: WallCard[] = []
    if (wall.kind === 'playlists') {
      cards = (section.playlists ?? []).map(item => ({
        id: item.id,
        name: item.name,
        cover: item.coverSmall ?? '',
        sub: item.creatorName ?? '',
      }))
    } else if (wall.kind === 'artists') {
      cards = (section.artists ?? []).map(item => ({
        id: item.id,
        name: item.name,
        cover: item.coverSmall ?? '',
        sub: '',
      }))
    } else {
      cards = (section.albums ?? []).map(item => ({
        id: item.id,
        name: item.name,
        cover: item.coverSmall ?? '',
        sub: item.size > 0 ? `${item.size} 首` : '',
      }))
    }
    return cards.length > 0 ? { ...wall, title: section.title, cards } : null
  }).filter((wall): wall is NonNullable<typeof wall> => wall !== null),
)

function onCardClick(kind: (typeof CARD_WALLS)[number]['kind'], id: string) {
  if (kind === 'playlists') emit('select-playlist', id)
  else if (kind === 'artists') emit('select-artist', id)
  else emit('select-album', id)
}

// 每日推荐卡上的日期是"今天"，宿主自己知道，不必让插件传。原版把月日之间空开一格，字面上就是那张卡的排版
const today = new Date()
const todayLabel = `${String(today.getMonth() + 1).padStart(2, '0')} ${String(today.getDate()).padStart(2, '0')}`

// hover 时标题闪一下换成"查看详情"，与原版同一处交互。拆成两行而不是靠容器宽度自然断行：断不断取决于卡片有多宽，而两行之间正是english 小字要待的地方，塞不下就会跟中文叠在一起
const hoveringDaily = ref(false)
const dailyTitleLines = computed(() =>
  hoveringDaily.value ? ['查 看', '详 情'] : ['每 日', '推 荐'],
)

function artistNameOf(track: CloudTrackVM) {
  return track.artists.length > 0 ? track.artists.map(a => a.name).join(' / ') : track.artist
}

// 组件卸载之后才落地的推荐结果整体丢弃：不写状态，也不起轮播（卸载钩子已经跑过，这时起的定时器没人收）
let disposed = false
// 加载请求只认最后一次，免得重叠请求的旧结果盖掉新结果
let loadGen = 0
/** 本次发起的推荐请求全部失败时，空内容提示处显示可点击重试的红字，不当作插件没给推荐 */
const loadFailed = ref(false)

async function loadSections() {
  const gen = ++loadGen
  loading.value = true
  loadFailed.value = false
  // 公共与个性化各拉各的：一边失败不该让另一边也空着
  const requests: Promise<RecommendSectionVM[]>[] = []
  if (props.provider.getPublicRecommend) requests.push(props.provider.getPublicRecommend())
  if (props.loggedIn && props.provider.getPersonalRecommend) {
    requests.push(props.provider.getPersonalRecommend())
  }
  const results = await Promise.allSettled(requests)
  if (disposed || gen !== loadGen) return
  const failed = results.filter(result => result.status === 'rejected').length
  sections.value = results.flatMap(result => (result.status === 'fulfilled' ? result.value : []))
  loading.value = false
  // 失败原因 provider 那边已经落了 err 日志，这里只管用户看得见的那一半
  if (failed > 0 && failed === results.length) {
    loadFailed.value = true
    useNoticeStore().push('推荐加载失败', { type: 'error' })
  } else if (failed > 0) {
    useNoticeStore().push('部分推荐加载失败', { type: 'error' })
  }
  if (banners.value.length > 0) beginBanners()
}

onMounted(() => {
  void loadSections()
})

onBeforeUnmount(() => {
  disposed = true
  cancelAnimationFrame(shakeFrame)
  if (shakeTimer) clearTimeout(shakeTimer)
})
</script>

<template>
  <ScrollArea
    ref="scrollArea"
    class="recommend-home"
    :class="{ 'recommend-home-hidden': !visible }"
    :style="{ '--rise-scroll': `${riseScroll}px` }"
  >
    <!-- 状态行也得跟着首页进出场，不然首页藏起来之后它还画在搜索结果、详情页上面。加载期间 risen 刻意是假的（栏目等数据到了才升起），这一行直接跟 visible 走 -->
    <div class="recommend-loading section-rise" :class="{ risen: visible }" v-if="loading">加载中...</div>
    <template v-else>
      <div
        class="page-header section-rise"
        :class="{ risen }"
        v-if="banners.length > 0 || dailyPlaylist || latestTracks.length > 0"
      >
        <!-- 新闻轮播：整行横排左移换图，末尾那张是第一张的复制品，走到它之后无过渡跳回真正的第一张，接缝看不出来。站内目标走应用内跳转，落不进本体抽象的（活动页专题）才交给系统浏览器 -->
        <div class="banner" v-if="banners.length > 0">
          <div class="banner-header">
            <div class="banner-title">BREAKING NEWS</div>
            <div class="banner-timer">
              <div class="line"></div>
              <div class="timer" :class="{ 'timer-active': timerFlip }">
                <div class="timer-animation" :class="{ 'timer-animation-active': timerFilling }"></div>
              </div>
            </div>
          </div>
          <div
            class="banner-img"
            :class="{ 'context-target': isContextBanner(banners[bannerIndex]) }"
            @mouseenter="stopBannerRotation"
            @mouseleave="startBannerRotation"
          >
            <div class="img-box" :style="{ left: `-${bannerOffset}cqw`, transition: `${bannerTransition}s` }">
              <img
                v-for="(item, index) in banners"
                :key="item.id"
                :src="item.imageUrl"
                :class="{ clickable: bannerClickable(item), shake: shakingBannerId === item.id }"
                alt=""
                @click="openBanner(item)"
                @contextmenu.prevent="item.target?.kind === 'track' && item.target.track.playable && emit('context-track', { section: banner!, track: item.target.track, index, event: $event, kind: 'banner' })"
              />
              <!-- 队尾的复制品，只为让最后一张能顺着方向滚回第一张 -->
              <img :src="banners[0].imageUrl" alt="" />
            </div>
          </div>
          <div class="selector-box">
            <div class="selector" v-for="(item, index) in banners" :key="item.id" @click="selectBanner(index)">
              <div class="selector-style" :class="{ 'selector-style-active': bannerIndex === index }"></div>
            </div>
          </div>
        </div>

        <!-- 每日推荐：左侧空心描边大字夹在两个角框之间，中间斜纹底的播放键，右侧大号日期。整卡点击进详情，播放键单独起作用 -->
        <div
          class="recommendation"
          :class="{ 'recommendation-wide': banners.length === 0 }"
          v-if="dailyPlaylist"
          @mouseover="hoveringDaily = true"
          @mouseout="hoveringDaily = false"
          @click="emit('select-playlist', dailyPlaylist.id)"
        >
          <div class="rec-left">
            <svg class="rec-title-border1" viewBox="0 0 200 200" fill="none" xmlns="http://www.w3.org/2000/svg">
              <g transform="translate(0 0) rotate(0 100 100)">
                <path d="M0,0L200,0" transform="translate(2 2)" stroke="black" stroke-width="4"/>
                <path d="M0,0L69,0" transform="translate(0 198)" stroke="black" stroke-width="4"/>
                <path d="M0,132L0,0" transform="translate(70 68)" stroke="black" stroke-width="4"/>
                <path d="M0,200L0,0" transform="translate(2 0)" stroke="black" stroke-width="4"/>
                <path d="M0,0L132,0" transform="translate(69 70)" stroke="black" stroke-width="4"/>
                <path d="M0,0L0,68" transform="translate(198 2)" stroke="black" stroke-width="4"/>
              </g>
            </svg>
            <div class="rec-title" :class="{ 'show-more': hoveringDaily }">
              <div v-for="line in dailyTitleLines" :key="line">{{ line }}</div>
            </div>
            <div class="rec-title-en">DAILY RECOMMENDATION</div>
            <svg class="rec-title-border2" viewBox="0 0 200 200" fill="none" xmlns="http://www.w3.org/2000/svg">
              <g transform="translate(0 0) rotate(180 100 100)">
                <path d="M0,0L200,0" transform="translate(2 2)" stroke="black" stroke-width="4"/>
                <path d="M0,0L69,0" transform="translate(0 198)" stroke="black" stroke-width="4"/>
                <path d="M0,132L0,0" transform="translate(70 68)" stroke="black" stroke-width="4"/>
                <path d="M0,200L0,0" transform="translate(2 0)" stroke="black" stroke-width="4"/>
                <path d="M0,0L132,0" transform="translate(69 70)" stroke="black" stroke-width="4"/>
                <path d="M0,0L0,68" transform="translate(198 2)" stroke="black" stroke-width="4"/>
              </g>
            </svg>
          </div>
          <div class="rec-middle">
            <div class="rec-play-background">
              <svg
                class="rec-play"
                viewBox="0 0 200 200"
                fill="none"
                xmlns="http://www.w3.org/2000/svg"
                @click.stop="emit('play-playlist', dailyPlaylist.id)"
              >
                <path
                  d="M13.4,150L186.6,150L100,0L13.4,150Z"
                  transform="translate(-6 0) rotate(90 100 100)"
                  fill="#E4EFF2"
                  stroke="black"
                  stroke-width="8"
                />
              </svg>
              <div class="rec-play-border rec-play-border1"></div>
              <div class="rec-play-border rec-play-border2"></div>
              <div class="rec-play-border rec-play-border3"></div>
              <div class="rec-play-border rec-play-border4"></div>
            </div>
          </div>
          <div class="rec-right">
            <div class="rec-date">{{ todayLabel }}</div>
          </div>
          <div class="rec-background"></div>
        </div>

        <!-- 最新歌曲：标题浮在上方，条目之间用细线分隔，右侧播放键 -->
        <div class="newest-song" :class="{ 'newest-song-wide': !dailyPlaylist }" v-if="latestTracks.length > 0">
          <div class="newest-song-title">{{ latest?.title }}</div>
          <div class="song-list">
            <div
              class="list-item"
              v-for="(track, index) in latestTracks"
              :key="track.id"
              :class="{ 'context-target': contextKey === trackKey(track) }"
              @dblclick="emit('play-tracks', { section: latest!, index })"
              @contextmenu.prevent="track.playable && emit('context-track', { section: latest!, track, index, event: $event, kind: 'latest' })"
            >
              <div class="item-info">
                <div class="song-img">
                  <img v-if="track.coverUrl" :src="track.coverUrl" alt="" />
                  <div class="placeholder-cover" v-else></div>
                </div>
                <div class="song-other">
                  <div class="song-name">{{ track.title }}</div>
                  <div class="song-author">{{ artistNameOf(track) }}</div>
                </div>
              </div>
              <svg
                class="item-play"
                viewBox="0 0 1024 1024"
                xmlns="http://www.w3.org/2000/svg"
                @click="emit('play-tracks', { section: latest!, index })"
              >
                <path d="M864.5 516.2c-2.4-4.1-6.2-6.9-10.4-8.3L286.4 159c-8.9-5-20.3-2-25.5 6.6-2.1 3.6-2.8 7.5-2.3 11.3v697.5c-0.5 3.8 0.2 7.8 2.3 11.3 5.2 8.7 16.6 11.6 25.5 6.6l567.7-349c4.2-1.3 8-4.2 10.4-8.3 1.7-3 2.5-6.3 2.4-9.5 0.1-3-0.7-6.3-2.4-9.3z m-569-308.8l517.6 318.3L295.5 844V207.4z"/>
              </svg>
            </div>
          </div>
        </div>
      </div>

      <!-- 卡片墙三栏：黑底英文栏头 + 中文大标题 + 五列网格 -->
      <div class="page-content">
        <!-- 栏目依次上滑入场。第一栏不占序号（它自己是 0），卡片墙从 1 开始接着排 -->
        <div
          class="rec-list-item section-rise"
          :class="{ risen }"
          v-for="(wall, index) in walls"
          :key="wall.kind"
          :style="{ '--rise-delay': `${(index + 1) * 0.09}s` }"
        >
          <div class="item-header">
            <div class="header">
              <div class="header-title-en">{{ wall.en }}</div>
              <div class="line"></div>
            </div>
            <div class="header-title-cn">{{ wall.title }}</div>
          </div>
          <div class="item-list">
            <div class="item" v-for="card in wall.cards" :key="card.id">
              <div
                class="item-img"
                :class="wall.round ? 'item-img-circle' : 'item-img-square'"
                @click="onCardClick(wall.kind, card.id)"
              >
                <img v-if="card.cover" :src="card.cover" alt="" />
                <div class="placeholder-cover" v-else></div>
              </div>
              <div class="item-name" :class="{ 'item-name-center': wall.round }">{{ card.name }}</div>
              <div class="item-sub" v-if="card.sub">{{ card.sub }}</div>
            </div>
          </div>
        </div>
      </div>

      <button class="recommend-empty recommend-failed section-rise" :class="{ risen }" v-if="loadFailed" @click="loadSections">推荐加载失败，点击重试</button>
      <p class="recommend-empty section-rise" :class="{ risen }" v-else-if="sections.length === 0">插件没有返回推荐内容</p>
    </template>
  </ScrollArea>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.recommend-home {
  // 脱离文档流铺满内容区，与 NONE 空状态同款。首页和详情视图是内容区里互斥的两屏，但切换有重叠期（详情要淡出 0.3s）：留在 flex 列里那一刻两者会把高度分掉，各自被压扁成一条，入场动画也就成了"只滑上来一截"
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  // 整页排版的基准。原版首页整页全宽，它那套 vw 尺寸加起来正好铺满；我们这块右侧内容区还被侧边栏和 padding 切掉三百多像素，照抄 vw 会溢出，第一栏三块一起被压扁、标题挤成四行。声明成容器之后内部改用 cqw，比例与原版逐字一致（那边 100vw 是可用宽度，这边 100cqw 也是），只是跟着实际能用的宽度缩放
  container-type: inline-size;

  // 退场期间它还铺在内容区上，但已经不该接管点击了。栏目滑出视口之后本来也挡不着谁，这条防的是过渡还没走完的那一段
  &.recommend-home-hidden {
    pointer-events: none;
  }
}

.recommend-home :deep(.scroll-content) {
  overflow-x: hidden;
}

.recommend-loading,
.recommend-empty {
  font: 13px $font-cn-bold;
  opacity: 0.4;
  padding: 24px 0;
  text-align: center;
}

// 全部没拉成：同一个位置换成红字，可点重试
.recommend-failed {
  width: 100%;
  color: #c42b1c;
  opacity: 1;
  cursor: pointer;
}

.placeholder-cover {
  width: 100%;
  height: 100%;
  background: rgba(0, 0, 0, 0.06);
}

// 栏目从视口下方滑进来归位，先快后慢、依次错开。曲线与曲目列表的竹简展开、歌手页的卡片级联同一条，整个应用的入场是一种口音。
//
// 起点 100vh 保证在可视区之外，滚动区自带 overflow hidden，在位之前那一段被裁掉，看到的就是从下边缘滑入。不配淡入：本来就是从外面进来的，再淡一次反而看不出是"滑"进来的。100vh 之外还要加上滚过的量（--rise-scroll，离场时由脚本采样）：位移是相对布局位置的，页面滚过 S 之后第一栏的布局位置在视口上方 S 处，不补这一段它会停在容器里冒头
//
// 用 transition 而不是 animation：animation 跑起来就只能等它放完，中途撤 class 会瞬间跳回原位；transition 改目标值时从当前计算值接着走，所以入场滑到一半点进歌单，栏目会从半路顺势退回去。延迟同理写在 transition 上，退场时它也生效，于是收回去也是依次的
.section-rise {
  transform: translateY(calc(100vh + var(--rise-scroll, 0px)));
  transition: transform 0.8s cubic-bezier(0.16, 1, 0.3, 1) var(--rise-delay, 0s);

  &.risen {
    transform: translateY(0);
  }
}

// ── 第一栏 ──

// 这一栏内部一律用 cqw 而不是 vw：原版首页是整页全宽的，它那套 35/27/24.4vw 加起来 86.4vw 正好铺满；我们这块右侧内容区还被侧边栏和 padding 切掉三百多像素，照抄 vw 会溢出，三块一起被压扁、标题挤成四行。换成容器宽度做基准之后比例与原版逐字一致（那边 100vw 就是可用宽度，这边 100cqw 也是），只是跟着实际能用的宽度缩放
.page-header {
  container-type: inline-size;
  padding-top: 2.8cqw;
  display: flex;
  flex-direction: row;
  justify-content: space-between;
}

// ── 新闻轮播 ──

.banner {
  position: relative;

  .banner-img {
    width: 35cqw;
    height: 13.7cqw;
    position: relative;
    overflow: hidden;

    &.context-target {
      outline: 3px solid #eedb4d;
      outline-offset: -3px;
      filter: brightness(0.88);
    }

    .img-box {
      width: 100%;
      display: flex;
      flex-direction: row;
      justify-content: flex-start;
      align-items: flex-start;
      position: absolute;
      top: 0;
      left: 0;

      img {
        width: 100%;
        flex-shrink: 0;

        // 平台没给链接的那张是纯展示位，不显示可点击指针
        &.clickable { cursor: pointer; }

        // 外链没打开：描红边震一下。边框用往里收的 outline，不改尺寸、也不会被外层的 overflow 裁掉
        &.shake {
          outline: 3px solid #c42b1c;
          outline-offset: -3px;
          animation: banner-shake 0.5s;
        }
      }
    }
  }

  @keyframes banner-shake {
    0%, 100% { transform: translateX(0); }
    20% { transform: translateX(-4px); }
    40% { transform: translateX(4px); }
    60% { transform: translateX(-3px); }
    80% { transform: translateX(3px); }
  }

  .selector-box {
    width: 100%;
    height: 0.4cqw;
    display: flex;
    flex-direction: row;
    align-items: center;
    position: absolute;
    bottom: -1cqw;

    .selector {
      padding: 1.2cqw 0.6cqw 1.2cqw 0;
      cursor: pointer;

      &:hover .selector-style {
        height: 0.3cqw;
        background-color: black;
        opacity: 1;
      }

      .selector-style {
        width: 2.2cqw;
        height: 1px;
        background-color: rgb(106, 106, 106);
        opacity: 0.5;
        transition: 0.3s;
      }

      .selector-style-active {
        width: 4.5cqw;
        height: 0.3cqw;
        background-color: black;
        opacity: 1;
        transition-delay: 0.05s;
      }
    }
  }

  .banner-header {
    width: 100%;
    display: flex;
    flex-direction: row;
    justify-content: space-between;
    align-items: center;
    position: absolute;
    top: -1.4cqw;
    left: 0;

    .banner-title {
      padding: 0.1cqw 4cqw 0.1cqw 0.2cqw;
      background-color: black;
      font: 0.65cqw $font-en-geo;
      color: white;
    }

    // 本轮的倒计时：黑块从中心撑到满格，末尾闪几下；换图时整块翻半圈
    .banner-timer {
      margin-right: -8px;
      display: flex;
      flex-direction: row;
      align-items: center;

      .line {
        width: 9cqw;
        height: 0.5px;
        background-color: black;
      }

      .timer {
        width: 0.8cqw;
        height: 0.8cqw;
        border: 1px solid black;
        position: relative;
        right: -0.6cqw;
        transition: 0s;

        .timer-animation {
          width: 0;
          height: 0;
          background-color: black;
          position: absolute;
          top: 50%;
          left: 50%;
          transform: translate(-50%, -50%);
        }

        .timer-animation-active {
          animation: timer-animation-active 3s linear;
        }

        @keyframes timer-animation-active {
          86% { opacity: 1; }
          88% { opacity: 0; }
          90% { opacity: 1; }
          92% { opacity: 0; }
          94% { opacity: 1; }
          96% { opacity: 0; }
          98% { opacity: 1; }
          100% { width: 0.8cqw; height: 0.8cqw; opacity: 0; }
        }
      }

      .timer-active {
        transform: rotate(180deg);
        transition: 0.8s;
      }
    }
  }
}

.recommendation {
  width: 27cqw;
  height: 13.6cqw;
  background-color: rgba(255, 255, 255, 0.35);
  display: flex;
  flex-direction: row;
  position: relative;
  cursor: pointer;

  // 插件没给轮播位时接管它的宽度，不然第一栏中间空一大块。内部三块本来就是按百分比分的，拉宽后比例照旧
  &.recommendation-wide {
    flex: 1;
    margin-right: 2.5cqw;
  }

  .rec-left {
    width: 50%;
    margin-left: 2cqw;
    position: relative;
    display: flex;
    align-items: center;

    .rec-title-border1 {
      width: 2.2cqw;
      height: 2.2cqw;
      position: absolute;
      top: 1cqw;
      left: 0;
    }

    .rec-title-border2 {
      width: 2.2cqw;
      height: 2.2cqw;
      position: absolute;
      right: 0;
      bottom: 1cqw;
    }

    // 空心描边字：填充透明，只留 1px 黑色字形轮廓。两行之间撑开一道空隙给英文小字，行距小了会压在字上
    .rec-title {
      // 撑满并居中：英文小字是按容器中线摆的，中文靠左的话两者对不上中轴
      width: 100%;
      text-align: center;
      font: 3.7cqw $font-cn-heavy;
      font-weight: bolder;
      line-height: 1.35;
      color: transparent;
      -webkit-text-stroke-width: 1px;
      -webkit-text-stroke-color: black;
    }

    // hover 换词时闪两下再落定，掩住文字直接替换的突兀
    .show-more { animation: show-more 0.1s; }

    @keyframes show-more {
      10% { opacity: 0; }
      20% { opacity: 1; }
      30% { opacity: 1; }
      40% { opacity: 0; }
      50% { opacity: 0; }
      60% { opacity: 1; }
      70% { opacity: 1; }
      80% { opacity: 0; }
      90% { opacity: 0; }
      100% { opacity: 1; }
    }

    // 夹在两行中文中间。中文块本身垂直居中，所以这里也按容器中线定位
    .rec-title-en {
      font: 0.7cqw $font-en-gilroy;
      position: absolute;
      top: 50%;
      transform: translateY(-50%);
      width: 100%;
      text-align: center;
    }
  }

  .rec-middle {
    margin-left: 1cqw;
    width: 15%;
    display: flex;
    align-items: center;

    // 斜纹底缓慢平移，播放键压在上面，四角各钉一个小方块
    .rec-play-background {
      width: 3.5cqw;
      height: 3.5cqw;
      background: linear-gradient(135deg, #0000 25%, #000 0, #000 50%, #0000 0, #0000 75%, #000 0);
      background-size: 5px 5px;
      opacity: 0.7;
      position: relative;
      display: flex;
      justify-content: center;
      align-items: center;
      animation: rec-play-background 8s linear infinite;

      .rec-play {
        width: 2.5cqw;
        height: 2.5cqw;
        transition: 0.2s;

        &:hover { transform: scale(1.08); cursor: pointer; }
        &:active { transform: scale(1); }
      }

      .rec-play-border {
        width: 0.4cqw;
        height: 0.4cqw;
        background-color: black;
        position: absolute;
      }

      $border-offset: -0.1cqw;
      .rec-play-border1 { top: $border-offset; left: $border-offset; }
      .rec-play-border2 { top: $border-offset; right: $border-offset; }
      .rec-play-border3 { right: $border-offset; bottom: $border-offset; }
      .rec-play-border4 { left: $border-offset; bottom: $border-offset; }
    }

    @keyframes rec-play-background {
      0% { background-position: 0%; }
      100% { background-position: 100%; }
    }
  }

  .rec-right {
    margin-right: 1.5cqw;
    width: 35%;
    display: flex;
    align-items: center;
    justify-content: center;

    // 月和日分两行。Gilroy 没做等宽数字，tabular-nums 在它上面是空转，两行的实际宽度不一样，左对齐会让下面那行看着歪出去，所以按中线对齐。tabular-nums 留着：日期天天变，字体哪天换成支持的就能顺带把宽度也钉住。它必须写在 font 简写之后，简写会把 font-variant 重置成 normal
    .rec-date {
      font: 4.7cqw $font-en-gilroy;
      font-variant-numeric: tabular-nums;
      text-align: center;
    }
  }

  .rec-background {
    width: 0.7cqw;
    height: 0.7cqw;
    border-radius: 50%;
    background-color: rgba(204, 204, 204, 0.7);
    position: absolute;
    top: 1cqw;
    right: 1cqw;
  }
}

.newest-song {
  width: 24.4cqw;
  height: 13.7cqw;
  display: flex;
  flex-direction: column;
  justify-content: start;
  position: relative;

  // 没有每日推荐时（纯匿名插件或插件没声明个性化推荐）这一栏铺满整行
  &.newest-song-wide { width: 100%; }

  .newest-song-title {
    margin-bottom: 1cqw;
    font: 1.5cqw $font-cn-bold;
    color: black;
    text-align: left;
    position: absolute;
    top: -2.8cqw;
    left: 0;
  }

  .song-list {
    display: flex;
    flex-direction: column;
    overflow: hidden;

    .list-item {
      padding-bottom: 0.8cqw;
      margin-bottom: 0.8cqw;
      border-bottom: 1px solid black;
      display: flex;
      flex-direction: row;
      justify-content: space-between;
      align-items: center;
      cursor: pointer;
      transition: background 0.18s, padding-left 0.22s cubic-bezier(0.16, 1, 0.3, 1);

      &.context-target {
        padding-left: 0.8cqw;
        background: rgba(0, 0, 0, 0.08);
        box-shadow: inset 3px 0 #eedb4d;
      }

      &:last-child {
        padding-bottom: 0;
        margin-bottom: 0;
        border: none;
      }

      .item-info {
        display: flex;
        flex-direction: row;
        min-width: 0;

        .song-img {
          width: 3.45cqw;
          height: 3.45cqw;
          flex-shrink: 0;
          margin-right: 1cqw;

          img { width: 100%; height: 100%; object-fit: cover; }
        }

        .song-other {
          min-width: 0;
          display: flex;
          flex-direction: column;
          justify-content: center;
          text-align: left;

          .song-name {
            font: 1.2cqw $font-cn-bold;
            color: black;
            overflow: hidden;
            white-space: nowrap;
            text-overflow: ellipsis;
          }

          .song-author {
            font: 1cqw $font-cn-bold;
            color: rgb(131, 131, 131);
            overflow: hidden;
            white-space: nowrap;
            text-overflow: ellipsis;
          }
        }
      }

      .item-play {
        width: 2cqw;
        height: 2cqw;
        flex-shrink: 0;
        transition: 0.2s;
        cursor: pointer;

        &:active { transform: scale(0.8); }
      }
    }
  }
}

// ── 卡片墙 ──

.page-content { margin-top: 40px; }

.rec-list-item {
  margin-bottom: 35px;

  // 最后一栏留出横条播放器的高度，不然末行卡片被压在它下面
  &:last-child { margin-bottom: 135px; }

  .item-header {
    .header {
      width: 100%;
      display: flex;
      flex-direction: row;
      align-items: center;

      .header-title-en {
        margin-right: 6px;
        padding: 1px 0 1px 2px;
        width: 20cqw;
        background-color: black;
        font: 0.7cqw $font-en-geo;
        color: white;
        text-align: left;
        white-space: nowrap;
      }

      .line {
        width: 100%;
        height: 1px;
        background-color: rgb(176, 176, 176);
      }
    }

    .header-title-cn {
      text-align: left;
      font: 2.1cqw $font-cn-bold;
      line-height: 2.5cqw;
      color: black;
    }
  }

  .item-list {
    margin-top: 13px;
    width: 100%;
    display: grid;
    grid-template-columns: repeat(5, 1fr);
    gap: 3.4cqw 2.5cqw;

    .item {
      .item-img {
        aspect-ratio: 1;
        overflow: hidden;
        transition: 0.2s;

        &:hover {
          cursor: pointer;
          box-shadow: 0 0 10px 1px rgba(0, 0, 0, 0.1);
        }

        img {
          width: 100%;
          height: 100%;
          object-fit: cover;
          border: 1px solid rgba(0, 0, 0, 0.04);
          vertical-align: bottom;
        }
      }

      .item-img-square {
        border-radius: 0;

        // hover 时封面放大 15%，容器 overflow:hidden 把溢出裁掉，所以框不动只有画面涨。用 transform 不动 width/height：后者每帧触发布局，而且缩放原点在左上角还得反向偏移；transform 走合成层，缩放中心默认就是中心点。基态显式写 scale(1) 而不是留空：留空的话层叠上下文会随 hover 生灭，进出各闪一次重绘；写死之后进出是同一条过渡的两个方向，半路移开鼠标也能从当前大小顺势缩回去，过渡可被打断
        img {
          transform: scale(1);
          transition: transform 0.2s cubic-bezier(0.3, 0, 0.12, 1);
        }

        &:hover img { transform: scale(1.15); }
      }

      .item-img-circle {
        border-radius: 50%;

        img, .placeholder-cover { border-radius: 50%; }
      }

      .item-name,
      .item-sub {
        margin-top: 5px;
        text-align: left;
        font: 1.5cqw $font-cn-bold;
        color: black;
        overflow: hidden;
        display: -webkit-box;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 2;
        word-break: break-all;
        transition: 0.2s;
      }

      .item-name-center {
        margin-top: 15px;
        text-align: center;
      }

      .item-sub {
        font: 1.2cqw $font-cn-bold;
        font-weight: normal;
        color: rgb(109, 109, 109);
      }
    }
  }
}
</style>
