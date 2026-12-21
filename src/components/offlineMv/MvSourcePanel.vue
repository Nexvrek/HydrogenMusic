<script setup lang="ts">
// MV 素材来源面板。壳用 CenterPanel（受控挂载，Teleport 与 Transition 都在壳内），本组件只负责"产出一个来源值"，拿到之后怎么导入归调用方，面板不碰任何 store。
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import CenterPanel from '@/components/shared/CenterPanel.vue'
import {
  SOURCE_PROTOCOLS,
  protocolOption,
  pickSource,
  type SourceProtocol,
} from '@/services/sourcePicker'
import {
  probeVideoSources,
  sniffPageForVideo,
  listDownloadCredentials,
  setDownloadCredential,
  deleteDownloadCredential,
  clearSnifferProfile,
  type VideoCandidate,
  type DownloadHeader,
  type DownloadCredentialSummary,
} from '@/services/tauriCommands'
import { errorFileLog } from '@/utils/debug'

const props = defineProps<{
  open: boolean
  /** 当前曲目名，显示在 header 副行，让用户确认要绑给谁 */
  trackTitle: string
  /** 调用方给的失败原因（取来源失败等）。面板自己的校验错误走内部 error */
  externalError?: string
}>()

const emit = defineEmits<{
  close: []
  /** 用户给了一个本地文件路径 */
  useLocalFile: [path: string]
  /** 用户从嗅探结果里挑了一条 */
  useCandidate: [candidate: VideoCandidate]
  /** 用户动了输入或换了协议，调用方该把上一次的失败原因清掉 */
  clearError: []
}>()

const protocol = ref<SourceProtocol>('https')
const value = ref('')
const error = ref('')
const menuOpen = ref(false)
const triggerRef = ref<HTMLElement | null>(null)
// 菜单是 fixed，要自己定位，这里存 trigger 的屏幕坐标
const menuPos = ref({ left: 0, top: 0, width: 0 })
const probing = ref(false)
// 解析分两道，正在走哪一道要让用户看见，8 秒的等待不能是一片空白
const probeStage = ref('')
const candidates = ref<VideoCandidate[]>([])
// 连点「获取」时旧结果不能覆盖新的
let probeGen = 0

const current = computed(() => protocolOption(protocol.value))
const displayError = computed(() => error.value || props.externalError || '')

function clearError() {
  error.value = ''
  emit('clearError')
}

// 换了协议或改了输入，上一次扫出来的东西就不作数了
function resetResult() {
  probeGen++
  probing.value = false
  candidates.value = []
  clearError()
}

function toggleMenu() {
  if (menuOpen.value) {
    menuOpen.value = false
    return
  }
  const rect = triggerRef.value?.getBoundingClientRect()
  if (rect === undefined) return
  menuPos.value = { left: rect.left, top: rect.bottom, width: rect.width }
  menuOpen.value = true
}

async function selectProtocol(next: SourceProtocol) {
  menuOpen.value = false
  if (next === protocol.value) return
  protocol.value = next
  value.value = ''
  resetResult()
  // 有配套对话框的协议切过去就直接弹一次，省掉再点一下。关掉对话框就是自己手输，不算失败
  if (protocolOption(next).pickable) await browse()
}

async function browse() {
  resetResult()
  try {
    const picked = await pickSource(protocol.value)
    if (picked !== null) value.value = picked
  } catch (e) {
    error.value = `打开选择器失败：${String(e)}`
  }
}

