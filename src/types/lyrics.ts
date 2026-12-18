export interface LyricLine {
  time: number
  text: string
  translation?: string
  romanization?: string
}

export type LyricAvailability =
  | 'available'
  | 'instrumental'
  | 'uncollected'
  | 'unavailable'
  | 'malformed'

export interface LyricData {
  availability: LyricAvailability
  lines: LyricLine[]
  hasTranslation: boolean
  hasRomanization: boolean
}

export type LyricKind = 'original' | 'translation' | 'romanization'

export interface ManagedLyricTrack {
  content: string | null
  exists: boolean
  unreadable: boolean
  error: string | null
}

export interface ManagedLyricBundle {
  lyricKey: string
  usable: boolean
  original: ManagedLyricTrack
  translation: ManagedLyricTrack
  romanization: ManagedLyricTrack
}
