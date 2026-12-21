// 曲库所有权单一提交入口的源码边界：代次推进与删除事件记录只能在 commitOwnership 里发生，曲目表写入只落在已知改库函数里
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SOURCE = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'stores', 'libraryStore.ts'),
  'utf8',
)

interface FunctionChunk {
  name: string
  startLine: number
  endLine: number
  body: string
}

function functionChunks(source: string): FunctionChunk[] {
  const lines = source.split(/\r?\n/)
  const starts: Array<{ name: string; index: number }> = []
  lines.forEach((line, index) => {
    const match = /^  (?:async )?function (\w+)\s*\(/.exec(line)
    if (match) starts.push({ name: match[1], index })
  })
  return starts.map((start, i) => {
    const endIndex = i + 1 < starts.length ? starts[i + 1].index - 1 : lines.length - 1
    return {
      name: start.name,
      startLine: start.index + 1,
      endLine: endIndex + 1,
      body: lines.slice(start.index + 1, endIndex + 1).join('\n'),
    }
  })
}

function lineOf(source: string, index: number): number {
  return source.slice(0, index).split(/\r?\n/).length
}

const TRACK_WRITE_ALLOWED = new Set([
  'mergeTracks',
  'scanFolder',
  'addFiles',
  'importDownloadedFile',
  'rescanAll',
  'verifyTrack',
  'removeAllUnavailable',
  'removeFolder',
  'removeTrack',
  'removeExtraFile',
  'removeDeletedFile',
  'restore',
])

describe('曲库所有权提交入口源码边界', () => {
  it('ownershipGen++ 全文件只出现在 commitOwnership 函数体内', () => {
    const chunks = functionChunks(SOURCE)
    const commit = chunks.find(chunk => chunk.name === 'commitOwnership')
    expect(commit).toBeDefined()
    const hits = [...SOURCE.matchAll(/ownershipGen\s*\+\+/g)].map(match => lineOf(SOURCE, match.index ?? 0))
    expect(hits).toHaveLength(1)
    expect(hits[0]).toBeGreaterThan(commit!.startLine)
    expect(hits[0]).toBeLessThanOrEqual(commit!.endLine)
  })

  it('recordRemoval 除定义外只在 commitOwnership 函数体内调用', () => {
    const chunks = functionChunks(SOURCE)
    const commit = chunks.find(chunk => chunk.name === 'commitOwnership')
    const definition = chunks.find(chunk => chunk.name === 'recordRemoval')
    expect(commit).toBeDefined()
    expect(definition).toBeDefined()
    const hits = [...SOURCE.matchAll(/\brecordRemoval\s*\(/g)].map(match => lineOf(SOURCE, match.index ?? 0))
    expect(hits).toHaveLength(2)
    const outside = hits.filter(line =>
      line !== definition!.startLine
      && !(line > commit!.startLine && line <= commit!.endLine),
    )
    expect(outside).toEqual([])
  })

  it('tracks.value 写入只落在白名单函数里', () => {
    const writePattern = /\btracks\.value\s*=(?!=)|\btracks\.value\.(?:splice|push)\s*\(|\bmergeTracks\s*\(/
    const offenders = functionChunks(SOURCE)
      .filter(chunk => writePattern.test(chunk.body) && !TRACK_WRITE_ALLOWED.has(chunk.name))
      .map(chunk => chunk.name)
    expect(offenders, offenders.join('\n')).toEqual([])
  })
})
