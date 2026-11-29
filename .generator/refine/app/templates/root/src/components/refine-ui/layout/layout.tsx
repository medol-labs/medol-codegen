"use client";

<% const agentEnabled = typeof agentAssistanceEnabled !== 'undefined' && agentAssistanceEnabled; -%>
<% if (agentEnabled) { -%>
import { AgentShell } from "@/ai/shell";
<% } -%>
import { Header } from "@/components/refine-ui/layout/header";
import { ThemeProvider } from "@/components/refine-ui/theme/theme-provider";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { cn } from "@/lib/utils";
import type { PropsWithChildren } from "react";
import { Sidebar } from "./sidebar";

export function Layout({ children }: PropsWithChildren) {
  return (
<% if (agentEnabled) { -%>
    <AgentShell>
<% } -%>
    <ThemeProvider>
      <SidebarProvider>
        <Sidebar />
        <SidebarInset>
          <Header />
          <main
            className={cn(
              "@container/main",
              "container",
              "mx-auto",
              "relative",
              "w-full",
              "flex",
              "flex-col",
              "flex-1",
              "px-2",
              "pt-4",
              "md:p-4",
              "lg:px-6",
              "lg:pt-6"
            )}
          >
            {children}
          </main>
        </SidebarInset>
      </SidebarProvider>
    </ThemeProvider>
<% if (agentEnabled) { -%>
    </AgentShell>
<% } -%>
  );
}

Layout.displayName = "Layout";
