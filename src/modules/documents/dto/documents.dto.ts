import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { DOCUMENT_CATEGORIES, RECIPIENT_TYPES } from '../document.entities';

export class CreateDocumentDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  title: string;

  @IsOptional()
  @IsIn(DOCUMENT_CATEGORIES as unknown as string[])
  category?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  description?: string;

  @IsObject()
  design: Record<string, any>;

  @IsOptional()
  @IsBoolean()
  isTemplate?: boolean;
}

export class UpdateDocumentDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  title?: string;

  @IsOptional()
  @IsIn(DOCUMENT_CATEGORIES as unknown as string[])
  category?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  description?: string;

  @IsOptional()
  @IsObject()
  design?: Record<string, any>;

  @IsOptional()
  @IsBoolean()
  isTemplate?: boolean;
}

export class PublishDocumentDto {
  @IsBoolean()
  published: boolean;

  @IsOptional()
  @IsBoolean()
  requireAcknowledgement?: boolean;
}

export class SendRecipientDto {
  @IsIn(RECIPIENT_TYPES as unknown as string[])
  type: string;

  @ValidateIf((o) => o.type === 'employee')
  @IsUUID()
  employeeId?: string;

  @ValidateIf((o) => o.type === 'client')
  @IsUUID()
  clientId?: string;

  @ValidateIf((o) => o.type === 'email' || o.email)
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  name?: string;

  /** Merge-field values the editor resolved for this person. */
  @IsOptional()
  @IsObject()
  variables?: Record<string, string>;

  /** Name of the multipart file field holding this person's PDF, if any. */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  pdfField?: string;
}

export class SendDocumentDto {
  @IsArray()
  @ArrayMinSize(1, { message: 'Choose at least one recipient' })
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => SendRecipientDto)
  recipients: SendRecipientDto[];

  @IsOptional()
  @IsString()
  @MaxLength(200)
  subject?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  message?: string;

  /** Also email each recipient (with the PDF attached when one was uploaded). */
  @IsOptional()
  @IsBoolean()
  sendEmail?: boolean;

  @IsOptional()
  @IsBoolean()
  requireAcknowledgement?: boolean;
}

export class CreateDocumentBrandDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name: string;

  @IsOptional()
  @IsString()
  logo?: string | null;

  @IsOptional()
  @IsString()
  signature?: string | null;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class UpdateDocumentBrandDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsString()
  logo?: string | null;

  @IsOptional()
  @IsString()
  signature?: string | null;
}
