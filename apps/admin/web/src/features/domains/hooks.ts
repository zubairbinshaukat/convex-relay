import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ApiError } from "../../api/client";
import { api } from "../../api/endpoints";
import { qk, useZones } from "../../api/queries";
import type { ZoneSummary } from "../../api/types";
import { S } from "../../strings";
import { useToast } from "../../ui/Toast";

export type Zone = ZoneSummary;
/** A zone with a stored `domains` row: the only kind an app can be put on. */
export type ConfiguredZone = Zone & { domainId: string };

/** A domain the owner can put apps on: an enabled Cloudflare zone or an external domain. */
export interface DomainChoice {
  /** The id sent as `domainId` when creating a deployment. */
  id: string;
  name: string;
  mode: "cloudflare" | "external";
  proxyBase: string;
  ech: "on" | "off" | null;
}

export function useZoneList() {
  const q = useZones();
  const zones: Zone[] = q.data?.zones ?? [];
  const echOn = zones.filter((z) => z.enabled && !z.missing && z.ech === "on");
  const usable = zones.filter((z): z is ConfiguredZone => z.enabled && !z.missing && z.domainId !== null);
  return { ...q, zones, usable, echOn };
}

/** Mutations for the domain screen and the first-run checklist. Each one refreshes zones and the activity log. */
export function useZoneActions() {
  const qc = useQueryClient();
  const toast = useToast();
  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: qk.zones }), qc.invalidateQueries({ queryKey: ["audit"] }), qc.invalidateQueries({ queryKey: qk.routes })]);

  const patch = useMutation({
    mutationFn: ({ zone, ...body }: { zone: Zone; enabled?: boolean; proxyBase?: string }) =>
      api.zones.patch(zone.id, { ...body, expectedUpdatedAt: zone.updatedAt }),
    onSuccess: refresh,
  });

  const echOff = useMutation({
    mutationFn: (zone: Zone) => api.zones.echOff(zone.id),
    onSuccess: async (result, zone) => {
      await refresh();
      toast(
        result.ech === "off"
          ? { title: S.domains.echOffToast(zone.name), description: S.domains.echWaitNote }
          : { tone: "warn", title: S.domains.echStillOn },
      );
    },
    onError: (error) => toast({ tone: "bad", title: S.domains.echOffFailed, description: error instanceof ApiError ? `${error.message} ${error.hint}` : undefined }),
  });

  return { patch, echOff };
}
