import { z } from 'zod';

import { uuidV7Schema } from './ids.js';
import { tenantProjectScopeSchema, tenantScopeSchema } from './scope.js';

const nonBlankStringSchema = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0, 'Expected a non-empty string');

const isoDateTimeSchema = z.string().datetime({ offset: true });
const tokenSecretHashSchema = z.string().regex(
  /^(?:hmac-sha256:)?[a-f0-9]{64}$/u,
  'Expected a versioned HMAC-SHA256 or legacy PBKDF2 token-secret hash',
);

export const permissionCatalog = [
  'admin:read',
  'project:read',
  'project:write',
  'billing:read',
  'iam:permissions:read',
  'iam:roles:read',
  'iam:roles:write',
  'iam:users:read',
  'iam:users:write',
  'project_api_keys:create',
  'project_api_keys:read',
  'project_api_keys:revoke',
  'agents:register',
  'agents:read',
  'agents:revoke',
  'agents:claim',
  'jobs:create',
  'jobs:read',
  'workflows:create',
  'workflows:read',
  'workflows:update',
  'workflows:publish',
  'workflows:start',
  'schedules:create',
  'schedules:read',
  'schedules:update',
  'schedules:delete',
  'audit:read',
] as const;

export const catalogPermissionSchema = z.enum(permissionCatalog);

const catalogPermissionSetSchema = z
  .array(catalogPermissionSchema)
  .min(1)
  .refine(
    (permissions) => new Set(permissions).size === permissions.length,
    'Permissions must be unique',
  );

export const customRoleSchema = tenantScopeSchema
  .extend({
    id: uuidV7Schema,
    slug: nonBlankStringSchema.max(128),
    name: nonBlankStringSchema.max(128),
    permissions: catalogPermissionSetSchema,
    disabledAt: isoDateTimeSchema.nullable(),
    createdAt: isoDateTimeSchema,
    updatedAt: isoDateTimeSchema,
  })
  .strict();

export const createCustomRoleRequestSchema = z
  .object({
    slug: nonBlankStringSchema.max(128),
    name: nonBlankStringSchema.max(128),
    permissions: catalogPermissionSetSchema,
  })
  .strict();

export const updateCustomRoleRequestSchema = z
  .object({
    name: nonBlankStringSchema.max(128),
    permissions: catalogPermissionSetSchema,
  })
  .strict();

export const customRoleResponseSchema = z
  .object({
    customRole: customRoleSchema,
  })
  .strict();

export const customRoleListResponseSchema = z
  .object({
    customRoles: z.array(customRoleSchema),
  })
  .strict();

export const projectApiKeyRecordSchema = tenantProjectScopeSchema
  .extend({
    id: uuidV7Schema,
    name: nonBlankStringSchema.max(128),
    keyPrefix: nonBlankStringSchema.max(64),
    secretHashSha256: tokenSecretHashSchema,
    permissions: catalogPermissionSetSchema,
    createdAt: isoDateTimeSchema,
    revokedAt: isoDateTimeSchema.nullable(),
  })
  .strict();

export const agentRegistrationCredentialRecordSchema = tenantProjectScopeSchema
  .extend({
    id: uuidV7Schema,
    name: nonBlankStringSchema.max(128),
    credentialPrefix: nonBlankStringSchema.max(64),
    credentialHashSha256: tokenSecretHashSchema,
    permissions: catalogPermissionSetSchema,
    createdAt: isoDateTimeSchema,
    revokedAt: isoDateTimeSchema.nullable(),
  })
  .strict();

export const agentTokenRecordSchema = tenantProjectScopeSchema
  .extend({
    id: uuidV7Schema,
    agentId: uuidV7Schema,
    tokenPrefix: nonBlankStringSchema.max(64),
    tokenHashSha256: tokenSecretHashSchema,
    permissions: catalogPermissionSetSchema,
    createdAt: isoDateTimeSchema,
    expiresAt: isoDateTimeSchema,
    revokedAt: isoDateTimeSchema.nullable(),
  })
  .strict();

export const exchangeAgentRegistrationCredentialRequestSchema = z
  .object({
    registrationCredential: nonBlankStringSchema.max(1_024),
  })
  .strict();

export const issuedAgentTokenSchema = z
  .object({
    tokenId: uuidV7Schema,
    token: nonBlankStringSchema.max(2_048),
    expiresAt: isoDateTimeSchema,
  })
  .strict();

export type CatalogPermission = z.infer<typeof catalogPermissionSchema>;
export type CustomRole = z.infer<typeof customRoleSchema>;
export type CreateCustomRoleRequest = z.infer<typeof createCustomRoleRequestSchema>;
export type UpdateCustomRoleRequest = z.infer<typeof updateCustomRoleRequestSchema>;
export type CustomRoleResponse = z.infer<typeof customRoleResponseSchema>;
export type CustomRoleListResponse = z.infer<typeof customRoleListResponseSchema>;
export type ProjectApiKeyRecord = z.infer<typeof projectApiKeyRecordSchema>;
export type AgentRegistrationCredentialRecord = z.infer<
  typeof agentRegistrationCredentialRecordSchema
>;
export type AgentTokenRecord = z.infer<typeof agentTokenRecordSchema>;
export type ExchangeAgentRegistrationCredentialRequest = z.infer<
  typeof exchangeAgentRegistrationCredentialRequestSchema
>;
export type IssuedAgentToken = z.infer<typeof issuedAgentTokenSchema>;
