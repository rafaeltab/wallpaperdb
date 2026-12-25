// Test classifications from TESTING_GLOSSARY.md; package scripts select tests by these tags.
const examples = 'technique/example-based';

export const capabilityTests = {
  tags: ['scope/capability', 'boundary/unit', 'type/functional', examples],
};

export const capabilityPropertyTests = {
  tags: [
    'scope/capability',
    'boundary/unit',
    'type/functional',
    'purpose/regression',
    'technique/property-based',
  ],
};

export const componentTests = {
  tags: ['scope/component', 'boundary/unit', 'type/functional', examples],
};

export const uiCompositionTests = {
  tags: ['scope/ui-composition', 'boundary/integration', 'type/functional', examples],
};

export const drivenAdapterUnitTests = {
  tags: ['scope/driven-adapter', 'boundary/unit', 'type/contract', examples],
};

export const drivenAdapterIntegrationTests = {
  tags: ['scope/driven-adapter', 'boundary/integration', 'type/contract', examples],
};

export const functionalDetailTests = {
  tags: ['scope/detail', 'boundary/unit', 'type/functional', examples],
};
