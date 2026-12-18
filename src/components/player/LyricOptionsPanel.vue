<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import AnimatedContextPanel from '@/components/player/AnimatedContextPanel.vue'
import type { ManagedLyricBundle } from '@/types/lyrics'
import { formatLyricOffset, MAX_LYRIC_OFFSET, parseLyricOffset, stepLyricOffset } from '@/utils/lyricOffset'

// 浮动歌词的锁定穿透由本面板控制，不另设独立面板：状态经 props 从 settingsStore 镜像读取，歌词窗控制条改的设置经 settings-changed 广播回填 store 后面板实时变；其余外观调整（双行/字号/次行）都在歌词条自身的 hover 控制条上就地改
const props = defineProps<{
  open: boolean
  showOriginal: boolean
  showTranslation: boolean
  showRomanization: boolean
  lyricsVisible: boolean
  networkEnabled: boolean
  networkDescription: string
  translationAvailable: boolean
  romanizationAvailable: boolean
  networkAvailable: boolean
  networkBusy?: boolean
  managedBundle: ManagedLyricBundle | null
  managedBusy?: boolean
  errorMessage?: string
  desktopEnabled: boolean
  desktopLocked: boolean
  // 当前实际起作用的偏移（含没保存的试听值）与已保存的偏移；offsetTrackKey 是偏移归属的那首歌，没有在播放的歌时为 null
  lyricOffset: number
  savedOffset: number
  offsetTrackKey: string | null
}>()

const emit = defineEmits<{
  close: []
  // 输入框里的合法值当场试听（不保存）；null = 撤掉试听，回到已保存的值
  previewOffset: [seconds: number | null]
  saveOffset: [seconds: number]
  manage: []
  deleteAll: []
  toggleOriginal: []
  toggleTranslation: []
  toggleRomanization: []
  toggleNetwork: []
  toggleDesktopEnabled: []
  toggleDesktopLocked: []
}>()

// 歌词偏移（规则见 utils/lyricOffset）：输入框里的值改了就当场试听，点右边的保存才落盘；认不出的、越界的当作没输入，不试听、保存按钮灰掉。草稿只属于打开面板时的那首歌，重新打开面板或换了歌都从已保存的值重来，关面板时试听由播放器那边撤掉

const offsetDraft = ref(formatLyricOffset(props.savedOffset))
const draftOffset = computed(() => parseLyricOffset(offsetDraft.value))
const offsetDirty = computed(() => draftOffset.value !== null && draftOffset.value !== props.savedOffset)

watch(() => [props.open, props.offsetTrackKey], () => {
  offsetDraft.value = formatLyricOffset(props.savedOffset)
})

watch(draftOffset, (value) => {
  emit('previewOffset', value === null || value === props.savedOffset ? null : value)
})

// 上下箭头从输入框里的合法值走一步；输入框里是认不出的东西时从已保存的值走
function stepOffset(direction: 1 | -1) {
  if (props.offsetTrackKey === null) return
  offsetDraft.value = formatLyricOffset(stepLyricOffset(draftOffset.value ?? props.savedOffset, direction))
}

function saveOffset() {
  if (!offsetDirty.value || draftOffset.value === null) return
  emit('saveOffset', draftOffset.value)
  offsetDraft.value = formatLyricOffset(draftOffset.value)
}

const offsetHint = computed(() => {
  if (props.offsetTrackKey === null) return '没有在播放的歌曲'
  if (draftOffset.value === null) return `±${MAX_LYRIC_OFFSET} 秒以内，最多两位小数`
  const direction = props.lyricOffset > 0 ? '歌词延后' : props.lyricOffset < 0 ? '歌词提前' : '仅作用于当前歌曲'
  return offsetDirty.value ? `${direction}（未保存）` : direction
})

function uploadedCount(bundle: ManagedLyricBundle | null): number {
  if (!bundle) return 0
  return [bundle.original, bundle.translation, bundle.romanization]
    .filter(item => item.exists).length
}
</script>

