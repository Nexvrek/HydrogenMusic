import { describe, expect, it } from 'vitest'
import { buildDownloadFilename } from '@/utils/downloadFilename'

describe('下载文件名', () => {
  it('优先使用平台无关的结构化歌手列表', () => {
    expect(buildDownloadFilename(
      'Operation Pyrite',
      'Artist A / Artist B',
      ['Artist A', 'Artist B'],
      'flac',
    )).toBe('Artist A、Artist B - Operation Pyrite.flac')
  })

  it('缺少结构化歌手时保留展示串但消除路径分隔符', () => {
    expect(buildDownloadFilename(
      'Song/Live\\Mix',
      'AC/DC / Guest\\Singer',
      undefined,
      'mp3',
    )).toBe('AC／DC ／ Guest＼Singer - Song／Live＼Mix.mp3')
  })

  it('兼容实际多歌手展示串中的斜杠', () => {
    expect(buildDownloadFilename(
      "Open The Door (That's Not My Neighbor Song) (feat. DayumDahlia)",
      'LongestSoloEver / DayumDahlia',
      undefined,
      'mp3',
    )).toBe("LongestSoloEver ／ DayumDahlia - Open The Door (That's Not My Neighbor Song) (feat. DayumDahlia).mp3")
  })

  it('结构化歌手名自身包含斜杠时也不会形成路径', () => {
    expect(buildDownloadFilename(
      'Track',
      'fallback',
      ['AC/DC', 'A\\B'],
      'aac',
    )).toBe('AC／DC、A＼B - Track.aac')
  })

  it('保留曲名中的连续点', () => {
    expect(buildDownloadFilename(
      'Wait..',
      'Artist',
      ['Artist'],
      'mp3',
    )).toBe('Artist - Wait...mp3')
  })
})
