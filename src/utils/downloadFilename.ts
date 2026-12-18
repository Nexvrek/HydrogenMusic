// 平台无关的下载文件名构造：展示字符串可包含路径分隔符，落盘名必须先消除其路径语义。

function replacePathSeparators(value: string): string {
  return value.replace(/\//g, '／').replace(/\\/g, '＼').trim()
}

export function buildDownloadFilename(
  title: string,
  artist: string,
  artistNames: string[] | undefined,
  extension: string,
): string {
  const structuredArtists = artistNames
    ?.map(replacePathSeparators)
    .filter(Boolean)
  const safeArtist = structuredArtists?.length
    ? structuredArtists.join('、')
    : replacePathSeparators(artist)
  const safeTitle = replacePathSeparators(title)
  return `${safeArtist || '未知歌手'} - ${safeTitle || '未知歌曲'}.${extension}`
}
