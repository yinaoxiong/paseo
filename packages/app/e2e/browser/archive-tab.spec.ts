import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { test } from "../support/fixtures";
import { getServerId } from "../support/helpers/server-id";
import { connectSeedClient } from "../support/helpers/seed-client";
import { createTempGitRepo } from "../support/helpers/workspace";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import {
  closeActiveAgentWithShortcut,
  archiveAgentFromDaemon,
  createIdleAgent,
  createMockIdleAgent,
  expectWorkspaceArchiveOutcome,
  expectWorkspaceTabHidden,
  expectWorkspaceTabVisible,
  fetchAgentArchivedAt,
  openArchivedAgent,
  openWorkspaceWithAgents,
  primeAdditionalPage,
  resetSeededPageState,
  selectWorkspaceAgentTab,
  unarchiveAgentFromConversation,
  reloadWorkspace,
} from "../support/helpers/archive-tab";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import {
  closeHeaderMenu,
  openArchivedAgentsFromCommandCenter,
  openArchivedAgentsMenu,
  searchArchivedAgents,
} from "../support/helpers/archived-agents";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { seedWorkspace } from "../support/helpers/seed-client";
import {
  expectSubagentRowGone,
  expectSubagentRowVisible,
  openSubagentsTrack,
  seedParentWithCrossWorkspaceSubagent,
  seedParentWithSubagent,
  seedSubagent,
} from "../support/helpers/subagents";
import { expectComposerText, fillComposerDraft, submitMessage } from "../support/helpers/composer";
import { awaitAssistantMessage, expectAgentIdle } from "../support/helpers/agent-stream";
import {
  archiveInOrder,
  archivedResult,
  liveRow,
  openArchivedTabFromSidebarFooter,
  seedRepo,
} from "../support/helpers/sidebar-archived";
import { expectAgentTabActive } from "../support/helpers/launcher";

