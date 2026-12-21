<script setup lang="ts">
// 安装管理器的根组件：拿 bootstrap、收阶段事件、按状态机切页；先 listen 再 bootstrap，更新模式 Rust 早就在跑，事件与快照都要接住，阶段状态按 state 幂等套用，不按事件做 transition
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import type { UnlistenFn } from '@/services/tauriEvents'
import { doneActions, failureActions, transition, type Page } from './flow'
import { api, onExitBlocked, onFinished, onStage, type Bootstrap, type Finished, type SetupMode, type StageView } from './protocol'
import SetupShell from './parts/SetupShell.vue'
import NumberedButton from './parts/NumberedButton.vue'
import InstallWelcome from './pages/InstallWelcome.vue'
import UninstallSelect from './pages/UninstallSelect.vue'
import RunningPage from './pages/RunningPage.vue'
import ProgressPage from './pages/ProgressPage.vue'
import DonePage from './pages/DonePage.vue'
import FailurePage from './pages/FailurePage.vue'

const boot = ref<Bootstrap | null>(null)
const page = ref<Page>('loading')
const stages = ref<StageView[]>([])
const finished = ref<Finished | null>(null)
const runningExe = ref<string | null>(null)
const status = ref('')
const form = reactive({
  dir: '',
  desktopShortcut: true,
  selected: new Set<string>(),
})

const mode = computed<SetupMode>(() => boot.value?.mode ?? 'install')
const busy = computed(() => page.value === 'progress')

const LEVEL: Record<SetupMode, string> = { install: 'SETUP', update: 'UPDATE', uninstall: 'UNINSTALL' }

const title = computed(() => {
  const b = boot.value
  if (!b) return 'HydrogenMusic'
  switch (page.value) {
    case 'welcome':
      return '安装 HydrogenMusic'
    case 'select':
      return '卸载 HydrogenMusic'
    case 'running':
      return 'HydrogenMusic 正在运行'
    case 'progress':
      if (b.mode === 'update') {
        const from = b.installed?.version ? `v${b.installed.version}` : '当前版本'
        return `正在更新 ${from} → v${b.version}`
      }
      return b.mode === 'uninstall' ? '正在卸载' : '正在安装'
    case 'done':
      return b.mode === 'uninstall' ? '已卸载' : b.mode === 'update' ? '更新完成' : '安装完成'
    case 'failure':
      return b.mode === 'uninstall' ? '卸载失败' : b.mode === 'update' ? '更新失败' : '安装失败'
    case 'noRecord':
      return '没有找到安装记录'
    default:
      return 'HydrogenMusic'
  }
})

const eyebrow = computed(() => {
  switch (page.value) {
    case 'progress':
      return 'OPERATION IN PROGRESS'
    case 'done':
      return 'OPERATION COMPLETE'
    case 'failure':
      return 'OPERATION FAILED'
    case 'running':
      return 'USER ACTION REQUIRED'
    default:
      return 'HYDROGENMUSIC INSTALL MANAGER'
  }
})

const statusText = computed(() => {
  if (status.value) return status.value
  switch (page.value) {
    case 'progress':
      return '进行中，请不要关闭窗口'
    case 'done':
      return 'READY'
    case 'failure':
      return '详情见日志'
    default:
      return 'AWAITING USER DECISION'
  }
})

const keptCategories = computed(() => {
  const b = boot.value
  if (!b || b.mode !== 'uninstall') return []
  return b.dataCategories.filter((c) => !form.selected.has(c.id)).map((c) => c.label)
})

function applyStage(view: StageView) {
  const index = stages.value.findIndex((s) => s.id === view.id)
  if (index === -1) stages.value.push(view)
  else stages.value.splice(index, 1, view)
}

function dispatch(event: Parameters<typeof transition>[1]) {
  page.value = transition(page.value, event, mode.value)
}

async function guard<T>(action: () => Promise<T>): Promise<T | undefined> {
  status.value = ''
  try {
    return await action()
  } catch (error) {
    status.value = String(error)
    return undefined
  }
}

let unlistenStage: UnlistenFn | null = null
let unlistenFinished: UnlistenFn | null = null
let unlistenExitBlocked: UnlistenFn | null = null

onMounted(async () => {
  unlistenStage = await onStage(applyStage)
  unlistenFinished = await onFinished((result) => {
    finished.value = result
    dispatch({ type: 'finished', ok: result.ok })
  })
  unlistenExitBlocked = await onExitBlocked((reason) => {
    status.value = reason
  })
  const b = await api.bootstrap()
  boot.value = b
  stages.value = b.progress.stages
  finished.value = b.progress.finished
  form.dir = b.defaultDir
  form.selected = new Set(b.dataCategories.map((c) => c.id))
  dispatch({ type: 'bootstrap', mode: b.mode, installed: b.installed !== null, finished: b.progress.finished, busy: b.busy })
})

onBeforeUnmount(() => {
  unlistenStage?.()
  unlistenFinished?.()
  unlistenExitBlocked?.()
})

async function pickDir() {
  const picked = await guard(() => api.pickDir(form.dir))
  if (picked) form.dir = picked
}

function toggleCategory(id: string) {
  const next = new Set(form.selected)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  form.selected = next
}

