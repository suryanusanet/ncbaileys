import { Context } from 'hono'
import axios from 'axios'
import { v4 as uuidv4 } from 'uuid'
import path from 'path'
import fs from 'fs/promises'
import {
  LOG_DIR,
  MEDIA_BASE_URL,
  SEND_RESPONSE_TEMPLATE,
  TYPING_MAX_MS,
  TYPING_MIN_MS,
  TYPING_MS_PER_CHAR,
} from './config'
import { sock, sockReady } from './socket.service'
import { uploadMedia } from './utils'
import { loadMessage } from './valkey-mongo-store'

const PRESENCE_TYPES = [
  'available',
  'unavailable',
  'composing',
  'recording',
  'paused',
]

function toJid(to: string) {
  return to.endsWith('@g.us') ? to : `${to}@s.whatsapp.net`
}

// Show "typing..." to the recipient for a duration based on text length.
// Failures are only logged so they never block sending the message.
async function simulateTyping(phoneId: string, to: string, text = '') {
  if (TYPING_MAX_MS <= 0) {
    return
  }
  const duration = Math.min(
    Math.max(text.length * TYPING_MS_PER_CHAR, TYPING_MIN_MS),
    TYPING_MAX_MS,
  )
  try {
    await sock[phoneId].presenceSubscribe(to)
    await sock[phoneId].sendPresenceUpdate('composing', to)
    await new Promise((resolve) => setTimeout(resolve, duration))
    await sock[phoneId].sendPresenceUpdate('paused', to)
  } catch (error) {
    console.log('Error sending typing presence: ', error)
  }
}

const WA_CHECK_TTL_MS = 24 * 60 * 60 * 1000
const waCheckCache: Record<string, { exists: boolean; expiresAt: number }> = {}

// Sending to numbers that are not on WhatsApp is a strong spam signal,
// so check (and cache) registration before sending to an individual chat.
// Fails open: if the check itself errors, the message is still sent.
async function isOnWhatsApp(phoneId: string, jid: string) {
  if (jid.endsWith('@g.us')) {
    return true
  }
  const cached = waCheckCache[jid]
  if (cached && cached.expiresAt > Date.now()) {
    return cached.exists
  }
  try {
    const [result] = (await sock[phoneId].onWhatsApp(jid)) ?? []
    const exists = !!result?.exists
    waCheckCache[jid] = { exists, expiresAt: Date.now() + WA_CHECK_TTL_MS }
    return exists
  } catch (error) {
    console.log('Error checking whatsapp number: ', error)
    return true
  }
}

// Media is either a public link (WABA style) or an id in the media service
async function loadMedia(media: { id?: string; link?: string }) {
  if (media.link) {
    return { url: media.link }
  }
  const mediaUrlResponse = await axios.get(
    `${MEDIA_BASE_URL}/${media.id}/${media.id}.json`,
  )
  const mediaResponse = await axios.get(mediaUrlResponse.data.url, {
    responseType: 'arraybuffer',
  })
  return Buffer.from(mediaResponse.data)
}

// Seperti loadMedia, ditambah mimetype (dibutuhkan audio: voice note memakai ogg/opus)
async function loadMediaWithMime(media: {
  id?: string
  link?: string
  mime_type?: string
}) {
  if (media.link) {
    const ext = path.extname(new URL(media.link).pathname).toLowerCase()
    const byExt: Record<string, string> = {
      '.ogg': 'audio/ogg; codecs=opus',
      '.opus': 'audio/ogg; codecs=opus',
      '.mp3': 'audio/mpeg',
      '.m4a': 'audio/mp4',
      '.aac': 'audio/aac',
      '.webp': 'image/webp',
    }
    return {
      data: { url: media.link },
      mimetype: media.mime_type ?? byExt[ext] ?? 'audio/mp4',
    }
  }
  const mediaUrlResponse = await axios.get(
    `${MEDIA_BASE_URL}/${media.id}/${media.id}.json`,
  )
  const mediaResponse = await axios.get(mediaUrlResponse.data.url, {
    responseType: 'arraybuffer',
  })
  return {
    data: Buffer.from(mediaResponse.data),
    mimetype: String(
      mediaUrlResponse.data.mime_type || media.mime_type || 'audio/mp4',
    ),
  }
}

