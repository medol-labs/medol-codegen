import { branding as config } from "../domain/branding";

export type Branding = {
  title?: string;
  logo?: string;
  favicon?: string;
  themeColor?: string;
  defaultTheme?: "light" | "dark" | "system";
};

const branding: Branding = config;

function assetUrl(path: string) {
  if (/^(?:[a-z]+:|\/\/)/i.test(path)) return path;
  return import.meta.env.BASE_URL + path.replace(/^\/+/, "");
}

export const appBrand = {
  ...branding,
  logo: branding.logo && assetUrl(branding.logo),
};

export function applyBrowserBrand() {
  if (branding.favicon) {
    const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
      ?? document.createElement("link");
    link.rel = "icon";
    link.removeAttribute("type");
    link.href = assetUrl(branding.favicon);
    if (!link.isConnected) document.head.append(link);
  }
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta && branding.themeColor) meta.content = branding.themeColor;
}
