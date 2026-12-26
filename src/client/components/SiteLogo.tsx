import { Globe } from "lucide-react";
import { SITE_REGISTRY } from "../site-registry";

export function SiteLogo({ site }: { site: string }) {
  const key = site.split(":")[0].toLowerCase();
  const entry = SITE_REGISTRY.find(item => item.id === key || item.name.toLowerCase() === key || item.aliases.some(alias => alias === key));
  return entry
    ? <img className="site-logo" data-brand={entry.id} src={"/site-logos/" + entry.id + ".svg"} alt="" />
    : <Globe size={28} aria-hidden="true" />;
}
