import { z } from "zod";

export const LocalPermissionPolicySchema = z.enum(["read-only", "approval", "full-access"]);
export type LocalPermissionPolicy = z.infer<typeof LocalPermissionPolicySchema>;

export const BrowserPermissionPolicySchema = z.enum(["read-only", "approval", "full-access"]);
export type BrowserPermissionPolicy = z.infer<typeof BrowserPermissionPolicySchema>;

export const ReadApprovalOverrideSchema = z.enum(["inherit", "always", "never"]);
export type ReadApprovalOverride = z.infer<typeof ReadApprovalOverrideSchema>;

export const SiteAuthConfigSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("auto") }),
  z.object({
    type: z.literal("same-origin-cookies"),
    csrfCookieName: z.string().min(1).optional(),
    csrfHeaderName: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("local-storage-bearer"),
    storageKey: z.string().min(1),
    jsonPath: z.string().min(1).optional(),
    headerName: z.string().min(1).default("Authorization"),
    prefix: z.string().default("Bearer "),
  }),
  z.object({
    type: z.literal("session-storage-bearer"),
    storageKey: z.string().min(1),
    jsonPath: z.string().min(1).optional(),
    headerName: z.string().min(1).default("Authorization"),
    prefix: z.string().default("Bearer "),
  }),
]);
export type SiteAuthConfig = z.infer<typeof SiteAuthConfigSchema>;

export const ApiBaseResolverSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("auto"),
    fallbackPath: z.string().default(""),
  }),
  z.object({
    type: z.literal("static"),
    path: z.string(),
  }),
]);
export type ApiBaseResolver = z.infer<typeof ApiBaseResolverSchema>;

export const PromptPresetSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  prompt: z.string().min(1),
  pathPattern: z.string().optional(),
});
export type PromptPreset = z.infer<typeof PromptPresetSchema>;

export const SiteProfileSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  urlPatterns: z.array(z.string().min(1)).min(1),
  auth: SiteAuthConfigSchema.default({ type: "auto" }),
  apiBase: ApiBaseResolverSchema.default({ type: "auto", fallbackPath: "" }),
  readOnlyPostPaths: z.array(z.string().min(1)).default([]),
  defaultLocalPolicy: LocalPermissionPolicySchema.default("approval"),
  defaultBrowserPolicy: BrowserPermissionPolicySchema.default("approval"),
  approveReads: ReadApprovalOverrideSchema.default("inherit"),
  defaultCwd: z.string().default(""),
  promptPresets: z.array(PromptPresetSchema).default([]),
});
export type SiteProfile = z.infer<typeof SiteProfileSchema>;

export const SiteProfileListSchema = z.array(SiteProfileSchema);
