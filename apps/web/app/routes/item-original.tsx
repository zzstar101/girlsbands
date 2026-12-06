import type { Route } from "./+types/item-original";
import type { SiteItemDetail } from "@girlsbands/contracts/site";
import { loadOr404 } from "../lib/api.server";
import { loadClientCache } from "../lib/client-cache";
export { default, handle, headers, meta } from "./item";

export async function loader({ params, request }: Route.LoaderArgs) {
  const item = await loadOr404<SiteItemDetail>(`/api/site/items/${encodeURIComponent(params.id)}/original`, { signal: request.signal });
  return { item };
}

export async function clientLoader({ request, serverLoader }: Route.ClientLoaderArgs) {
  return loadClientCache(request, serverLoader, 60_000);
}
