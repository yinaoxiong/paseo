import { useLocalQuery } from "@/data/query";
import { queryClient } from "@/data/query-client";
import { resolveAppVersion } from "@/utils/app-version";
import {
  getDesktopRuntimeInfo,
  shouldShowDesktopUpdateSection,
  type DesktopRuntimeInfo,
} from "./desktop-updates";

export function resolveDesktopRuntimePresentation(input: {
  desktop: boolean;
  pending: boolean;
  packageVersion: string | null;
  runtimeInfo?: DesktopRuntimeInfo;
}) {
  if (!input.desktop) {
    return {
      appVersion: input.packageVersion,
      updatesSupported: false,
      isLoadingRuntimeInfo: false,
    };
  }
  if (input.pending) {
    return { appVersion: null, updatesSupported: false, isLoadingRuntimeInfo: true };
  }
  const appVersion = input.runtimeInfo?.appVersion ?? input.packageVersion;
  const updatesSupported =
    input.runtimeInfo?.updatesSupported ?? !/[+-]personal\.\d+$/.test(appVersion ?? "");
  return { appVersion, updatesSupported, isLoadingRuntimeInfo: false };
}

export function useDesktopRuntimeInfo(enabled = true) {
  const isDesktopApp = shouldShowDesktopUpdateSection();
  const runtime = useLocalQuery(
    {
      dataShape: "value",
      immutableWhen: () => true,
      queryKey: ["desktop-runtime-info"],
      queryFn: getDesktopRuntimeInfo,
      enabled: isDesktopApp && enabled,
      retry: false,
    },
    queryClient,
  );
  return {
    isDesktopApp,
    runtimeInfo: runtime.data,
    ...resolveDesktopRuntimePresentation({
      desktop: isDesktopApp,
      pending: runtime.isPending && enabled,
      packageVersion: resolveAppVersion(),
      runtimeInfo: runtime.data,
    }),
  };
}
