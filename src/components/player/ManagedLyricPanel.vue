<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { open } from '@tauri-apps/plugin-dialog'
import {
  deleteManagedLyricForTrack,
  getManagedLyricStatus,
  importManagedLyricForTrack,
} from '@/services/lyricService'
import type { LyricKind, ManagedLyricBundle, ManagedLyricTrack } from '@/types/lyrics'
import type { Track } from '@/types/track'

const props = defineProps<{
  track: Track
  initialBundle: ManagedLyricBundle | null
}>()

const bundle = ref<ManagedLyricBundle | null>(props.initialBundle)
const busyKind = ref<LyricKind | null>(null)
const errorMessage = ref('')
const failedKind = ref<LyricKind | null>(null)
let errorTimer: ReturnType<typeof setTimeout> | null = null
let alive = true

watch(() => props.initialBundle, value => {
  if (value) bundle.value = value
})

const definitions: Array<{
  kind: LyricKind
  label: string
  code: string
  suffix: string
  pickerTitle: string
  filterName: string
}> = [
  {
    kind: 'original',
    label: '原文歌词',
    code: 'ORIGINAL',
    suffix: '.lrc',
    pickerTitle: '选择原文歌词文件（.lrc）',
    filterName: '原文歌词 (*.lrc)',
  },
  {
    kind: 'translation',
    label: '中译歌词',
    code: 'TRANSLATION',
    suffix: '.tlyric.lrc',
    pickerTitle: '选择中译歌词文件（.tlyric.lrc）',
    filterName: '中译歌词 (*.tlyric.lrc)',
  },
  {
    kind: 'romanization',
    label: '罗马音歌词',
    code: 'ROMANIZATION',
    suffix: '.romalrc.lrc',
    pickerTitle: '选择罗马音歌词文件（.romalrc.lrc）',
    filterName: '罗马音歌词 (*.romalrc.lrc)',
  },
]

function lyricTrack(kind: LyricKind): ManagedLyricTrack | null {
  return bundle.value?.[kind] ?? null
}

function isDependencyBlocked(kind: LyricKind): boolean {
  return kind !== 'original' && !bundle.value?.original.exists
}

function setError(kind: LyricKind, error: unknown) {
  errorMessage.value = error instanceof Error ? error.message : String(error)
  failedKind.value = kind
  if (errorTimer) clearTimeout(errorTimer)
  errorTimer = setTimeout(() => { failedKind.value = null }, 600)
}

async function refreshBundle() {
  if (bundle.value) return
  try {
    bundle.value = await getManagedLyricStatus(props.track)
  } catch (error) {
    if (!alive) return
    setError('original', error)
  }
}

async function chooseLyric(kind: LyricKind) {
  if (busyKind.value || isDependencyBlocked(kind)) return
  const definition = definitions.find(item => item.kind === kind)!
  const selected = await open({
    multiple: false,
    title: definition.pickerTitle,
    // Tauri 的扩展名过滤只识别最终扩展名；完整命名约束由标题说明，Rust 负责真实校验。
    filters: [{ name: definition.filterName, extensions: ['lrc'] }],
  })
  if (!selected || !alive) return

  busyKind.value = kind
  errorMessage.value = ''
  try {
    const next = await importManagedLyricForTrack(props.track, kind, selected as string)
    if (!alive) return
    bundle.value = next
    emitChanged(next)
  } catch (error) {
    if (!alive) return
    setError(kind, error)
    // 新原文可能已落盘、仅后续失配轨清理失败；重新读取磁盘真相，避免 UI 保留旧状态。
    if (kind === 'original') {
      try {
        const actual = await getManagedLyricStatus(props.track)
        if (!alive) return
        bundle.value = actual
        emitChanged(actual)
      } catch { /* 保留原始导入错误 */ }
    }
  } finally {
    busyKind.value = null
  }
}

async function deleteLyric(kind: LyricKind) {
  if (busyKind.value || !lyricTrack(kind)?.exists) return
  busyKind.value = kind
  errorMessage.value = ''
  try {
    const next = await deleteManagedLyricForTrack(props.track, kind)
    if (!alive) return
    bundle.value = next
    emitChanged(next)
  } catch (error) {
    if (!alive) return
    setError(kind, error)
  } finally {
    busyKind.value = null
  }
}

const emit = defineEmits<{
  close: []
  changed: [bundle: ManagedLyricBundle]
}>()
const emitChanged = (next: ManagedLyricBundle) => emit('changed', next)

const statusText = computed(() => {
  if (!bundle.value) return '正在读取本地歌词状态'
  const count = definitions.filter(item => lyricTrack(item.kind)?.exists).length
  return count > 0 ? `已上传 ${count}/3` : '未上传'
})

