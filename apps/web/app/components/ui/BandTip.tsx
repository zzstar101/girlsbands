import type { CSSProperties } from "react";
import manifest from "../../../../../assets/band-logos/manifest.json";
import type { Subject } from "../../features/feed/bands";

const vectorFiles = import.meta.glob('../../../../../assets/band-logos/*.svg', { eager: true, import: 'default', query: '?url&no-inline' }) as Record<string, string>;

export function bandVector(id: string) {
  const src = vectorFiles[`../../../../../assets/band-logos/${id}.svg`];
  const size = id === "sumimi" ? { width: 1140, height: 318 } : manifest.logos[id as keyof typeof manifest.logos];
  return src && size ? { src, width: size.width, height: size.height } : null;
}

export function BandLogo({ id, className = "band-logo" }: { id: string; className?: string }) {
  const logo = bandVector(id);
  if (!logo) return null;
  return <span className={className}><img src={logo.src} width={logo.width} height={logo.height} alt="" loading="lazy" decoding="async" /></span>;
}

export function BandTip({ subject, edge = "" }: { subject: Subject; edge?: "l" | "r" | "" }) {
  return <span aria-hidden="true" className={`tip ${edge}`} style={{ "--c": subject.accent } as CSSProperties}>
    <BandLogo id={subject.id} /><span className="cap">{subject.label}<i>{subject.accent}</i></span>
  </span>;
}
