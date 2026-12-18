<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import CenterPanel from '@/components/shared/CenterPanel.vue'
import { useLikeStore } from '@/stores/likeStore'
import { usePlaylistStore } from '@/stores/playlistStore'
import { LIKED_PLAYLIST_ID } from '@/types/playlist'

export interface BatchCollectionTarget {
  id: string
  name: string
}

const props = defineProps<{
  open: boolean
  sourceName: string
}>()
const emit = defineEmits<{
  close: []
  confirm: [targets: BatchCollectionTarget[]]
}>()

const like = useLikeStore()
const playlist = usePlaylistStore()
const selected = ref<Set<string>>(new Set())
const creating = ref(false)
const draftName = ref('')
const inputRef = ref<HTMLInputElement | null>(null)
const recentId = ref<string | null>(null)
const shake = ref(false)
let recentTimer = 0
let shakeTimer = 0

watch(() => props.open, open => {
  if (!open) return
  selected.value = new Set()
  creating.value = false
  draftName.value = ''
  shake.value = false
})

function targets() {
  return [
    { id: LIKED_PLAYLIST_ID, name: '喜欢', count: like.likedCount },
    ...playlist.playlists.map(item => ({ id: item.id, name: item.name, count: item.keys.length })),
  ]
}

function toggle(id: string) {
  const next = new Set(selected.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  selected.value = next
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
  selected.value = new Set(selected.value).add(id)
  recentId.value = id
  window.clearTimeout(recentTimer)
  recentTimer = window.setTimeout(() => { recentId.value = null }, 700)
}

function confirm() {
  const chosen = targets().filter(item => selected.value.has(item.id)).map(({ id, name }) => ({ id, name }))
  if (chosen.length === 0) {
    shake.value = true
    window.clearTimeout(shakeTimer)
    shakeTimer = window.setTimeout(() => { shake.value = false }, 500)
    return
  }
  emit('confirm', chosen)
  emit('close')
}
</script>

<template>
  <CenterPanel
    :open="open"
    code="COL 02"
    subtitle="BATCH COLLECTION TARGETS"
    title="添加到收藏夹"
    :tagline="sourceName"
    @close="emit('close')"
  >
    <div class="collection-body">
      <div class="create-row" :class="{ creating }" @click="!creating && beginCreate()">
        <div class="create-cover"><svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg></div>
        <span v-if="!creating" class="create-label">新建歌单</span>
        <template v-else>
          <input ref="inputRef" v-model="draftName" type="text" placeholder="自定义歌单名称" @keyup.enter="confirmCreate" @keyup.escape="cancelCreate" />
          <button class="create-action" @click.stop="confirmCreate"><svg viewBox="0 0 24 24"><path d="M4 12.5l5 5L20 6.5"/></svg></button>
          <button class="create-action" @click.stop="cancelCreate"><svg viewBox="0 0 24 24"><path d="M5 5l14 14M19 5L5 19"/></svg></button>
        </template>
      </div>

      <TransitionGroup name="collection-row" tag="div" class="collection-list">
        <button v-for="item in targets()" :key="item.id" class="collection-row" :class="{ recent: recentId === item.id }" @click="toggle(item.id)">
          <span class="checkbox" :class="{ checked: selected.has(item.id) }"><svg v-if="selected.has(item.id)" viewBox="0 0 24 24"><path d="M4 12.5l5 5L20 6.5"/></svg></span>
          <span class="collection-name">{{ item.name }}</span>
          <span class="collection-count">{{ item.count }} 首</span>
        </button>
      </TransitionGroup>

      <button class="apply-button" :class="{ shake }" @click="confirm">确定</button>
    </div>
  </CenterPanel>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;
.collection-body { padding: 18px 0 6px; }
.create-row, .collection-row { width: 100%; min-height: 54px; display: flex; align-items: center; gap: 14px; border-bottom: 1px solid rgba(0,0,0,.09); }
.create-row { padding: 0 12px; color: rgba(0,0,0,.42); cursor: pointer; overflow: hidden; transition: min-height .32s cubic-bezier(.16,1,.3,1), background .2s; }
.create-row:hover { background: rgba(0,0,0,.035); }
.create-row.creating { min-height: 66px; }
.create-row input { flex: 1; min-width: 0; height: 34px; padding: 0 8px; border: 0; border-bottom: 1px solid rgba(0,0,0,.28); background: transparent; color: rgba(0,0,0,.55); font: 13px $font-cn-bold; user-select: text; }
.create-cover { width: 34px; height: 34px; flex-shrink: 0; display: grid; place-items: center; border: 1px solid currentColor; }
.create-cover svg, .create-action svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 1.8; }
.create-label { font: 13px $font-cn-bold; }
.create-action { width: 34px; height: 34px; display: grid; place-items: center; border: 1px solid rgba(0,0,0,.24); transition: background .2s, color .2s; }
.create-action:hover { background: black; color: white; }
.collection-row { padding: 0 16px; text-align: left; transition: background .2s, transform .32s cubic-bezier(.16,1,.3,1), opacity .24s; }
.collection-row:hover { background: rgba(0,0,0,.035); }
.collection-row.recent { animation: recent-row .7s cubic-bezier(.16,1,.3,1); }
.checkbox { width: 20px; height: 20px; flex-shrink: 0; display: grid; place-items: center; border: 2px solid rgba(0,0,0,.25); }
.checkbox.checked { background: black; border-color: black; color: white; }
.checkbox svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 2; }
.collection-name { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font: 13px $font-cn-bold; }
.collection-count { opacity: .35; font: 11px $font-cn-bold; }
.apply-button { width: 100%; height: 38px; margin-top: 18px; background: black; color: white; font: 13px $font-cn-bold; transition: background .2s, color .2s; }
.apply-button:hover { background: $color-accent; color: black; }
.apply-button.shake { color: #c42b1c; animation: apply-shake .5s; }
.collection-row-enter-active, .collection-row-leave-active { transition: opacity .24s, transform .32s cubic-bezier(.16,1,.3,1); }
.collection-row-enter-from { opacity: 0; transform: translateY(-18px); }
.collection-row-leave-to { opacity: 0; transform: translateY(10px); }
@keyframes recent-row { 0% { opacity: 0; transform: translateY(-16px); } 55% { background: rgba(245,196,0,.16); } 100% { opacity: 1; transform: translateY(0); background: transparent; } }
@keyframes apply-shake { 0%,100% { transform: translateX(0); } 20%,60% { transform: translateX(-3px); } 40%,80% { transform: translateX(3px); } }
</style>