// kontak format WhatsApp Cloud API -> vCard
function toVCard(contact: any) {
  const name = contact?.name?.formatted_name || contact?.name?.first_name || ''
  const lines = ['BEGIN:VCARD', 'VERSION:3.0', `FN:${name}`]
  for (const p of contact?.phones ?? []) {
    const waid = p.wa_id ? `;waid=${p.wa_id}` : ''
    lines.push(
      `TEL;type=${(p.type || 'CELL').toUpperCase()}${waid}:${p.phone || p.wa_id || ''}`,
    )
  }
  lines.push('END:VCARD')
  return { displayName: name, vcard: lines.join('\n') }
}

export async function postPresence(c: Context) {
  const phoneId = c.req.param('phoneId')
  if (!sockReady[phoneId]) {
    return c.json({ message: 'socket is not ready' }, 500)
  }
  const payload = await c.req.json()
  if (!PRESENCE_TYPES.includes(payload.type)) {
    return c.json(
      { message: `type must be one of: ${PRESENCE_TYPES.join(', ')}` },
      400,
    )
  }
  const isChatPresence = ['composing', 'recording', 'paused'].includes(
    payload.type,
  )
  if (isChatPresence && !payload.to) {
    return c.json({ message: `to is required for type ${payload.type}` }, 400)
  }
  const to = payload.to ? toJid(payload.to) : undefined
  try {
    if (isChatPresence) {
      await sock[phoneId].presenceSubscribe(to!)
    }
    await sock[phoneId].sendPresenceUpdate(payload.type, to)
  } catch (error) {
    console.log('Error sending presence: ', error)
    return c.json({ message: 'Failed to send presence' }, 500)
  }
  return c.json({ success: true })
}

export async function getMediaUrl(c: Context) {
  const mediaId = c.req.param('mediaId')
  try {
    const response = await axios.get(
      `${MEDIA_BASE_URL}/${mediaId}/${mediaId}.json`,
    )
    return c.json(response.data)
  } catch (error) {
    console.log('Error fetching media: ', error)
    return c.json({ message: 'Failed to fetch media' }, 500)
  }
}

export async function postMedia(c: Context) {
  const formData = await c.req.formData()
  const fileData = formData.get('file') as File
  const media = await uploadMedia({
    name: fileData.name,
    mimeType: fileData.type,
    buffer: Buffer.from(await fileData.arrayBuffer()),
  })
  return c.json(media)
}