onMounted(() => void refreshBundle())
onBeforeUnmount(() => {
  alive = false
  if (errorTimer) clearTimeout(errorTimer)
})
</script>

<template>
  <!-- 根必须是真实元素，不能在这里包 Teleport：调用方用 Transition 承载进出场，而 Teleport 的 vnode.el 是个注释占位符，过渡类会加到它身上失效。盖住整个界面所需的 Teleport 由调用方提供（Teleport > Transition > 本组件） -->
  <div class="panel-mask" @pointerdown.self="emit('close')">
    <section class="managed-lyric-panel" aria-label="本地歌词管理">
      <header class="panel-header">
        <div class="header-index">LRC<br>03</div>
        <div class="header-copy">
          <span>LOCAL LYRIC MANAGEMENT</span>
          <h2>本地歌词管理</h2>
          <p>{{ track.title }} / {{ track.artist }}</p>
        </div>
        <button class="panel-close" aria-label="关闭本地歌词管理" @click="emit('close')">×</button>
      </header>

      <div class="panel-body-reveal">
        <div class="panel-body-surface">
          <div class="panel-status">
            <span>MANAGED LYRIC BUNDLE</span>
            <strong>{{ statusText }}</strong>
          </div>

          <div class="lyric-option-grid">
            <div
              v-for="definition in definitions"
              :key="definition.kind"
              class="option-stack"
              :class="{
                exists: lyricTrack(definition.kind)?.exists,
                blocked: isDependencyBlocked(definition.kind),
                busy: busyKind === definition.kind,
                shake: failedKind === definition.kind,
              }"
            >
              <button
                class="option-main"
                :disabled="!bundle || isDependencyBlocked(definition.kind) || busyKind !== null"
                @click="chooseLyric(definition.kind)"
              >
                <span class="option-code">{{ definition.code }}</span>
                <strong>{{ definition.label }}</strong>
                <span class="option-state" v-if="isDependencyBlocked(definition.kind)">
                  请先上传原文歌词
                </span>
                <span class="option-state" v-else-if="busyKind === definition.kind">
                  正在处理
                </span>
                <span class="option-state" v-else-if="lyricTrack(definition.kind)?.exists">
                  已上传，点击选择文件替换
                </span>
                <span class="option-state" v-else>
                  未上传，点击选择 {{ definition.suffix }}
                </span>
                <span class="option-corner">+</span>
              </button>
              <button
                class="option-delete"
                :disabled="busyKind !== null || !lyricTrack(definition.kind)?.exists"
                @click="deleteLyric(definition.kind)"
              >
                删除歌词
              </button>
            </div>
          </div>

          <div class="panel-error" :class="{ visible: errorMessage }">
            <span>ERROR</span>
            <p>{{ errorMessage || '歌词文件由后端校验；源文件只读取，不会被前端移动。' }}</p>
          </div>

          <footer class="panel-footer">
            <span>支持标准 LRC 时间轴</span>
            <span>上传操作仅复制到 HydrogenMusic 管理目录</span>
          </footer>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.panel-mask {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 32px;
  background: rgba(8, 10, 10, 0.54);
  backdrop-filter: blur(5px);
  z-index: $z-float-panel;
}

.managed-lyric-panel {
  position: relative;
  width: min(780px, 100%);
  max-height: calc(100vh - 64px);
  color: black;
}

.panel-header {
  position: relative;
  min-height: 102px;
  padding: 18px 22px;
  display: grid;
  grid-template-columns: 54px 1fr 36px;
  gap: 16px;
  align-items: center;
  color: white;
  background: rgba(0, 0, 0, 0.94);
  border-bottom: 6px solid #eedb4d;
  box-shadow: 18px 18px 0 rgba(0, 0, 0, 0.32);
  backdrop-filter: blur(12px);
  z-index: 0;
}

.panel-body-reveal {
  position: relative;
  display: grid;
  grid-template-rows: 1fr;
  z-index: 1;
}

.panel-body-surface {
  min-height: 0;
  max-height: calc(100vh - 166px);
  padding: 0 24px 18px;
  overflow: auto;
  background:
    linear-gradient(90deg, transparent 23px, rgba(0, 0, 0, 0.06) 24px, transparent 25px),
    #eceee9;
  border: 1px solid rgba(255, 255, 255, 0.7);
  border-top: 0;
  box-shadow: 18px 18px 0 rgba(0, 0, 0, 0.32);
}

.managed-panel-enter-active.panel-mask {
  animation: panel-mask-open 0.28s linear both;
}

.managed-panel-enter-active .panel-header {
  animation: panel-header-open 0.28s linear both;
}

