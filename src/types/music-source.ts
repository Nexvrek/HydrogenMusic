import type { Track } from './track'
import type { LyricData } from './lyrics'

export interface MusicSource {
  id: string
  name: string
  search(query: string): Promise<Track[]>
  getTrackUrl(trackId: string): Promise<string>
  getTrackLyrics(trackId: string): Promise<LyricData | null>
  getTrackCover(trackId: string): Promise<string | null>
}
