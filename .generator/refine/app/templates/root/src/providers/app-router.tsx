import { Authenticated, CanAccess } from "@refinedev/core";
import {
  CatchAllNavigate,
  NavigateToResource,
} from "@refinedev/react-router";
import { NuqsAdapter } from "nuqs/adapters/react-router/v7";
import { Navigate, Outlet, Route, Routes } from "react-router";

import { contextRoutes } from "@/contexts/routes";
import { ErrorComponent } from "@/components/refine-ui/layout/error-component";
import { Layout } from "@/components/refine-ui/layout/layout";
import { Dashboard } from "@/pages/dashboard";
import { resolvePageOverride } from "@/domain/page-overrides";
import { customPages } from "@/domain/custom-pages";
<% if (typeof iamProfileEnabled !== 'undefined' && iamProfileEnabled) { -%>
import { AccountProfile } from "@/pages/account/profile";
<% } -%>
import { ForgotPassword } from "@/pages/forgot-password";
import { Login } from "@/pages/login";
<% if (typeof iamEnabled !== 'undefined' && iamEnabled) { -%>
import { AdminSetup } from "@/pages/setup/admin";
import { PortalSso } from "@/pages/sso/portal";
<% } -%>
import { AuthenticatedRouteExtension } from "@/domain/app-extensions";

export const AppRouter = () => {
  return (
    <Routes>
<% if (typeof iamEnabled !== 'undefined' && iamEnabled) { -%>
      <Route path="/setup/admin" element={<AdminSetup />} />
      <Route path="/sso/portal" element={<PortalSso />} />
<% } -%>
      <Route path="/register" element={<Navigate to="/login" replace />} />
      <Route
        element={
          <Authenticated
            key="authenticated-inner"
            fallback={<CatchAllNavigate to="/login" />}
          >
            <AuthenticatedRouteExtension>
              <Layout>
                <NuqsAdapter>
                  <Outlet />
                </NuqsAdapter>
              </Layout>
            </AuthenticatedRouteExtension>
          </Authenticated>
        }
      >
        <Route index element={<NavigateToResource resource="dashboard" />} />
        <Route path="/dashboard" element={resolvePageOverride("dashboard", "list", <Dashboard />)} />
<% if (typeof iamProfileEnabled !== 'undefined' && iamProfileEnabled) { -%>
        <Route path="/account/profile" element={<AccountProfile />} />
<% } -%>
        {contextRoutes}
        {customPages.map(({ path, resource, element }) => (
          <Route key={path} path={path} element={
            <CanAccess resource={resource} action="list" fallback={<ErrorComponent />}>
              {element}
            </CanAccess>
          } />
        ))}
        <Route path="*" element={<ErrorComponent />} />
      </Route>
      <Route
        element={
          <Authenticated key="authenticated-outer" fallback={<Outlet />}>
            <NavigateToResource />
          </Authenticated>
        }
      >
        <Route path="/login" element={<Login />} />
        <Route path="/forgot-password" element={<ForgotPassword />} />
      </Route>
    </Routes>
  );
};
