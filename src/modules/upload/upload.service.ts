import { Injectable, BadRequestException } from '@nestjs/common';
import type { Express } from 'express';
import { CloudinaryService } from '../cloudinary/cloudinary.service';

/** Image types we keep. SVG is refused: it can carry script. */
const IMAGE_TYPES: Record<string, (b: Buffer) => boolean> = {
  'image/png': (b) => b.length > 8 && b.readUInt32BE(0) === 0x89504e47,
  'image/jpeg': (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/jpg': (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/webp': (b) => b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP',
  'image/gif': (b) => b.length > 6 && b.toString('ascii', 0, 4) === 'GIF8',
};

/** Document types HR and staff upload (ID proofs, letters, sheets). */
const DOCUMENT_EXTENSIONS = new Set([
  'pdf', 'png', 'jpg', 'jpeg', 'webp', 'gif',
  'doc', 'docx', 'xls', 'xlsx', 'csv', 'txt', 'ppt', 'pptx', 'odt', 'ods',
]);
const DOCUMENT_TYPES = new Set([
  'application/pdf',
  'image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'text/csv', 'text/plain',
  // Some phones send no real type for office files.
  'application/octet-stream',
]);

const extensionOf = (name: string) => String(name || '').split('.').pop()?.toLowerCase() || '';

@Injectable()
export class UploadService {
  constructor(private cloudinary: CloudinaryService) {}

  async uploadImage(file: Express.Multer.File) {
    if (!file) {
      throw new BadRequestException('No file provided');
    }

    // The browser's type is only a claim: the first bytes must match it too.
    const type = String(file.mimetype || '').toLowerCase();
    const looksRight = IMAGE_TYPES[type];
    if (!looksRight || !file.buffer || !looksRight(file.buffer)) {
      throw new BadRequestException('Upload a PNG, JPEG, WebP or GIF image.');
    }

    const result = await this.cloudinary.uploadFile(file).catch(() => {
      throw new BadRequestException('Invalid file type.');
    });

    return {
      url: result.secure_url,
      publicId: result.public_id,
    };
  }

  async uploadDocument(file: Express.Multer.File) {
    if (!file) {
      throw new BadRequestException('No file provided');
    }
    const type = String(file.mimetype || '').toLowerCase();
    const ext = extensionOf(file.originalname);
    if (!DOCUMENT_TYPES.has(type) || !DOCUMENT_EXTENSIONS.has(ext)) {
      throw new BadRequestException(
        'This file type is not allowed. Upload a PDF, image, Word, Excel, PowerPoint, CSV or text file.',
      );
    }
    // A file named .pdf must really be a PDF.
    if (ext === 'pdf' && file.buffer?.toString('ascii', 0, 4) !== '%PDF') {
      throw new BadRequestException('This file is not a valid PDF.');
    }

    const result = await this.cloudinary.uploadFile(file).catch(() => {
      throw new BadRequestException('Failed to upload document.');
    });

    return {
      url: result.secure_url,
      publicId: result.public_id,
    };
  }
}
