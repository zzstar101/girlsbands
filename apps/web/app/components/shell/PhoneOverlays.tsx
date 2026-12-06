import { PullToRefresh } from "./PullToRefresh";
import { InstallCard } from "./InstallGuide";
import { SearchOverlay } from "../../features/search/SearchOverlay";

/** Phone-only interactive layers: lazy-loaded so desktop pages never download or parse them. */
export default function PhoneOverlays() {
  return (
    <>
      <SearchOverlay />
      <PullToRefresh />
      <InstallCard />
    </>
  );
}
