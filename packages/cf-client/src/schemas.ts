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

export const dnsRecordSchema = z.object({ id: z.string(), type: z.string(), name: z.string() });

export interface DnsRecord {
  id: string;
  type: string;
  name: string;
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
