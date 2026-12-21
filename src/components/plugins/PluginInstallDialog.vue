<script setup lang="ts">
// 插件安装确认框
//
// 与通用的 ActionConfirmDialog 分开，是因为要回答的问题不一样：那个问"你确定吗"，这个问"你知道你在放进来什么吗"。用户在按下安装之前该看清两件事：它能连哪些域名（权限），以及它能干什么（功能）。两者都由插件自己声明，播放器只如实展示，不替它背书。
//
// 功能清单逐条列出而不是只列有的：没有的那些划掉更能说明"这个插件不支持它"，用户装完之后发现某个 Tab 不见了才回来找原因，成本高得多。

import { computed, ref } from 'vue'
import { useDialogBehavior } from '@/composables/useDialogBehavior'
import type { InstallPreview, PluginCapabilities } from '@/services/pluginHost'

const props = defineProps<{
  preview: InstallPreview | null
}>()

const emit = defineEmits<{
  confirm: []
  cancel: []
}>()

const dialogRef = ref<HTMLElement | null>(null)
const cancelButtonRef = ref<HTMLButtonElement | null>(null)
const { onDialogKeydown } = useDialogBehavior({
  open: () => props.preview !== null,
  onCancel: () => emit('cancel'),
  dialogRef,
  initialFocusRef: cancelButtonRef,
})

/** 能力位与它对用户意味着什么。顺序即展示顺序，搜索排头因为它是底线能力 */
const CAPABILITY_LABELS: [keyof PluginCapabilities, string][] = [
  ['search', '搜索歌曲'],
  ['playlist', '歌单'],
  ['collect', '收藏的专辑与歌手'],
  ['albumArtistDetail', '专辑与歌手详情'],
  ['lyric', '歌词'],
  ['onlineMv', '在线 MV'],
  ['recommendPublic', '公共推荐'],
  ['recommendPersonal', '个性化推荐'],
  ['likeImport', '导入喜欢列表'],
  ['trackDetail', '刷新已有曲目的信息'],
]

const capabilityRows = computed(() => {
  const caps = props.preview?.capabilities
  if (!caps) return []
  return CAPABILITY_LABELS.map(([key, label]) => ({ key, label, on: caps[key] }))
})

/** 登录是能力之外的一项：它决定这个插件会不会碰你的账号 */
// 登录方式由插件自己的登录向导决定，这里只说要不要登录
const authLine = computed(() => props.preview?.requiresAuth
  ? { label: '账号登录', on: true, detail: '需要登录' }
  : { label: '账号登录', on: false, detail: '不需要登录' })

const signatureLine = computed(() => {
  const signature = props.preview?.signature
  if (!signature) return { text: '', verified: false }
  switch (signature.status) {
    case 'verified':
      return { text: '签名校验通过', verified: true }
    case 'unsigned':
      return { text: '未签名，无法确认来源与作者', verified: false }
    case 'badSignature':
      return { text: '签名校验不通过，包可能被篡改', verified: false }
    case 'hashMismatch':
      return { text: `包内 ${signature.file} 与签名声明不符`, verified: false }
  }
})

/** 覆盖安装的性质。同名不代表同一作者，两种覆盖都要提醒 */
const overwriteLine = computed(() => {
  const preview = props.preview
  if (!preview || preview.installKind === 'fresh') return ''
  const version = preview.replacesVersion || '损坏版本'
  const action = preview.installKind === 'replace' ? '替换' : '更新'
  return `将${action}已安装的 ${version}。同名不代表同一作者，功能与数据可能不兼容`
})

const title = computed(() => {
  const kind = props.preview?.installKind
  const action = kind === 'fresh' ? '安装' : kind === 'update' ? '更新' : '替换'
  return signatureLine.value.verified ? `${action}插件` : `${action}未认证插件`
})

/** 未认证 + 要登录，是这个框里最该被看见的一句 */
const accountWarning = computed(() => {
  const preview = props.preview
  if (!preview || signatureLine.value.verified) return ''
  if (!preview.requiresAuth) return ''
  return '它将能操作你登录的账号：刷接口可能导致封号，也能读取你的歌单数据'
})
</script>

