/**
 * 播放发起来源：这次播放是谁让它开始的。
 *
 * 它与 desiredPlaying（用户想不想播）是正交的两条轴，那条管"要不要出声"，这条管"这次出声是谁的意思"。别用四个符号分头表达来源：playTrack 的 userIntent、导航函数的 userInitiated、playTrack 的 notifyFailure、模块级的 replayingCurrent 会互相推导又互不同步，模块级标记尤其容易出 bug：它设在 await 之前、活得比那次调用久，旧代次在门口就 return 了、走不到清除点，下一次失败读到的是上一次留下的标记。
 *
 * 跨 await 的一次性事实，要么随调用栈走，要么带代次自证身份，绝不放模块级 let。preparingTask 那种带 gen 加曲目身份的令牌走的是后一条，本类型走的是前一条。
 *
 * 判定一律走本文件的谓词，别在各处手写 kind 列表。谓词全是类型谓词（origin is ...），这样分流之后编译器能把剩下的分支收窄，靠类型而不是靠人推理去删那些恒真的守卫。
 *
 * 三件编译器守不住的事，改这一块之前先知道：选错 kind，把点名播放写成传输键照样编过，只能靠 playerStore 那张行为回归网兜；新入口图省事复用一个现成的 surface 而不新增，没有任何机制能发现；加变体时给谓词填错布尔，never 穷尽只保证每个谓词都被点名，管不了填得对不对，那由 tests/playOrigin.test.ts 里的关系不变式兜。
 */

/** 播放是从哪个界面发起的。用户驱动的两种来源共享这一个集合，不按 kind 拆成两份：队列面板点别的行是点名播放、点当前行是从头重播，同一个面两边都要出现，拆开的前提根本不成立。前七个是传输键那一类，后四个是点名播放那一类，但类型上不做这个区分。播放全部单列出来是因为它点的是一个列表不是某一首歌，将来失败通知策略可能要跟点单曲分开。 */
export const PLAY_SURFACES = [
  'main-player',
  'widget',
  'mini-player',
  'tray-menu',
  'thumbbar',
  'media-session',
  'shortcut',
  'library-list',
  'library-play-all',
  'cloud-list',
  'queue-panel',
] as const
export type PlaySurface = (typeof PLAY_SURFACES)[number]

/** 值集合与类型写在一处，照 CLOUD_SOURCE_LISTS 的规矩来。测试拿它当变体总数的绊线 */
export const PLAY_ORIGIN_KINDS = [
  'user-pick',
  'user-transport',
  'auto-advance',
  'failure-advance',
  'auto-replay',
  'auto-resume',
] as const
export type PlayOriginKind = (typeof PLAY_ORIGIN_KINDS)[number]

/** auto-resume 是唯一横跨"同曲接着放"与"换一首接着放"的来源，reason 把这两半分开。fulfill 与 preload-fallback 是同一首歌继续，release-restore 是删除失败还原回原曲，queue-change 是队列被改动之后顺延到另一首。将来"兑现意图时解析失败要停在原曲报错而不是前进"这类需求就靠它区分。 */
export type AutoResumeReason = 'fulfill' | 'preload-fallback' | 'release-restore' | 'queue-change'

/** 注意 auto-resume 不蕴含"熔断计数为零"。删当前曲的续播与删除失败的还原都可能带着大于零的计数进来，想从这个变体推出熔断状态会踩坑。熔断预算的重置是各调用方自己的事，本类型不管。 */
export type PlayOrigin =
  | { kind: 'user-pick'; surface: PlaySurface }
  | { kind: 'user-transport'; surface: PlaySurface }
  | { kind: 'auto-advance' }
  | { kind: 'failure-advance' }
  | { kind: 'auto-replay' }
  | { kind: 'auto-resume'; reason: AutoResumeReason }

export type UserOrigin = Extract<PlayOrigin, { kind: 'user-pick' | 'user-transport' }>

/** 导航函数收的是子集不是全联合，这不是洁癖。isNaturalEnd 与 isFailureChainStep 互斥但不穷尽,auto-replay 与 auto-resume 在两者上都是假；playNext 队尾那段正好按这两个谓词分流，真让第四种变体进去的话两个分支都不成立，会静默掉进下标回卷，不报编译错也不报运行时错。收成子集，那个人在调用点就被拦下。PrevOrigin 只有两个成员还白捡一个好处：失败链在上面提前分流之后，后面的分支里 origin 静态可证只可能是 user-transport。 */
export type NextOrigin = Extract<
  PlayOrigin,
  { kind: 'user-transport' | 'auto-advance' | 'failure-advance' }
