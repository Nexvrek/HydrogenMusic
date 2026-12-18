import { describe, expect, it } from 'vitest'
import { formatWindowTitle } from '@/composables/useWindowTitle'
import type { Track } from '@/types/track'

const localTrack: Track = {
  id: '1',
  title: '牵丝戏',
  artist: '银临',
  album: '腐草为萤',
  duration: 240,
  filePath: 'C:\\music\\song.flac',
  source: 'local',
}

describe('formatWindowTitle', () => {
  it('未加载态回落应用名', () => {
    expect(formatWindowTitle(null)).toBe('HydrogenMusic')
  })

  it('歌名与歌手用短横线连接', () => {
    expect(formatWindowTitle(localTrack)).toBe('牵丝戏 - 银临')
  })

  it('没有歌手时只留歌名', () => {
    expect(formatWindowTitle({ ...localTrack, artist: '' })).toBe('牵丝戏')
  })

  it('歌手只有空白等同于没有歌手', () => {
    expect(formatWindowTitle({ ...localTrack, artist: '   ' })).toBe('牵丝戏')
  })

  // 空标题挂在任务栏上什么也说明不了，不如显示应用名
  it('标题为空或只有空白时回落应用名', () => {
    expect(formatWindowTitle({ ...localTrack, title: '' })).toBe('HydrogenMusic')
    expect(formatWindowTitle({ ...localTrack, title: '  ' })).toBe('HydrogenMusic')
  })

  // 云端曲目的歌手是结构化数组，多位歌手按契约用斜杠连接
  it('云端曲目取结构化歌手列表', () => {
    const cloudTrack: Track = {
      ...localTrack,
      artist: '',
      source: 'demo',
      filePath: '',
      artists: [
        { id: '10', name: '初音ミク' },
        { id: '11', name: '鏡音リン' },
      ],
    }
    expect(formatWindowTitle(cloudTrack)).toBe('牵丝戏 - 初音ミク / 鏡音リン')
  })
})