test.describe("Archive tab reconciliation", () => {
  let client: Awaited<ReturnType<typeof connectSeedClient>>;
  let tempRepo: { path: string; cleanup: () => Promise<void> };
  let projectId: string;
  let workspaceId: string;

  test.describe.configure({ timeout: 300_000 });

  test.beforeAll(async () => {
    tempRepo = await createTempGitRepo("archive-tab-");
    client = await connectSeedClient();
    const created = await client.createWorkspace({
      source: { kind: "directory", path: tempRepo.path },
    });
    if (!created.workspace) {
      throw new Error(created.error ?? `Failed to create workspace ${tempRepo.path}`);
    }
    projectId = created.workspace.projectId;
    workspaceId = created.workspace.id;
  });

  test.afterAll(async () => {
    await client?.removeProject(projectId).catch(() => undefined);
    await client?.close().catch(() => undefined);
    await tempRepo?.cleanup();
  });

  test("restoring a closed agent retains its unsent composer draft after reload", async ({
    page,
  }) => {
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "archived-composer-",
      title: "Restore unsent draft",
    });
    try {
      await openAgentRoute(page, agent);
      await submitMessage(page, "A completed conversation before closing");
      await awaitAssistantMessage(page);
      await expectAgentIdle(page);
      await fillComposerDraft(page, "Keep this unsent message after closing");
      await expectComposerText(page, "Keep this unsent message after closing");
      await closeActiveAgentWithShortcut(page, agent.agentId);
      await expect.poll(() => fetchAgentArchivedAt(agent.client, agent.agentId)).not.toBeNull();
      await page.reload();
      await openArchivedAgent(page, { agentId: agent.agentId });
      await unarchiveAgentFromConversation(page);
      await expectComposerText(page, "Keep this unsent message after closing");
    } finally {
      await agent.cleanup();
    }
  });

  test("non-UI archive prunes the archived tab across open pages and reload", async ({ page }) => {
    const archived = await createMockIdleAgent(client, {
      cwd: tempRepo.path,
      workspaceId,
      title: `cli-archive-${randomUUID().slice(0, 8)}`,
    });
    const surviving = await createMockIdleAgent(client, {
      cwd: tempRepo.path,
      workspaceId,
      title: `cli-control-${randomUUID().slice(0, 8)}`,
    });
    const passivePage = await page.context().newPage();

    try {
      await primeAdditionalPage(passivePage);
      await resetSeededPageState(page);
      await resetSeededPageState(passivePage);
      await openWorkspaceWithAgents(page, [archived, surviving]);
      await openWorkspaceWithAgents(passivePage, [archived, surviving]);
      await archiveAgentFromDaemon(client, archived.id);
      await expectWorkspaceArchiveOutcome(page, {
        archivedAgentId: archived.id,
        survivingAgentId: surviving.id,
      });
      await expectWorkspaceArchiveOutcome(passivePage, {
        archivedAgentId: archived.id,
        survivingAgentId: surviving.id,
      });
      await reloadWorkspace(passivePage, surviving.workspaceId);
      await expectWorkspaceTabHidden(passivePage, archived.id);
    } finally {
      await passivePage.close();
    }
  });

  test("UI archive prunes the archived tab across open pages", async ({ page }) => {
    const archived = await createMockIdleAgent(client, {
      cwd: tempRepo.path,
      workspaceId,
      title: `ui-archive-${randomUUID().slice(0, 8)}`,
    });
    const surviving = await createMockIdleAgent(client, {
      cwd: tempRepo.path,
      workspaceId,
      title: `ui-control-${randomUUID().slice(0, 8)}`,
    });
    const passivePage = await page.context().newPage();

    try {
      await primeAdditionalPage(passivePage);
      await resetSeededPageState(page);
      await resetSeededPageState(passivePage);
      await openWorkspaceWithAgents(page, [archived, surviving]);
      await openWorkspaceWithAgents(passivePage, [archived, surviving]);
      await page
        .getByTestId(`workspace-tab-agent_${archived.id}`)
        .filter({ visible: true })
        .first()
        .click();
      await closeActiveAgentWithShortcut(page, archived.id);
      await expect.poll(() => fetchAgentArchivedAt(client, archived.id)).not.toBeNull();
      await reloadWorkspace(page, surviving.workspaceId);
      await expectWorkspaceTabHidden(page, archived.id);
      await expectWorkspaceArchiveOutcome(passivePage, {
        archivedAgentId: archived.id,
        survivingAgentId: surviving.id,
      });
    } finally {
      await passivePage.close();
    }
  });

  test("the Archived tab keeps an unrelated workspace archived across external Agent restore", async ({
    page,
  }) => {
    const control = await seedRepo("Archive isolation");
    try {
      const other = await control.addWorkspace("Independent archived workspace");
      const target = await createMockIdleAgent(client, {
        cwd: tempRepo.path,
        workspaceId,
        title: "External sidebar restore",
      });
      await archiveAgentFromDaemon(client, target.id);
      await archiveInOrder(control.client, [other]);
      const archivedAt = async () =>
        (
          await control.client.listArchivedWorkspaces({ limit: 200, includeBackground: true })
        ).workspaces.find((w) => w.workspaceId === other)?.archivedAt;
      const before = await archivedAt();
      expect(before).toBeTruthy();
      await resetSeededPageState(page);
      await page.goto(buildHostWorkspaceRoute(getServerId(), workspaceId));
      const panel = await openArchivedTabFromSidebarFooter(page);
      await expect(archivedResult(page, other)).toBeVisible({ timeout: 30_000 });
      await expect(archivedResult(page, workspaceId)).toHaveCount(0);
      await archivedResult(page, other).click();
      await expect(panel).toBeHidden();
      await expect(page.getByTestId("workspace-recovery-action")).toBeVisible({ timeout: 30_000 });
      expect(await fetchAgentArchivedAt(client, target.id)).not.toBeNull();
      await expect(client.unarchiveAgent(target.id)).resolves.toBeUndefined();
      expect(await fetchAgentArchivedAt(client, target.id)).toBeNull();
      await expect(page.getByTestId("workspace-recovery-action")).toBeVisible();
      await expect(liveRow(page, other)).toHaveCount(0);
      await liveRow(page, workspaceId).click();
      await expect(page).toHaveURL(buildHostWorkspaceRoute(getServerId(), workspaceId));
      await openArchivedTabFromSidebarFooter(page);
      await expect(archivedResult(page, other)).toBeVisible({ timeout: 30_000 });
      await expect(archivedResult(page, workspaceId)).toHaveCount(0);
      expect(await archivedAt()).toEqual(before);
    } finally {
      await control.cleanup();
    }
  });

  for (const restore of ["pure", "refresh"] as const) {
    test(`external ${restore} restore updates the open Archived agents views`, async ({
      page,
    }, testInfo) => {
      const target = await createMockIdleAgent(client, {
        cwd: tempRepo.path,
        workspaceId,
        title: `external-restore-${randomUUID().slice(0, 8)}`,
      });
      await archiveAgentFromDaemon(client, target.id);
      await resetSeededPageState(page);
      await page.goto(buildHostWorkspaceRoute(getServerId(), workspaceId));
      await openArchivedAgentsMenu(page);
      const menuRow = page.getByTestId(`archived-agents-menu-agent-${target.id}`);
      await expect(menuRow).toBeVisible();

      if (restore === "pure") {
        await expect(client.unarchiveAgent(target.id)).resolves.toBeUndefined();
      } else {
        await client.refreshAgent(target.id);
      }
      await expect(menuRow).toHaveCount(0);
      expect(await fetchAgentArchivedAt(client, target.id)).toBeNull();
      await closeHeaderMenu(page);

      await archiveAgentFromDaemon(client, target.id);
      const panel = await openArchivedAgentsFromCommandCenter(page);
      await searchArchivedAgents(panel, target.title);
      const commandRow = panel.getByTestId(`command-center-archived-agent-${target.id}`);
      await expect(commandRow).toBeVisible();
      if (restore === "pure") {
        await expect(client.unarchiveAgent(target.id)).resolves.toBeUndefined();
      } else {
        await client.refreshAgent(target.id);
      }
      await expect(commandRow).toHaveCount(0);
      expect(await fetchAgentArchivedAt(client, target.id)).toBeNull();
      const screenshot = testInfo.outputPath(`external-${restore}-restore.png`);
      await page.screenshot({ path: screenshot });
      await testInfo.attach(`external-${restore}-restore`, {
        path: screenshot,
        contentType: "image/png",
      });
    });
  }

  test("opening an archived agent navigates without unarchiving it", async ({ page }) => {
    const archived = await createMockIdleAgent(client, {
      cwd: tempRepo.path,
      workspaceId,
      title: `unarchive-archived-${randomUUID().slice(0, 8)}`,
    });
    const surviving = await createMockIdleAgent(client, {
      cwd: tempRepo.path,
      workspaceId,
      title: `unarchive-control-${randomUUID().slice(0, 8)}`,
    });

    await resetSeededPageState(page);
    await openWorkspaceWithAgents(page, [archived, surviving]);
    await archiveAgentFromDaemon(client, archived.id);
    const archivedAt = await fetchAgentArchivedAt(client, archived.id);
    expect(archivedAt).not.toBeNull();

    await openArchivedAgent(page, { agentId: archived.id });

    await expectAgentTabActive(page, archived.id);
    expect(await fetchAgentArchivedAt(client, archived.id)).toBe(archivedAt);

    await expect(page).toHaveURL(buildHostWorkspaceRoute(getServerId(), archived.workspaceId), {
      timeout: 30_000,
    });
  });

  test("closing a read-only archived preview tab fires no archive RPC and shows no Undo toast", async ({
    page,
  }) => {
    const gate = await installDaemonWebSocketGate(page);
    const archived = await createIdleAgent(client, {
      cwd: tempRepo.path,
      workspaceId,
      title: `preview-archived-${randomUUID().slice(0, 8)}`,
    });
    const surviving = await createIdleAgent(client, {
      cwd: tempRepo.path,
      workspaceId,
      title: `preview-control-${randomUUID().slice(0, 8)}`,
    });

    await resetSeededPageState(page);
    await openWorkspaceWithAgents(page, [archived, surviving]);
    await archiveAgentFromDaemon(client, archived.id);
    await openArchivedAgent(page, { agentId: archived.id });
    await expect(page.getByTestId("agent-archived-callout")).toBeVisible({ timeout: 15_000 });

    const archiveBefore = gate.getClientRequestCount("archive_agent_request");
    const closeItemsBefore = gate.getClientRequestCount("close_items_request");

    await closeActiveAgentWithShortcut(page, archived.id);
    await expectWorkspaceTabHidden(page, archived.id);
    await expect(page.getByText("Agent archived", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Undo", exact: true })).toHaveCount(0);

    const settleDeadline = Date.now() + 400;
    await expect.poll(() => Date.now()).toBeGreaterThanOrEqual(settleDeadline);
    expect(gate.getClientRequestCount("archive_agent_request")).toBe(archiveBefore);
    expect(gate.getClientRequestCount("close_items_request")).toBe(closeItemsBefore);
  });
});

