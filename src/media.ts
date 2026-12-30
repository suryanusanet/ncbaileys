import { downloadMediaMessage } from 'baileys'
import { uploadMedia } from './utils'

const DOWNLOAD_ATTEMPTS = 2

const DEFAULT_NAMES: Record<string, string> = {
  imageMessage: 'image',
  videoMessage: 'video',
  audioMessage: 'audio',
  stickerMessage: 'sticker',
  documentMessage: 'document',
}

/** Cari node media di dalam pesan, termasuk pesan sementara dan dokumen berketerangan. */
export function findMediaNode(message: any) {
  let content = message
  for (let i = 0; i < 5; i++) {
    const inner = (
      content?.ephemeralMessage ?? content?.documentWithCaptionMessage
    )?.message
    if (!inner) {
      break
    }
    content = inner
  }
  for (const key of Object.keys(DEFAULT_NAMES)) {
    if (content?.[key]) {
      return { key, node: content[key] }
    }
  }
  return null
}

/**
 * Unduh media pesan lalu isi `id` media service pada salinan yang dipublikasikan. Bila gagal, `id`
 * dibiarkan kosong: pesan tetap dipublikasikan dan processor memberi tahu agent.
 */
export async function attachMedia(
  message: any,
  published: any,
  download: (message: any) => Promise<Buffer> = (m) =>
    downloadMediaMessage(m, 'buffer', {}),
  upload: (media: any) => Promise<{ id: string }> = uploadMedia,
) {
  const source = findMediaNode(message.message)
  const target = findMediaNode(published.message)
  if (!source || !target) {
    return
  }
  const { key, node } = source
  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt++) {
    try {
      const media = await upload({
        name: (key === 'documentMessage' && node.fileName) || DEFAULT_NAMES[key],
        mimeType: node.mimetype,
        buffer: await download(message),
      })
      target.node.id = media.id
      return
    } catch (error) {
      console.log(
        `Error downloading ${key} ${message.key?.id} (attempt ${attempt}): `,
        error,
      )
    }
  }
}
