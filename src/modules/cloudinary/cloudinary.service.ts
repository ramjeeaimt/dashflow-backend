import { Injectable } from '@nestjs/common';
import type { Express } from 'express';
import { v2 as cloudinary } from 'cloudinary';
import { CloudinaryResponse } from './cloudinary-response';
const streamifier = require('streamifier');


@Injectable()
export class CloudinaryService {
  uploadFile(file: Express.Multer.File): Promise<CloudinaryResponse> {
    return new Promise<CloudinaryResponse>((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        (error, result) => {
          if (error) return reject(error);
          if (!result) return reject(new Error('Cloudinary upload failed: no result returned'));
          resolve(result as CloudinaryResponse);
        },
      );

      streamifier.createReadStream(file.buffer).pipe(uploadStream);
    });
  }

  /** Any file type (video, PDF, zip…): PDFs/docs use 'raw' so Cloudinary does not 401 them. */
  uploadAnyFile(file: Express.Multer.File, folder = 'dashflow/chat'): Promise<CloudinaryResponse> {
    const isMedia =
      file.mimetype?.startsWith('image/') || file.mimetype?.startsWith('video/');
    return new Promise<CloudinaryResponse>((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          resource_type: isMedia ? 'auto' : 'raw',
          folder,
          use_filename: true,
        },
        (error, result) => {
          if (error) return reject(error);
          if (!result) return reject(new Error('Cloudinary upload failed: no result returned'));
          resolve(result as CloudinaryResponse);
        },
      );
      streamifier.createReadStream(file.buffer).pipe(uploadStream);
    });
  }
}
