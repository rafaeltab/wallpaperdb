// Test classifications from TESTING_GLOSSARY.md; package scripts select tests by these tags.
const examples = 'technique/example-based';

export const capabilityTests = {
  tags: ['scope/capability', 'boundary/unit', 'type/functional', examples],
};

export const drivingAdapterUnitTests = {
  tags: ['scope/driving-adapter', 'boundary/unit', 'type/contract', examples],
};

export const drivingAdapterIntegrationTests = {
  tags: ['scope/driving-adapter', 'boundary/integration', 'type/contract', examples],
};

export const drivenAdapterUnitTests = {
  tags: ['scope/driven-adapter', 'boundary/unit', 'type/contract', examples],
};

export const drivenAdapterIntegrationTests = {
  tags: ['scope/driven-adapter', 'boundary/integration', 'type/contract', examples],
};

export const serviceCompositionTests = {
  tags: ['scope/service-composition', 'boundary/integration', 'type/functional', examples],
};

export const functionalDetailTests = {
  tags: ['scope/detail', 'boundary/unit', 'type/functional', examples],
};

export const componentTests = {
  tags: ['scope/component', 'boundary/unit', 'type/functional', examples],
};

export const uiCompositionTests = {
  tags: ['scope/ui-composition', 'boundary/integration', 'type/functional', examples],
};

export const journeyTests = {
  tags: ['scope/journey', 'boundary/e2e', 'type/functional', examples],
};
