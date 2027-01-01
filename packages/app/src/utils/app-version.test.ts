// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, waitFor, renderHook } from "@testing-library/react";
import { formatNightlyBuildDetails, resolveAppVersion } from "./app-version";
import { buildBugReportUrl } from "./bug-report";
import { queryClient } from "@/data/query-client";
import { isVersionMismatch, type DesktopRuntimeInfo } from "@/desktop/updates/desktop-updates";
import {
  resolveDesktopRuntimePresentation,
  useDesktopRuntimeInfo,
} from "@/desktop/updates/runtime-info";
import { useDesktopAppUpdater } from "@/desktop/updates/use-desktop-app-updater";
import appPackage from "../../package.json";

describe("app-version", () => {
  it("prefers expoConfig.extra.nightlyVersion over package.json and expoConfig.version on iOS Nightly", () => {
    const iosNightlySource = {
      packageVersion: "0.21.3",
      expoConfig: {
        version: "0.999.0",
        ios: { buildNumber: "2026121401" },
        extra: {
          nightlyVersion: "0.21.4-nightly.20261214.1",
          nightlyCommit: "428d938735f8abcdef0123456789abcdef012345",
        },
      },
      platformOs: "ios",
    };

    const resolved = resolveAppVersion(iosNightlySource);
    expect(resolved).toBe("0.21.4-nightly.20261214.1");
    expect(buildBugReportUrl(resolved)).toBe(
      "https://github.com/getpaseo/paseo/issues/new?template=bug-report.yml&paseo-version=0.21.4-nightly.20261214.1",
    );
    expect(formatNightlyBuildDetails(iosNightlySource)).toBe("428d938 · 0.999.0 (2026121401)");
  });

  it("reports Nightly version, short commit, and versionCode on Android Nightly", () => {
    const androidNightlySource = {
      packageVersion: "0.21.4-nightly.20261214.2",
      expoConfig: {
        version: "0.21.4-nightly.20261214.2",
        android: { versionCode: 2026121402 },
        extra: {
          nightlyVersion: "0.21.4-nightly.20261214.2",
          nightlyCommit: "abcdef1234567890",
        },
      },
      platformOs: "android",
    };

    expect(resolveAppVersion(androidNightlySource)).toBe("0.21.4-nightly.20261214.2");
    expect(formatNightlyBuildDetails(androidNightlySource)).toBe("abcdef1 · build 2026121402");
  });

  it("omits Nightly build details for Stable and Beta builds", () => {
    const stableSource = {
      packageVersion: "0.21.3",
      expoConfig: {
        version: "0.21.3",
        ios: { buildNumber: "21003999" },
        extra: {},
      },
      platformOs: "ios",
    };

    expect(resolveAppVersion(stableSource)).toBe("0.21.3");
    expect(formatNightlyBuildDetails(stableSource)).toBeNull();
  });

  it("handles Nightly builds without a commit SHA or without native build numbers", () => {
    expect(
      formatNightlyBuildDetails({
        packageVersion: "0.21.3",
        expoConfig: {
          version: "0.999.0",
          ios: { buildNumber: "2026121401" },
          extra: { nightlyVersion: "0.21.4-nightly.20261214.1" },
        },
        platformOs: "ios",
      }),
    ).toBe("0.999.0 (2026121401)");

    expect(
      formatNightlyBuildDetails({
        packageVersion: "0.21.4-nightly.20261214.1",
        expoConfig: {
          version: "0.21.4-nightly.20261214.1",
          extra: {},
        },
        platformOs: "web",
      }),
    ).toBeNull();
  });
});

const desktop = vi.hoisted(() => ({
  isDesktop: true,
  fetchRuntime: vi.fn<() => Promise<DesktopRuntimeInfo>>(),
  checkApp: vi.fn(),
  installApp: vi.fn(),
}));

vi.mock("@/desktop/updates/desktop-updates", async (original) => ({
  ...(await original<typeof import("@/desktop/updates/desktop-updates")>()),
  shouldShowDesktopUpdateSection: () => desktop.isDesktop,
  getDesktopRuntimeInfo: desktop.fetchRuntime,
  checkDesktopAppUpdate: desktop.checkApp,
  installDesktopAppUpdate: desktop.installApp,
}));

