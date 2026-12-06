import type { CSSProperties } from "react";
import manifest from "../../../../../assets/band-logos/manifest.json";
import type { Subject } from "../../features/feed/bands";

const logoFiles = import.meta.glob('../../../../../assets/band-logos/*.png', { eager: true, import: 'default', query: '?url' }) as Record<string, string>;
const smallLogoFiles = import.meta.glob('../../../../../assets/band-logos/*.png', { eager: true, import: 'default', query: '?url&sm=1' }) as Record<string, string>;

/** The logo file of a band or project, with whether it needs a dark backdrop; null when there is none. */
export function bandLogo(id: string, size: "sm" | "lg" = "sm"): { src: string; width: number; height: number; onDark: boolean } | null {
  const logo = manifest.logos[id as keyof typeof manifest.logos];
  const files = size === "sm" ? smallLogoFiles : logoFiles;
  const src = logo && (files[`../../../../../assets/band-logos/${logo.file}`] ?? logoFiles[`../../../../../assets/band-logos/${logo.file}`]);
  return logo && src ? { src, width: logo.width, height: logo.height, onDark: !!logo.onDark } : null;
}

export function BandLogo({ id, className = "", size = "lg" }: { id: string; className?: string; size?: "sm" | "lg" }) {
  const logo = bandLogo(id, size);
  if (!logo) return null;
  return <span className={`band-logo ${logo.onDark ? "dark-logo" : ""} ${className}`}><img src={logo.src} width={logo.width} height={logo.height} alt="" loading="lazy" decoding="async" /></span>;
}

export function BandTip({ subject, edge = "", size = "lg" }: { subject: Subject; edge?: "l" | "r" | ""; size?: "sm" | "lg" }) {
  return <span aria-hidden="true" className={`tip ${edge}`} style={{ "--c": subject.accent } as CSSProperties}>
    <BandLogo id={subject.id} size={size} /><span className="cap">{subject.label}<i>{subject.accent}</i></span>
  </span>;
}