.managed-panel-enter-active .panel-body-reveal {
  animation: panel-body-open 0.18s 0.28s cubic-bezier(0.16, 1, 0.3, 1) both;
}

.managed-panel-enter-active .panel-body-surface {
  animation: panel-body-show 0s 0.28s both;
}

.managed-panel-leave-active.panel-mask {
  // 退场完成前继续占住整个交互面，防止点击穿透到播放器背景。
  pointer-events: auto;
  animation: panel-mask-close 0.28s 0.18s linear both;
}

// 离场期间挡住点击穿透，排在 header（z-index 0）与正文（z-index 1）之上。2 是组件内部层序（A 域）的裸小数值，伪元素在 .panel-mask 的层叠上下文内只和 mask 里的兄弟比较，与 $z-float-* 不在同一个域
.managed-panel-leave-active.panel-mask::after {
  content: '';
  position: fixed;
  inset: 0;
  z-index: 2;
  cursor: default;
}

.managed-panel-leave-active .panel-body-reveal {
  animation: panel-body-close 0.18s cubic-bezier(0.3, 0, 0.12, 1) both;
}

.managed-panel-leave-active .panel-body-surface {
  animation: panel-body-hide 0s 0.18s both;
}

.managed-panel-leave-active .panel-header {
  animation: panel-header-close 0.28s 0.18s linear both;
}

// 第三次闪烁才启用遮罩模糊；退场逆序时最先撤掉模糊。
@keyframes panel-mask-open {
  0%, 65% { backdrop-filter: none; }
  66%, 100% { backdrop-filter: blur(5px); }
}

@keyframes panel-mask-close {
  0%, 34% { backdrop-filter: blur(5px); }
  35%, 100% { backdrop-filter: none; }
}

@keyframes panel-header-open {
  // 第一次：纯实体。
  0%, 8% { opacity: 0; background: black; box-shadow: none; backdrop-filter: none; }
  9%, 21% { opacity: 1; background: black; box-shadow: none; backdrop-filter: none; }
  22%, 33% { opacity: 0; background: black; box-shadow: none; backdrop-filter: none; }
  // 第二次：实体加阴影。
  34%, 50% { opacity: 1; background: black; box-shadow: 12px 12px 0 rgba(0, 0, 0, 0.28); backdrop-filter: none; }
  51%, 65% { opacity: 0; background: black; box-shadow: 12px 12px 0 rgba(0, 0, 0, 0.28); backdrop-filter: none; }
  // 第三次：实体、阴影和模糊全部稳定显示。
  66%, 100% { opacity: 1; background: rgba(0, 0, 0, 0.94); box-shadow: 18px 18px 0 rgba(0, 0, 0, 0.32); backdrop-filter: blur(12px); }
}

@keyframes panel-header-close {
  // 第三次逆向：先从完整材质闪出。
  0%, 14% { opacity: 1; background: rgba(0, 0, 0, 0.94); box-shadow: 18px 18px 0 rgba(0, 0, 0, 0.32); backdrop-filter: blur(12px); }
  15%, 29% { opacity: 0; background: rgba(0, 0, 0, 0.94); box-shadow: 18px 18px 0 rgba(0, 0, 0, 0.32); backdrop-filter: blur(12px); }
  // 第二次逆向：只保留阴影。
  30%, 46% { opacity: 1; background: black; box-shadow: 12px 12px 0 rgba(0, 0, 0, 0.28); backdrop-filter: none; }
  47%, 61% { opacity: 0; background: black; box-shadow: 12px 12px 0 rgba(0, 0, 0, 0.28); backdrop-filter: none; }
  // 第一次逆向：纯实体后消失。
  62%, 82% { opacity: 1; background: black; box-shadow: none; backdrop-filter: none; }
  83%, 100% { opacity: 0; background: black; box-shadow: none; backdrop-filter: none; }
}

@keyframes panel-body-open {
  from { grid-template-rows: 0fr; }
  to { grid-template-rows: 1fr; }
}

@keyframes panel-body-show {
  from { opacity: 0; pointer-events: none; }
  to { opacity: 1; pointer-events: auto; }
}

@keyframes panel-body-close {
  from { grid-template-rows: 1fr; }
  to { grid-template-rows: 0fr; }
}

@keyframes panel-body-hide {
  from { opacity: 1; }
  to { opacity: 0; }
}

.header-index {
  height: 54px;
  padding: 7px 0 0 9px;
  border-left: 4px solid #eedb4d;
  font: 14px/17px $font-en-title;
  letter-spacing: 1px;
}

