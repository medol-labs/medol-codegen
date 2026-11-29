import type { AuthProvider } from "@refinedev/core";
import type { Provider } from "@supabase/supabase-js";
import {
  authBackendBaseUrl,
  authProviderMode,
  cachedCurrentUser,
  clearLocalAuth,
  fetchCurrentUser,
  getAccessToken,
  storeLocalAuth,
  validateCurrentSession,
} from "./api-auth";
<% if (typeof iamEnabled !== 'undefined' && iamEnabled) { -%>
import { i18nProvider } from "./i18n";
<% } -%>
import { supabaseClient } from "./supabase-client";

const readErrorMessage = async (response: Response, fallback: string) => {
  const text = await response.text();
  if (!text) {
    return fallback;
  }

  try {
    const payload = JSON.parse(text);
    return payload.detail || payload.title || payload.message || text;
  } catch {
    return text;
  }
};

<% if (typeof iamEnabled !== 'undefined' && iamEnabled) { -%>
const t = (key: string, fallback: string) => i18nProvider.translate(key, {}, fallback);

const adminSetupFailure = (name = t("auth.adminSetup.tryAgain", "Please try again later.")) => ({
  success: false as const,
  error: { message: t("auth.adminSetup.failed", "Admin setup failed"), name },
});

const adminSetupResponseFailure = async (response: Response) => {
  const detail = await readErrorMessage(response, "");
  if (detail === "Invalid admin setup token.") {
    return adminSetupFailure(t("auth.adminSetup.invalidToken", detail));
  }
  if (detail === "Admin setup token is not configured.") {
    return adminSetupFailure(t("auth.adminSetup.missingTokenConfig", detail));
  }
  if (detail === "Retry setup with the original administrator account.") {
    return adminSetupFailure(t("auth.adminSetup.retryOriginalAccount", detail));
  }
  switch (response.status) {
    case 400:
      return adminSetupFailure(t("auth.adminSetup.invalidInput", "Check the administrator details and try again."));
    case 401:
      return adminSetupFailure(authProviderMode() === "local"
        ? t("auth.adminSetup.invalidToken", "Invalid admin setup token.")
        : t("auth.adminSetup.signInToSupabase", "Sign in with the Supabase administrator account first."));
    case 404:
      return adminSetupFailure(t("auth.adminSetup.disabled", "Admin setup is disabled."));
    case 409:
      return adminSetupFailure(t("auth.adminSetup.alreadyInitialized", "Admin account is already initialized."));
    default:
      return adminSetupFailure();
  }
};

<% } -%>
const authProvider: AuthProvider = {
  login: async (params) => {
    const { email, username, password, providerName } = params as {
      email?: string;
      username?: string;
      password?: string;
      providerName?: string;
    };

    try {
      if (authProviderMode() === "local") {
        const response = await fetch(`${authBackendBaseUrl()}/api/auth/login`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            username: username ?? email,
            password,
          }),
        });

        if (!response.ok) {
          const message = await readErrorMessage(response, "Invalid username or password");
          return {
            success: false,
            error: {
              message: "Login failed",
              name: message,
            },
          };
        }

        const payload = await response.json();
        storeLocalAuth(payload.accessToken, payload.user);

        return {
          success: true,
          redirectTo: "/",
        };
      }

      if (providerName) {
        const { data, error } = await supabaseClient.auth.signInWithOAuth({
          provider: providerName as Provider,
        });

        if (error) {
          return {
            success: false,
            error,
          };
        }

        if (data?.url) {
          return {
            success: true,
            redirectTo: "/",
          };
        }
      }

      if (!email || !password) {
        return {
          success: false,
          error: {
            message: "Login failed",
            name: "Email and password are required",
          },
        };
      }

      const { data, error } = await supabaseClient.auth.signInWithPassword({
        email,
        password,
      });

      if (error) {
        return {
          success: false,
          error,
        };
      }

      if (data?.user) {
        await fetchCurrentUser();

        return {
          success: true,
          redirectTo: "/",
        };
      }
    } catch (error: any) {
      return {
        success: false,
        error,
      };
    }

    return {
      success: false,
      error: {
        message: "Login failed",
        name: "Invalid email or password",
      },
    };
  },
