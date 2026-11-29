import { useTranslate } from "@refinedev/core";
import { Link } from "react-router";
import { AdminSetupForm } from "@/components/refine-ui/form/admin-setup-form";
import { LanguageSwitcher } from "@/components/refine-ui/layout/header";
import { Button } from "@/components/ui/button";
import { useAdminSetupStatus } from "@/hooks/use-admin-setup-status";

export function AdminSetup() {
  const t = useTranslate();
  const { data, isError, isPending, isFetching, isFetchedAfterMount, refetch } = useAdminSetupStatus();

  const setupUnavailable = isFetchedAfterMount && !isError && data === false;
  if (isFetchedAfterMount && !isError && data === true) return <AdminSetupForm />;

  return (
    <main className="flex min-h-svh flex-col items-center justify-center gap-4 px-6">
      <div className="fixed right-4 top-4"><LanguageSwitcher /></div>
      <p role="status">
        {setupUnavailable
          ? t("auth.adminSetup.notAvailable", "Administrator setup is complete or is disabled for this deployment.")
          : (isPending || isFetching)
            ? t("auth.adminSetup.checkingStatus", "Checking administrator setup status…")
            : t("auth.adminSetup.statusUnavailable", "Could not check administrator setup status.")}
      </p>
      {isError && (
        <Button variant="outline" disabled={isFetching} onClick={() => void refetch()}>
          {t("auth.adminSetup.retryStatus", "Retry")}
        </Button>
      )}
      <Link className="text-primary underline" to="/login">
        {t("auth.signIn.title", "Sign in")}
      </Link>
    </main>
  );
}
