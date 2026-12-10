import { customPages } from "@/domain/custom-pages";
import { resources } from "./resources";

export function resolvePageLocation(pathname: string) {
  const page = customPages.find((entry) => entry.path === pathname);
  const list = page && resources.find((item) => item.name === page.resource)?.list;
  return { page, modulePath: typeof list === "string" ? list : pathname };
}
