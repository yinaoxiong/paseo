import type {
  ScheduleTarget,
  ScheduleTargetInput,
  UpdateScheduleNewAgentConfig,
  UpdateScheduleNewAgentConfigInput,
} from "./types.js";

export function normalizeScheduleTarget(target: ScheduleTargetInput): ScheduleTarget {
  if (target.type === "agent") return target;
  const { featureValues, providerOptions, ...config } = target.config;
  const merged =
    featureValues && Object.keys(featureValues).length
      ? { ...featureValues, ...providerOptions }
      : providerOptions;
  return {
    type: "new-agent",
    config: { ...config, ...(merged === undefined ? {} : { providerOptions: merged }) },
  };
}

export function normalizeScheduleUpdateConfig(
  input: UpdateScheduleNewAgentConfigInput,
): UpdateScheduleNewAgentConfig {
  const { featureValues, providerOptions, ...config } = input;
  if (providerOptions === undefined) {
    return featureValues === undefined ? config : { ...config, providerOptions: featureValues };
  }
  if (providerOptions === null || Object.keys(providerOptions).length === 0) {
    return { ...config, providerOptions };
  }
  return { ...config, providerOptions: { ...featureValues, ...providerOptions } };
}
