// 把插件给的二维码图片（base64）解回文本，好让登录面板统一用本地出图的样式。
//
// 平台无关：宿主不认识码里写的是什么，只是把图还原成它编码的那段文本；解不出来（图太糊、不是二维码）返回 null，由调用方决定怎么办。

import jsQR from 'jsqr'

/** 二维码图片的边长上限。真实的登录码几百像素，超过这个数就不是正经二维码。
 *  必须在画到 canvas 之前拦：canvas 按原尺寸分配、jsQR 再按面积分配三份矩阵并在主线程同步扫，一张压得很小的 8192×8192 纯色 PNG 就能吃掉几百 MB 并卡住界面 */
export const MAX_QR_IMAGE_SIDE = 2048

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('二维码图片无法解码'))
    image.src = src
  })
}

export async function decodeQrImage(base64: string): Promise<string | null> {
  // 图片格式由浏览器按内容识别，MIME 写 png 即可
  const image = await loadImage(`data:image/png;base64,${base64}`)
  if (image.naturalWidth > MAX_QR_IMAGE_SIDE || image.naturalHeight > MAX_QR_IMAGE_SIDE) {
    throw new Error(`二维码图片尺寸 ${image.naturalWidth}×${image.naturalHeight} 超出上限`)
  }
  const canvas = document.createElement('canvas')
  canvas.width = image.naturalWidth
  canvas.height = image.naturalHeight
  const context = canvas.getContext('2d')
  if (!context) return null
  context.drawImage(image, 0, 0)
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height)
  const code = jsQR(pixels.data, pixels.width, pixels.height)
  return code && code.data.length > 0 ? code.data : null
}
