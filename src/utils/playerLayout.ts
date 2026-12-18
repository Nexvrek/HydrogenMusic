const PLAYER_FRAME_HEIGHT_RATIO = 0.42
const PLAYER_LYRIC_FIXED_INSETS = 130

export function theoreticalLyricWidth(viewportWidth: number, viewportHeight: number): number {
  return viewportWidth - viewportHeight * PLAYER_FRAME_HEIGHT_RATIO - PLAYER_LYRIC_FIXED_INSETS
}

export function shouldCollapsePlayerFrame(viewportWidth: number, viewportHeight: number): boolean {
  return theoreticalLyricWidth(viewportWidth, viewportHeight) < viewportWidth * 0.5
}
