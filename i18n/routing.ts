import { defineRouting } from "next-intl/routing";

export const routing = defineRouting({
  locales: ["en"],
  defaultLocale: "en",
  localePrefix: "always",
});

/**
 * Maps an unknown/supported locale to a locale safe for countdown formatting.
 * Any locale not in the routing config falls back to the default locale.
 */
export function resolveCountdownLocale(
  locale: string | undefined | null,
): (typeof routing.locales)[number] {
  const supported = routing.locales.find((candidate) => candidate === locale);
  if (supported) {
    return supported;
  }
  return routing.defaultLocale;
}
