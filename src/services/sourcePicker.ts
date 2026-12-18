// 来源协议 → 怎么取到一个值，收口在这里。
// plugin-dialog 自己就是跨平台适配层（各 OS 调各自的原生对话框），所以这里不再包一层 OS 分支。
// 将来加 sftp 远程浏览器这类"不是 OS 对话框"的选择器时，并列挂进 pickSource 的分支即可，面板那边不用改：它只认协议值和 pickable 标志。
import { open } from '@tauri-apps/plugin-dialog'
import { VIDEO_EXTENSIONS } from '@/services/offlineMvImport'

/** 来源协议。sftp/ftp/磁力这些先留位不实现，选中即明确告知，不假装支持 */
export type SourceProtocol = 'https' | 'file'

export interface ProtocolOption {
  value: SourceProtocol
  /** 下拉里显示的协议前缀 */
  label: string
  /** 输入框占位提示 */
  placeholder: string
  /** 输入框下方的一行说明，负责把能力边界讲清楚 */
  hint: string
  /** 有没有配套的"选一个"对话框。false 就是纯手输 */
  pickable: boolean
}

export const SOURCE_PROTOCOLS: ProtocolOption[] = [
  {
    value: 'https',
    label: 'http(s)://',
    placeholder: '粘贴视频页地址或视频直链',
    // 预期说明：播放器不认识任何具体平台，只会通用地扫页面里的视频地址，分片流和需要接口签名的站点大概率扫不出来
    hint: '会抓取这个页面、找出其中的视频地址。播放器不认识任何具体平台，需要登录的站点请在高级选项里配凭证',
    pickable: false,
  },
  {
    value: 'file',
    label: 'file:///',
    placeholder: '选择本地视频文件，也可以直接粘贴路径',
    hint: '使用本机已有的视频文件，不会复制到别处',
    pickable: true,
  },
]

export function protocolOption(protocol: SourceProtocol): ProtocolOption {
  const found = SOURCE_PROTOCOLS.find(p => p.value === protocol)
  if (found === undefined) throw new Error(`未知的来源协议: ${protocol}`)
  return found
}

/**
 * 按协议取一个来源值填回输入框。返回 null 表示用户放弃了选择，这不是错误，调用方保持输入框原样即可。https 没有配套对话框，一律手输，所以也返回 null。
 */
export async function pickSource(protocol: SourceProtocol): Promise<string | null> {
  if (protocol === 'file') {
    const selected = await open({
      multiple: false,
      title: '选择视频文件',
      filters: [{ name: '视频文件', extensions: VIDEO_EXTENSIONS }],
    })
    return typeof selected === 'string' ? selected : null
  }
  return null
}
