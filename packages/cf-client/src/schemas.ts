import { z } from "zod";

/** Cloudflare API envelope. `result` is validated per operation by the caller. */
export const envelopeSchema = z.object({
  success: z.boolean(),
  errors: z.array(z.object({ code: z.number(), message: z.string() })).default([]),
  result: z.unknown().optional(),
  result_info: z
    .object({ page: z.number(), per_page: z.number(), total_pages: z.number() })
    .partial()
    .optional(),
});

export const tokenVerifySchema = z.object({ id: z.string(), status: z.string() });

export const zoneSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string(),
  account: z.object({ id: z.string() }).optional(),
});

export const accountSchema = z.object({ id: z.string(), name: z.string().optional() });

export const echSettingSchema = z.object({
  value: z.enum(["on", "off"]),
  editable: z.boolean().optional(),
});

export const workersDomainSchema = z.object({
  id: z.string(),
  hostname: z.string(),
  service: z.string(),
  zone_id: z.string(),
  zone_name: z.string().optional(),
  environment: z.string().optional(),
});

export const dnsRecordSchema = z.object({
  id: z.string(),
  type: z.string(),
  name: z.string(),
  content: z.string().optional(),
  proxied: z.boolean().optional(),
});

export interface DnsRecord {
  id: string;
  type: string;
  name: string;
  /** Record value; `null` when Cloudflare did not return it. */
  content: string | null;
  /** True when the record is proxied (orange cloud); `null` when unknown. */
  proxied: boolean | null;
}

// -- Cloudflare for SaaS (custom hostnames) ---------------------------------------------------------
//
// Field names follow https://developers.cloudflare.com/api/resources/custom_hostnames/ (read 2026-11-27).
// Everything is optional or lenient on purpose: Cloudflare adds fields and statuses over time, and a
// status the client has never seen must still parse (it is mapped by the admin, not rejected here).

export const validationRecordSchema = z.object({
  status: z.string().optional(),
  txt_name: z.string().optional(),
  txt_value: z.string().optional(),
  http_url: z.string().optional(),
  http_body: z.string().optional(),
  cname: z.string().optional(),
  cname_target: z.string().optional(),
  emails: z.array(z.string()).optional(),
});

export const customHostnameSchema = z.object({
  id: z.string(),
  hostname: z.string(),
  status: z.string().optional(),
  verification_errors: z.array(z.string()).optional(),
  created_at: z.string().optional(),
  ownership_verification: z.object({ type: z.string().optional(), name: z.string().optional(), value: z.string().optional() }).optional(),
  ownership_verification_http: z.object({ http_url: z.string().optional(), http_body: z.string().optional() }).optional(),
  ssl: z
    .object({
      id: z.string().optional(),
      status: z.string().optional(),
      method: z.string().optional(),
      type: z.string().optional(),
      certificate_authority: z.string().optional(),
      validation_errors: z.array(z.object({ message: z.string().optional() })).optional(),
      validation_records: z.array(validationRecordSchema).optional(),
      dcv_delegation_records: z.array(validationRecordSchema).optional(),
    })
    .optional(),
});

export const fallbackOriginSchema = z.object({
  origin: z.string().nullish(),
  status: z.string().nullish(),
  errors: z.array(z.string()).nullish(),
});

export const workersRouteSchema = z.object({ id: z.string(), pattern: z.string(), script: z.string().nullish() });

export interface CustomHostnameValidationRecord {
  /** Cloudflare's own word for the record's state (a free string in the API schema), or `null`. */
  status: string | null;
  txtName: string | null;
  txtValue: string | null;
  httpUrl: string | null;
  httpBody: string | null;
  cname: string | null;
  cnameTarget: string | null;
}

export interface CustomHostname {
  id: string;
  hostname: string;
  /** Hostname activation status, verbatim (`pending`, `active`, `moved`, ...); `null` if absent. */
  status: string | null;
  verificationErrors: string[];
  createdAt: string | null;
  /** Optional hostname pre-validation record (`_cf-custom-hostname.<host>` TXT). */
  ownershipVerification: { name: string; value: string } | null;
  ssl: {
    /** Certificate status, verbatim (`pending_validation`, `active`, ...); `null` if absent. */
    status: string | null;
    method: string | null;
    type: string | null;
    certificateAuthority: string | null;
    validationErrors: string[];
    validationRecords: CustomHostnameValidationRecord[];
    dcvDelegationRecords: CustomHostnameValidationRecord[];
  } | null;
}

/** Validation method of a custom hostname certificate (`ssl.method`). The admin only ever asks for `http` or `txt`. */
export type DcvMethod = "http" | "txt";

export interface CreateCustomHostnameInput {
  zoneId: string;
  hostname: string;
  method: DcvMethod;
}

export interface FallbackOrigin {
  origin: string;
  /** `active`, `pending_deployment`, ... verbatim. */
  status: string;
  errors: string[];
}

/** `POST /zones/{zone}/workers/routes` answers the new route (`result.id`). */
export interface CreateWorkersRouteInput {
  zoneId: string;
  /** Route pattern such as `*.proxy.example.com/*`. */
  pattern: string;
  /** Worker the route sends traffic to. */
  script: string;
}

export interface WorkersRoute {
  id: string;
  pattern: string;
  /** Worker the route sends traffic to; `null` for a "no Worker" (bypass) route. */
  script: string | null;
}

export interface TokenStatus {
  id: string;
  status: string;
}

export interface Zone {
  id: string;
  name: string;
  status: string;
  accountId: string | null;
}

export interface Account {
  id: string;
  name: string | null;
}

export type EchValue = "on" | "off";

export interface WorkersDomain {
  id: string;
  hostname: string;
  service: string;
  zoneId: string;
  zoneName: string | null;
  environment: string | null;
}

export interface PutWorkersDomainInput {
  hostname: string;
  /** Worker (service) name the hostname is attached to. */
  service: string;
  zoneId: string;
}