async function submit() {
  const trimmed = value.value.trim()
  if (trimmed === '') {
    error.value = '请先填入来源地址'
    return
  }
  // 本地文件不用抓取，直接交给调用方导入
  if (protocol.value === 'file') {
    clearError()
    emit('useLocalFile', trimmed)
    return
  }

  resetResult()
  const gen = ++probeGen
  probing.value = true
  probeStage.value = '正在抓取页面'
  try {
    // 第一道：静态抓页面找地址。地址就写在 HTML 里的站到这儿就结束了
    try {
      const found = await probeVideoSources(trimmed)
      if (gen !== probeGen) return // 期间又点了一次或改了协议，这次结果作废
      if (found.length > 0) {
        candidates.value = found
        return
      }
    } catch (staticError) {
      if (gen !== probeGen) return
      // 静态这道失败不算数，还有下一道；真不行的话用它的原因报错
      probeStage.value = String(staticError)
    }

    // 第二道：让页面自己在隐藏窗口里跑一遍，听它发出的请求。地址由 JS 现算的站只能这样拿到，代价是要等页面加载
    if (gen !== probeGen) return
    probeStage.value = '页面里没直接写地址，正在让它自己加载'
    const result = await sniffPageForVideo(trimmed)
    if (gen !== probeGen) return
    candidates.value = result.candidates
    // 没找到候选时实际请求了哪些地址，Rust 那边记进了日志，界面只说结果
    if (result.candidates.length === 0) {
      error.value =
        result.totalRequests === 0
          ? '页面没发出任何请求，可能没加载成功'
          : `监听到 ${result.totalRequests} 个请求，但里面没有可直接下载的视频地址`
    }
  } catch (e) {
    if (gen !== probeGen) return
    error.value = String(e)
  } finally {
    if (gen === probeGen) {
      probing.value = false
      probeStage.value = ''
    }
  }
}

