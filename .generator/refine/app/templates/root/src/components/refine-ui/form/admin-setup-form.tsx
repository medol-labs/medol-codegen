"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { InputPassword } from "@/components/refine-ui/form/input-password";
import { LanguageSwitcher } from "@/components/refine-ui/layout/header";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { cn } from "@/lib/utils";
import { authProviderMode } from "@/providers/api-auth";
import { supabaseClient } from "@/providers/supabase-client";
import {
  useLink,
  useNotification,
  useRefineOptions,
  useRegister,
  useTranslate,
} from "@refinedev/core";

export const AdminSetupForm = () => {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [setupToken, setSetupToken] = useState("");

  const { open } = useNotification();

  const Link = useLink();

  const { title } = useRefineOptions();

  const { mutate: register, isPending } = useRegister();
  const t = useTranslate();
  const isLocalAuth = authProviderMode() === "local";

  const session = useQuery({
    queryKey: ["administrator-setup-supabase-session"],
    queryFn: async () => (await supabaseClient.auth.getSession()).data.session,
    enabled: !isLocalAuth,
    retry: false,
  });
  const checkingSession = !isLocalAuth && session.isPending;
  const needsCredentials = isLocalAuth || (!checkingSession && !session.data);

  const handleSetup = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();

    if (isLocalAuth && password !== confirmPassword) {
      open?.({
        type: "error",
        message: t("auth.adminSetup.passwordMismatch", "Passwords don't match"),
        description: t("auth.adminSetup.passwordMismatchDescription", "Please make sure both password fields contain the same value."),
      });

      return;
    }

    register({
      email,
      password,
      setupToken,
    });
  };

  return (
    <div
      className={cn(
        "flex",
        "flex-col",
        "items-center",
        "justify-center",
        "px-6",
        "py-8",
        "min-h-svh"
      )}
    >
      <div className={cn("fixed", "right-4", "top-4")}>
        <LanguageSwitcher />
      </div>
      <div className={cn("flex", "items-center", "justify-center")}>
        {title.icon && (
          <div
            className={cn(
              "text-foreground",
              "h-14",
              "w-14",
              "[&>img]:h-full",
              "[&>img]:w-full",
              "[&>img]:object-contain",
              "[&>svg]:h-full",
              "[&>svg]:w-full"
            )}
          >
            {title.icon}
          </div>
        )}
      </div>

      <Card className={cn("sm:w-[456px]", "p-12", "mt-6")}>
        <CardHeader className={cn("px-0")}>
          <CardTitle
            className={cn(
              "text-green-600",
              "dark:text-green-400",
              "text-3xl",
              "font-semibold"
            )}
          >
            {t("auth.signIn.setupAdmin", "Setup admin")}
          </CardTitle>
          <CardDescription
            className={cn("text-muted-foreground", "font-medium")}
          >
            {isLocalAuth
              ? t("auth.adminSetup.localDescription", "Initialize the local administrator account")
              : t("auth.adminSetup.supabaseDescription", "Sign in with your existing Supabase account to set it up as administrator")}
          </CardDescription>
        </CardHeader>

        <Separator />

        <CardContent className={cn("px-0")}>
          <form onSubmit={handleSetup}>
            {!isLocalAuth && session.data?.user.email && (
              <p className="text-muted-foreground text-sm">{session.data.user.email}</p>
            )}
            {needsCredentials && (
              <>
                <div className="flex flex-col gap-2">
                  <Label htmlFor="email">
                    {isLocalAuth ? t("auth.fields.username", "Username") : t("auth.fields.email", "Email")}
                  </Label>
                  <Input
                    id="email"
                    type={isLocalAuth ? "text" : "email"}
                    autoComplete="username"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </div>
                <div className="relative mt-6 flex flex-col gap-2">
                  <Label htmlFor="password">{t("auth.fields.password", "Password")}</Label>
                  <InputPassword
                    id="password"
                    autoComplete={isLocalAuth ? "new-password" : "current-password"}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                  />
                </div>
              </>
            )}

            {isLocalAuth && (
              <div className="relative mt-6 flex flex-col gap-2">
                <Label htmlFor="confirmPassword">{t("auth.adminSetup.confirmPassword", "Confirm password")}</Label>
                <InputPassword
                  id="confirmPassword"
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  required
                />
              </div>
            )}

            <div className="relative mt-6 flex flex-col gap-2">
              <Label htmlFor="setupToken">{t("auth.adminSetup.setupToken", "Setup token")}</Label>
              <Input
                id="setupToken"
                type="password"
                autoComplete="off"
                required
                value={setupToken}
                onChange={(e) => setSetupToken(e.target.value)}
              />
            </div>
            <Button type="submit" disabled={isPending || checkingSession} size="lg" className="mt-6 w-full">
              {isPending ? t("auth.adminSetup.submitting", "Initializing…") : t("auth.adminSetup.submit", "Initialize admin")}
            </Button>
          </form>
        </CardContent>

        <Separator />

        <CardFooter>
          <div className={cn("w-full", "text-center text-sm")}>
            <span className={cn("text-sm", "text-muted-foreground")}>
              {t("auth.adminSetup.haveAccount", "Have an account?")}{" "}
            </span>
            <Link
              to="/login"
              className={cn(
                "text-blue-600",
                "dark:text-blue-400",
                "font-semibold",
                "underline"
              )}
            >
              {t("auth.signIn.submit", "Sign in")}
            </Link>
          </div>
        </CardFooter>
      </Card>
    </div>
  );
};

AdminSetupForm.displayName = "AdminSetupForm";