<template>
  <Teleport to="body">
    <Transition name="install-dialog">
      <div class="query-mask" v-if="preview" @pointerdown.self="emit('cancel')">
        <section
          ref="dialogRef"
          class="query-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="install-dialog-title"
          aria-describedby="install-dialog-identity"
          @keydown="onDialogKeydown"
        >
          <header class="query-header">
            <div class="query-tag">
              <span>SYS</span>
              <strong>08</strong>
            </div>
            <div class="query-heading">
              <span>PLUGIN INSTALL</span>
              <h2 id="install-dialog-title">{{ title }}</h2>
            </div>
            <div class="query-level">
              <span>QUERY</span>
              <strong>PLG / 01</strong>
            </div>
          </header>

          <div class="query-body">
            <!-- 身份 -->
            <p id="install-dialog-identity" class="plugin-identity">
              {{ preview.displayName }} {{ preview.version }} - {{ preview.author }}
            </p>
            <p class="plugin-desc" v-if="preview.description">{{ preview.description }}</p>

            <!-- 域名权限：插件申请了才能连，数量前置 -->
            <section class="block">
              <h3 class="block-title">
                插件通信权限
                <span class="block-count">{{ preview.hosts.length }}</span>
              </h3>
              <ul class="host-list" v-if="preview.hosts.length > 0">
                <li v-for="host in preview.hosts" :key="host">{{ host }}</li>
              </ul>
              <p class="block-empty" v-else>不出网</p>
              <p class="block-note">安装后它只能连接以上域名，重定向同样受限</p>
              <!-- 登录状态在这些域名之间共用，不按域名分开：发往清单里任何一个都可能带上它。能不能信这些去处，要看作者与插件来源，这里只负责把去处摆清楚 -->
              <p class="block-note" v-if="preview.requiresAuth && preview.hosts.length > 0">登录后，你的登录状态会随请求发往以上任一域名</p>
            </section>

            <!-- 功能清单：有无都列，没有的划掉 -->
            <section class="block">
              <h3 class="block-title">插件声明的功能</h3>
              <ul class="capability-list">
                <li
                  v-for="row in capabilityRows"
                  :key="row.key"
                  :class="{ off: !row.on }"
                >
                  <span class="mark">{{ row.on ? '+' : '−' }}</span>{{ row.label }}
                </li>
                <li :class="{ off: !authLine.on }">
                  <span class="mark">{{ authLine.on ? '+' : '−' }}</span>
                  {{ authLine.label }}
                  <span class="cap-detail">{{ authLine.detail }}</span>
                </li>
              </ul>
              <p class="block-note">未声明的功能对应界面不会出现</p>
            </section>

            <p class="overwrite" v-if="overwriteLine">{{ overwriteLine }}</p>
          </div>

          <div class="query-note-area" :class="{ ok: signatureLine.verified }">
            <p class="signature-line">{{ signatureLine.text }}</p>
            <p class="account-warning" v-if="accountWarning">{{ accountWarning }}</p>
          </div>

          <footer class="query-actions">
            <div class="action-status">
              <span class="status-square"></span>
              <span>AWAITING USER DECISION</span>
            </div>
            <button ref="cancelButtonRef" class="query-button cancel-button" @click="emit('cancel')">
              <span>01</span>取消
            </button>
            <button class="query-button confirm-button" @click="emit('confirm')">
              <span>02</span>安装
            </button>
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.query-mask {
  position: fixed;
  inset: 0;
  z-index: $z-float-dialog;
  background: rgba(0, 0, 0, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
}

.query-dialog {
  width: 520px;
  max-height: 82vh;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  background: #f2f2f2;
  border: 1px solid black;
  box-shadow: 10px 10px 0 rgba(0, 0, 0, 0.3);
}

.query-header {
  flex-shrink: 0;
  display: flex;
  align-items: stretch;
  background: black;
  color: white;

  .query-tag,
  .query-level {
    display: flex;
    flex-direction: column;
    justify-content: center;
    padding: 8px 12px;
    font: 10px $font-en-title;
    line-height: 1.3;

    strong {
      font-size: 15px;
    }
  }

  .query-tag {
    background: $color-warning;
    color: black;
  }

  .query-heading {
    flex: 1;
    display: flex;
    flex-direction: column;
    justify-content: center;
    padding: 8px 12px;

    span {
      font: 9px $font-en-title;
      opacity: 0.6;
    }

    h2 {
      margin: 2px 0 0;
      font: 17px $font-cn-heavy;
    }
  }
}

.query-body {
  flex: 1;
  overflow-y: auto;
  padding: 14px 16px;
}

.plugin-identity {
  margin: 0;
  font: 15px $font-cn-heavy;
}

.plugin-desc {
  margin: 4px 0 0;
  font: 12px $font-cn-bold;
  opacity: 0.55;
}

.block {
  margin-top: 16px;

  .block-title {
    margin: 0 0 6px;
    font: 12px $font-cn-heavy;
    display: flex;
    align-items: center;
    gap: 6px;
  }

  // 数量做成方块而不是括号：扫一眼就知道它要连几个地方
  .block-count {
    min-width: 18px;
    padding: 0 4px;
    background: black;
    color: white;
    font: 11px $font-en-title;
    text-align: center;
  }

  .block-note {
    margin: 6px 0 0;
    font: 11px $font-cn-bold;
    opacity: 0.45;
  }

  .block-empty {
    margin: 0;
    font: 12px $font-cn-bold;
    opacity: 0.5;
  }
}

.host-list {
  margin: 0;
  padding: 0;
  list-style: none;

  li {
    padding: 3px 8px;
    background: white;
    border-left: 3px solid $color-warning;
    font: 12px $font-en-title;

    & + li {
      margin-top: 3px;
    }
  }
}

.capability-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 3px 12px;

  li {
    font: 12px $font-cn-bold;
    display: flex;
    align-items: center;
    gap: 5px;
  }

  .mark {
    width: 12px;
    text-align: center;
    font: 12px $font-en-title;
  }

  // 没有的能力划掉而不是隐藏：用户该知道这个插件不支持什么
  .off {
    opacity: 0.35;
    text-decoration: line-through;
  }

  .cap-detail {
    font: 10px $font-en-title;
    opacity: 0.5;
  }
}

