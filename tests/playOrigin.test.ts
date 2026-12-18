import { describe, it, expect } from 'vitest'
import {
  AUTO_ADVANCE,
  AUTO_REPLAY,
  FAILURE_ADVANCE,
  PLAY_ORIGIN_KINDS,
  isFailureChainStep,
  isNamedTrackPick,
  isNaturalEnd,
  isReplayOfCurrent,
  isUserDriven,
  notifiesFailure,
  type PlayOrigin,
} from '@/types/playOrigin'

// 这里刻意不写"六个变体乘六个谓词"的真值表：那测的是隔壁文件里的同一张表，抄错一遍两边一起错，抄对了也只证明转录准确。有价值的是谓词之间的关系，那些关系是 playerStore 里的分流逻辑真正依赖的东西，加变体时最容易破的也是它们。

/** 每个 kind 一个代表值。下面第一条用例保证它不会漏掉新变体 */
const SAMPLES: PlayOrigin[] = [
  { kind: 'user-pick', surface: 'library-list' },
  { kind: 'user-transport', surface: 'main-player' },
  AUTO_ADVANCE,
  FAILURE_ADVANCE,
  AUTO_REPLAY,
  { kind: 'auto-resume', reason: 'fulfill' },
]

function kindsWhere(predicate: (origin: PlayOrigin) => boolean): string[] {
  return SAMPLES.filter(predicate).map(origin => origin.kind).sort()
}

describe('播放来源的谓词关系', () => {
  it('样本覆盖全部变体，加了新 kind 这条先红', () => {
    expect(SAMPLES.map(origin => origin.kind).sort()).toEqual([...PLAY_ORIGIN_KINDS].sort())
    expect(PLAY_ORIGIN_KINDS).toHaveLength(6)
  })

  it('弹通知与点名熔断都不超出用户驱动的范围', () => {
    const userDriven = new Set(kindsWhere(isUserDriven))
    for (const kind of kindsWhere(notifiesFailure)) expect(userDriven.has(kind)).toBe(true)
    for (const kind of kindsWhere(isNamedTrackPick)) expect(userDriven.has(kind)).toBe(true)
  })

  it('三个自动谓词两两不相交，且都落在用户驱动之外', () => {
    const groups = [
      kindsWhere(isNaturalEnd),
      kindsWhere(isFailureChainStep),
      kindsWhere(isReplayOfCurrent),
    ]
    const flat = groups.flat()
    expect(new Set(flat).size).toBe(flat.length)
    for (const kind of flat) expect(kind.startsWith('user-')).toBe(false)
  })

  /**
   * 这三个谓词加起来不等于"所有非用户来源"。
   * playNext 队尾那段按其中两个分流，真让 auto-replay 或 auto-resume 进去的话两个分支都不成立，会静默掉进下标回卷。导航函数收子集类型就是为了拦住它，这条把"为什么要收子集"钉成可执行的文档。
   */
  it('三个自动谓词的并集不等于全部非用户来源，所以导航函数必须收子集', () => {
    const covered = new Set([
      ...kindsWhere(isNaturalEnd),
      ...kindsWhere(isFailureChainStep),
      ...kindsWhere(isReplayOfCurrent),
    ])
    const uncovered = SAMPLES
      .filter(origin => !isUserDriven(origin) && !covered.has(origin.kind))
      .map(origin => origin.kind)
    expect(uncovered).toEqual(['auto-resume'])
  })

  it('每个变体在用户驱动这条轴上都有确定归属', () => {
    expect(kindsWhere(isUserDriven)).toEqual(['user-pick', 'user-transport'])
  })
})