vi.mock("@/desktop/settings/desktop-settings", () => ({
  loadDesktopSettings: vi.fn(),
  migrateLegacyDesktopSettings: vi.fn(),
  useDesktopSettings: () => ({
    settings: { releaseChannel: "stable", updates: { mode: "automatic" } },
    isLoading: false,
  }),
}));

vi.mock("@/desktop/hooks/desktop-ipc-error", () => ({
  useDesktopIpcErrorReporter: () => () => {},
}));

afterEach(() => {
  queryClient.clear();
  vi.clearAllMocks();
  desktop.isDesktop = true;
});

describe("App version and desktop runtime", () => {
  it("keeps synchronous package version semantics on Web and Android", () => {
    desktop.isDesktop = false;
    expect(resolveAppVersion()).toBe(appPackage.version);
    const { result } = renderHook(() => useDesktopRuntimeInfo());
    expect(result.current).toMatchObject({
      isDesktopApp: false,
      appVersion: appPackage.version,
      updatesSupported: false,
    });
    expect(desktop.fetchRuntime).not.toHaveBeenCalled();
  });

  it("updates both version comparisons when Desktop reports its exact personal revision", async () => {
    let resolveRuntime!: (info: DesktopRuntimeInfo) => void;
    desktop.fetchRuntime.mockReturnValue(
      new Promise<DesktopRuntimeInfo>((resolve) => {
        resolveRuntime = resolve;
      }),
    );
    const { result, rerender } = renderHook(
      ({ local, remote }) => {
        const localRuntime = useDesktopRuntimeInfo();
        const remoteRuntime = useDesktopRuntimeInfo();
        return {
          appVersion: localRuntime.appVersion,
          localMismatch: isVersionMismatch(localRuntime.appVersion, local),
          remoteMismatch: isVersionMismatch(remoteRuntime.appVersion, remote),
        };
      },
      { initialProps: { local: "0.18.2-personal.2", remote: "0.18.2+personal.2" } },
    );
    expect(result.current).toEqual({
      appVersion: null,
      localMismatch: false,
      remoteMismatch: false,
    });
    await act(async () => {
      resolveRuntime({
        appVersion: "0.18.2+personal.2",
        runningUnderARM64Translation: false,
        updatesSupported: false,
      });
    });
    await waitFor(() =>
      expect(result.current).toEqual({
        appVersion: "0.18.2+personal.2",
        localMismatch: false,
        remoteMismatch: false,
      }),
    );
    expect(desktop.fetchRuntime).toHaveBeenCalledTimes(1);
    rerender({ local: "0.18.2+personal.1", remote: "0.19.0" });
    expect(result.current).toMatchObject({ localMismatch: true, remoteMismatch: true });
    expect(resolveAppVersion()).toBe(appPackage.version);
  });

  it("falls back to the package version when an older Desktop lacks the IPC", () => {
    expect(
      resolveDesktopRuntimePresentation({
        desktop: true,
        pending: false,
        packageVersion: "0.18.2",
      }),
    ).toEqual({ appVersion: "0.18.2", updatesSupported: true, isLoadingRuntimeInfo: false });
  });

  it("gates startup, manual checks and installs for a Desktop with updates disabled", async () => {
    desktop.fetchRuntime.mockResolvedValue({
      appVersion: "0.18.2+personal.2",
      updatesSupported: false,
      runningUnderARM64Translation: false,
    });
    const { result } = renderHook(() => useDesktopAppUpdater());
    await waitFor(() => expect(result.current.isLoadingRuntimeInfo).toBe(false));
    expect(result.current.updatesSupported).toBe(false);
    await expect(result.current.checkForUpdates()).resolves.toBeNull();
    await expect(result.current.installUpdate()).resolves.toBeNull();
    expect(desktop.checkApp).not.toHaveBeenCalled();
    expect(desktop.installApp).not.toHaveBeenCalled();
  });
});
