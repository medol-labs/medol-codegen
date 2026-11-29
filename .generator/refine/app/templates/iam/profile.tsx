// Generated from config.json by the refine generator.
import { useTranslate } from "@refinedev/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { InputPassword } from "@/components/refine-ui/form/input-password";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { authBackendBaseUrl, authFetch } from "@/providers/api-auth";
import { supabaseClient } from "@/providers/supabase-client";

type Profile = {
  id: string;
  username: string;
  displayName: string | null;
  contactEmail: string | null;
  roles: string[];
  passwordProvider: "local" | "supabase" | "external";
};

type FormFeedback = { message: string; error?: boolean };

export function AccountProfile() {
  const t = useTranslate();
  const queryClient = useQueryClient();
  const url = authBackendBaseUrl() + "/api/auth/profile";
  const queryKey = ["iam-own-profile", url];
  const profile = useQuery({
    queryKey,
    queryFn: async ({ signal }): Promise<Profile> => {
      const response = await authFetch(url, { signal, cache: "no-store" });
      if (!response.ok) throw new Error("Profile unavailable");
      return response.json();
    },
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });

  return (
    <main className="mx-auto grid w-full max-w-3xl gap-6 p-4 md:p-8">
      <h1 className="text-2xl font-semibold">{t("account.profile.title", "Personal profile")}</h1>
      {profile.isPending && <p role="status">{t("account.profile.loading", "Loading account information…")}</p>}
      {profile.isError && (
        <div className="flex items-center gap-3">
          <p role="alert">{t("account.profile.loadError", "Could not load account information.")}</p>
          <Button variant="outline" disabled={profile.isFetching} onClick={() => void profile.refetch()}>
            {t("auth.adminSetup.retryStatus", "Retry")}
          </Button>
        </div>
      )}
      {profile.data && (
        <>
          <ProfileDetails
            key={profile.data.id}
            profile={profile.data}
            url={url}
            onSaved={(updated) => queryClient.setQueryData(queryKey, updated)}
          />
          <ProfilePassword provider={profile.data.passwordProvider} url={url} />
        </>
      )}
    </main>
  );
}

function ProfileDetails({ profile, url, onSaved }: {
  profile: Profile;
  url: string;
  onSaved: (profile: Profile) => void;
}) {
  const t = useTranslate();
  const [displayName, setDisplayName] = useState(profile.displayName ?? "");
  const [contactEmail, setContactEmail] = useState(profile.contactEmail ?? "");
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState<FormFeedback>();

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setFeedback(undefined);
    try {
      const response = await authFetch(url, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ displayName, contactEmail }),
      });
      if (!response.ok) throw new Error("Profile update rejected");
      const updated: Profile = await response.json();
      onSaved(updated);
      setDisplayName(updated.displayName ?? "");
      setContactEmail(updated.contactEmail ?? "");
      setFeedback({ message: t("account.profile.saved", "Account information updated.") });
    } catch {
      setFeedback({ error: true, message: t("account.profile.saveError", "Could not save account information. Check your entries and try again.") });
    } finally {
      setPending(false);
    }
  }

  return (
    <Card>
      <CardHeader><CardTitle>{t("account.profile.details", "Account information")}</CardTitle></CardHeader>
      <CardContent>
        <dl className="mb-6 grid gap-3 text-sm">
          <div>
            <dt className="text-muted-foreground">{t("auth.fields.username", "Username")}</dt>
            <dd className="break-all font-medium">{profile.username}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{t("account.profile.roles", "Roles")}</dt>
            <dd className="break-words font-medium">{profile.roles.length
              ? [...profile.roles].sort().join(", ")
              : t("account.profile.noRoles", "No roles assigned")}</dd>
          </div>
        </dl>
        <form className="grid gap-4" onSubmit={save}>
          <div className="grid gap-2">
            <Label htmlFor="profile-display-name">{t("account.profile.displayName", "Display name")}</Label>
            <Input id="profile-display-name" value={displayName} onChange={(event) => setDisplayName(event.target.value)}
              autoComplete="name" maxLength={120} disabled={pending} />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="profile-contact-email">{t("account.profile.contactEmail", "Contact email")}</Label>
            <Input id="profile-contact-email" type="email" value={contactEmail} onChange={(event) => setContactEmail(event.target.value)}
              autoComplete="email" maxLength={254} disabled={pending} />
          </div>
          <div><Button type="submit" disabled={pending}>{t("account.profile.save", "Save changes")}</Button></div>
          <Feedback feedback={feedback} />
        </form>
      </CardContent>
    </Card>
  );
}

