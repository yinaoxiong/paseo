// @vitest-environment jsdom
import React from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import { queryClient } from "@/data/query-client";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { LocalDaemonSection } from "./desktop-updates-section";
import { HostDaemonPage } from "@/screens/settings/host-page";
import { useSessionStore } from "@/stores/session-store";

const remoteHost = vi.hoisted(() => ({
  serverId: "remote-fixture",
  label: "Remote fixture",
  connections: [],
}));

vi.mock("react-i18next", async (original) => ({
  ...(await original()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@/runtime/host-runtime", async (original) => ({
  ...(await original()),
  useHosts: () => [remoteHost],
  useHostRuntimeSnapshot: () => null,
  useHostRuntimeClient: () => null,
  useHostRuntimeIsConnected: () => false,
}));

vi.mock("expo-router/react-navigation", () => ({ useIsFocused: () => true }));
vi.mock("@/hosts/connection-display", () => ({
  describeActiveConnection: () => ({ compact: { kind: "local" } }),
}));
vi.mock("@/hooks/use-is-local-daemon", () => ({
  useIsLocalDaemon: () => false,
  useLocalDaemonServerId: () => null,
}));

// These sections are outside the daemon version cards and start unrelated runtime integrations.
vi.mock("@/components/adaptive-modal-sheet", () => ({ AdaptiveModalSheet: () => null }));
vi.mock("@/agent-profiles", () => ({ AgentProfilesPage: () => null }));
vi.mock("@/agent-skills", () => ({ AgentSkillsSection: () => null }));
vi.mock("@/devices", () => ({ WaysToConnect: () => null }));
vi.mock("@/provider-settings", () => ({ ProviderList: () => null }));
vi.mock("@/usage", () => ({ HostUsageSection: () => null }));
vi.mock("@/screens/settings/metadata-generation-page", () => ({
  MetadataGenerationPage: () => null,
}));
vi.mock("@/screens/settings/terminal-profile-edit-modal", () => ({
  TerminalProfileEditModal: () => null,
}));

afterEach(() => {
  cleanup();
  queryClient.clear();
  useSessionStore.setState({ sessions: {} });
  delete window.paseoDesktop;
});

const localWarning = "desktop.daemon.versionMismatch";
const runtimeMethod = "desktop_get_runtime_info";
const toast = { show: () => vi.fn(), copied: vi.fn(), error: vi.fn() };

test.each(["runtime", "old IPC"] as const)(
  "both settings surfaces wait for the desktop version and then show a mismatch via %s",
  async (kind) => {
    let complete!: (value: unknown) => void;
    let reject!: (reason: Error) => void;
    const runtime = new Promise<unknown>((resolve, fail) => {
      complete = resolve;
      reject = fail;
    });
    const hostVersion = kind === "runtime" ? "0.18.2" : "0.19.0";
    const invoke = vi.fn(async (method: string) => {
      switch (method) {
        case runtimeMethod:
          return runtime;
        case "desktop_daemon_status":
          return { version: hostVersion, status: "running", serverId: "local-fixture" };
        case "desktop_daemon_logs":
        case "get_desktop_settings":
          return {};
        default:
          return null;
      }
    });
    window.paseoDesktop = { platform: "linux", invoke };
    useSessionStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        [remoteHost.serverId]: {
          serverInfo: {
            serverId: remoteHost.serverId,
            version: hostVersion,
            features: { daemonSelfUpdate: true },
          },
          // oxlint-disable-next-line no-explicit-any -- partial session fixture intentionally omits unrelated state
        } as any,
      },
    }));
    render(
      <QueryClientProvider client={queryClient}>
        <ToastApiProvider api={toast}>
          <LocalDaemonSection />
          <HostDaemonPage serverId={remoteHost.serverId} />
        </ToastApiProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(invoke).toHaveBeenCalledWith(runtimeMethod, undefined));
    expect(await screen.findByText("desktop.daemon.status.running")).toBeTruthy();
    expect(screen.getByTestId("host-page-identity")).toBeTruthy();
    expect(screen.queryByText(localWarning)).toBeNull();
    expect(screen.queryByTestId("host-page-update-card")).toBeNull();
    await act(async () => {
      if (kind === "runtime") {
        complete({ appVersion: "0.18.2+personal.2", updatesSupported: false });
      } else {
        reject(new Error("Unknown desktop IPC command"));
      }
    });
    expect(await screen.findByText(localWarning)).toBeTruthy();
    expect(await screen.findByTestId("host-page-update-card")).toBeTruthy();
    expect(invoke.mock.calls.filter(([method]) => method === runtimeMethod)).toHaveLength(1);
  },
);