<% if (typeof iamEnabled !== 'undefined' && iamEnabled) { -%>
  register: async ({ email, password, setupToken }) => {
    if (authProviderMode() === "local") {
      try {
        const response = await fetch(`${authBackendBaseUrl()}/api/auth/setup-admin`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            setupToken,
            username: email,
            password,
          }),
        });

        if (!response.ok) {
          return await adminSetupResponseFailure(response);
        }

        return {
          success: true,
          redirectTo: "/login",
          successNotification: {
            message: t("auth.adminSetup.success", "Admin account initialized"),
            description: t("auth.adminSetup.localSuccess", "You can now sign in with the administrator account."),
          },
        };
      } catch {
        return adminSetupFailure();
      }
    }

    try {
      const { data } = await supabaseClient.auth.getSession();
      let token = data.session?.access_token;

      if (!token && email && password) {
        const signIn = await supabaseClient.auth.signInWithPassword({ email, password });
        token = signIn.data.session?.access_token;
      }
      if (!token) {
        return adminSetupFailure(t("auth.adminSetup.signInToSupabase", "Sign in with the Supabase administrator account first."));
      }

      const response = await fetch(`${authBackendBaseUrl()}/api/auth/setup-supabase-admin`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          setupToken,
        }),
      });

      if (!response.ok) {
        return await adminSetupResponseFailure(response);
      }

      clearLocalAuth();
      const currentUser = await fetchCurrentUser().catch(() => null);
      const adminReady = currentUser?.roles.includes("ADMIN") === true;
      if (!adminReady) clearLocalAuth();

      return {
        success: true,
        redirectTo: adminReady ? "/" : "/login",
        successNotification: {
          message: t("auth.adminSetup.success", "Admin account initialized"),
          description: adminReady
            ? t("auth.adminSetup.supabaseSuccess", "The current Supabase user is now the administrator.")
            : t("auth.adminSetup.supabaseRefreshPending", "The administrator is initialized. Sign in to continue."),
        },
      };
    } catch {
      return adminSetupFailure();
    }
  },
<% } -%>
  forgotPassword: async ({ email }) => {
    if (authProviderMode() === "local") {
      return {
        success: false,
        error: {
          message: "Forgot password failed",
          name: "Local password reset is not enabled",
        },
      };
    }

    try {
      const { data, error } = await supabaseClient.auth.resetPasswordForEmail(
        email,
        {
          redirectTo: `${window.location.origin}/update-password`,
        }
      );

      if (error) {
        return {
          success: false,
          error,
        };
      }

      if (data) {
        return {
          success: true,
        };
      }
    } catch (error: any) {
      return {
        success: false,
        error,
      };
    }

    return {
      success: false,
      error: {
        message: "Forgot password failed",
        name: "Invalid email",
      },
    };
  },
  updatePassword: async ({ password }) => {
    if (authProviderMode() === "local") {
      return {
        success: false,
        error: {
          message: "Update password failed",
          name: "Local password update is not enabled",
        },
      };
    }

    try {
      const { data, error } = await supabaseClient.auth.updateUser({
        password,
      });

      if (error) {
        return {
          success: false,
          error,
        };
      }

      if (data) {
        return {
          success: true,
          redirectTo: "/",
        };
      }
    } catch (error: any) {
      return {
        success: false,
        error,
      };
    }
    return {
      success: false,
      error: {
        message: "Update password failed",
        name: "Invalid password",
      },
    };
  },
  logout: async () => {
    clearLocalAuth();

    if (authProviderMode() === "local") {
      return {
        success: true,
        redirectTo: "/login",
      };
    }

    const { error } = await supabaseClient.auth.signOut();

    if (error) {
      return {
        success: false,
        error,
      };
    }

    return {
      success: true,
      redirectTo: "/login",
    };
  },
  onError: async (error) => {
    console.error(error);
    return { error };
  },
  check: async () => {
    try {
      const token = await getAccessToken();
      if (!token) {
        return {
          authenticated: false,
          error: {
            message: "Check failed",
            name: "Session not found",
          },
          logout: true,
          redirectTo: "/login",
        };
      }

      await validateCurrentSession();
    } catch (error: any) {
      clearLocalAuth();
      return {
        authenticated: false,
        error: error || {
          message: "Check failed",
          name: "Not authenticated",
        },
        logout: true,
        redirectTo: "/login",
      };
    }

    return {
      authenticated: true,
    };
  },
  getPermissions: async () => {
    const user = cachedCurrentUser() ?? (await fetchCurrentUser());
    return user.permissions;
  },
  getIdentity: async () => {
    return cachedCurrentUser() ?? (await fetchCurrentUser());
  },
};

export default authProvider;
