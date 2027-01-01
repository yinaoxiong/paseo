// Pure source URL anchors shared by private contract suites.
export const repoRoot = new URL("../../../", import.meta.url);
export const CI_WORKFLOW_SOURCE_URL = new URL("scripts/ci-workflow.test.mjs", repoRoot);
