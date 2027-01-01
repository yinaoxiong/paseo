import { expect, test } from "../support/fixtures";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { waitForSettledPosition } from "../support/helpers/sheet-layout";

// Presentation coverage: provider/native switching is exercised by the real Codex local suite.
// Inject only a provider snapshot so both layouts render the public controls/options state contract.
test("context preset renders pending and failed selections in both layouts", async ({
  page,
}, testInfo) => {
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "context-controls-",
    title: "Context controls",
    model: "five-minute-stream",
  });
  let phase: "pending" | "error" = "pending";
  const { daemonWsRoutePattern } = await import("../support/helpers/daemon-port");
  function addContextState(value: unknown): void {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach(addContextState);
      return;
    }
    const record = value as Record<string, unknown>;
    if (record.id === workspace.agentId && record.provider === "mock") {
      record.options = {
        ...(typeof record.options === "object" && record.options ? record.options : {}),
        context_window: "500000",
      };
      record.controls = [
        ...(Array.isArray(record.controls)
          ? record.controls.filter((control) => control.key !== "context_window")
          : []),
        {
          type: "select",
          key: "context_window",
          label: "Context",
          choices: [
            { value: "default", label: "Default" },
            { value: "300000", label: "300K" },
            { value: "500000", label: "500K" },
            { value: "872000", label: "872K (maximum)" },
          ],
          status: {
            phase,
            appliedValue: "300000",
            observedWindow: 285000,
            message:
              phase === "pending"
                ? "Waiting for the current turn to finish"
                : "Previous window retained; select a preset to retry",
          },
        },
      ];
    }
    Object.values(record).forEach(addContextState);
  }
  await page.routeWebSocket(daemonWsRoutePattern(), (browser) => {
    const server = browser.connectToServer();
    browser.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (typeof message !== "string") {
        browser.send(message);
        return;
      }
      const envelope: unknown = JSON.parse(message);
      addContextState(envelope);
      browser.send(JSON.stringify(envelope));
    });
  });
  try {
    await page.setViewportSize({ width: 1366, height: 900 });
    await openAgentRoute(page, { workspaceId: workspace.workspaceId, agentId: workspace.agentId });
    const trigger = page.getByTestId("agent-feature-context_window").filter({ visible: true });
    await expect(trigger).toContainText("500K · Pending");
    await trigger.click();
    await expect(
      page.getByText("872K (maximum)", { exact: true }).filter({ visible: true }),
    ).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("context-desktop.png") });
    await page.keyboard.press("Escape");
    phase = "error";
    await workspace.client.setAgentMode(workspace.agentId, "load-test");
    await expect(trigger).toContainText("500K · Failed");
    await page.setViewportSize({ width: 390, height: 844 });
    await page
      .getByRole("button", { name: "Select model (Five minute stream)", exact: true })
      .click();
    const compactSection = page
      .getByTestId("agent-feature-context_window-section")
      .filter({ visible: true });
    await expect(compactSection).toContainText("500K · Failed");
    await expect(
      page
        .getByText("Previous window retained; select a preset to retry", { exact: true })
        .filter({ visible: true }),
    ).toBeVisible();
    const maximumOption = page
      .getByTestId("agent-feature-context_window-872000")
      .filter({ visible: true });
    await expect(maximumOption).toBeInViewport({ ratio: 1 });
    await waitForSettledPosition(maximumOption);
    await page.screenshot({ path: testInfo.outputPath("context-compact.png") });
  } finally {
    await workspace.cleanup();
  }
});
