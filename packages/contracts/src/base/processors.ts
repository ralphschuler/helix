import { z } from 'zod';

import { uuidV7Schema } from './ids.js';
import type { CatalogPermission } from './iam.js';
import { tenantProjectScopeSchema } from './scope.js';

const isoTimestampSchema = z.string().datetime({ offset: true });
const nonBlankTextSchema = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0, 'Expected non-blank text');
const optionalNonBlankTextSchema = nonBlankTextSchema.optional();
const labelKeySchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,62}$/u, 'Expected a non-empty label key');
const labelValueSchema = z.string().max(256);
const metadataSchema = z.record(z.string(), z.unknown());

export const processorAgentPermissions = [
  'agents:register',
  'agents:claim',
] as const satisfies readonly CatalogPermission[];

export const processorHealthStatusSchema = z.enum(['healthy', 'degraded', 'unhealthy']);

export const processorHardwareSchema = z
  .object({
    gpu: z.boolean(),
    gpuModel: optionalNonBlankTextSchema,
    gpuCount: z.number().int().nonnegative().optional(),
    memoryMb: z.number().int().positive(),
    cpuCores: z.number().int().positive().optional(),
    architecture: optionalNonBlankTextSchema,
  })
  .strict()
  .refine((hardware) => hardware.gpu || (hardware.gpuModel === undefined && hardware.gpuCount === undefined), {
    message: 'GPU model/count require gpu=true',
    path: ['gpu'],
  });

export const processorCapabilitySchema = z
  .object({
    name: nonBlankTextSchema,
    version: nonBlankTextSchema,
  })
  .strict();

export const processorLabelsSchema = z.record(labelKeySchema, labelValueSchema);
export const processorTagsSchema = z.array(nonBlankTextSchema).max(64);

export const routingExplanationSchema = z
  .object({
    eligible: z.boolean(),
    reasons: z.array(nonBlankTextSchema),
    matchedCapabilities: z.array(nonBlankTextSchema),
    rejectedConstraints: z.array(nonBlankTextSchema),
    metadata: metadataSchema,
  })
  .strict();

export const processorCapabilitiesSchema = z.array(processorCapabilitySchema).min(1);

export const processorRegistryRecordSchema = tenantProjectScopeSchema
  .extend({
    id: uuidV7Schema,
    agentId: uuidV7Schema,
    capabilities: processorCapabilitiesSchema,
    hardware: processorHardwareSchema,
    region: nonBlankTextSchema,
    labels: processorLabelsSchema,
    tags: processorTagsSchema,
    routingExplanation: routingExplanationSchema,
    lastHeartbeatAt: isoTimestampSchema.optional(),
    healthStatus: processorHealthStatusSchema.optional(),
    createdAt: isoTimestampSchema,
    updatedAt: isoTimestampSchema,
  })
  .strict();

export const registerProcessorRequestSchema = z
  .object({
    capabilities: processorCapabilitiesSchema,
    hardware: processorHardwareSchema,
    region: nonBlankTextSchema,
    labels: processorLabelsSchema.default({}),
    tags: processorTagsSchema.default([]),
    routingExplanation: routingExplanationSchema,
  })
  .strict();

export const updateProcessorCapabilitiesRequestSchema = z
  .object({
    capabilities: processorCapabilitiesSchema,
    routingExplanation: routingExplanationSchema,
  })
  .strict();

export const processorHeartbeatRequestSchema = z
  .object({
    status: processorHealthStatusSchema,
    activeJobCount: z.number().int().nonnegative().optional(),
    message: z.string().max(4096).optional(),
    metrics: metadataSchema.optional(),
  })
  .strict();

export const processorHeartbeatResponseSchema = z
  .object({
    processor: processorRegistryRecordSchema,
  })
  .strict();

export const processorHeartbeatEventPayloadSchema = tenantProjectScopeSchema
  .extend({
    processorId: uuidV7Schema,
    agentId: uuidV7Schema,
    status: processorHealthStatusSchema,
    activeJobCount: z.number().int().nonnegative().optional(),
    message: z.string().max(4096).optional(),
    metrics: metadataSchema.optional(),
    reportedAt: isoTimestampSchema,
  })
  .strict();

export const processorRegistryResponseSchema = z
  .object({
    processor: processorRegistryRecordSchema,
  })
  .strict();

export const processorRegistryListResponseSchema = z
  .object({
    processors: z.array(processorRegistryRecordSchema),
  })
  .strict();

export type ProcessorHealthStatus = z.infer<typeof processorHealthStatusSchema>;
export type ProcessorHardware = z.infer<typeof processorHardwareSchema>;
export type ProcessorCapability = z.infer<typeof processorCapabilitySchema>;
export type ProcessorLabels = z.infer<typeof processorLabelsSchema>;
export type ProcessorTags = z.infer<typeof processorTagsSchema>;
export type RoutingExplanation = z.infer<typeof routingExplanationSchema>;
export type RegisterProcessorRequest = z.infer<typeof registerProcessorRequestSchema>;
export type UpdateProcessorCapabilitiesRequest = z.infer<typeof updateProcessorCapabilitiesRequestSchema>;
export type ProcessorHeartbeatRequest = z.infer<typeof processorHeartbeatRequestSchema>;
export type ProcessorHeartbeatResponse = z.infer<typeof processorHeartbeatResponseSchema>;
export type ProcessorHeartbeatEventPayload = z.infer<typeof processorHeartbeatEventPayloadSchema>;
export type ProcessorRegistryRecord = z.infer<typeof processorRegistryRecordSchema>;
export type ProcessorRegistryResponse = z.infer<typeof processorRegistryResponseSchema>;
export type ProcessorRegistryListResponse = z.infer<typeof processorRegistryListResponseSchema>;
