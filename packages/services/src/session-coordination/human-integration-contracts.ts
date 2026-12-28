import { z } from "zod";
import {
  coordinationIntegrationPublicSchema,
  type CoordinationIntegrationPublic,
} from "@zcode/shared";

const operationIdSchema = z.string().trim().min(1).max(200).optional();
const rationaleSchema = z.string().trim().max(500).optional();

export const getIntegrationStatusInputSchema = z.strictObject({
  groupId: z.string().min(1),
});

export const authorizeLandingInputSchema = z.strictObject({
  groupId: z.string().min(1),
  planId: z.string().min(1).max(200),
  planVersion: z.number().int().positive(),
  targetBranch: z.string().min(1).max(300),
  expectedBaseCommit: z.string().regex(/^[0-9a-f]{7,64}$/i),
  operationId: operationIdSchema,
  rationale: rationaleSchema,
});

export const revokeLandingAuthorizationInputSchema = z.strictObject({
  groupId: z.string().min(1),
  planId: z.string().min(1).max(200),
  operationId: operationIdSchema,
  rationale: rationaleSchema,
});

export const submitIntegrationDecisionInputSchema = z.strictObject({
  groupId: z.string().min(1),
  planId: z.string().min(1).max(200),
  decision: z.enum(["accept_recommendation", "request_rework", "cancel_integration"]),
  note: z.string().trim().min(1).max(1000),
  operationId: operationIdSchema,
  rationale: rationaleSchema,
});

export const cancelIntegrationInputSchema = z.strictObject({
  groupId: z.string().min(1),
  planId: z.string().min(1).max(200),
  operationId: operationIdSchema,
  rationale: rationaleSchema,
});

export const coordinationIntegrationStatusResultSchema = z.strictObject({
  integration: coordinationIntegrationPublicSchema.nullable(),
});
export type CoordinationIntegrationStatusResult = z.infer<
  typeof coordinationIntegrationStatusResultSchema
>;

export const coordinationIntegrationResultSchema = z.strictObject({
  integration: coordinationIntegrationPublicSchema,
});
export type CoordinationIntegrationResult = z.infer<typeof coordinationIntegrationResultSchema>;

export interface ISessionCoordinationIntegrationCommands {
  getIntegrationStatus(
    input: z.infer<typeof getIntegrationStatusInputSchema>,
  ): Promise<CoordinationIntegrationStatusResult>;
  authorizeLanding(
    input: z.infer<typeof authorizeLandingInputSchema>,
  ): Promise<CoordinationIntegrationResult>;
  revokeLandingAuthorization(
    input: z.infer<typeof revokeLandingAuthorizationInputSchema>,
  ): Promise<CoordinationIntegrationResult>;
  submitIntegrationDecision(
    input: z.infer<typeof submitIntegrationDecisionInputSchema>,
  ): Promise<CoordinationIntegrationResult>;
  cancelIntegration(
    input: z.infer<typeof cancelIntegrationInputSchema>,
  ): Promise<CoordinationIntegrationResult>;
}

export type IntegrationPublic = CoordinationIntegrationPublic;
