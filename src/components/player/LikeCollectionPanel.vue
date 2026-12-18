<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import AnimatedContextPanel from '@/components/player/AnimatedContextPanel.vue'
import { collectionMembership, setCollectionMembership } from '@/services/collections'
import type { Track } from '@/types/track'

// 喜欢按钮右键的收藏面板，两种模式：成员视图＝这首歌在哪些收藏集合里（只读）；编辑＝复选框勾选成员资格，确定一次性应用。草稿在确定前不落任何 store，点外部关闭面板＝放弃修改
const props = defineProps<{
  open: boolean
  track: Track | null
}>()

const emit = defineEmits<{
  close: []
  /** 确定应用后的通知出口（保存失败提示由调用方统一处理） */
  applied: []
}>()

const editing = ref(false)
// 编辑草稿：集合 id → 是否成员。进入编辑时从实时成员关系拍快照
const draft = ref<Record<string, boolean>>({})
// 用户真正点过的格子。确认只应用这些：没碰过的格子不许拿"旧草稿 vs 实时状态"的差异说事，面板开着时异步导入/其他入口可能改成员关系，按全量 diff 应用会把用户没表过态的格子悄悄移出集合，或把用户明确勾过的判成"没变化"跳过
const touched = ref<Set<string>>(new Set())

// 实时成员关系（store 响应式字段在 computed 里照常收集依赖）
const membership = computed(() => (props.track ? collectionMembership(props.track) : []))
const containing = computed(() => membership.value.filter(m => m.contains))

// 每次打开都回到成员视图：编辑是一次显式进入的动作，不跨面板开合保留
watch(() => props.open, open => {
  if (open) editing.value = false
})

function beginEdit() {
  const snapshot: Record<string, boolean> = {}
  for (const m of membership.value) snapshot[m.id] = m.contains
  draft.value = snapshot
  touched.value = new Set()
  editing.value = true
}

function toggleDraft(id: string) {
  draft.value = { ...draft.value, [id]: !draft.value[id] }
  // 记"碰过"，不看勾回原值：点了两下回到原样也是一次显式表态，按目标状态应用
  touched.value = new Set(touched.value).add(id)
}

function confirmEdit() {
  const track = props.track
  if (!track) return
  // 只应用用户碰过的格子，按草稿的目标状态写入（setCollectionMembership 是显式语义：走 like/unlike 而不是 toggle，实时状态被导入改过也不反转用户勾的那个意图）
  for (const m of membership.value) {
    if (touched.value.has(m.id)) setCollectionMembership(track, m.id, draft.value[m.id] === true)
  }
  editing.value = false
  emit('applied')
  emit('close')
}

const statusText = computed(() => {
  if (!props.track) return ''
  const count = containing.value.length
  return count > 0 ? `在 ${count} 个歌单中` : '未收藏'
})
</script>

<template>
  <AnimatedContextPanel
    :open="open"
    code="LIKE / COLLECT"
    title="收藏"
    :status="statusText"
    :status-muted="containing.length === 0"
    ariaLabel="收藏歌单管理"
    @close="emit('close')"
  >
    <div class="collect-body">
      <!-- 成员视图：只列这首歌所在的集合 -->
      <template v-if="!editing">
        <div class="member-list" v-if="containing.length > 0">
          <div class="member-row" v-for="m in containing" :key="m.id">
            <span class="member-name">{{ m.name }}</span>
            <span class="member-count">{{ m.count }} 首</span>
          </div>
        </div>
        <div class="member-empty" v-else>不在任何歌单中</div>
        <button class="panel-action" @click="beginEdit">编辑</button>
      </template>

      <!-- 编辑：全部集合的复选框列表，确定一次性应用 -->
      <template v-else>
        <div class="member-list editable">
          <button class="member-row pickable" v-for="m in membership" :key="m.id" @click="toggleDraft(m.id)">
            <span class="checkbox" :class="{ checked: draft[m.id] }">
              <svg v-if="draft[m.id]" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
                <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" fill="currentColor"/>
              </svg>
            </span>
            <span class="member-name">{{ m.name }}</span>
            <span class="member-count">{{ m.count }} 首</span>
          </button>
        </div>
        <button class="panel-action" @click="confirmEdit">确定</button>
      </template>
    </div>
  </AnimatedContextPanel>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.collect-body {
  padding: 7px 12px 12px;
}

.member-list {
  max-height: 220px;
  overflow-y: auto;
}

.member-row {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 40px;
  padding: 0 2px;
  border-bottom: 1px solid rgba(0, 0, 0, 0.08);
  text-align: left;

  .member-name {
    flex: 1;
    font: 13px $font-cn-bold;
    color: black;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  .member-count {
    font: 11px $font-en-title;
    opacity: 0.4;
    flex-shrink: 0;
  }

  &.pickable {
    cursor: pointer;
    transition: background 0.15s;

    &:hover { background: rgba(0, 0, 0, 0.04); }
  }
}

.checkbox {
  width: 20px;
  height: 20px;
  flex-shrink: 0;
  border: 2px solid rgba(0, 0, 0, 0.25);
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all 0.2s cubic-bezier(0.3, 0, 0.12, 1);

  svg {
    width: 14px;
    height: 14px;
    color: white;
  }

  &.checked {
    background: black;
    border-color: black;
  }
}

.member-empty {
  padding: 20px 0;
  text-align: center;
  font: 12px $font-cn-bold;
  opacity: 0.35;
}

.panel-action {
  display: block;
  width: 100%;
  margin-top: 10px;
  padding: 8px 0;
  text-align: center;
  font: 12px $font-cn-bold;
  background: transparent;
  border: 1px solid rgba(0, 0, 0, 0.3);
  color: black;
  transition: all 0.3s cubic-bezier(0.3, 0, 0.12, 1);

  &:hover {
    background: black;
    border-color: black;
    color: white;
  }
}
</style>
