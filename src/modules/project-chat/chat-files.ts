import { BadRequestException, HttpException, HttpStatus } from '@nestjs/common';
import type { Express } from 'express';

/**
 * Shared rules for files in project chat and team chat.
 *
 * - Size: CHAT_UPLOAD_MAX_MB (default 25 MB). Multer keeps the file in memory
 *   while it goes to Cloudinary, so this also caps memory per upload.
 * - Types: photos, video, audio, PDF, Office/text documents and zip only. No
 *   HTML, SVG, scripts or programs (they could run in a browser or a PC).
 * - Rate: each person may upload CHAT_UPLOADS_PER_10_MIN files per 10 minutes
 *   (default 40) and at most 2 at the same time. Counted in this process.
 * - Links: a message may only attach files stored on our Cloudinary account,
 *   and the file kind/type is worked out from the stored link, not taken from
 *   the request.
 */

const envNumber = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

/** Read when the controller loads; .env may not be loaded yet, so 25 MB is the usual value. */
export const CHAT_UPLOAD_MAX_BYTES = Math.round(envNumber('CHAT_UPLOAD_MAX_MB', 25) * 1024 * 1024);

const IMAGE_EXT = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'bmp'];
const VIDEO_EXT = ['mp4', 'mov', 'm4v', 'webm', '3gp', 'mkv', 'avi'];
const AUDIO_EXT = ['mp3', 'm4a', 'aac', 'wav', 'ogg', 'oga', 'opus', 'amr', 'flac'];
const DOC_EXT = [
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp',
  'txt', 'csv', 'rtf', 'zip', 'json', 'md',
];
const ALLOWED_EXT = new Set([...IMAGE_EXT, ...VIDEO_EXT, ...AUDIO_EXT, ...DOC_EXT]);

const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  heic: 'image/heic', heif: 'image/heif', bmp: 'image/bmp',
  mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/x-m4v', webm: 'video/webm', '3gp': 'video/3gpp',
  mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg',
  opus: 'audio/opus', amr: 'audio/amr', flac: 'audio/flac',
  pdf: 'application/pdf', doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  txt: 'text/plain', csv: 'text/csv', rtf: 'application/rtf', zip: 'application/zip',
  json: 'application/json', md: 'text/markdown',
};

const extOf = (name: string) => {
  const m = /\.([a-z0-9]{1,8})$/i.exec(String(name || '').split(/[?#]/)[0]);
  return m ? m[1].toLowerCase() : '';
};

const BLOCKED_MIME = /(html|svg|javascript|ecmascript|x-msdownload|x-sh|x-bat|x-msi|java-archive|x-php|xml)/i;

/** Throws unless the file is a type we accept. Returns the safe mime type. */
export function checkChatFile(file: Express.Multer.File | undefined): string {
  if (!file) throw new BadRequestException('No file provided');
  const ext = extOf(file.originalname || '');
  const mime = String(file.mimetype || '').toLowerCase();
  if (!ALLOWED_EXT.has(ext) || BLOCKED_MIME.test(mime)) {
    throw new BadRequestException(
      'This file type is not allowed. Send photos, videos, audio, PDF, Office documents, text or zip files.',
    );
  }
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

const WINDOW_MS = 10 * 60_000;
const uploadHits = new Map<string, { count: number; resetAt: number; active: number }>();

/**
 * Counts one upload for this person; throws 429 when over the limit.
 * Call the returned function when the upload ends (success or failure).
 */
export function startChatUpload(userId: string): () => void {
  const now = Date.now();
  if (uploadHits.size > 20_000) {
    for (const [k, v] of uploadHits) if (v.resetAt <= now && v.active === 0) uploadHits.delete(k);
  }
  let row = uploadHits.get(userId);
  if (!row || row.resetAt <= now) {
    row = { count: 0, resetAt: now + WINDOW_MS, active: row?.active || 0 };
    uploadHits.set(userId, row);
  }
  const limit = envNumber('CHAT_UPLOADS_PER_10_MIN', 40);
  if (row.count >= limit || row.active >= 2) {
    throw new HttpException(
      row.active >= 2
        ? 'Please wait for your other uploads to finish.'
        : 'Too many uploads. Please wait a few minutes and try again.',
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
  row.count += 1;
  row.active += 1;
  const current = row;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    current.active = Math.max(0, current.active - 1);
  };
}

/** What we know about a file from its Cloudinary link, or null if it is not ours. */
export function ourChatFile(url: unknown): { url: string; kind: 'image' | 'video' | 'audio' | 'file'; mime: string } | null {
  if (typeof url !== 'string' || url.length > 1000) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'res.cloudinary.com') return null;
  const cloud = String(process.env.CLOUDINARY_CLOUD_NAME || '').trim();
  const parts = parsed.pathname.split('/').filter(Boolean);
  // /<cloud>/<image|video|raw>/upload/...
  if (parts.length < 4 || parts[2] !== 'upload') return null;
  if (cloud && parts[0] !== cloud) return null;
  const resource = parts[1];
  if (!['image', 'video', 'raw'].includes(resource)) return null;
  const ext = extOf(parsed.pathname);
  if (ext && !ALLOWED_EXT.has(ext)) return null;
  const mime = MIME_BY_EXT[ext] || 'application/octet-stream';
  let kind: 'image' | 'video' | 'audio' | 'file' = 'file';
  if (resource === 'image' && IMAGE_EXT.includes(ext)) kind = 'image';
  else if (resource === 'video' && AUDIO_EXT.includes(ext)) kind = 'audio';
  else if (resource === 'video' && VIDEO_EXT.includes(ext)) kind = 'video';
  return { url: parsed.toString(), kind, mime };
}
