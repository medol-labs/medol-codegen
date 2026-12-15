# <%= appTitle %>

<%= domainTitle %>

See EXTENSIONS.md for persistent theme, logo, favicon and title overrides.

By default the green icon uses the domain initials. The sidebar and browser tab use the full
project title. To localize it, define `app.brand.title` in the project's model
translation bundle for each locale. The HTML title uses the default locale and
the application updates it when the active locale changes. In a multi-frontend
model the title defaults to the selected frontend title instead; localize each
application with `frontendApplications.<frontendName>.title`.

This [Refine](https://github.com/refinedev/refine) project was generated with [create refine-app](https://github.com/refinedev/refine/tree/master/packages/create-refine-app).

## Getting Started

A React Framework for building internal tools, admin panels, dashboards & B2B apps with unmatched flexibility ✨

Refine's hooks and components simplifies the development process and eliminates the repetitive tasks by providing industry-standard solutions for crucial aspects of a project, including authentication, access control, routing, networking, state management, and i18n.

## Generated Code And Extensions

This frontend is generated from a MEDOL/codegen model. Generated files under
`src/contexts/**`, `src/contexts/resources.tsx`, and
`src/contexts/routes.tsx` are fallback implementations and may be
overwritten by regeneration.

Business-specific customizations should live under stable hand-written
extension points in `src/domain/**`:

- `src/domain/app-extensions.tsx` for app providers, backend/resource filters,
  backend URL resolution, header actions, route guards, and extra access
  decisions.
- `src/domain/page-overrides.tsx` for resource page and command page overrides.
- `src/domain/resource-overrides.tsx` for Refine resource metadata overrides.
- `src/domain/menu-icons.tsx` for menu icon overrides.
- `src/app/composition/composition.custom.ts` for typed static extension,
  override, and blueprint registrations.

See `EXTENSIONS.md` for the generated extension manifest. It lists each
frontend application, backend module, resource, command, field, override key,
default fallback implementation, type signature, and stable hand-written path.
The extension model follows a static composition flow. The generator owns
`src/app/composition/composition.generated.ts` and resolves it with
`src/app/composition/composition.custom.ts` through
`src/app/composition/composition.resolved.ts`. Business projects own
`composition.custom.ts`.

```text
MEDOL / Codegen Model -> Blueprint / Extension / Override -> React App
```

## Available Scripts

### Running the development server.

```bash
    pnpm run dev
```

### Building for production.

```bash
    pnpm run build
```

### Running the production server.

```bash
    pnpm run start
```

## Container Image

Build the frontend image:

```bash
node scripts/build-images.mjs
```

Images follow the native Docker platform by default. Override the target CPU architecture when needed:

```bash
node scripts/build-images.mjs --platform linux/arm64
```

The production image is a static nginx image. Runtime environment variables are written to `/usr/share/nginx/html/runtime-config.js` when the container starts, so the same image can be reused across environments.

Configure these values in `.env` or the Compose environment:

- `VITE_API_URL` for Supabase URL when Supabase auth, live updates, or the Supabase data provider are enabled
- `VITE_SUPABASE_API_KEY` for Supabase anon API key when Supabase auth, live updates, or the Supabase data provider are enabled
- `VITE_AUTH_PROVIDER` for authentication mode: `local` or `supabase`; default: `local`
- `VITE_ACCESS_CONTROL_MODE` for frontend permission checks: `permissive` or `strict`; default: `permissive`
- `VITE_AUTH_API_URL` for login and current-user API; when omitted, it falls back to the backend module that contains `IdentityAccessManagement`
<% backendModules.forEach((module) => { -%>
- `<%= module.envName %>` for `<%= module.label %>`; default: `<%= module.defaultApiUrl %>`
<% }) -%>

```bash
docker compose up -d
```

Build the frontend image:

```bash
node scripts/build-images.mjs
```

The build uses pnpm, Docker BuildKit cache mounts for package-manager downloads, and reuses the previous local image as `--cache-from` when available. It follows the native Docker platform by default; pass `--platform linux/amd64` or set `DOCKER_DEFAULT_PLATFORM` when a fixed target architecture is required.

The Docker image build runs `pnpm run build:bundle` to avoid repeating a full TypeScript check inside the image. Run `pnpm run build` or `pnpm run typecheck` in local development or CI before publishing when type-check validation is required.

Export and import the image for an offline environment:

```bash
node scripts/export-images.mjs --output ./frontend-images.tar
node scripts/import-images.mjs --output ./frontend-images.tar
```

Push the image to a registry:

```bash
DOCKER_IMAGE_PREFIX=<registry-host>:<registry-port>/<namespace> node scripts/push-images.mjs
```

The image name defaults to `medol/<%= imageName %>:0.0.1-SNAPSHOT`. Override it with `--prefix`, `--image`, and `--version`.

Run the built image with Docker Compose:

```bash
docker compose up -d
```

The compose file maps `${CONSOLE_PORT:-5173}` on the host to nginx port `80` in the container. Override `CONSOLE_IMAGE` when using a custom image name.

## Auth

The generated frontend supports local auth and Supabase auth through `VITE_AUTH_PROVIDER`. It also supports a fixed Portal SSO callback page when the backend has Portal SSO enabled.

### Portal SSO Page

The callback route is:

```text
/sso/portal?token=<portal-jwt>&redirect=/target-page&systemSource=PORTAL
```

The page also accepts `jwt` or `portalJwt` instead of `token`, `requestedPath` instead of `redirect`, and `userSource` instead of `systemSource`.

The page calls:

```http
POST /api/auth/exchange-portal-jwt
```

using `VITE_AUTH_API_URL` as the auth backend base URL. The backend validates the portal JWT, registers a missing user if needed, and returns a system JWT. When `systemSource` is present in the callback URL, the frontend passes it to the backend so the new user's source can be recorded. The frontend stores the returned JWT in local auth storage and then navigates to the returned redirect path.

If the backend reports that permissions are not assigned yet, the page keeps the user signed in but shows an awaiting-permission state. The user must contact an administrator so roles can be assigned.

### Token Selection

When a local system JWT is present, the frontend uses it for API calls. If no local JWT exists and `VITE_AUTH_PROVIDER=supabase`, the frontend falls back to the current Supabase session token.

This lets Portal SSO coexist with Supabase mode: portal users receive a generated system JWT, while normal Supabase users continue to use Supabase JWTs.

## Learn More

To learn more about **Refine**, please check out the [Documentation](https://refine.dev/docs)

- **Supabase Data Provider** [Docs](https://refine.dev/docs/core/providers/data-provider/#overview)
- **shadcn/ui** [Docs](https://refine.dev/docs/guides-concepts/general-concepts/#headless-concept)
- **React Router** [Docs](https://refine.dev/docs/core/providers/router-provider/)

## License

MIT

## 自定义 CommandButtom

### Form

```js
const {
  refineCore: { onFinish },
  ...form
} = useForm({
  // resolver: zodResolver(formSchema),
  refineCoreProps: {
    resource: "demands",
    action: "create",
    dataProviderName: "command",
    meta: {
      command: "submitdemand",
    },
    redirect: false,
  },
});
```

useCommandForm

```js
const {
  refineCore: { onFinish },
  ...form
} = useCommandForm({
  resource: "giftcards",
  command: "redeem",
  aggregateId: id,
  redirect: false,
});

const {
  refineCore: { onFinish },
  ...form
} = useCommandForm({
  resource: "giftcards",
  command: "redeem",
  aggregateId: id,
  redirect: false,
});
```

### DataProvider

提供专门的 Provider，利用 refine create 方法，resource、command 拼写 command url

```js
import type { DataProvider } from "@refinedev/core";
import type { SupabaseClient } from "@supabase/supabase-js";
import { dataProvider as supabaseDataProvider } from "./data";

export const commandDataProvider = (
  supabaseClient: SupabaseClient<any, any, any>,
): Required<DataProvider> => {
  const baseUrl = "http://localhost:8080";

  return {
    ...supabaseDataProvider,
    create: async ({ resource, variables, meta }) => {
      const command = meta?.command;
      if (!command) {
        throw new Error(
          `[commandProvider] meta.command is required for command create`,
        );
      }

      const res = await fetch(
        `${baseUrl}/api/${resource}/${command}${
          meta.aggregateId ? "/" + meta.aggregateId : ""
        }`,
        {
          method: "POST",
          body: JSON.stringify(variables),
          headers: {
            "Content-Type": "application/json",
          },
        },
      );

      if (!res.ok) {
        throw new Error(`Command failed: ${resource}.${command}`);
      }

      return {
        data: await res.json(),
      };
    },
    getApiUrl: () => {
      throw Error("Not implemented on refine-supabase data provider.");
    },

    custom: () => {
      throw Error("Not implemented on refine-supabase data provider.");
    },
  };
};

import { supabaseClient } from "./supabase-client";

export const commandProvider = commandDataProvider(supabaseClient);
```

### userCommandButton

useCommandCan

```js
import type { UseQueryResult } from "@tanstack/react-query";
import { useCan, type CanReturnType } from "@refinedev/core";

export type UseCommandButtonCanProps = {
  resource?: string,
  command: string,
  /**
   * Aggregate / Entity Id
   */
  id?: string | number,
  /**
   * 透传给 can 的其他参数
   */
  params?: Record<string, any>,
  /**
   * 是否启用权限校验（默认 true）
   */
  enabled?: boolean,
};

export const useCommandCan = ({
  resource,
  command,
  id,
  params,
  enabled = true,
}: UseCommandButtonCanProps): UseQueryResult<CanReturnType> => {
  return useCan({
    action: "create", // Command 在权限层等价于 create
    resource,
    params: {
      ...params,
      id,
      command, // 核心语义
    },
    queryOptions: {
      enabled,
    },
  });
};
```

useCommandButtonCanAccess

```js
import {
  AccessControlContext,
  BaseKey,
  CanReturnType,
  IResourceItem,
  useTranslate,
} from "@refinedev/core";
import React from "react";
import { useCommandCan } from "./useCommandCan";

type CommandCanAccessProps = {
  resource?: IResourceItem,
  command: string,
  id?: BaseKey,
  accessControl?: {
    enabled?: boolean,
    hideIfUnauthorized?: boolean,
  },
  meta?: Record<string, unknown>,
};

type CommandCanAccessValues = {
  title: string,
  hidden: boolean,
  disabled: boolean,
  canAccess: CanReturnType | undefined,
};

export const useCommandButtonCanAccess = (
  props: CommandCanAccessProps,
): CommandCanAccessValues => {
  const translate = useTranslate();
  const accessControlContext = React.useContext(AccessControlContext);

  const accessControlEnabled =
    props.accessControl?.enabled ??
    accessControlContext.options.buttons.enableAccessControl;

  const hideIfUnauthorized =
    props.accessControl?.hideIfUnauthorized ??
    accessControlContext.options.buttons.hideIfUnauthorized;

  const { data: canAccess } = useCommandCan({
    resource: props.resource?.name,
    command: props.command,
    params: { meta: props.meta, id: props.id, resource: props.resource },
    enabled: accessControlEnabled,
  });

  const title = React.useMemo(() => {
    if (canAccess?.can) return "";
    if (canAccess?.reason) return canAccess.reason;

    return translate(
      "buttons.notAccessTitle",
      "You don't have permission to access",
    );
  }, [canAccess?.can, canAccess?.reason, translate]);

  const hidden = accessControlEnabled && hideIfUnauthorized && !canAccess?.can;

  const disabled = canAccess?.can === false;

  return {
    title,
    hidden,
    disabled,
    canAccess,
  };
};
```

userCommandButton

```js
import {
  CanReturnType,
  useGo,
  useParsed,
  useResourceParams,
  type IResourceItem,
} from "@refinedev/core";
import { useCommandButtonCanAccess } from "./useCommandButtonCanAccess";

type CommandNavOpts = {
  resource?: string;
  command: string;
  id?: string | number;
  query?: Record<string, any>;
};

export const useCommandNavigation = () => {
  const { resources } = useResourceParams();
  const parsed = useParsed();
  const go = useGo();
  const resolveResource = (name?: string): IResourceItem | undefined => {
    return resources.find((r) => r.name === (name ?? parsed.resource));
  };

  const buildPath = (
    resource: IResourceItem,
    command: string,
    id?: string | number,
  ) => {
    const template =
      resource.meta?.commandRoute ?? "/:resource/:id/command/:command";

    return template
      .replace(":resource", resource.name)
      .replace(":id", id?.toString() ?? "")
      .replace(":command", command);
  };

  const commandUrl = ({
    resource,
    command,
    id,
    query,
  }: CommandNavOpts): string => {
    const resourceItem = resolveResource(resource);
    if (!resourceItem) return "";

    return go({
      to: buildPath(resourceItem, command, id ?? parsed.id),
      type: "path",
      query,
    }) as string;
  };

  const goCommand = (
    opts: CommandNavOpts,
    type: "push" | "replace" = "push",
  ) => {
    go({
      to: commandUrl(opts),
      type,
    });
  };

  return { commandUrl, goCommand };
};

export type UseCommandButtonProps = {
  command: string;
  id?: string | number;
  resource?: string;
  meta?: Record<string, unknown>;
  accessControl?: {
    enabled?: boolean;
    hideIfUnauthorized?: boolean;
  };
};

export type CommandButtonResult = {
  to: string;
  label: string;
  hidden: boolean;
  disabled: boolean;
  canAccess: CanReturnType | undefined;
  title: string;
};

export const useCommandButton = ({
  command,
  resource,
  id,
  accessControl,
  meta,
}: UseCommandButtonProps): CommandButtonResult => {
  const { id: paramId, resource: resourceItem } = useResourceParams({
    resource,
    id,
  });
  const { commandUrl } = useCommandNavigation();

  const commandMeta = resourceItem?.meta?.commands?.[command];

  const { canAccess, title, hidden, disabled } = useCommandButtonCanAccess({
    resource: resourceItem,
    command,
    accessControl: accessControl,
    meta: meta,
    id,
  });

  return {
    to: commandUrl({
      resource: resourceItem?.name,
      id: id ?? paramId,
      command,
    }),
    label: commandMeta?.label ?? command,
    hidden: hidden,
    disabled: disabled,
    canAccess,
    title,
  };
};

```

CommandButton

```js
import { Button } from "@/components/ui/button";
import { useCommandButton } from "@/hooks/command/useCommandButton";
import { BaseKey, Link } from "@refinedev/core";
import { Check } from "lucide-react";
import React from "react";

type CommandButtonProps = {
  /**
   * Resource name for API data interactions. `identifier` of the resource can be used instead of the `name` of the resource.
   * @default Inferred resource name from the route
   */
  command: string;
  /**
   * Data item identifier for the actions with the API
   * @default Reads `:id` from the URL
   */
  recordItemId?: BaseKey;
  /**
   * Access Control configuration for the button
   * @default `{ enabled: true, hideIfUnauthorized: false }`
   */
  accessControl?: {
    enabled?: boolean;
    hideIfUnauthorized?: boolean;
  };
  /**
   * `meta` property is used when creating the URL for the related action and path.
   */
  meta?: Record<string, unknown>;
} & React.ComponentProps<typeof Button>;

export const CommandButton = React.forwardRef<
  React.ComponentRef<typeof Button>,
  CommandButtonProps
>(
  (
    { resource, command, recordItemId, accessControl, meta, children, onClick, ...rest },
    ref
  ) => {
    const { to, label, hidden, disabled } = useCommandButton({
      resource,
      command,
      id: recordItemId,
    });

    const isDisabled = disabled || rest.disabled;
    const isHidden = hidden || rest.hidden;

    if (isHidden) return null;

    return (
      <Button {...rest} ref={ref} disabled={isDisabled} asChild>
        <Link
          to={to}
          replace={false}
          onClick={(e: React.PointerEvent<HTMLButtonElement>) => {
            if (isDisabled) {
              e.preventDefault();
              return;
            }
            if (onClick) {
              e.preventDefault();
              onClick(e);
            }
          }}
        >
          {children ?? (
            <div className="flex items-center gap-2 font-semibold">
              <Check className="h-4 w-4" />
              <span>{label}</span>
            </div>
          )}
        </Link>
      </Button>
    );
  }
);

```

```js
<CommandButton variant="ghost" command="submitdemand" size="sm" />
```