<template>
  <AnimatedContextPanel
    :open="open"
    code="LYRIC / OPTIONS"
    title="歌词选项"
    :status="lyricsVisible ? '显示中' : '已隐藏'"
    :status-muted="!lyricsVisible"
    ariaLabel="歌词选项"
    @close="$emit('close')"
  >
    <div class="switch-list">
      <!-- 三轨独立开关，原文不是特权轨：关掉原文只看罗马音是合法组合 -->
      <div class="switch-row">
        <div class="switch-copy">
          <strong>原文歌词</strong>
          <span>显示当前歌词的原文轨</span>
        </div>
        <button
          class="binary-switch"
          :class="{ on: showOriginal }"
          @click="$emit('toggleOriginal')"
        >
          <span class="switch-off">关</span>
          <span class="switch-on">开</span>
          <i></i>
        </button>
      </div>

      <div class="switch-row" :class="{ disabled: !translationAvailable }">
        <div class="switch-copy">
          <strong>中译歌词</strong>
          <span>{{ translationAvailable ? '显示当前歌词的翻译轨' : '当前歌词没有翻译轨' }}</span>
        </div>
        <button
          class="binary-switch"
          :class="{ on: showTranslation }"
          :disabled="!translationAvailable"
          @click="$emit('toggleTranslation')"
        >
          <span class="switch-off">关</span>
          <span class="switch-on">开</span>
          <i></i>
        </button>
      </div>

      <div class="switch-row" :class="{ disabled: !romanizationAvailable }">
        <div class="switch-copy">
          <strong>罗马音歌词</strong>
          <span>{{ romanizationAvailable ? '显示当前歌词的罗马音轨' : '当前歌词没有罗马音轨' }}</span>
        </div>
        <button
          class="binary-switch"
          :class="{ on: showRomanization }"
          :disabled="!romanizationAvailable"
          @click="$emit('toggleRomanization')"
        >
          <span class="switch-off">关</span>
          <span class="switch-on">开</span>
          <i></i>
        </button>
      </div>

      <div class="switch-row" :class="{ disabled: !networkAvailable || networkBusy }">
        <div class="switch-copy">
          <strong>使用网络歌词</strong>
          <span>{{ networkBusy ? '正在保存网络歌词设置' : networkDescription }}</span>
        </div>
        <button
          class="binary-switch"
          :class="{ on: networkEnabled }"
          :disabled="!networkAvailable || networkBusy"
          @click="$emit('toggleNetwork')"
        >
          <span class="switch-off">关</span>
          <span class="switch-on">开</span>
          <i></i>
        </button>
      </div>
      <!-- 偏移只作用于当前这首歌，按曲目存；正数=歌词延后，负数=提前 -->
      <div class="switch-row" :class="{ disabled: offsetTrackKey === null }">
        <div class="switch-copy">
          <strong>歌词偏移</strong>
          <span :class="{ invalid: offsetTrackKey !== null && draftOffset === null }">{{ offsetHint }}</span>
        </div>
        <div class="offset-actions">
          <div class="offset-field" :class="{ invalid: offsetTrackKey !== null && draftOffset === null }">
            <input
              v-model="offsetDraft"
              class="offset-input"
              type="text"
              spellcheck="false"
              :disabled="offsetTrackKey === null"
              @keydown.up.prevent="stepOffset(1)"
              @keydown.down.prevent="stepOffset(-1)"
            />
            <span class="offset-unit">s</span>
            <div class="offset-spin">
              <button :disabled="offsetTrackKey === null" aria-label="歌词延后 0.5 秒" @click="stepOffset(1)">▲</button>
              <button :disabled="offsetTrackKey === null" aria-label="歌词提前 0.5 秒" @click="stepOffset(-1)">▼</button>
            </div>
          </div>
          <button class="save-button" :disabled="!offsetDirty" @click="saveOffset">保存</button>
        </div>
      </div>

      <!-- 浮动歌词只有总开关和锁定穿透：外观调整（双行/字号/次行）都在歌词条自身的 hover 控制条上就地改；锁定后鼠标穿透碰不到控制条，解锁必须有场外入口，这里和托盘就是那两个入口 -->
      <div class="switch-row">
        <div class="switch-copy">
          <strong>浮动歌词</strong>
          <span>在桌面显示置顶歌词条</span>
        </div>
        <button class="binary-switch" :class="{ on: desktopEnabled }" @click="emit('toggleDesktopEnabled')">
          <span class="switch-off">关</span>
          <span class="switch-on">开</span>
          <i></i>
        </button>
      </div>

      <div class="switch-row last-row" :class="{ disabled: !desktopEnabled }">
        <div class="switch-copy">
          <strong>锁定穿透</strong>
          <span>{{ desktopEnabled ? '锁定后鼠标穿透浮动歌词，此处或托盘可解锁' : '开启浮动歌词后可锁定' }}</span>
        </div>
        <button class="binary-switch" :class="{ on: desktopLocked }" :disabled="!desktopEnabled" @click="emit('toggleDesktopLocked')">
          <span class="switch-off">关</span>
          <span class="switch-on">开</span>
          <i></i>
        </button>
      </div>
    </div>

    <div class="managed-row">
      <div class="managed-status">
        <span>本地歌词</span>
        <strong v-if="managedBundle && uploadedCount(managedBundle) > 0">
          已上传 {{ uploadedCount(managedBundle) }}/3
        </strong>
        <strong v-else>未上传</strong>
      </div>
      <div class="managed-actions">
        <button @click="$emit('manage')">管理</button>
        <button
          class="delete-button"
          :disabled="!managedBundle || uploadedCount(managedBundle) === 0 || managedBusy"
          @click="$emit('deleteAll')"
        >
          {{ managedBusy ? '删除中' : '删除' }}
        </button>
      </div>
    </div>
    <div class="panel-error" v-if="errorMessage">
      <span>ERROR</span>
      <p>{{ errorMessage }}</p>
    </div>
  </AnimatedContextPanel>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.switch-list {
  padding: 7px 12px 2px;
}