function ProfilePassword({ provider, url }: { provider: Profile["passwordProvider"]; url: string }) {
  const t = useTranslate();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [nonce, setNonce] = useState("");
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState<FormFeedback>();

  async function sendCode() {
    setPending(true);
    setFeedback(undefined);
    try {
      const { error } = await supabaseClient.auth.reauthenticate();
      if (error) throw error;
      setFeedback({ message: t("account.profile.codeSent", "Verification code sent.") });
    } catch {
      setFeedback({ error: true, message: t("account.profile.codeError", "Could not send a verification code.") });
    } finally {
      setPending(false);
    }
  }

  async function changePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (newPassword !== confirmation) {
      setFeedback({ error: true, message: t("auth.adminSetup.passwordMismatch", "Passwords don't match") });
      return;
    }
    if (provider === "local" && new TextEncoder().encode(newPassword).length > 72) {
      setFeedback({ error: true, message: t("account.profile.passwordTooLong", "Use at most 72 UTF-8 bytes.") });
      return;
    }
    setPending(true);
    setFeedback(undefined);
    try {
      if (provider === "local") {
        const response = await authFetch(url + "/password", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ currentPassword, newPassword }),
        });
        if (response.status === 400 || response.status === 422) {
          setFeedback({ error: true, message: t("account.profile.passwordRejected", "Check your current password and choose a different new password.") });
          return;
        }
        if (!response.ok) throw new Error("Password change rejected");
      } else {
        const { error } = await supabaseClient.auth.updateUser({ password: newPassword, nonce: nonce.trim() || undefined });
        if (error?.code === "reauthentication_needed" || error?.code === "reauthentication_not_valid") {
          setFeedback({ error: true, message: t("account.profile.codeRequired", "Request a verification code and enter it to continue.") });
          return;
        }
        if (error) throw error;
      }
      setCurrentPassword("");
      setNewPassword("");
      setConfirmation("");
      setNonce("");
      setFeedback({ message: t("account.profile.passwordSaved", "Password changed.") });
    } catch {
      setFeedback({ error: true, message: t("account.profile.passwordError", "Could not change the password. Check the password requirements and try again.") });
    } finally {
      setPending(false);
    }
  }

  return (
    <Card>
      <CardHeader><CardTitle>{t("account.profile.password", "Change password")}</CardTitle></CardHeader>
      <CardContent>
        {provider === "external" ? (
          <p className="text-muted-foreground text-sm">{t("account.profile.externalPassword", "Manage your password with your sign-in provider.")}</p>
        ) : (
          <form className="grid gap-4" onSubmit={changePassword}>
            {provider === "local" && (
              <div className="grid gap-2">
                <Label htmlFor="profile-current-password">{t("account.profile.currentPassword", "Current password")}</Label>
                <InputPassword id="profile-current-password" value={currentPassword}
                  onChange={(event) => setCurrentPassword(event.target.value)} autoComplete="current-password" disabled={pending} required />
              </div>
            )}
            <div className="grid gap-2">
              <Label htmlFor="profile-new-password">{t("account.profile.newPassword", "New password")}</Label>
              <InputPassword id="profile-new-password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)}
                autoComplete="new-password" minLength={provider === "local" ? 8 : undefined} disabled={pending} required />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="profile-confirm-password">{t("auth.adminSetup.confirmPassword", "Confirm password")}</Label>
              <InputPassword id="profile-confirm-password" value={confirmation} onChange={(event) => setConfirmation(event.target.value)}
                autoComplete="new-password" disabled={pending} required />
            </div>
            {provider === "supabase" && (
              <div className="grid gap-2">
                <Label htmlFor="profile-password-code">{t("account.profile.verificationCode", "Verification code (if required)")}</Label>
                <div className="flex flex-wrap gap-2">
                  <Input className="max-w-48" id="profile-password-code" value={nonce} onChange={(event) => setNonce(event.target.value)}
                    autoComplete="one-time-code" disabled={pending} />
                  <Button type="button" variant="outline" disabled={pending} onClick={() => void sendCode()}>
                    {t("account.profile.sendCode", "Send code")}
                  </Button>
                </div>
              </div>
            )}
            <div><Button type="submit" disabled={pending}>{t("account.profile.password", "Change password")}</Button></div>
            <Feedback feedback={feedback} />
          </form>
        )}
      </CardContent>
    </Card>
  );
}

function Feedback({ feedback }: { feedback?: FormFeedback }) {
  return feedback ? (
    <p role={feedback.error ? "alert" : "status"} className={feedback.error ? "text-destructive text-sm" : "text-sm"}>
      {feedback.message}
    </p>
  ) : null;
}