export async function postMessage(c: Context) {
  const uuid = uuidv4()
  const timestamp = new Date().getTime()
  const phoneId = c.req.param('phoneId')

  const headerFilePath = path.join(
    LOG_DIR,
    `${phoneId}-header-${timestamp}-${uuid}.txt`,
  )
  const bodyFilePath = path.join(
    LOG_DIR,
    `${phoneId}-request-body-${timestamp}-${uuid}.txt`,
  )

  const headers: any = {}
  for (const [header, value] of c.req.raw.headers) {
    headers[header] = value
  }
  await fs.writeFile(
    headerFilePath,
    Buffer.from(JSON.stringify(headers, null, 2)),
  )

  const bodyBuffer = await c.req.arrayBuffer()
  await fs.writeFile(bodyFilePath, Buffer.from(bodyBuffer))

  if (!sockReady[phoneId]) {
    return c.json({ message: 'socket is not ready' }, 500)
  }

  const payload = await c.req.json()
  let sent = null
  let quoted = null
  const to = toJid(payload.to)
  if (!(await isOnWhatsApp(phoneId, to))) {
    return c.json(
      {
        error: {
          message: `${payload.to} is not registered on WhatsApp`,
          code: 131026,
        },
      },
      404,
    )
  }
  if (payload.context?.message_id) {
    quoted = await loadMessage(to, payload.context.message_id)
  }
  if (payload.typing !== false) {
    const typingText =
      payload.text?.body ??
      payload.image?.caption ??
      payload.video?.caption ??
      payload.document?.caption
    await simulateTyping(phoneId, to, typingText)
  }
  try {
    if (payload.type == 'text') {
      if (quoted) {
        console.log('quoted message:')
        console.log(JSON.stringify(quoted, null, 2))
        console.log('-- eof quoted message --')
        sent = await sock[phoneId].sendMessage(
          to,
          {
            text: payload.text.body,
          },
          { quoted },
        )
      } else {
        sent = await sock[phoneId].sendMessage(to, {
          text: payload.text.body,
        })
      }
    } else if (payload.type == 'image') {
      try {
        const media = await loadMedia(payload.image)
        if (quoted) {
          sent = await sock[phoneId].sendMessage(
            `${payload.to}@s.whatsapp.net`,
            {
              image: media,
              caption: payload.image.caption,
            },
            { quoted },
          )
        } else {
          sent = await sock[phoneId].sendMessage(to, {
            image: media,
            caption: payload.image.caption,
          })
        }
      } catch (error) {
        console.log('Error fetching media: ', error)
        return c.json({ message: 'Failed to fetch media' }, 500)
      }
    } else if (payload.type == 'video') {
      try {
        const media = await loadMedia(payload.video)
        if (quoted) {
          sent = await sock[phoneId].sendMessage(
            `${payload.to}@s.whatsapp.net`,
            {
              video: media,
              caption: payload.video.caption,
              gifPlayback: true,
            },
            { quoted },
          )
        } else {
          sent = await sock[phoneId].sendMessage(to, {
            video: media,
            caption: payload.video.caption,
            gifPlayback: true,
          })
        }
      } catch (error) {
        console.log('Error fetching media: ', error)
        return c.json({ message: 'Failed to fetch media' }, 500)
      }
    } else if (payload.type == 'document') {
      try {
        const media = await loadMedia(payload.document)
        if (quoted) {
          sent = await sock[phoneId].sendMessage(
            to,
            {
              document: media,
              caption: payload.document.caption,
              fileName: payload.document.filename,
            },
            { quoted },
          )
        } else {
          sent = await sock[phoneId].sendMessage(to, {
            document: media,
            caption: payload.document.caption,
            fileName: payload.document.filename,
          })
        }
      } catch (error) {
        console.log('Error fetching media: ', error)
        return c.json({ message: 'Failed to fetch media' }, 500)
      }
    } else if (payload.type == 'audio' || payload.type == 'sticker') {
      let media
      try {
        media = await loadMediaWithMime(payload[payload.type])
      } catch (error) {
        console.log('Error fetching media: ', error)
        return c.json({ message: 'Failed to fetch media' }, 500)
      }
      const content =
        payload.type == 'audio'
          ? {
              audio: media.data,
              mimetype: media.mimetype,
              // ogg/opus dikirim sebagai voice note
              ptt: media.mimetype.startsWith('audio/ogg'),
            }
          : { sticker: media.data }
      sent = await sock[phoneId].sendMessage(
        to,
        content,
        quoted ? { quoted } : {},
      )
    } else if (payload.type == 'location') {
      sent = await sock[phoneId].sendMessage(
        to,
        {
          location: {
            degreesLatitude: Number(payload.location.latitude),
            degreesLongitude: Number(payload.location.longitude),
            name: payload.location.name,
            address: payload.location.address,
          },
        },
        quoted ? { quoted } : {},
      )
    } else if (payload.type == 'contacts') {
      const cards = (payload.contacts ?? []).map(toVCard)
      if (cards.length === 0) {
        return c.json({ message: 'contacts is empty' }, 400)
      }
      sent = await sock[phoneId].sendMessage(
        to,
        {
          contacts: {
            displayName:
              cards.length === 1
                ? cards[0].displayName
                : `${cards.length} kontak`,
            contacts: cards.map((card: any) => ({ vcard: card.vcard })),
          },
        },
        quoted ? { quoted } : {},
      )
    } else if (payload.type == 'reaction') {
      if (!payload.reaction?.message_id) {
        return c.json({ message: 'reaction.message_id is required' }, 400)
      }
      sent = await sock[phoneId].sendMessage(to, {
        react: {
          text: payload.reaction.emoji ?? '',
          key: {
            remoteJid: to,
            id: payload.reaction.message_id,
            fromMe: payload.reaction.from_me === true,
          },
        },
      })
    } else {
      return c.json({ message: 'unable to proceed' }, 402)
    }
  } catch (error: any) {
    // error Baileys dikembalikan sebagai JSON (bukan halaman 500 Hono) agar klien bisa membacanya
    console.log('Error sending message: ', error)
    return c.json({ error: { message: `${error?.message ?? error}` } }, 500)
  }

  const response = JSON.parse(SEND_RESPONSE_TEMPLATE)
  response.contacts[0].input = payload.to
  response.contacts[0].wa_id = payload.to
  response.messages[0].id = sent.key.id

  console.log(sent)
  console.log(response)
  return c.json(response)
}
