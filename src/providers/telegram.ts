import { HTTPException } from 'hono/http-exception'
import { timingSafeEqual } from 'hono/utils/buffer'
import { z } from 'zod'
import { parseJson, type ProviderDelivery } from '../provider.ts'
import type { WorkerEnv } from '../webhook.ts'

const updateSchema = z.looseObject({ update_id: z.number().int().nonnegative() })
const messageTypes = ['message', 'edited_message', 'channel_post', 'edited_channel_post'] as const

const photoSizeSchema = z.object({
  file_id: z.string(),
  file_size: z.number().int().optional(),
  width: z.number().int().optional(),
  height: z.number().int().optional(),
})

const documentSchema = z.object({
  file_id: z.string(),
  file_name: z.string().optional(),
  mime_type: z.string().optional(),
  file_size: z.number().int().optional(),
})

const messageSchema = z.object({
  message_id: z.number().int(),
  chat: z.object({ id: z.number().int() }),
  from: z.object({ id: z.number().int() }).optional(),
  text: z.string().optional(),
  caption: z.string().optional(),
  photo: z.array(photoSizeSchema).optional(),
  document: documentSchema.optional(),
})

const IMAGE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic', 'heif', 'avif', 'bmp', 'tiff', 'svg']

const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
  'image/svg+xml': 'svg',
}

function extFromFileName(fileName?: string): string | null {
  if (!fileName) return null
  const ext = fileName.split('.').pop()?.toLowerCase() ?? ''
  return IMAGE_EXTENSIONS.includes(ext) ? ext : null
}

function isImageDocument(doc: z.infer<typeof documentSchema>): boolean {
  if (doc.mime_type?.toLowerCase().startsWith('image/')) return true
  return extFromFileName(doc.file_name) !== null
}

type PickedImage = { file_id: string; file_name?: string; mime_type: string; ext: string }

function pickImage(message: z.infer<typeof messageSchema>): PickedImage | null {
  if (message.document && isImageDocument(message.document)) {
    const doc = message.document
    const ext = MIME_TO_EXT[doc.mime_type?.toLowerCase() ?? ''] ?? extFromFileName(doc.file_name) ?? 'jpg'
    return {
      file_id: doc.file_id,
      file_name: doc.file_name,
      mime_type: doc.mime_type?.toLowerCase() ?? `image/${ext}`,
      ext,
    }
  }
  if (message.photo?.length) {
    // Telegram sends photo sizes smallest first, so the last one is the largest.
    const largest = [...message.photo].sort((a, b) => (a.file_size ?? 0) - (b.file_size ?? 0)).at(-1)!
    return { file_id: largest.file_id, mime_type: 'image/jpeg', ext: 'jpg' }
  }
  return null
}

export async function telegram(
  request: Request,
  env: WorkerEnv['Bindings'],
): Promise<ProviderDelivery> {
  const secret = env.TELEGRAM_WEBHOOK_SECRET
  if (!secret || !/^[A-Za-z0-9_-]{1,256}$/.test(secret)) {
    throw new HTTPException(503, { message: 'Configure TELEGRAM_WEBHOOK_SECRET' })
  }
  const token = request.headers.get('X-Telegram-Bot-Api-Secret-Token')
  if (!token || !(await timingSafeEqual(token, secret))) throw new HTTPException(401)
  const update = updateSchema.safeParse(parseJson(await request.arrayBuffer()))
  if (!update.success) throw new HTTPException(400, { message: 'Invalid Telegram update' })
  const type = messageTypes.find((name) => name in update.data)
  const response = new Response(null)
  if (!type) return { response }
  const message = messageSchema.safeParse(update.data[type])
  if (!message.success) throw new HTTPException(400, { message: 'Invalid Telegram message' })
  const image = pickImage(message.data)
  if (!image) {
    return {
      events: [{ key: String(update.data.update_id), type, text: JSON.stringify(message.data) }],
      response,
    }
  }
  // No storage needed: the photo stays on Telegram's servers. We only
  // forward a proxy URL. When Muse opens that URL, the worker downloads
  // the file from Telegram on demand (see GET /v1/photos/telegram/:fileId
  // in src/index.ts) and streams it back. No R2 bucket, no KV, no payment.
  const botToken = env.TELEGRAM_BOT_TOKEN
  if (!botToken) {
    return {
      events: [{
        key: String(update.data.update_id),
        type,
        text: JSON.stringify({
          ...message.data,
          photo_file_id: image.file_id,
          photo_error: 'Configure TELEGRAM_BOT_TOKEN in the Worker secrets to receive photos.',
        }),
      }],
      response,
    }
  }
  // Verify the file exists with getFile, so a bad file_id fails here
  // instead of later, when Muse tries to open the proxy URL.
  const getFileRes = await fetch(
    `https://api.telegram.org/bot${botToken}/getFile?file_id=${encodeURIComponent(image.file_id)}`,
  )
  if (!getFileRes.ok) {
    return {
      events: [{
        key: String(update.data.update_id),
        type,
        text: JSON.stringify({
          ...message.data,
          photo_file_id: image.file_id,
          photo_error: `Telegram getFile failed: ${getFileRes.status}`,
        }),
      }],
      response,
    }
  }
  const photoUrl = `${new URL(request.url).origin}/v1/photos/telegram/${encodeURIComponent(image.file_id)}`
  return {
    events: [{
      key: String(update.data.update_id),
      type,
      text: JSON.stringify({
        ...message.data,
        photo_file_id: image.file_id,
        photo_mime_type: image.mime_type,
        photo_file_name: image.file_name,
        photo_url: photoUrl,
      }),
    }],
    response,
  }
}