/** 同一个视频常有好几档，列表显示大小用来区分；分片清单的体积按码率乘时长估算，与实际可能有偏差，显示时带"约" */
function formatSize(candidate: VideoCandidate): string {
  const bytes = candidate.size
  if (bytes === null || bytes <= 0) return ''
  const mb = bytes / 1024 / 1024
  const text = mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(1)} MB`
  return candidate.sizeEstimated ? `约 ${text}` : text
}

/** 帧率紧跟在分辨率后面：挑清晰度时这两个是一起看的 */
function formatResolution(candidate: VideoCandidate): string {
  if (candidate.width === null || candidate.height === null) return ''
  if (candidate.width <= 0 || candidate.height <= 0) return ''
  const size = `${candidate.width}×${candidate.height}`
  if (candidate.fps === null || candidate.fps <= 0) return size
  // 29.97 这种小数帧率取整显示，差别对挑素材没意义
  return `${size} ${Math.round(candidate.fps)}fps`
}

/** 分片流的头里没有总时长，拿不到就整个不显示，避免显示错误数值 */
function formatDuration(seconds: number | null): string {
  if (seconds === null || seconds <= 0) return ''
  const total = Math.round(seconds)
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

function pickCandidate(candidate: VideoCandidate) {
  emit('useCandidate', candidate)
}

// 高级选项：按域名配置凭证。配置是全局的（服务于所有外链下载），只是入口先放在这个面板里；将来别处也要下外链时，这块应当整体搬去设置页，届时 command 不用动

const advancedOpen = ref(false)
const credentials = ref<DownloadCredentialSummary[]>([])
const draftDomain = ref('')
const draftHeaders = ref<DownloadHeader[]>([])
const credError = ref('')
const credBusy = ref(false)
// 保存成功后的说明。登录态会留在本地，这件事得说一声，但不替用户清
const credNotice = ref('')

/** 草稿域名已经配过时，保存是替换而不是新增，按钮文案要如实说 */
const draftReplaces = computed(() => {
  const domain = draftDomain.value.trim().toLowerCase()
  return domain !== '' && credentials.value.some(c => c.domain === domain)
})

async function refreshCredentials() {
  try {
    credentials.value = await listDownloadCredentials()
  } catch (e) {
    credError.value = `读取凭证配置失败：${String(e)}`
    void errorFileLog('download-cred', 'list-failed', { error: String(e) })
  }
}

function addHeader(name: string, valuePrefix = '') {
  draftHeaders.value.push({ name, value: valuePrefix })
}

function resetDraft() {
  draftDomain.value = ''
  draftHeaders.value = []
  credError.value = ''
}

async function saveCredential() {
  const domain = draftDomain.value.trim()
  if (domain === '') {
    credError.value = '请先填域名'
    return
  }
  if (draftHeaders.value.length === 0) {
    credError.value = '至少加一条请求头'
    return
  }
  credBusy.value = true
  credNotice.value = ''
  try {
    await setDownloadCredential(domain, draftHeaders.value)
    resetDraft()
    await refreshCredentials()
    credNotice.value = '已保存。解析网页时会用它登录，留下的浏览数据不会自动清除，需要时用下面的按钮清'
  } catch (e) {
    // 校验失败的文案由 Rust 给（头名非法、含控制字符等），原样展示
    credError.value = String(e)
    void errorFileLog('download-cred', 'set-failed', { domain, error: String(e) })
  } finally {
    credBusy.value = false
  }
}

async function clearProfile() {
  credBusy.value = true
  credNotice.value = ''
  try {
    await clearSnifferProfile()
    credNotice.value = '解析器的浏览数据已清除'
  } catch (e) {
    credError.value = `清除失败：${String(e)}`
    void errorFileLog('download-cred', 'clear-profile-failed', { error: String(e) })
  } finally {
    credBusy.value = false
  }
}

async function removeCredential(domain: string) {
  credBusy.value = true
  credNotice.value = ''
  try {
    await deleteDownloadCredential(domain)
    await refreshCredentials()
  } catch (e) {
    credError.value = `删除失败：${String(e)}`
    void errorFileLog('download-cred', 'delete-failed', { domain, error: String(e) })
  } finally {
    credBusy.value = false
  }
}

// 面板关掉时把下拉一并收起，下次打开不会残留展开态
watch(() => props.open, isOpen => {
  if (isOpen) return
  menuOpen.value = false
  // 草稿里可能有明文凭证，面板关了就不留在内存里
  resetDraft()
})

// 展开才去读，省掉每次开面板都发一次 IPC
watch(advancedOpen, isOpen => {
  if (isOpen) void refreshCredentials()
})

// 捕获阶段监听：点到下拉之外任意处即收起。用 closest 判定而不是比较目标元素，不然点在选项的文字节点上会被当成外部
function onPointerDown(e: PointerEvent) {
  if (!menuOpen.value) return
  if (!(e.target as Element | null)?.closest('.protocol-select')) menuOpen.value = false
}

// 菜单是 fixed，坐标是打开那一刻的快照，窗口一动就过时了，直接收起不去追
function closeMenuOnViewportChange() {
  menuOpen.value = false
}

onMounted(() => {
  document.addEventListener('pointerdown', onPointerDown, true)
  window.addEventListener('resize', closeMenuOnViewportChange)
  window.addEventListener('scroll', closeMenuOnViewportChange, true)
})
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onPointerDown, true)
  window.removeEventListener('resize', closeMenuOnViewportChange)
  window.removeEventListener('scroll', closeMenuOnViewportChange, true)
})
</script>

<template>
  <CenterPanel
    :open="open"
    code="MV 01"
    subtitle="EXTERNAL VIDEO SOURCE"
    title="视频来源"
    :tagline="trackTitle"
    @close="emit('close')"
  >
    <div class="panel-section">
      <div class="section-head">
        <span class="section-label">来源</span>
      </div>

      <div class="source-row">
        <div class="protocol-select" ref="triggerRef">
          <button class="select-trigger" @click="toggleMenu">
            <span class="select-value">{{ current.label }}</span>
            <svg class="select-arrow" :class="{ open: menuOpen }" viewBox="6 7 12 10" xmlns="http://www.w3.org/2000/svg">
              <path d="M7 10l5 5 5-5z" fill="currentColor" />
            </svg>
          </button>
          <!-- fixed 而不是 absolute：fixed 的 containing block 跳过了纸面那个 overflow 容器，所以不会被裁；同时它还留在面板内部，天然画在遮罩之上，不用参与 body 层排序 -->
          <div
            class="select-menu"
            :class="{ 'menu-open': menuOpen }"
            :style="{ left: `${menuPos.left}px`, top: `${menuPos.top}px`, minWidth: `${menuPos.width}px` }"
          >
            <button
              v-for="option in SOURCE_PROTOCOLS"
              :key="option.value"
              class="select-option"
              :class="{ selected: option.value === protocol }"
              @click="selectProtocol(option.value)"
            >{{ option.label }}</button>
          </div>
        </div>

        <input
          v-model="value"
          class="url-input"
          type="text"
          :placeholder="current.placeholder"
          @input="resetResult"
          @keyup.enter="submit"
        />
        <button class="mini-btn" v-if="current.pickable" @click="browse">浏览</button>
        <button class="mini-btn" :disabled="probing" @click="submit">
          {{ probing ? '解析中' : current.pickable ? '导入' : '获取' }}
        </button>
      </div>

      <p class="section-hint" v-if="probing && probeStage">{{ probeStage }}…</p>
      <p class="section-hint" v-else>{{ current.hint }}</p>
      <p class="panel-error" v-if="displayError" role="alert">{{ displayError }}</p>

      <!-- 扫到几个就列几个，由用户挑。同一个视频常有多种清晰度变体，程序替他猜不如让他看 -->
      <div class="candidate-list" v-if="candidates.length > 0">
        <p class="candidate-head">找到 {{ candidates.length }} 个视频地址</p>
        <button
          v-for="candidate in candidates"
          :key="candidate.url"
          class="candidate-row"
          @click="pickCandidate(candidate)"
        >
          <span class="candidate-label">{{ candidate.label }}</span>
          <span class="candidate-meta" v-if="formatResolution(candidate)">{{ formatResolution(candidate) }}</span>
          <span class="candidate-meta" v-if="formatDuration(candidate.durationSecs)">{{ formatDuration(candidate.durationSecs) }}</span>
          <span class="candidate-size" v-if="formatSize(candidate)">{{ formatSize(candidate) }}</span>
        </button>
      </div>
    </div>

    <div class="panel-section advanced">
      <button class="advanced-toggle" @click="advancedOpen = !advancedOpen">
        <svg class="select-arrow" :class="{ open: advancedOpen }" viewBox="6 7 12 10" xmlns="http://www.w3.org/2000/svg">
          <path d="M7 10l5 5 5-5z" fill="currentColor" />
        </svg>
        <span>高级选项：按域名配置凭证</span>
      </button>

      <!-- 揭示窗口：外层 grid 行高 0fr→1fr 负责开合，中层裁剪，内层反向起步再归位，合起来就是"从折叠按钮后面滑下来"。常驻不卸载，所以展开一半再点收起能从当前状态退回去 -->
      <div class="advanced-body" :class="{ open: advancedOpen }">
        <div class="advanced-clip">
          <div class="advanced-content">
        <p class="section-hint">
          需要登录才能取到的资源，在这里给对应域名配请求头。对该域及其子域一并生效；
          <strong>值保存后不再显示</strong>，要改就整个域重新配一次。
        </p>

        <div class="cred-list" v-if="credentials.length > 0">
          <div class="cred-row" v-for="item in credentials" :key="item.domain">
            <span class="cred-domain">{{ item.domain }}</span>
            <span class="cred-headers">{{ item.headerNames.join('、') }}</span>
            <button class="mini-btn danger" :disabled="credBusy" @click="removeCredential(item.domain)">删除</button>
          </div>
        </div>
        <p class="section-empty" v-else>还没有配置任何域名</p>

        <div class="cred-form">
          <input
            v-model="draftDomain"
            class="url-input"
            type="text"
            placeholder="域名，如 example.com"
            @input="credError = ''"
          />
          <div class="header-row" v-for="(header, index) in draftHeaders" :key="index">
            <input v-model="header.name" class="url-input header-name" type="text" placeholder="请求头名" />
            <input v-model="header.value" class="url-input" type="text" placeholder="值" />
            <button class="mini-btn" @click="draftHeaders.splice(index, 1)">×</button>
          </div>

          <div class="form-actions">
            <!-- 快捷键只是帮忙少打字，落下来的仍是普通请求头，没有第二套数据结构 -->
            <button class="mini-btn" @click="addHeader('Cookie')">＋ Cookie</button>
            <button class="mini-btn" @click="addHeader('Authorization', 'Bearer ')">＋ Bearer</button>
            <button class="mini-btn" @click="addHeader('')">＋ 自定义头</button>
            <button class="mini-btn save-btn" :disabled="credBusy" @click="saveCredential">
              {{ draftReplaces ? '替换' : '保存' }}
            </button>
          </div>
          <p class="panel-error" v-if="credError" role="alert">{{ credError }}</p>
        </div>
        <p class="section-hint" v-if="credNotice">{{ credNotice }}</p>
        <div class="profile-row">
          <span class="profile-text">解析网页时留下的浏览数据（登录态等）不会自动清除，设置页“清空缓存”也会一并清掉；需要时点右侧按钮</span>
          <button class="mini-btn" :disabled="credBusy" @click="clearProfile">清除浏览数据</button>
        </div>
          </div>
        </div>
      </div>
    </div>
  </CenterPanel>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

// 壳（遮罩/header/纸面）由 CenterPanel 提供，这里只写正文分区
.panel-section {
  padding: 16px 0 12px;
}

.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 4px;

  .section-label {
    font: 13px $font-cn-bold;
  }
}

.source-row {
  display: flex;
  gap: 6px;
  margin-top: 6px;
}

.url-input {
  flex: 1;
  min-width: 0;
  font: 12px $font-cn-bold;
  padding: 3px 8px;
  border: 1px solid rgba(0, 0, 0, 0.25);
  background: transparent;
  user-select: text;

  &:focus { border-color: black; }
}

.mini-btn {
  font: 11px $font-cn-bold;
  padding: 3px 10px;
  background: transparent;
  border: 1px solid rgba(0, 0, 0, 0.25);
  color: black;
  flex-shrink: 0;
  cursor: pointer;
  transition: all 0.3s cubic-bezier(0.3, 0, 0.12, 1);

  &:hover { background: black; border-color: black; color: white; }
  &.danger {
    color: #c42b1c;
    border-color: rgba(196, 43, 28, 0.55);

    &:hover { background: #c42b1c; border-color: #c42b1c; color: white; }
  }
  &:disabled { opacity: 0.4; pointer-events: none; }
}

.protocol-select {
  position: relative;
  flex-shrink: 0;

  .select-trigger {
    display: flex;
    align-items: center;
    gap: 4px;
    height: 100%;
    padding: 3px 8px;
    border: 1px solid rgba(0, 0, 0, 0.25);
    background: transparent;
    cursor: pointer;

    .select-value {
      font: 12px $font-cn-bold;
      opacity: 0.6;
    }

    .select-arrow {
      width: 10px;
      height: 10px;
      opacity: 0.4;
      transition: transform 0.3s;

      &.open { transform: rotate(180deg); }
    }
  }

  // 黑底 + clip-path 展开与设置页统一下拉语言一致。层级走 A 域裸小数值：它只跟面板内部的元素比，压根不参与 body 层那套排序
  .select-menu {
    position: fixed;
    background: black;
    z-index: 2;
    padding: 0;
    clip-path: inset(0 0 100% 0);
    transition: clip-path 0.5s cubic-bezier(0.16, 1, 0.3, 1);

    &.menu-open { clip-path: inset(0 0 0 0); }

    .select-option {
      display: block;
      width: 100%;
      text-align: left;
      white-space: nowrap;
      font: 12px $font-cn-bold;
      padding: 8px 16px;
      color: rgba(255, 255, 255, 0.4);
      transition: all 0.2s;

      &:hover {
        background: white;
        color: rgba(0, 0, 0, 0.4);
      }

      &.selected {
        color: white;

        &:hover {
          background: white;
          color: black;
        }
      }
    }
  }
}

.section-hint {
  margin: 8px 0 0;
  font: 11px $font-cn-bold;
  opacity: 0.35;
}

.candidate-list {
  margin-top: 10px;
  border-top: 1px solid rgba(0, 0, 0, 0.12);
  padding-top: 8px;

  .candidate-head {
    margin: 0 0 6px;
    font: 11px $font-cn-bold;
    opacity: 0.45;
  }
}

.candidate-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 8px;
  text-align: left;
  background: transparent;
  border: 1px solid rgba(0, 0, 0, 0.14);
  cursor: pointer;
  transition: all 0.2s cubic-bezier(0.3, 0, 0.12, 1);

  & + .candidate-row { margin-top: 4px; }

  .candidate-label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    font: 12px $font-cn-bold;
  }

  .candidate-size {
    flex-shrink: 0;
    font: 11px $font-en-title;
    opacity: 0.75;
  }

  .candidate-meta {
    flex-shrink: 0;
    font: 11px $font-en-title;
    opacity: 0.55;
  }

  &:hover {
    background: black;
    border-color: black;
    color: white;

    .candidate-meta { opacity: 0.75; }

    .candidate-size { opacity: 1; }
  }
}

.advanced {
  border-top: 1px solid rgba(0, 0, 0, 0.12);
  margin-top: 4px;
}

.advanced-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0;
  background: transparent;
  font: 12px $font-cn-bold;
  cursor: pointer;
  opacity: 0.7;
  transition: opacity 0.2s;

  &:hover { opacity: 1; }

  .select-arrow {
    width: 10px;
    height: 10px;
    transition: transform 0.3s;

    &.open { transform: rotate(180deg); }
  }
}

// 揭示窗口三层：grid 行高管开合，clip 的那道边就是"藏回后方"的位置，content 负责前后位移。收起走的是同一条 transition 的反向，内容滑回上方再被裁掉，不是原地消失；用 transition 不用 animation，展开到一半再点收起要能从当前状态退回去
.advanced-body {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows 0.42s cubic-bezier(0.16, 1, 0.3, 1);

  &.open {
    grid-template-rows: 1fr;

    .advanced-content {
      transform: translateY(0);
      opacity: 1;
    }
  }

  // 收起时内容还在 DOM 里，需关闭指针事件
  &:not(.open) .advanced-clip { pointer-events: none; }
}

.advanced-clip {
  // 没有这句 0fr 压不下去，grid 项默认最小尺寸是 auto
  min-height: 0;
  overflow: hidden;
}

.advanced-content {
  transform: translateY(-16px);
  opacity: 0;
  transition:
    transform 0.42s cubic-bezier(0.16, 1, 0.3, 1),
    opacity 0.26s linear;
}

.cred-list {
  margin-top: 8px;
}

.cred-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 8px;
  border: 1px solid rgba(0, 0, 0, 0.14);

  & + .cred-row { margin-top: 4px; }

  .cred-domain {
    flex-shrink: 0;
    font: 12px $font-cn-bold;
  }

  .cred-headers {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    font: 11px $font-cn-bold;
    opacity: 0.4;
  }
}

.profile-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px solid rgba(0, 0, 0, 0.12);

  .profile-text {
    flex: 1;
    min-width: 0;
    font: 11px $font-cn-bold;
    opacity: 0.35;
  }
}

.cred-form {
  margin-top: 8px;

  .header-row {
    display: flex;
    gap: 6px;
    margin-top: 4px;

    .header-name { flex: 0 0 36%; }
  }

  .form-actions {
    display: flex;
    gap: 6px;
    margin-top: 6px;

    .save-btn { margin-left: auto; }
  }
}

.panel-error {
  margin: 8px 0 0;
  padding-left: 8px;
  border-left: 3px solid #c42b1c;
  font: 11px $font-cn-bold;
  color: #c42b1c;
}
</style>