.overwrite {
  margin: 16px 0 0;
  padding: 8px 10px;
  background: rgba($color-warning, 0.18);
  border-left: 3px solid $color-warning;
  font: 12px $font-cn-bold;
}

.query-note-area {
  flex-shrink: 0;
  padding: 10px 16px;
  background: $color-danger;
  color: white;

  // 认证通过就不是警告色，别把正常状态也涂成红的
  &.ok {
    background: #1f7a3d;
  }

  .signature-line {
    margin: 0;
    font: 12px $font-cn-heavy;
  }

  .account-warning {
    margin: 4px 0 0;
    font: 11px $font-cn-bold;
    opacity: 0.9;
  }
}

.query-actions {
  flex-shrink: 0;
  display: flex;
  align-items: stretch;
  border-top: 1px solid black;

  .action-status {
    flex: 1;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 12px;
    font: 9px $font-en-title;
    opacity: 0.5;
  }

  .status-square {
    width: 6px;
    height: 6px;
    background: black;
  }

  .query-button {
    padding: 10px 18px;
    background: transparent;
    border: none;
    border-left: 1px solid black;
    font: 13px $font-cn-bold;
    cursor: pointer;
    transition: all 0.15s;

    span {
      margin-right: 6px;
      font: 9px $font-en-title;
      opacity: 0.5;
    }

    &:hover {
      span { opacity: 0.7; }
    }
  }

  // 取消是不做任何更改的安全默认选项，浅色底用中性黑白反转
  .cancel-button {
    color: black;

    &:hover {
      background: black;
      color: white;
    }
  }

  .confirm-button {
    background: transparent;
    color: #b26a00;

    &:hover {
      background: $color-warning;
      color: black;
    }
  }
}

.install-dialog-enter-active,
.install-dialog-leave-active {
  transition: opacity 0.2s;

  .query-dialog {
    transition: transform 0.2s cubic-bezier(0.3, 0, 0.12, 1);
  }
}

.install-dialog-enter-from,
.install-dialog-leave-to {
  opacity: 0;

  .query-dialog {
    transform: scale(0.94);
  }
}
</style>