async function begin(force: boolean) {
  if (!force) {
    const info = await guard(() => api.checkRunning())
    if (!info) return
    if (info.running) {
      runningExe.value = info.exePath
      dispatch({ type: 'appRunning' })
      return
    }
  }
  const ok = await guard(async () => {
    if (mode.value === 'uninstall') await api.runUninstall([...form.selected])
    else await api.runInstall(form.dir, form.desktopShortcut)
    return true
  })
  if (ok) {
    finished.value = null
    dispatch({ type: 'started' })
  }
}

async function retry() {
  if (mode.value === 'update') {
    const ok = await guard(async () => {
      await api.runUpdate()
      return true
    })
    if (ok) {
      finished.value = null
      dispatch({ type: 'started' })
    }
    return
  }
  // 安装失败最常见的原因就是主程序占着文件，重试前再检测一遍，避免 NSIS 无提示地杀进程
  await begin(false)
}

async function close() {
  await guard(() => api.exit())
}

async function launch() {
  const dir = boot.value?.installed?.dir ?? form.dir
  const ok = await guard(async () => {
    await api.launchApp(dir)
    return true
  })
  if (ok) await close()
}

function openDir() {
  const dir = boot.value?.installed?.dir ?? form.dir
  void guard(() => api.openDir(dir))
}

function openLog() {
  void guard(() => api.openLog())
}
</script>

<template>
  <SetupShell
    :level="LEVEL[mode]"
    :code="boot ? `v${boot.version}` : ''"
    :eyebrow="eyebrow"
    :title="title"
    :danger="page === 'failure'"
    :status="statusText"
    :busy="busy"
    @close="close"
  >
    <Transition name="page" mode="out-in">
      <div :key="page" class="page">
        <InstallWelcome
          v-if="boot && page === 'welcome'"
          :boot="boot"
          :dir="form.dir"
          :desktop-shortcut="form.desktopShortcut"
          @pick-dir="pickDir"
          @toggle-shortcut="form.desktopShortcut = !form.desktopShortcut"
        />
        <UninstallSelect
          v-else-if="boot && page === 'select'"
          :boot="boot"
          :selected="form.selected"
          @toggle="toggleCategory"
        />
        <RunningPage v-else-if="page === 'running'" :mode="mode" :exe-path="runningExe" />
        <ProgressPage v-else-if="page === 'progress'" :stages="stages" />
        <DonePage v-else-if="boot && finished && page === 'done'" :boot="boot" :finished="finished" :kept="keptCategories" />
        <FailurePage v-else-if="finished && page === 'failure'" :mode="mode" :finished="finished" :stages="stages" />
        <p v-else-if="page === 'noRecord'" class="plain">
          注册表里没有 HydrogenMusic 的有效安装记录，或者程序目录已经不在了。没有可卸载的内容。
        </p>
      </div>
    </Transition>

    <template #actions>
      <template v-if="page === 'welcome'">
        <NumberedButton index="01" label="取消" kind="neutral" @click="close" />
        <NumberedButton index="02" label="安装" kind="confirm" @click="begin(false)" />
      </template>
      <template v-else-if="page === 'select'">
        <NumberedButton index="01" label="取消" kind="neutral" @click="close" />
        <NumberedButton index="02" label="卸载" kind="danger" @click="begin(false)" />
      </template>
      <template v-else-if="page === 'running'">
        <NumberedButton index="01" label="返回" kind="neutral" @click="dispatch({ type: 'back' })" />
        <NumberedButton index="02" label="重新检测" kind="confirm" @click="begin(false)" />
        <NumberedButton index="03" label="强行继续" kind="danger" @click="begin(true)" />
      </template>
      <template v-else-if="page === 'done' && boot">
        <NumberedButton index="01" :label="doneActions(mode, boot.elevated).closeLabel" kind="neutral" @click="close" />
        <NumberedButton
          v-if="doneActions(mode, boot.elevated).launch"
          index="02"
          label="启动 HydrogenMusic"
          kind="confirm"
          @click="launch"
        />
      </template>
      <template v-else-if="page === 'failure'">
        <NumberedButton index="01" label="打开日志" kind="neutral" @click="openLog" />
        <NumberedButton v-if="failureActions(mode).retry" index="02" label="重试" kind="confirm" @click="retry" />
        <NumberedButton v-if="failureActions(mode).openDir" index="02" label="打开安装目录" kind="neutral" @click="openDir" />
        <NumberedButton index="03" label="退出" kind="neutral" @click="close" />
      </template>
      <template v-else-if="page === 'noRecord'">
        <NumberedButton index="01" label="退出" kind="neutral" @click="close" />
      </template>
    </template>
  </SetupShell>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.page {
  height: 100%;
}

.plain {
  margin: 0;
  color: rgba(255, 255, 255, 0.7);
  font: 13px/1.7 $font-cn-bold;
}

// 页面切换：从下往上揭开 + 轻微横移，退场反向。transition 不用 animation，中途换页从当前值接着走
.page-enter-active {
  transition: clip-path 0.32s cubic-bezier(0.16, 1, 0.3, 1), transform 0.32s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.2s linear;
}

.page-leave-active {
  transition: clip-path 0.18s cubic-bezier(0.3, 0, 0.12, 1), transform 0.18s cubic-bezier(0.3, 0, 0.12, 1), opacity 0.18s linear;
}

.page-enter-from {
  opacity: 0;
  transform: translateX(16px);
  clip-path: inset(0 0 100% 0);
}

.page-leave-to {
  opacity: 0;
  transform: translateX(-12px);
  clip-path: inset(100% 0 0 0);
}
</style>
