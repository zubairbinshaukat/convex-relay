import { useExternalDomains } from "../../api/queries";
import { useZoneList, type DomainChoice } from "../domains/hooks";

/** Domains an app can be added to: enabled Cloudflare zones plus external domains (when the API has them). */
export function useDomainChoices(): { items: DomainChoice[]; isLoading: boolean } {
  const zones = useZoneList();
  const external = useExternalDomains();
  const items: DomainChoice[] = [
    ...zones.usable.map((z) => ({ id: z.domainId ?? z.id, name: z.name, mode: "cloudflare" as const, proxyBase: z.proxyBase, ech: z.ech })),
    ...(external.data?.domains ?? []).map((d) => ({ id: d.id, name: d.name, mode: "external" as const, proxyBase: d.proxyBase, ech: null })),
  ];
  return { items, isLoading: zones.isLoading };
}