.switch-row {
  min-height: 57px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  border-bottom: 1px solid rgba(0, 0, 0, 0.1);

  &.last-row {
    border-bottom: none;
  }

  &.disabled .switch-copy {
    opacity: 0.28;
  }
}

.switch-copy {
  min-width: 0;
  display: flex;
  flex-direction: column;

  strong {
    font: 13px $font-cn-bold;
  }

  span {
    margin-top: 2px;
    font: 9px $font-cn-bold;
    opacity: 0.42;

    // 歌词偏移输入认不出或越界：说明行换成取值规则并标红，保存按钮同时灰掉
    &.invalid {
      color: #c42b1c;
      opacity: 1;
    }
  }
}

.binary-switch {
  position: relative;
  width: 72px;
  height: 28px;
  flex: 0 0 auto;
  display: grid;
  grid-template-columns: 1fr 1fr;
  align-items: center;
  overflow: hidden;
  color: white;
  background: black;
  border: 1px solid black;
  font: 11px $font-cn-bold;

  span {
    position: relative;
    z-index: 2;
    transition: color 0.25s cubic-bezier(0.3, 0, 0.12, 1);
  }

  .switch-off { color: black; }
  .switch-on { color: white; }

  i {
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
    width: 50%;
    background: white;
    transition: transform 0.25s cubic-bezier(0.3, 0, 0.12, 1);
  }

  &.on {
    .switch-off { color: white; }
    .switch-on { color: black; }
    i { transform: translateX(100%); }
  }

  &:disabled {
    color: rgba(0, 0, 0, 0.28);
    background: rgba(0, 0, 0, 0.08);
    border-color: rgba(0, 0, 0, 0.12);

    .switch-off,
    .switch-on { color: rgba(0, 0, 0, 0.28); }

    i { display: none; }
  }
}