>
export type PrevOrigin = Extract<PlayOrigin, { kind: 'user-transport' | 'failure-advance' }>

/** 三个无参来源做成常量省得到处写字面量。它们是只读的，共享同一个对象没问题 */
export const AUTO_ADVANCE = { kind: 'auto-advance' } as const
export const FAILURE_ADVANCE = { kind: 'failure-advance' } as const
export const AUTO_REPLAY = { kind: 'auto-replay' } as const

/** 用户驱动。它同时决定三件事：提交播放意图、清掉顺序模式的结束闩、作废在线 MV 那次代按暂停的恢复权。注意 MV 代按还有别的失效点（来源自动恢复重选当前曲、删到空队列、清空队列都直接作废它），本谓词不是它唯一的裁决者，别照着起个 keepsMvProxy 的名字，那会让人以为是。 */
export function isUserDriven(origin: PlayOrigin): origin is UserOrigin {
  switch (origin.kind) {
    case 'user-pick':
    case 'user-transport':
      return true
    case 'auto-advance':
    case 'failure-advance':
    case 'auto-replay':
    case 'auto-resume':
      return false
    default: {
      const exhaustive: never = origin
      return exhaustive
    }
  }
}

/** 失败要不要弹通知。只有用户点名某一首歌时才弹，按传输键切歌落到坏曲要安静。这个集合与 isNamedTrackPick 相同，但两者是两件事，见那边的说明。 */
export function notifiesFailure(
  origin: PlayOrigin,
): origin is Extract<PlayOrigin, { kind: 'user-pick' }> {
  switch (origin.kind) {
    case 'user-pick':
      return true
    case 'user-transport':
    case 'auto-advance':
    case 'failure-advance':
    case 'auto-replay':
    case 'auto-resume':
      return false
    default: {
      const exhaustive: never = origin
      return exhaustive
    }
  }
}

/** 用户点名了这一首。single 模式靠它决定失败时熔不熔断：用户指名要听这首，放不出来就停下报错，不擅自换歌。与 notifiesFailure 集合相同但不是一回事，那个管"要不要告诉用户"，这个管"要不要停"。想象一个"按下一首失败也给个提示"的需求就知道该分开，那个需求绝不该顺手改掉 single 的熔断规则。 */
export function isNamedTrackPick(
  origin: PlayOrigin,
): origin is Extract<PlayOrigin, { kind: 'user-pick' }> {
  switch (origin.kind) {
    case 'user-pick':
      return true
    case 'user-transport':
    case 'auto-advance':
    case 'failure-advance':
    case 'auto-replay':
    case 'auto-resume':
      return false
    default: {
      const exhaustive: never = origin
      return exhaustive
    }
  }
}

/** single 模式自然播完之后的原地重播。失败处理靠它区分"重播失败"与"切歌落到坏曲" */
export function isReplayOfCurrent(
  origin: PlayOrigin,
): origin is Extract<PlayOrigin, { kind: 'auto-replay' }> {
  switch (origin.kind) {
    case 'auto-replay':
      return true
    case 'user-pick':
    case 'user-transport':
    case 'auto-advance':
    case 'failure-advance':
    case 'auto-resume':
      return false
    default: {
      const exhaustive: never = origin
      return exhaustive
    }
  }
}

/** 失败递进链的下一步。这个变体存在的意义是把熔断计数从判据里赶出去：熔断计数不能当成第二个来源判别式："这次调用是自然结束来的还是失败链来的"，该由本类型表达，调用方不能拿计数反推来源。 */
export function isFailureChainStep(
  origin: PlayOrigin,
): origin is Extract<PlayOrigin, { kind: 'failure-advance' }> {
  switch (origin.kind) {
    case 'failure-advance':
      return true
    case 'user-pick':
    case 'user-transport':
    case 'auto-advance':
    case 'auto-replay':
    case 'auto-resume':
      return false
    default: {
      const exhaustive: never = origin
      return exhaustive
    }
  }
}

/** 一首歌自己播完了。与 isFailureChainStep 互斥，但两者的并集不是"所有非用户来源" */
export function isNaturalEnd(
  origin: PlayOrigin,
): origin is Extract<PlayOrigin, { kind: 'auto-advance' }> {
  switch (origin.kind) {
    case 'auto-advance':
      return true
    case 'user-pick':
    case 'user-transport':
    case 'failure-advance':
    case 'auto-replay':
    case 'auto-resume':
      return false
    default: {
      const exhaustive: never = origin
      return exhaustive
    }
  }
}
