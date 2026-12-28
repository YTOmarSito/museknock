// Send files and photos to Telegram from the Worker itself, not through
// the Inbox Durable Object.
//
// Why: a Durable Object instance keeps running the Worker version that
// created it, so a method added to the Inbox class later is not callable
// on the existing object ("The RPC receiver does not implement the
// method"). Worker-level code, on the other hand, always runs the
// deployed version. These helpers only need the bot token, which is a
// Worker secret, so they do not need any Durable Object state.

import type { MuseBindings } from './inbox.ts'

export type TelegramEnv = Pick<MuseBindings, 'TELEGRAM_BOT_TOKEN' | 'TELEGRAM_CHAT_ID'>

type DownloadError = { error: string }

async function downloadFileForTelegram(
  url: string,
  maxBytes: number,
): Promise<{ bytes: ArrayBuffer; contentType: string } | DownloadError> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return { error: 'The file URL is not valid.' }
  }
  if (parsed.protocol !== 'https:') return { error: 'The file URL must use https.' }
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) return { error: `Could not download the file: ${res.status}` }
  const bytes = await res.arrayBuffer()
  if (bytes.byteLength > maxBytes) {
    return { error: `The file is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.` }
  }
  if (bytes.byteLength === 0) return { error: 'The file is empty.' }
  return {
    bytes,
    contentType: res.headers.get('Content-Type')?.split(';')[0].trim() || 'application/octet-stream',
  }
}

function cleanFileName(name: string, fallback: string): string {
  const base = name.split('/').pop()?.trim() || fallback
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 255)
  return cleaned || fallback
}

function botToken(env: TelegramEnv): string | undefined {
  return env.TELEGRAM_BOT_TOKEN
}

function chatId(env: TelegramEnv, chatId: string): string {
  return chatId || env.TELEGRAM_CHAT_ID || '1341247078'
}

async function telegramCall(
  token: string,
  method: string,
  form: FormData,
): Promise<{ ok: true; message_id?: number } | DownloadError> {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    body: form,
  })
  if (!res.ok) {
    const detail = (await res.json().catch(() => null)) as { description?: string } | null
    return { error: `Telegram rejected the file: ${res.status}${detail?.description ? ` - ${detail.description}` : ''}` }
  }
  const data = (await res.json()) as { result?: { message_id?: number } }
  return { ok: true, message_id: data.result?.message_id }
}

export async function sendTelegramDocument(
  env: TelegramEnv,
  url: string,
  filename: string,
  caption: string,
  chatIdArg: string,
): Promise<{ ok: true; message_id?: number; filename: string } | DownloadError> {
  const token = botToken(env)
  if (!token) return { error: 'Set TELEGRAM_BOT_TOKEN in the Worker secrets.' }
  const chat = chatId(env, chatIdArg)
  const fileName = cleanFileName(
    filename || new URL(url).pathname.split('/').pop() || 'file',
    'file',
  )
  const downloaded = await downloadFileForTelegram(url, 20 * 1024 * 1024)
  if ('error' in downloaded) return downloaded
  const form = new FormData()
  form.append('chat_id', chat)
  form.append('document', new Blob([downloaded.bytes], { type: downloaded.contentType }), fileName)
  if (caption) form.append('caption', caption.slice(0, 1024))
  const outcome = await telegramCall(token, 'sendDocument', form)
  if ('error' in outcome) return outcome
  return { ok: true, message_id: outcome.message_id, filename: fileName }
}

export async function sendTelegramPhoto(
  env: TelegramEnv,
  url: string,
  caption: string,
  chatIdArg: string,
): Promise<{ ok: true; message_id?: number; filename: string } | DownloadError> {
  const token = botToken(env)
  if (!token) return { error: 'Set TELEGRAM_BOT_TOKEN in the Worker secrets.' }
  const chat = chatId(env, chatIdArg)
  const downloaded = await downloadFileForTelegram(url, 10 * 1024 * 1024)
  if ('error' in downloaded) return downloaded
  if (!downloaded.contentType.startsWith('image/')) {
    return { error: `The URL is not an image (Content-Type: ${downloaded.contentType}). Use send_telegram_document for other files.` }
  }
  const fileName = cleanFileName(
    new URL(url).pathname.split('/').pop() || 'photo.jpg',
    'photo.jpg',
  )
  const form = new FormData()
  form.append('chat_id', chat)
  form.append('photo', new Blob([downloaded.bytes], { type: downloaded.contentType }), fileName)
  if (caption) form.append('caption', caption.slice(0, 1024))
  const outcome = await telegramCall(token, 'sendPhoto', form)
  if ('error' in outcome) return outcome
  return { ok: true, message_id: outcome.message_id, filename: fileName }
}