.offset-actions {
  display: flex;
  gap: 5px;
}

// 输入框与上下箭头同在一个框里：[数字 s ▲▼]
.offset-field {
  height: 28px;
  display: flex;
  align-items: stretch;
  border: 1px solid rgba(0, 0, 0, 0.35);
  transition: border-color 0.25s cubic-bezier(0.3, 0, 0.12, 1);

  &:focus-within { border-color: black; }

  &.invalid {
    border-color: #c42b1c;

    .offset-input,
    .offset-unit { color: #c42b1c; }
  }
}

.offset-input {
  width: 46px;
  padding: 0 0 0 6px;
  text-align: right;
  font: 12px $font-cn-bold;
  color: black;
  background: transparent;
  border: none;
  outline: none;

  &:disabled { color: rgba(0, 0, 0, 0.2); }
}

.offset-unit {
  padding: 0 5px 0 2px;
  display: flex;
  align-items: center;
  font: 11px $font-cn-bold;
  opacity: 0.42;
}

.offset-spin {
  width: 18px;
  display: flex;
  flex-direction: column;
  border-left: 1px solid rgba(0, 0, 0, 0.2);

  button {
    flex: 1;
    font-size: 7px;
    line-height: 1;
    transition: all 0.25s cubic-bezier(0.3, 0, 0.12, 1);

    & + button { border-top: 1px solid rgba(0, 0, 0, 0.2); }

    &:not(:disabled):hover {
      color: white;
      background: black;
    }

    &:disabled {
      color: rgba(0, 0, 0, 0.2);
      cursor: default;
    }
  }
}

.save-button {
  width: 52px;
  height: 28px;
  border: 1px solid rgba(0, 0, 0, 0.35);
  font: 11px $font-cn-bold;
  transition: all 0.25s cubic-bezier(0.3, 0, 0.12, 1);

  &:not(:disabled):hover {
    color: white;
    border-color: black;
    background: black;
  }

  &:disabled {
    color: rgba(0, 0, 0, 0.2);
    border-color: rgba(0, 0, 0, 0.12);
    cursor: default;
  }
}

.managed-row {
  margin-top: 7px;
  padding: 11px 12px 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  background: rgba(0, 0, 0, 0.055);
  border-top: 1px solid rgba(0, 0, 0, 0.12);
}

.managed-status {
  min-width: 0;
  display: flex;
  flex-direction: column;

  span {
    font: 9px $font-en-title;
    letter-spacing: 1px;
    opacity: 0.4;
  }

  strong {
    margin-top: 2px;
    font: 12px $font-cn-bold;
  }
}

.managed-actions {
  display: flex;
  gap: 5px;

  button {
    width: 52px;
    height: 28px;
    border: 1px solid rgba(0, 0, 0, 0.35);
    font: 11px $font-cn-bold;
    transition: all 0.25s cubic-bezier(0.3, 0, 0.12, 1);

    &:not(:disabled):hover {
      color: white;
      border-color: black;
      background: black;
    }
  }

  .delete-button:not(:disabled) {
    color: #c42b1c;
    border-color: rgba(196, 43, 28, 0.65);

    &:hover {
      color: white;
      border-color: #c42b1c;
      background: #c42b1c;
    }
  }

  button:disabled {
    color: rgba(0, 0, 0, 0.2);
    border-color: rgba(0, 0, 0, 0.12);
    background: transparent;
    cursor: default;
  }
}

.panel-error {
  margin: 0 12px 12px;
  padding: 8px 10px;
  display: grid;
  grid-template-columns: 42px 1fr;
  gap: 7px;
  color: #c42b1c;
  border: 1px solid rgba(196, 43, 28, 0.55);
  background: rgba(196, 43, 28, 0.06);

  span {
    font: 9px $font-en-title;
    letter-spacing: 1px;
  }

  p {
    margin: 0;
    font: 10px/15px $font-cn-bold;
  }
}
</style>
