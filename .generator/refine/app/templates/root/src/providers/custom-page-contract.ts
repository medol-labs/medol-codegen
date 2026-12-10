import type { ReactElement } from "react";

export type CustomPage = {
  path: `/${string}`;
  label: string;
  resource: string;
  element: ReactElement;
  menuParent?: string;
  activeMenuKey?: string;
};
