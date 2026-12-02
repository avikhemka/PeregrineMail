// READ-3 "people you know", browser side: the same rules as src-tauri/src/reading/trust.rs, used
// by the browser mock (mockReading.ts). In the app the decision is made in Rust only.

/** Mirrors trust.rs PUBLIC_PROVIDERS / PROVIDER_FAMILIES (keep the lists in step). */
export const PUBLIC_PROVIDERS = [
  "gmail.com", "googlemail.com", "outlook.com", "msn.com", "icloud.com", "me.com", "mac.com", "aol.com",
  "proton.me", "protonmail.com", "pm.me", "zoho.com", "mail.com", "fastmail.com", "hey.com", "qq.com", "163.com",
];
export const PROVIDER_FAMILIES = ["hotmail", "live", "yahoo", "gmx", "yandex", "outlook", "ymail", "rocketmail"];

export function isPublicProvider(domain: string): boolean {
  const d = domain.toLowerCase().replace(/\.+$/, "");
  if (PUBLIC_PROVIDERS.includes(d)) return true;
  const i = d.indexOf(".");
  if (i < 0) return false;
  const rest = d.slice(i + 1).split(".");
  return PROVIDER_FAMILIES.includes(d.slice(0, i)) && rest.length <= 2 && rest.every((l) => l.length >= 2 && l.length <= 3);
}

export function domainOf(addr: string): string | null {
  const at = addr.trim().lastIndexOf("@");
  if (at < 0) return null;
  const d = addr.trim().slice(at + 1).toLowerCase().replace(/\.+$/, "");
  return d.includes(".") && !d.startsWith(".") ? d : null;
}

/** `domain` equals one of `org` or is a subdomain of one. */
export function domainIn(domain: string, org: ReadonlySet<string>): boolean {
  let rest = domain.toLowerCase();
  for (;;) {
    if (org.has(rest)) return true;
    const i = rest.indexOf(".");
    if (i < 0 || !rest.slice(i + 1).includes(".")) return false;
    rest = rest.slice(i + 1);
  }
}

/** Organisation domains from your addresses and internalDomains, public providers removed. */
export function orgDomains(addresses: string[], internal: string[]): string[] {
  const all = new Set<string>();
  for (const a of addresses) {
    const d = domainOf(a);
    if (d) all.add(d);
  }
  for (const d of internal) all.add(d.trim().replace(/^@+/, "").replace(/\.+$/, "").toLowerCase());
  const list = [...all].filter((d) => d.includes(".") && !isPublicProvider(d)).sort();
  const set = new Set(list);
  return list.filter((d) => {
    const i = d.indexOf(".");
    const parent = d.slice(i + 1);
    return !(parent.includes(".") && domainIn(parent, set));
  });
}
