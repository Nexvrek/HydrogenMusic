<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import CenterPanel from '@/components/shared/CenterPanel.vue'
import { collectionMembership, setCollectionMembership } from '@/services/collections'
import { usePlaylistStore } from '@/stores/playlistStore'
import type { Track } from '@/types/track'

const props = defineProps<{
  open: boolean
  track: Track | null
}>()

const emit = defineEmits<{
  close: []
  applied: []
}>()

const playlist = usePlaylistStore()
const draft = ref<Record<string, boolean>>({})
const touched = ref<Set<string>>(new Set())
const creating = ref(false)
const draftName = ref('')
const inputRef = ref<HTMLInputElement | null>(null)
const recentId = ref<string | null>(null)
let recentTimer = 0

const membership = computed(() => props.track ? collectionMembership(props.track) : [])

watch(() => props.open, open => {
  if (!open) return
  draft.value = Object.fromEntries(membership.value.map(item => [item.id, item.contains]))
  touched.value = new Set()
  cancelCreate()
})

function toggle(id: string) {
  draft.value = { ...draft.value, [id]: !draft.value[id] }
  touched.value = new Set(touched.value).add(id)
}

function beginCreate() {
  creating.value = true
  void nextTick(() => inputRef.value?.focus())
}

function cancelCreate() {
  creating.value = false
  draftName.value = ''
}

function confirmCreate() {
  const id = playlist.create(draftName.value, { activate: false })
  if (!id) return
  cancelCreate()
  draft.value = { ...draft.value, [id]: false }
  recentId.value = id
  window.clearTimeout(recentTimer)
  recentTimer = window.setTimeout(() => { recentId.value = null }, 700)
}

function confirm() {
  const track = props.track
  if (!track) return
  for (const item of membership.value) {
    if (touched.value.has(item.id)) setCollectionMembership(track, item.id, draft.value[item.id] === true)
  }
  emit('applied')
  emit('close')
}
</script>

<template>
  <CenterPanel
    :open="open"
    code="COL 01"
    subtitle="COLLECTION MEMBERSHIP"
    title="添加到收藏夹"
    :tagline="track ? `${track.title} - ${track.artist}` : ''"
    @close="emit('close')"
  >
    <div class="collection-body">
      <div class="create-row" :class="{ creating }" @click="!creating && beginCreate()">
        <div class="create-cover">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
        </div>
        <span class="create-label" v-if="!creating">新建歌单</span>
        <template v-else>
          <input
            ref="inputRef"
            v-model="draftName"
            type="text"
            placeholder="自定义歌单名称"
            @keyup.enter="confirmCreate"
            @keyup.escape="cancelCreate"
          />
          <button class="create-action confirm" aria-label="确认新建" @click.stop="confirmCreate">
            <svg viewBox="0 0 24 24"><path d="M4 12.5l5 5L20 6.5"/></svg>
          </button>
          <button class="create-action cancel" aria-label="取消新建" @click.stop="cancelCreate">
            <svg viewBox="0 0 24 24"><path d="M5 5l14 14M19 5L5 19"/></svg>
          </button>
        </template>
      </div>

      <TransitionGroup name="collection-row" tag="div" class="collection-list">
        <button
          v-for="item in membership"
          :key="item.id"
          class="collection-row"
          :class="{ recent: recentId === item.id }"
          @click="toggle(item.id)"
        >
          <span class="checkbox" :class="{ checked: draft[item.id] }">
            <svg v-if="draft[item.id]" viewBox="0 0 24 24"><path d="M4 12.5l5 5L20 6.5"/></svg>
          </span>
          <span class="collection-name">{{ item.name }}</span>
          <span class="collection-count">{{ item.count }} 首</span>
        </button>
      </TransitionGroup>

      <button class="apply-button" @click="confirm">确定</button>
    </div>
  </CenterPanel>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.collection-body {
  padding: 18px 0 6px;
}

.create-row,
.collection-row {
  width: 100%;
  min-height: 54px;
  display: flex;
  align-items: center;
  gap: 14px;
  border-bottom: 1px solid rgba(0, 0, 0, 0.09);
}

.create-row {
  padding: 0 12px;
  color: rgba(0, 0, 0, 0.42);
  cursor: pointer;
  overflow: hidden;
  transition: min-height 0.32s cubic-bezier(0.16, 1, 0.3, 1), background 0.2s;

  &:hover { background: rgba(0, 0, 0, 0.035); }
  &.creating { min-height: 66px; }

  input {
    flex: 1;
    min-width: 0;
    height: 34px;
    padding: 0 8px;
    border: 0;
    border-bottom: 1px solid rgba(0, 0, 0, 0.28);
    background: transparent;
    color: rgba(0, 0, 0, 0.55);
    font: 13px $font-cn-bold;
    user-select: text;
  }
}

.create-cover {
  width: 34px;
  height: 34px;
  flex-shrink: 0;
  display: grid;
  place-items: center;
  border: 1px solid currentColor;

  svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 1.8; }
}

.create-label { font: 13px $font-cn-bold; }

.create-action {
  width: 34px;
  height: 34px;
  display: grid;
  place-items: center;
  border: 1px solid rgba(0, 0, 0, 0.24);
  transition: background 0.2s, color 0.2s;

  svg { width: 17px; height: 17px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: square; stroke-linejoin: miter; }
  &:hover { background: black; color: white; }
}

.collection-list { max-height: min(46vh, 420px); overflow-y: auto; }

.collection-row {
  padding: 0 14px;
  text-align: left;
  transition: background 0.2s, transform 0.42s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.32s;

  &:hover { background: rgba(0, 0, 0, 0.04); }
  &.recent { animation: recent-flash 0.7s linear both; }
}

.collection-row-enter-from { opacity: 0; transform: translateY(-28px); }
.collection-row-leave-active { position: absolute; }

.checkbox {
  width: 22px;
  height: 22px;
  flex-shrink: 0;
  display: grid;
  place-items: center;
  border: 1px solid rgba(0, 0, 0, 0.45);
  transition: background 0.2s, border-color 0.2s;

  svg { width: 16px; height: 16px; fill: none; stroke: white; stroke-width: 2; stroke-linecap: square; stroke-linejoin: miter; }
  &.checked { background: black; border-color: black; }
}

.collection-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: 13px $font-cn-bold; }
.collection-count { flex-shrink: 0; opacity: 0.4; font: 11px $font-en-title; }

.apply-button {
  display: block;
  width: 180px;
  height: 36px;
  margin: 20px auto 0;
  border: 1px solid rgba(0, 0, 0, 0.32);
  font: 13px $font-cn-bold;
  transition: background 0.25s, color 0.25s;

  &:hover { background: black; color: white; }
}

@keyframes recent-flash {
  0%, 18% { background: black; color: white; }
  19%, 36% { background: transparent; color: black; }
  37%, 54% { background: black; color: white; }
  55%, 100% { background: transparent; color: black; }
}
</style>
