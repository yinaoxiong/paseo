import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { SidebarCalloutDescriptionText } from "@/components/sidebar-callout";
import { getIsElectronMac } from "@/constants/platform";
import { useSidebarCallouts } from "@/contexts/sidebar-callout-context";
import { buildMacAppleSiliconDownloadUrl } from "@/desktop/updates/desktop-updates";
import { useDesktopRuntimeInfo } from "@/desktop/updates/runtime-info";
import { useStableEvent } from "@/hooks/use-stable-event";
import { openExternalUrl } from "@/utils/open-external-url";

const FALLBACK_DOWNLOAD_URL = "https://paseo.sh/download";

function RosettaCalloutDescription({ t }: { t: ReturnType<typeof useTranslation>["t"] }) {
  return (
    <>
      <SidebarCalloutDescriptionText>
        {t("desktop.rosetta.runningIntel")}
      </SidebarCalloutDescriptionText>
      <SidebarCalloutDescriptionText>{t("desktop.rosetta.highCpu")}</SidebarCalloutDescriptionText>
    </>
  );
}

export function RosettaCalloutSource() {
  const { t } = useTranslation();
  const callouts = useSidebarCallouts();
  const isElectronMac = getIsElectronMac();
  const { runtimeInfo } = useDesktopRuntimeInfo(isElectronMac);

  const openDownload = useStableEvent(() => {
    const downloadUrl =
      buildMacAppleSiliconDownloadUrl(runtimeInfo?.appVersion) ?? FALLBACK_DOWNLOAD_URL;
    void openExternalUrl(downloadUrl);
  });

  useEffect(() => {
    if (!isElectronMac || runtimeInfo?.runningUnderARM64Translation !== true) {
      return;
    }

    return callouts.show({
      id: "desktop-rosetta-warning",
      priority: 300,
      title: t("desktop.rosetta.title"),
      description: <RosettaCalloutDescription t={t} />,
      variant: "error",
      dismissible: false,
      actions: [
        {
          label: t("desktop.rosetta.download"),
          onPress: openDownload,
          variant: "primary",
        },
      ],
      testID: "rosetta-callout",
    });
  }, [callouts, isElectronMac, openDownload, runtimeInfo, t]);

  return null;
}
