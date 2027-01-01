import { describe, expect, it } from "vitest";
import { configuredFixtureRelayEnv } from "../../e2e/support/helpers/isolated-host-daemon";

const fixtureRelay = {
  enabled: true,
  endpoint: "127.0.0.1:43210",
  publicEndpoint: "127.0.0.1:43210",
  useTls: false,
  publicUseTls: false,
};

describe("configured test Relay", () => {
  it("pins actual and advertised loopback endpoints and transport settings", () => {
    expect(configuredFixtureRelayEnv({ daemon: { relay: fixtureRelay } })).toEqual({
      PASEO_RELAY_ENABLED: "1",
      PASEO_RELAY_ENDPOINT: fixtureRelay.endpoint,
      PASEO_RELAY_PUBLIC_ENDPOINT: fixtureRelay.endpoint,
      PASEO_RELAY_USE_TLS: "0",
      PASEO_RELAY_PUBLIC_USE_TLS: "0",
    });
  });

  it("refuses invalid actual or advertised endpoints before a fixture can start", () => {
    for (const replacement of [
      { endpoint: "192.0.2.1:43210" },
      { publicEndpoint: "127.0.0.1:18200" },
      { endpoint: "127.0.0.1:65536", publicEndpoint: "127.0.0.1:65536" },
      { useTls: true },
    ]) {
      expect(() =>
        configuredFixtureRelayEnv({
          daemon: { relay: { ...fixtureRelay, ...replacement } },
        }),
      ).toThrow("owned loopback endpoint");
    }
  });
});