.header-copy {
  min-width: 0;

  > span {
    font: 9px $font-en-title;
    letter-spacing: 2px;
    opacity: 0.46;
  }

  h2 {
    margin: 2px 0 0;
    font: 22px $font-cn-heavy;
  }

  p {
    margin: 2px 0 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    font: 10px $font-cn-bold;
    opacity: 0.5;
  }
}

.panel-close {
  width: 36px;
  height: 36px;
  color: white;
  border: 1px solid rgba(255, 255, 255, 0.45);
  font-size: 22px;
  transition: all 0.25s cubic-bezier(0.3, 0, 0.12, 1);

  &:hover {
    color: black;
    background: white;
  }
}

.panel-status {
  min-height: 53px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  border-bottom: 1px solid rgba(0, 0, 0, 0.18);

  span {
    font: 9px $font-en-title;
    letter-spacing: 1.6px;
    opacity: 0.36;
  }

  strong {
    font: 13px $font-cn-bold;
  }
}

.lyric-option-grid {
  padding: 22px 0 18px;
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}

.option-stack {
  position: relative;
  height: 150px;
  overflow: hidden;
  border: 1px solid rgba(0, 0, 0, 0.16);
  background: #c42b1c;

  .option-main {
    position: absolute;
    inset: 0;
    width: 100%;
    padding: 18px;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    text-align: left;
    color: rgba(0, 0, 0, 0.48);
    background: #d9dbd6;
    transition: transform 0.3s cubic-bezier(0.3, 0, 0.12, 1),
                color 0.3s cubic-bezier(0.3, 0, 0.12, 1),
                background 0.3s cubic-bezier(0.3, 0, 0.12, 1);
    z-index: 2;
  }

  &:not(.blocked):not(.exists) .option-main:hover {
    color: white;
    background: black;
  }

  &.exists {
    .option-main {
      color: white;
      background: black;
    }

    &:hover .option-main,
    &:focus-within .option-main {
      transform: translateY(-34px);
    }
  }

  &.blocked .option-main {
    color: rgba(0, 0, 0, 0.24);
    background: #d2d4cf;
  }

  &.busy .option-main {
    opacity: 0.72;
  }

  &.shake {
    border-color: #c42b1c;
    animation: panel-shake 0.5s cubic-bezier(0.36, 0.07, 0.19, 0.97);
  }
}

.option-code {
  font: 9px $font-en-title;
  letter-spacing: 1.5px;
  opacity: 0.5;
}

.option-main strong {
  margin-top: 22px;
  font: 17px $font-cn-heavy;
}

.option-state {
  margin-top: 7px;
  font: 10px/15px $font-cn-bold;
  opacity: 0.62;
}

.option-corner {
  position: absolute;
  top: 8px;
  right: 11px;
  font: 22px $font-en-title;
}

.option-delete {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 34px;
  color: white;
  background: #c42b1c;
  font: 11px $font-cn-bold;
  letter-spacing: 1px;
  z-index: 1;

  &:hover {
    background: #9f2015;
  }
}

.panel-error {
  min-height: 43px;
  padding: 8px 12px;
  display: grid;
  grid-template-columns: 48px 1fr;
  align-items: center;
  color: rgba(0, 0, 0, 0.42);
  border: 1px solid rgba(0, 0, 0, 0.12);

  span {
    font: 9px $font-en-title;
    letter-spacing: 1px;
  }

  p {
    margin: 0;
    font: 10px $font-cn-bold;
  }

  &.visible {
    color: #c42b1c;
    border-color: rgba(196, 43, 28, 0.65);
    background: rgba(196, 43, 28, 0.06);
  }
}

.panel-footer {
  padding-top: 12px;
  display: flex;
  justify-content: space-between;
  gap: 16px;
  font: 9px $font-cn-bold;
  opacity: 0.35;
}

@keyframes panel-shake {
  0%, 100% { transform: translateX(0); }
  10%, 50%, 90% { transform: translateX(-4px); }
  30%, 70% { transform: translateX(4px); }
}

@media (max-width: 760px), (max-height: 620px) {
  .panel-mask {
    padding: 16px;
  }

  .managed-lyric-panel {
    max-height: calc(100vh - 32px);
  }

  .panel-body-surface {
    max-height: calc(100vh - 134px);
    padding-right: 16px;
    padding-left: 16px;
  }

  .lyric-option-grid {
    grid-template-columns: 1fr;
  }

  .option-stack {
    height: 112px;
  }

  .option-main strong {
    margin-top: 10px;
  }

  .panel-footer {
    flex-direction: column;
    gap: 3px;
  }
}

@media (hover: none) {
  .option-stack.exists .option-main {
    transform: translateY(-34px);
  }
}
</style>
