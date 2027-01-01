// @vitest-environment jsdom
import React from "react";
import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { I18nextProvider } from "react-i18next";
import { i18n } from "@/i18n/i18next";
import { FilePane } from "./pane";

vi.mock("@/stores/session-store", () => ({
  useSessionStore: Object.assign(() => true, { getState: () => ({ sessions: {} }) }),
}));
vi.mock("@/file-panels/file", () => ({
  useFileHandle: () => ({}),
  useFileHandleSnapshot: () => ({ status: "ready", kind: "binary", size: 2 }),
}));
vi.mock("@/file-panels", () => ({ useFilePanelChoice: () => ({ panel: null, choice: null }) }));
vi.mock("@/components/retained-panel", () => ({ useRetainedPanelActive: () => true }));
vi.mock("@/hooks/use-app-visible", () => ({ useAppActivelyVisible: () => true }));
vi.mock("@/panels/panel-instance-attributes", () => ({
  usePublishPanelInstanceAttributes: () => {},
}));
vi.mock("@/components/ui/button", () => ({
  Button: ({ children, onPress }: { children: React.ReactNode; onPress(): void }) => (
    <button type="button" onClick={onPress}>
      {children}
    </button>
  ),
}));

const outsideFile = { path: "/outside/archive.bin" };

it("shows the size of an unsupported file", () => {
  render(
    <I18nextProvider i18n={i18n}>
      <FilePane
        serverId="host"
        workspaceRoot="/workspace"
        location={outsideFile}
        navigationRevision={1}
      />
    </I18nextProvider>,
  );
  expect(screen.getByText("2 B")).toBeTruthy();
});