test.describe("Subagent tab close policy", () => {
  test("closing a cross-workspace sub-agent tab archives it, removes it from parent track, and stays closed after reload (#10927)", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const workspace = await seedWorkspace({ repoPrefix: "subagent-cross-ws-" });
    try {
      const { parent, child } = await seedParentWithCrossWorkspaceSubagent(workspace, {
        parentTitle: "Cross WS Parent",
        childTitle: "Cross WS Child",
      });
      const survivingSibling = await seedSubagent(workspace, {
        parentId: parent.id,
        title: "Surviving Same WS Subagent",
      });
      const keepSibling = await createMockIdleAgent(workspace.client, {
        cwd: workspace.repoPath,
        workspaceId: child.workspaceId,
        title: "Cross WS Sibling",
      });

      await openWorkspaceWithAgents(page, [
        keepSibling,
        {
          id: child.id,
          title: "Cross WS Child",
          cwd: workspace.repoPath,
          workspaceId: child.workspaceId,
        },
      ]);

      page.once("dialog", (dialog) => void dialog.accept());
      await selectWorkspaceAgentTab(page, child.id);
      await closeActiveAgentWithShortcut(page, child.id);

      await expect(page.getByText("Agent archived", { exact: true })).toBeVisible({
        timeout: 10_000,
      });
      await expect
        .poll(() => fetchAgentArchivedAt(workspace.client, child.id), { timeout: 15_000 })
        .not.toBeNull();

      await openAgentRoute(page, { workspaceId: workspace.workspaceId, agentId: parent.id });
      await openSubagentsTrack(page);
      await expectSubagentRowVisible(page, survivingSibling.id);
      await expectSubagentRowGone(page, child.id);

      await reloadWorkspace(page, child.workspaceId);
      await expectWorkspaceTabVisible(page, keepSibling.id);
      await expect(page.getByTestId(`workspace-tab-agent_${child.id}`)).toHaveCount(0);
    } finally {
      await workspace.cleanup();
    }
  });

  test("closing a same-workspace sub-agent tab completes immediately without waiting on update_agent_request", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const workspace = await seedWorkspace({ repoPrefix: "subagent-same-ws-" });
    try {
      const gate = await installDaemonWebSocketGate(page);
      const { parent, child } = await seedParentWithSubagent(workspace, {
        parentTitle: "Same WS Parent",
        childTitle: "Same WS Child",
      });

      await openAgentRoute(page, { workspaceId: workspace.workspaceId, agentId: parent.id });
      await openSubagentsTrack(page);
      await page.getByTestId(`subagents-track-row-${child.id}`).click();
      await expectWorkspaceTabVisible(page, child.id);
      await expect
        .poll(() => gate.getClientRequestCount("update_agent_request"))
        .toBeGreaterThanOrEqual(1);

      gate.holdNextClientRequest("update_agent_request");
      await selectWorkspaceAgentTab(page, child.id);
      await closeActiveAgentWithShortcut(page, child.id);

      // Tab closes immediately even while update_agent_request is still held on the wire.
      await expectWorkspaceTabHidden(page, child.id);
      await gate.waitForHeldClientRequest();
      expect(gate.getClientRequestCount("archive_agent_request")).toBe(0);
      await expect(page.getByText("Agent archived", { exact: true })).toHaveCount(0);

      gate.releaseHeldClientRequest();
      expect(await fetchAgentArchivedAt(workspace.client, child.id)).toBeNull();
    } finally {
      await workspace.cleanup();
    }
  });
});
