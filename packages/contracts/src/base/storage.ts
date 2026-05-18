import { z } from 'zod';

import { uuidV7Schema } from './ids.js';
import { tenantProjectScopeSchema } from './scope.js';

const isoTimestampSchema = z.string().datetime({ offset: true });
const nonBlankTextSchema = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0, 'Expected non-blank text');
const metadataSchema = z.record(z.string(), z.unknown());

export const storageObjectKindSchema = z.enum(['payload', 'artifact', 'log', 'checkpoint']);
export const storageProviderSchema = z.enum(['s3', 'gcs', 'azure_blob', 'filesystem', 'external']);
export const checksumAlgorithmSchema = z.enum(['sha256']);

export const objectRefSchema = z
  .object({
    provider: storageProviderSchema,
    uri: nonBlankTextSchema.max(2048),
    bucket: nonBlankTextSchema.max(256).nullable(),
    objectKey: nonBlankTextSchema.max(1024),
    versionId: nonBlankTextSchema.max(512).nullable(),
  })
  .strict();

export const storageObjectMetadataRecordSchema = tenantProjectScopeSchema
  .extend({
    id: uuidV7Schema,
    kind: storageObjectKindSchema,
    ref: objectRefSchema,
    contentType: nonBlankTextSchema.max(255),
    contentLengthBytes: z.number().int().nonnegative().safe(),
    checksumAlgorithm: checksumAlgorithmSchema,
    checksumHex: z.string().regex(/^[a-f0-9]{64}$/u),
    metadata: metadataSchema,
    retainedUntil: isoTimestampSchema.nullable(),
    createdAt: isoTimestampSchema,
  })
  .strict();

export const storageObjectMetadataResponseSchema = z
  .object({
    object: storageObjectMetadataRecordSchema,
  })
  .strict();

export type StorageObjectKind = z.infer<typeof storageObjectKindSchema>;
export type StorageProvider = z.infer<typeof storageProviderSchema>;
export type ChecksumAlgorithm = z.infer<typeof checksumAlgorithmSchema>;
export type ObjectRef = z.infer<typeof objectRefSchema>;
export type StorageObjectMetadataRecord = z.infer<typeof storageObjectMetadataRecordSchema>;
export type StorageObjectMetadataResponse = z.infer<typeof storageObjectMetadataResponseSchema>;
