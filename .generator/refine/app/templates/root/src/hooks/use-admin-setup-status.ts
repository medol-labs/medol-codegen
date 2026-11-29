import { useQuery } from "@tanstack/react-query";
import { authBackendBaseUrl } from "@/providers/api-auth";

export function useAdminSetupStatus(refreshWhileOpen = false) {
  const url = `${authBackendBaseUrl()}/api/auth/admin-setup-status`;

  return useQuery({
    queryKey: ["admin-setup-status", url],
    queryFn: async ({ signal }) => {
      const response = await fetch(url, { cache: "no-store", signal });
      if (!response.ok) throw new Error("Could not load administrator setup status.");

      const status: { available: boolean } = await response.json();
      if (typeof status.available !== "boolean") throw new Error("Invalid administrator setup status.");
      return status.available;
    },
    retry: false,
    refetchInterval: refreshWhileOpen ? 5000 : false,
  });
}
