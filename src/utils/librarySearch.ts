import type { Track } from '@/types/track'

// 本地库列表视图的过滤条件：专辑/歌手入口点击进入，对当前选中的任何歌单生效。专辑必须带歌手一起匹配，库内专辑身份就是 名称+歌手（同名专辑不同歌手不能串）
export type LibraryViewFilter =
  | { type: 'artist'; artist: string }
  | { type: 'album'; album: string; artist: string }

// 专辑/歌手聚合按传入列表算（选中哪个歌单就聚合哪个歌单的内容），不绑定整库

export interface AlbumGroup {
  name: string
  artist: string
  tracks: Track[]
}

export function aggregateAlbums(tracks: Track[]): AlbumGroup[] {
  const map = new Map<string, AlbumGroup>()
  for (const track of tracks) {
    // 身份键用 JSON 数组编码：专辑/歌手名是用户数据，任何可出现在名字里的分隔符（双冒号乃至 NUL，插件与本地标签都不禁）都可能被构造出碰撞，JSON 转义保证两段无论什么内容都不会拼出相同的串
    const key = JSON.stringify([track.album, track.artist])
    if (!map.has(key)) {
      map.set(key, { name: track.album, artist: track.artist, tracks: [] })
    }
    map.get(key)!.tracks.push(track)
  }
  return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name))
}

export interface ArtistGroup {
  name: string
  trackCount: number
}

// 一首歌的歌手名单，歌手聚合与歌手过滤共用这一个口径。有结构化 artists（云端曲目）以它为准；本地曲目只有拼接串，按斜杠拆开，"塞壬唱片-MSR / tigerlily / DOT96" 是三个歌手不是一个。拆出重复名去重（同名多次出现只算一次），拆完为空时仍用原串作为歌手名
export function trackArtistNames(track: Track): string[] {
  if (track.artists?.length) return track.artists.map(artist => artist.name)
  const names = [...new Set(track.artist.split('/').map(name => name.trim()).filter(name => name !== ''))]
  return names.length > 0 ? names : [track.artist]
}

export function aggregateArtists(tracks: Track[]): ArtistGroup[] {
  const map = new Map<string, ArtistGroup>()
  for (const track of tracks) {
    for (const name of trackArtistNames(track)) {
      if (!map.has(name)) {
        map.set(name, { name, trackCount: 0 })
      }
      map.get(name)!.trackCount++
    }
  }
  return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name))
}

// 本地库的显示列表过滤：点击过滤与搜索词叠加生效（先点歌手再搜=在该歌手内搜）。搜索是大小写不敏感的子串匹配，空白拆词后每个词都要命中 歌名/歌手/专辑 之一。无任何条件时原引用返回，让 computed 在常态下零开销
export function filterLibraryTracks(
  tracks: Track[],
  query: string,
  filter: LibraryViewFilter | null,
): Track[] {
  const terms = query.toLowerCase().split(/\s+/).filter(term => term !== '')
  if (!filter && terms.length === 0) return tracks
  return tracks.filter(track => {
    if (filter) {
      // 歌手匹配按拆分后的名单查（与聚合同口径），过滤"塞壬唱片-MSR"要能命中拼接串里含它的歌；专辑身份仍是 名称+完整歌手串，不拆
      if (filter.type === 'artist' && !trackArtistNames(track).includes(filter.artist)) return false
      if (filter.type === 'album' && (track.album !== filter.album || track.artist !== filter.artist)) return false
    }
    if (terms.length > 0) {
      const haystack = `${track.title}\n${track.artist}\n${track.album}`.toLowerCase()
      for (const term of terms) {
        if (!haystack.includes(term)) return false
      }
    }
    return true
  })
}
